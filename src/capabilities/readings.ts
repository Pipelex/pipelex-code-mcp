import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
  MethodDetail,
  MethodVersion,
  PublicMethodDetail,
  SavedMethodFile,
} from "@pipelex/sdk";
import { defaultReadings } from "mthds/readings";
import type { MethodReadings, MthdsBundleText } from "mthds/readings";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";

import type { MethodVersionReport } from "./method-versions.js";

/**
 * A method's default readings, as `mthds_validate` answers them: what each
 * step, input and value of the method reads as where its hints are silent,
 * each reading stated by a hint or derived by a rule the MTHDS standard names.
 *
 * The workshop computes nothing of them itself. They are the `mthds` package's
 * `defaultReadings` over the method's `.mthds` texts, relayed in the package's
 * own shape, so that every consumer, the hosted console's
 * `pipelex_draft_validate` included, carries the same object under the same
 * neutral name, `readings`. They are presentation, never validity: they ride
 * every produced verdict, valid or invalid, and never change it.
 */

/** The manifest whose `[package] main_pipe` names the pipe the readings start from. */
const MANIFEST_NAME = "METHODS.toml";

/**
 * The most bytes of `.mthds` text and manifest a saved method's readings are
 * read from. A method's texts are a few kilobytes; past this the readings are
 * left out rather than paid for with a download the verdict does not need.
 */
export const READINGS_SOURCE_MAX_BYTES = 1024 * 1024;

/**
 * How long a validation by id waits for the saved method's texts before it
 * answers without readings. The verdict is already in hand by then, so the
 * readings never hold it back for longer than this.
 */
export const READINGS_FETCH_TIMEOUT_MS = 10_000;

// ── the output schema ────────────────────────────────────────────────

/**
 * The schemas below describe the package's `MethodReadings` for the tool's
 * output schema. Every object is open, so a member a later version of the
 * package adds reaches the caller as it was computed; a readings object that
 * does not match them at all is left out of the answer (`checkedReadings`),
 * never allowed to fail the call.
 */
// The members of a reading carry no description of their own: JSON Schema has
// no shared definition here, so every one would be repeated at each of the
// readings' many uses, and the field's own description says what they mean.
const readingSourceSchema = z.looseObject({
  from: z.enum(["stated", "derived"]),
  pipe: z.string().optional(),
  concept: z.string().optional(),
  rule: z.string().optional(),
  input: z.string().optional(),
});

const readingSchema = z.looseObject({
  value: z.string().nullable(),
  source: readingSourceSchema,
});

const stepReadingsShape = {
  stage: readingSchema,
  task: readingSchema,
  focus: readingSchema,
  stakes: readingSchema,
};

const siteReadingsSchema = z.looseObject({
  ...stepReadingsShape,
  path: z.string(),
  parent: z.string().nullable(),
  pipe: z.string().nullable(),
  pipeType: z.string(),
  reads: z.array(z.string()),
  writes: z.array(z.string()),
  onThread: z.boolean(),
  asOneStep: z.looseObject(stepReadingsShape).optional(),
});

const pipeReadingsSchema = z.looseObject({
  pipe: z.string(),
  sites: z.array(z.string()),
  stage: readingSchema.nullable(),
  task: readingSchema.nullable(),
  focus: readingSchema.nullable(),
  stakes: readingSchema.nullable(),
});

const inputReadingsSchema = z.looseObject({
  name: z.string(),
  value: z.string(),
  concept: z.string().nullable(),
  role: readingSchema,
});

const valueReadingsSchema = z.looseObject({
  address: z.string(),
  name: z.string(),
  concept: z.string().nullable(),
  makers: z.array(z.string()),
  kind: z.string(),
  standing: readingSchema,
  onThread: z.boolean(),
});

const readingsDiagnosticSchema = z.looseObject({
  severity: z.enum(["warning", "error"]),
  code: z.string(),
  message: z.string(),
  path: z.string().optional(),
});

