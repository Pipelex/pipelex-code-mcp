import { defaultReadings } from "mthds/readings";
import type { MethodReadings, MethodSource, MthdsBundleText } from "mthds/readings";
import { z } from "zod";

/**
 * A method's default readings, as `mthds_validate` answers them: what each
 * step, input and value of the method reads as where its hints are silent,
 * each reading stated by a hint or derived by a rule the MTHDS standard names.
 *
 * The workshop computes nothing of them itself. They are the `mthds` package's
 * `defaultReadings` over the method's `.mthds` texts, relayed in the package's
 * own shape, so that every consumer, the hosted console's
 * `pipelex_draft_validate` included, carries the same object under the same
 * neutral name, `readings`. They are presentation, never validity: they never
 * change the verdict they ride.
 *
 * The texts are always the ones the verdict judged. A valid verdict echoes
 * them (`mthds_contents`), whatever the selector, so the readings are read
 * from that echo, from the entry pipe the verdict names; an invalid verdict
 * echoes nothing, so only a tree the caller sent, whose texts are its own,
 * is read then.
 *
 * The package bounds its own walk: a method that reuses pipes, whose tree of
 * sites grows exponentially with its nesting, stops at `READINGS_MAX_SITES`
 * sites or `READINGS_MAX_DEPTH` levels with a `readings-truncated` diagnostic,
 * in time linear in what it kept, and reads a bundle's text in time linear
 * in its size. The workshop still skips the computation past
 * {@link READINGS_SOURCE_CAP} bytes of `.mthds` text, as a defence: readings of
 * a method that large are over the answer's bound anyway. {@link READINGS_CAP}
 * bounds the answer's size.
 */

/** The manifest whose `[package] main_pipe` names the pipe the readings start from. */
const MANIFEST_NAME = "METHODS.toml";

/**
 * The most bytes of serialized readings an answer carries whole, the bound
 * `MAIN_STUFF_CAP` (`run.ts`) puts on a run's output: the readings grow with
 * the tree of sites the main pipe runs, several times the size of the texts,
 * and they are model-facing content. Past it the answer carries the compact
 * forms ({@link boundReadings}), and past it again none.
 */
export const READINGS_CAP = 32 * 1024;

/**
 * The most bytes of `.mthds` text the readings are computed from. The
 * readings of a method this large always exceed {@link READINGS_CAP} even in
 * their smaller compact form, so past it they are not computed at all: a
 * defence that keeps the cost of a call that could carry no readings off the
 * package's reading of the texts, which an earlier release did in time
 * quadratic in a bundle's size.
 */
export const READINGS_SOURCE_CAP = 256 * 1024;

/** The diagnostic code a compact form carries, saying what was left out. */
export const READINGS_COMPACTED_CODE = "readings-compacted";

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
  from: z.string(),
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
  sites: z.array(z.string()).optional(),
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
  severity: z.string(),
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
      .optional()
      .describe(
        "Each place in the tree of pipes the main pipe runs, by site path (domain.code, then step_<n>, branch_<n>, outcome_<key>, default, item): its stage, task, focus and stakes, the pipe run there and the values it reads and writes. Absent in either compact form, sent when the whole readings exceed 32 KiB; a readings-compacted diagnostic then says what was left out.",
      ),
    pipes: z
      .record(z.string(), pipeReadingsSchema)
      .describe(
        "Each pipe by domain.code: its sites, and the reading all its sites share for each key, or null where they differ. Its sites are absent in the smaller compact form, as thread is.",
      ),
    inputs: z
      .array(inputReadingsSchema)
      .describe("Each method input, in the main pipe's order, with its role."),
    values: z
      .record(z.string(), valueReadingsSchema)
      .optional()
      .describe(
        "Each value by address (input:<name>, <site path>:<name>), with its standing. Absent in either compact form, as sites is.",
      ),
    thread: z
      .array(readingSchema)
      .optional()
      .describe(
        "The values on the subject's thread, each with the rule that puts it there. Absent in the smaller compact form, sent when the first still exceeds 32 KiB.",
      ),
    diagnostics: z
      .array(readingsDiagnosticSchema)
      .describe("What could not be read; the readings cover the rest."),
  })
  .describe(
    "The method's default readings, computed by the mthds package from its .mthds texts as the MTHDS standard defines them: each step's stage, task, focus and stakes, each input's role, each value's standing and the subject's thread. Every reading is { value, source }: value is the word, null where the rule gives none; source is { from: \"stated\", pipe or concept } for a hint the method writes, or { from: \"derived\", rule } for a rule of the standard, plus input for role.read-alike. Correct only a reading that is wrong, by writing the hint that states the right word; never copy a derived reading into the method as a hint. Read from the texts the verdict judged: on a valid verdict, the ones it echoes, from the entry pipe it names, or from none when it names none; on an invalid one, only for method_dir and files, the caller's own texts. A readings-truncated diagnostic says the package stopped its walk at its own bound on sites or depth. Absent when no verdict was produced, on an invalid verdict of method_ref or method_id, when the .mthds texts exceed 256 KiB, and when even the smaller compact form exceeds 32 KiB.",
  );