export const methodReadingsSchema = z
  .looseObject({
    standardVersion: z.string().describe("The MTHDS standard version whose rules gave them."),
    mainPipe: z
      .string()
      .nullable()
      .describe("The main pipe they start from, as domain.code; null when none was found."),
    sites: z
      .record(z.string(), siteReadingsSchema)
      .describe(
        "Each place in the tree of pipes the main pipe runs, by site path (domain.code, then step_<n>, branch_<n>, outcome_<key>, default, item): its stage, task, focus and stakes, the pipe run there and the values it reads and writes.",
      ),
    pipes: z
      .record(z.string(), pipeReadingsSchema)
      .describe(
        "Each pipe by domain.code: the reading all its sites share for each key, or null where they differ.",
      ),
    inputs: z
      .array(inputReadingsSchema)
      .describe("Each method input, in the main pipe's order, with its role."),
    values: z
      .record(z.string(), valueReadingsSchema)
      .describe("Each value by address (input:<name>, <site path>:<name>), with its standing."),
    thread: z
      .array(readingSchema)
      .describe("The values on the subject's thread, each with the rule that puts it there."),
    diagnostics: z
      .array(readingsDiagnosticSchema)
      .describe("What could not be read; the readings cover the rest."),
  })
  .describe(
    "The method's default readings, computed by the mthds package from its .mthds texts as the MTHDS standard defines them: each step's stage, task, focus and stakes, each input's role, each value's standing and the subject's thread. Every reading is { value, source }: value is the word, null where the rule gives none; source is { from: \"stated\", pipe or concept } for a hint the method writes, or { from: \"derived\", rule } for a rule of the standard, plus input for role.read-alike. Correct only a reading that is wrong, by writing the hint that states the right word; never copy a derived reading into the method as a hint. Present on a valid or an invalid verdict; absent when no verdict was produced, for a method_ref, whose texts only the server reads, and when a saved method's texts could not be read.",
  );

/** A readings object as the schema reads it, or `undefined` when it does not match. */
function checkedReadings(readings: MethodReadings): MethodReadings | undefined {
  return methodReadingsSchema.safeParse(readings).success ? readings : undefined;
}

// ── from the texts ───────────────────────────────────────────────────

/** One file of a method's tree, by its tree path. */
export interface ReadingsSourceFile {
  readonly treePath: string;
  readonly bytes: Uint8Array;
}

/**
 * The `main_pipe` a manifest's `[package]` table names, if it names one. A
 * manifest that cannot be read names none, and the bundles' own `main_pipe`
 * applies, as the `mthds readings` command reads it.
 */
function manifestMainPipe(text: string): string | undefined {
  let raw: unknown;
  try {
    raw = parseToml(text);
  } catch {
    return undefined;
  }
  const table = (raw as Record<string, unknown>)["package"];
  if (table === null || typeof table !== "object" || Array.isArray(table)) {
    return undefined;
  }
  const mainPipe = (table as Record<string, unknown>)["main_pipe"];
  return typeof mainPipe === "string" ? mainPipe : undefined;
}

/**
 * A method's readings from its tree: its `.mthds` files in tree path order,
 * read from the main pipe its root `METHODS.toml` names, else from the one its
 * bundles declare, as the `mthds readings` command reads a folder. `undefined`
 * when the tree holds no `.mthds` file, when the package throws, which it
 * should never do, or when its answer does not match the output schema: the
 * readings are presentation, and their absence never costs the verdict.
 */
export function readingsOfTree(files: readonly ReadingsSourceFile[]): MethodReadings | undefined {
  const decoder = new TextDecoder();
  const bundles: MthdsBundleText[] = files
    .filter((file) => file.treePath.endsWith(".mthds"))
    .map((file) => ({ name: file.treePath, content: decoder.decode(file.bytes) }));
  if (bundles.length === 0) {
    return undefined;
  }
  const manifest = files.find((file) => file.treePath === MANIFEST_NAME);
  const mainPipe =
    manifest === undefined ? undefined : manifestMainPipe(decoder.decode(manifest.bytes));
  try {
    return checkedReadings(
      defaultReadings(mainPipe === undefined ? { bundles } : { bundles, mainPipe }),
    );
  } catch {
    return undefined;
  }
}