/** A readings object as the schema reads it, or `undefined` when it does not match. */
function checkedReadings(readings: MethodReadings): MethodReadings | undefined {
  return methodReadingsSchema.safeParse(readings).success ? readings : undefined;
}

/**
 * What reading a method's texts gave: the readings, or the size of texts past
 * {@link READINGS_SOURCE_CAP}, which were not read, so the answer's text can
 * say why it carries none.
 */
export type ReadingsOutcome =
  | { readonly outcome: "read"; readonly readings: MethodReadings }
  | { readonly outcome: "source-too-large"; readonly bytes: number };

/**
 * The package's readings computed over `source`, unless its texts exceed
 * {@link READINGS_SOURCE_CAP}; `undefined` when the package throws, which it
 * should never do, or answers off the schema.
 */
function computedReadings(source: MethodSource): ReadingsOutcome | undefined {
  const encoder = new TextEncoder();
  let bytes = 0;
  for (const bundle of source.bundles) {
    bytes += encoder.encode(typeof bundle === "string" ? bundle : bundle.content).length;
  }
  if (bytes > READINGS_SOURCE_CAP) {
    return { outcome: "source-too-large", bytes };
  }
  let readings: MethodReadings | undefined;
  try {
    readings = checkedReadings(defaultReadings(source));
  } catch {
    return undefined;
  }
  return readings === undefined ? undefined : { outcome: "read", readings };
}

// ── from the texts ───────────────────────────────────────────────────

/** One file of a method's tree, by its tree path. */
export interface ReadingsSourceFile {
  readonly treePath: string;
  readonly bytes: Uint8Array;
}

/**
 * A method's readings from its tree: its `.mthds` files in tree path order,
 * read from the main pipe its root `METHODS.toml` names, which the package
 * resolves as a runner does (no entry, with a diagnostic, where a run would be
 * refused), or, in a tree with no manifest, from the one `main_pipe` its
 * bundles declare (none, with an `ambiguous-main-pipe` error, when several do),
 * as the `mthds readings` command reads a folder; or, past
 * {@link READINGS_SOURCE_CAP}, the size of the texts it did not read.
 * `undefined` when the tree holds no `.mthds` file,
 * when the package throws, which it should never do, or when its answer does
 * not match the output schema: the readings are presentation, and their
 * absence never costs the verdict.
 */
export function readingsOfTree(files: readonly ReadingsSourceFile[]): ReadingsOutcome | undefined {
  const decoder = new TextDecoder();
  const bundles: MthdsBundleText[] = files
    .filter((file) => file.treePath.endsWith(".mthds"))
    .map((file) => ({ name: file.treePath, content: decoder.decode(file.bytes) }));
  if (bundles.length === 0) {
    return undefined;
  }
  const manifest = files.find((file) => file.treePath === MANIFEST_NAME);
  return computedReadings(
    manifest === undefined ? { bundles } : { bundles, manifest: decoder.decode(manifest.bytes) },
  );
}

/**
 * A method's readings from a valid verdict's echo of the texts it validated,
 * `mthds_contents`, in tree path order, from the entry pipe the verdict names
 * (`readingsEntryOf` in `validate.ts`): a `domain.code` it states is read from
 * as given, and `null`, a verdict naming no entry pipe, reads from none, every
 * pipe then reading as the main pipe of a method of its own, with the
 * package's `missing-main-pipe` warning, never from a `main_pipe` the bundles
 * declare that a selector-less run would not execute. Nothing is read from the
 * catalog or from disk, so the readings describe exactly the content the
 * verdict judged, whichever selector named it.
 *
 * Each bundle is named by its tree path when the tree the caller sent is at
 * hand and its `.mthds` texts are the echo, text for text, so a diagnostic
 * names the file; otherwise by its place in the echo. Past
 * {@link READINGS_SOURCE_CAP}, the size of the texts it did not read.
 * `undefined` when the echo is absent, empty or not a list of texts, and
 * whenever the package throws or answers off the output schema.
 */