// ── a saved method's texts ───────────────────────────────────────────

/**
 * The catalog reads a validation by id needs to read the saved method's
 * texts: the SDK's own. Optional, so a client that cannot read the catalog,
 * such as a test's fake, answers without readings and sends nothing more.
 */
export interface StoredMethodReader {
  getMethod?(methodId: string): Promise<MethodDetail | PublicMethodDetail>;
  getMethodVersion?(methodId: string, version: number): Promise<MethodVersion>;
  writeMethodTree?(
    files: readonly SavedMethodFile[],
    options: { destination: string },
  ): Promise<void>;
}

/** Whether `getMethod` answered the caller's own method, with its draft, rather than another organization's public one. */
function isOwnMethod(method: MethodDetail | PublicMethodDetail): method is MethodDetail {
  const token = (method as { updated_at?: unknown }).updated_at;
  return typeof token === "string" && token !== "";
}

/**
 * The listing of the content a validation by id read, as `reads` says which:
 * a version's tree, the draft's, or for `"latest"` the latest published
 * version's, which another organization's public method lists as its own
 * files. `undefined` when the content read is not known, or names nothing the
 * catalog lists, such as the draft of another organization's method.
 */
async function listingOf(
  reader: Required<StoredMethodReader>,
  methodId: string,
  reads: MethodVersionReport | undefined,
): Promise<readonly SavedMethodFile[] | undefined> {
  if (reads === undefined) {
    return undefined;
  }
  if (typeof reads === "number") {
    return (await reader.getMethodVersion(methodId, reads)).files;
  }
  const method = await reader.getMethod(methodId);
  if (!isOwnMethod(method)) {
    return reads === "latest" ? method.files : undefined;
  }
  if (reads === "draft") {
    return method.files;
  }
  return method.latest_version === null
    ? undefined
    : (await reader.getMethodVersion(methodId, method.latest_version)).files;
}

/**
 * A saved method's readings, from the content a validation by id read: its
 * `.mthds` files and its manifest, downloaded through the SDK into a
 * directory of this process's own, which is removed whatever happens, and
 * read back. Best effort and bounded: any failure, a listing past
 * {@link READINGS_SOURCE_MAX_BYTES}, or an answer slower than
 * {@link READINGS_FETCH_TIMEOUT_MS} leaves the readings out. A draft is read
 * as it stands when it is read, which a save landing since the validation may
 * have moved.
 */
export async function readingsOfStoredMethod(
  reader: StoredMethodReader,
  methodId: string,
  reads: MethodVersionReport | undefined,
  timeoutMs = READINGS_FETCH_TIMEOUT_MS,
): Promise<MethodReadings | undefined> {
  if (
    reader.getMethod === undefined ||
    reader.getMethodVersion === undefined ||
    reader.writeMethodTree === undefined
  ) {
    return undefined;
  }
  const full = reader as Required<StoredMethodReader>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  const read = (async () => {
    const listing = await listingOf(full, methodId, reads);
    if (listing === undefined) {
      return undefined;
    }
    const texts = listing.filter(
      (file) => file.path.endsWith(".mthds") || file.path === MANIFEST_NAME,
    );
    const size = texts.reduce((sum, file) => sum + file.size, 0);
    if (texts.length === 0 || size > READINGS_SOURCE_MAX_BYTES) {
      return undefined;
    }
    const staging = await fs.mkdtemp(path.join(os.tmpdir(), "pipelex-code-mcp-readings-"));
    try {
      const destination = path.join(staging, "tree");
      await full.writeMethodTree(texts, { destination });
      const files: ReadingsSourceFile[] = [];
      for (const file of texts) {
        files.push({
          treePath: file.path,
          bytes: await fs.readFile(path.join(destination, ...file.path.split("/"))),
        });
      }
      return readingsOfTree(files);
    } finally {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  })().catch(() => undefined);
  try {
    return await Promise.race([read, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