export function readingsOfValidated(
  echo: unknown,
  mainPipe: string | null,
  tree?: readonly ReadingsSourceFile[],
): ReadingsOutcome | undefined {
  if (!Array.isArray(echo) || echo.length === 0) {
    return undefined;
  }
  const texts: string[] = [];
  for (const text of echo as unknown[]) {
    if (typeof text !== "string") {
      return undefined;
    }
    texts.push(text);
  }
  const names = bundleNamesOf(texts, tree);
  const bundles: MthdsBundleText[] = texts.map((content, index) => {
    const name = names?.[index];
    return name === undefined ? content : { name, content };
  });
  return computedReadings({ bundles, mainPipe });
}

/** The tree paths of `tree`'s `.mthds` files when their texts are `texts`, in order; `undefined` otherwise. */
function bundleNamesOf(
  texts: readonly string[],
  tree: readonly ReadingsSourceFile[] | undefined,
): string[] | undefined {
  if (tree === undefined) {
    return undefined;
  }
  const decoder = new TextDecoder();
  const bundles = tree.filter((file) => file.treePath.endsWith(".mthds"));
  if (bundles.length !== texts.length) {
    return undefined;
  }
  const names: string[] = [];
  for (const [index, bundle] of bundles.entries()) {
    if (decoder.decode(bundle.bytes) !== texts[index]) {
      return undefined;
    }
    names.push(bundle.treePath);
  }
  return names;
}

// ── the bound ────────────────────────────────────────────────────────

/** A pipe's readings without the list of its sites, which grows with the tree of sites. */
type PipeReadingsWithoutSites = Omit<MethodReadings["pipes"][string], "sites">;

/**
 * The readings an answer carries: the package's whole, or past
 * {@link READINGS_CAP} a compact form. The first compact form leaves out
 * `sites` and `values`, the members that grow with the tree of sites, and
 * keeps every pipe's readings, every input's role, the thread and the
 * diagnostics. A method that reuses pipes has a tree of sites far larger than
 * its texts, its thread and each pipe's list of sites growing with it, so
 * past the cap again the second compact form also leaves out the thread and
 * each pipe's `sites`, keeping each pipe's readings, each input's role and the
 * diagnostics, a `readings-truncated` one among them when the package's walk
 * stopped at its own bound.
 */
export type AnsweredReadings =
  | MethodReadings
  | Omit<MethodReadings, "sites" | "values">
  | (Omit<MethodReadings, "sites" | "values" | "thread" | "pipes"> & {
      pipes: Record<string, PipeReadingsWithoutSites>;
    });

/** What {@link boundReadings} made of a method's readings. */
export type BoundedReadings =
  | { readonly outcome: "whole" | "compacted"; readonly readings: AnsweredReadings }
  | { readonly outcome: "omitted"; readonly bytes: number };

function serializedBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

/** The `readings-compacted` warning saying what a compact form left out, and why. */
function compactedDiagnostic(leftOut: string, kept: string, whole: number) {
  return {
    severity: "warning" as const,
    code: READINGS_COMPACTED_CODE,
    message: `The readings' ${leftOut} were left out: the whole readings come to ${whole} bytes, over the ${READINGS_CAP}-byte bound on an answer. ${kept} remain.`,
  };
}

/**
 * Hold a method's readings to {@link READINGS_CAP} serialized bytes: whole
 * when they fit; else the first compact form, else the second, each with a
 * `readings-compacted` warning among its diagnostics naming what was left
 * out; else nothing, the second form's size reported so the answer's text can
 * say why. The package's own diagnostics ride every form whole. The verdict
 * they ride is never touched.
 */
export function boundReadings(readings: MethodReadings): BoundedReadings {
  const whole = serializedBytes(readings);
  if (whole <= READINGS_CAP) {
    return { outcome: "whole", readings };
  }
  const { sites: _sites, values: _values, ...kept } = readings;
  const compact: AnsweredReadings = {
    ...kept,
    diagnostics: [
      ...readings.diagnostics,
      compactedDiagnostic(
        "sites and values",
        "Each pipe's readings, each input's role and the thread",
        whole,
      ),
    ],
  };
  if (serializedBytes(compact) <= READINGS_CAP) {
    return { outcome: "compacted", readings: compact };
  }
  const { thread: _thread, pipes, ...rest } = kept;
  const smaller: AnsweredReadings = {
    ...rest,
    pipes: Object.fromEntries(
      Object.entries(pipes).map(([ref, { sites: _pipeSites, ...pipe }]) => [ref, pipe]),
    ),
    diagnostics: [
      ...readings.diagnostics,
      compactedDiagnostic(
        "sites, values, thread and each pipe's list of sites",
        "Each pipe's readings and each input's role",
        whole,
      ),
    ],
  };
  const bytes = serializedBytes(smaller);
  return bytes <= READINGS_CAP
    ? { outcome: "compacted", readings: smaller }
    : { outcome: "omitted", bytes };
}
