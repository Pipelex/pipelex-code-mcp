import { promises as fs } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type {
  MethodDetail,
  MethodVersion,
  PublicMethodDetail,
  SavedMethodFile,
} from "@pipelex/sdk";
import { defaultReadings } from "mthds/readings";

import {
  READINGS_SOURCE_MAX_BYTES,
  methodReadingsSchema,
  readingsOfStoredMethod,
  readingsOfTree,
} from "./readings.js";
import type { StoredMethodReader } from "./readings.js";

const encoder = new TextEncoder();

/** A one-step method: an LLM step writing the method's text from a topic. */
const ECHO_BUNDLE = `domain = "probe"
main_pipe = "echo"

[pipe.echo]
type = "PipeLLM"
description = "Echo a topic"
inputs = { topic = "Text" }
output = "Text"
prompt = "Say: $topic"
`;

/** Two pipes, neither declared the bundle's main pipe, so only a manifest names one. */
const TWO_PIPES_BUNDLE = `domain = "pair"

[pipe.first]
type = "PipeLLM"
description = "First"
inputs = { topic = "Text" }
output = "Text"
prompt = "One: $topic"

[pipe.second]
type = "PipeLLM"
description = "Second"
inputs = { note = "Text" }
output = "Text"
prompt = "Two: $note"
`;

function file(treePath: string, text: string) {
  return { treePath, bytes: encoder.encode(text) };
}

describe("readingsOfTree", () => {
  it("relays the mthds package's readings of the tree's .mthds texts, unchanged", () => {
    const readings = readingsOfTree([file("probe.mthds", ECHO_BUNDLE)]);

    expect(readings).toEqual(
      defaultReadings({ bundles: [{ name: "probe.mthds", content: ECHO_BUNDLE }] }),
    );
    expect(readings?.mainPipe).toBe("probe.echo");
    expect(readings?.sites["probe.echo"]).toMatchObject({
      pipe: "probe.echo",
      pipeType: "PipeLLM",
      stage: { value: "drafting", source: { from: "derived", rule: "stage.writes-main-output" } },
      task: { value: "writing", source: { from: "derived", rule: "task.text-output" } },
      focus: { value: "standard", source: { from: "derived", rule: "focus.standard" } },
      stakes: { value: null, source: { from: "derived", rule: "stakes.unstated" } },
    });
    expect(readings?.inputs).toEqual([
      {
        name: "topic",
        value: "input:topic",
        concept: "native.Text",
        role: { value: "subject", source: { from: "derived", rule: "role.first-input" } },
      },
    ]);
    // The tool's output schema reads it as it is.
    expect(methodReadingsSchema.safeParse(readings).success).toBe(true);
  });

  it("marks a reading a hint states as stated, naming the pipe", () => {
    const hinted = ECHO_BUNDLE.replace(
      'prompt = "Say: $topic"',
      'prompt = "Say: $topic"\nhints = { stakes = "high" }',
    );
    const readings = readingsOfTree([file("probe.mthds", hinted)]);

    expect(readings?.sites["probe.echo"]?.stakes).toEqual({
      value: "high",
      source: { from: "stated", pipe: "probe.echo" },
    });
  });

  it("reads from the main pipe the root METHODS.toml names", () => {
    const manifest = '[package]\naddress = "github.com/acme/pair"\nmain_pipe = "pair.second"\n';
    const readings = readingsOfTree([
      file("METHODS.toml", manifest),
      file("pair.mthds", TWO_PIPES_BUNDLE),
    ]);

    expect(readings?.mainPipe).toBe("pair.second");
    expect(readings?.inputs.map((input) => input.name)).toEqual(["note"]);
  });

  it("reads from the bundles' own main pipe when the manifest cannot be read", () => {
    const readings = readingsOfTree([
      file("METHODS.toml", "[package\nmain_pipe ="),
      file("probe.mthds", ECHO_BUNDLE),
    ]);

    expect(readings?.mainPipe).toBe("probe.echo");
  });

  it("reads the .mthds files only, in the order given, which is tree path order", () => {
    const readings = readingsOfTree([
      file("a/first.mthds", ECHO_BUNDLE),
      file("notes.md", "not a bundle"),
      file("b/second.mthds", ECHO_BUNDLE),
    ]);

    // The second declaration of one pipe is a duplicate, the first kept.
    expect(readings?.diagnostics.map((d) => d.code)).toContain("duplicate-pipe");
  });

  it("gives readings with their diagnostics for a bundle it cannot fully read", () => {
    const readings = readingsOfTree([
      file("broken.mthds", "domain = [unclosed"),
      file("probe.mthds", ECHO_BUNDLE),
    ]);

    expect(readings?.mainPipe).toBe("probe.echo");
    expect(readings?.diagnostics).toContainEqual(
      expect.objectContaining({ code: "toml-parse-error" }),
    );
  });

  it("gives none for a tree holding no .mthds file", () => {
    expect(readingsOfTree([file("METHODS.toml", "[package]\n")])).toBeUndefined();
  });
});

// ── a saved method ───────────────────────────────────────────────────

/** A listing entry for one file, its link unused by the fake writer. */
function listed(treePath: string, text: string): SavedMethodFile {
  return {
    path: treePath,
    sha256: "0".repeat(64),
    size: encoder.encode(text).length,
    url: `https://storage.invalid/${treePath}`,
    expires_at: "2026-12-18T00:15:00Z",
  };
}

/**
 * A fake catalog over a draft and published versions, each a tree of texts,
 * whose writer writes the listed files' texts where the SDK would, and records
 * what it was asked to download.
 */
function fakeCatalog(options: {
  draft?: Record<string, string>;
  versions?: Record<number, Record<string, string>>;
  public?: boolean;
  delayMs?: number;
}): StoredMethodReader & { downloaded: string[][] } {
  const texts = new Map<string, string>();
  const listing = (tree: Record<string, string>): SavedMethodFile[] =>
    Object.entries(tree).map(([treePath, text]) => {
      texts.set(`https://storage.invalid/${treePath}`, text);
      return listed(treePath, text);
    });
  const versions = options.versions ?? {};
  const numbers = Object.keys(versions).map(Number);
  const latest = numbers.length === 0 ? null : Math.max(...numbers);
  const downloaded: string[][] = [];
  return {
    downloaded,
    async getMethod(methodId: string) {
      if (options.public === true) {
        return {
          method_id: methodId,
          org_id: "org_other",
          name: "Theirs",
          description: null,
          categories: [],
          files: listing(latest === null ? {} : versions[latest]!),
        } as unknown as PublicMethodDetail;
      }
      return {
        method_id: methodId,
        updated_at: "2026-12-17T10:00:00Z",
        latest_version: latest,
        files: listing(options.draft ?? {}),
      } as unknown as MethodDetail;
    },
    async getMethodVersion(methodId: string, version: number) {
      const tree = versions[version];
      if (tree === undefined) throw new Error(`no version ${version}`);
      return { method_id: methodId, version, files: listing(tree) } as unknown as MethodVersion;
    },
    async writeMethodTree(files, { destination }) {
      if (options.delayMs !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      }
      downloaded.push(files.map((entry) => entry.path));
      for (const entry of files) {
        const target = path.join(destination, ...entry.path.split("/"));
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, texts.get(entry.url) ?? "");
      }
    },
  };
}

const DRAFT = { "probe.mthds": ECHO_BUNDLE, "notes/readme.md": "# Notes" };
const VERSION_2 = {
  "METHODS.toml": '[package]\nmain_pipe = "pair.first"\n',
  "pair.mthds": TWO_PIPES_BUNDLE,
};

describe("readingsOfStoredMethod", () => {
  it("reads the draft for @draft, downloading only its .mthds files and manifest", async () => {
    const catalog = fakeCatalog({ draft: DRAFT, versions: { 2: VERSION_2 } });

    const readings = await readingsOfStoredMethod(catalog, "mt_1", "draft");

    expect(readings?.mainPipe).toBe("probe.echo");
    expect(catalog.downloaded).toEqual([["probe.mthds"]]);
  });

  it("reads the version a suffix names", async () => {
    const catalog = fakeCatalog({ draft: DRAFT, versions: { 2: VERSION_2 } });

    const readings = await readingsOfStoredMethod(catalog, "mt_1", 2);

    expect(readings?.mainPipe).toBe("pair.first");
    expect(catalog.downloaded).toEqual([["METHODS.toml", "pair.mthds"]]);
  });

  it("reads the latest published version for a bare id the platform resolved to it", async () => {
    const catalog = fakeCatalog({ draft: DRAFT, versions: { 1: DRAFT, 2: VERSION_2 } });

    expect((await readingsOfStoredMethod(catalog, "mt_1", "latest"))?.mainPipe).toBe("pair.first");
  });

  it("reads another organization's public method as its latest published version, never a draft", async () => {
    const catalog = fakeCatalog({ public: true, versions: { 2: VERSION_2 } });

    expect((await readingsOfStoredMethod(catalog, "mt_1", "latest"))?.mainPipe).toBe("pair.first");
    expect(await readingsOfStoredMethod(catalog, "mt_1", "draft")).toBeUndefined();
  });

  it("gives none when the content validated is not known, reading nothing", async () => {
    const catalog = fakeCatalog({ draft: DRAFT });

    expect(await readingsOfStoredMethod(catalog, "mt_1", undefined)).toBeUndefined();
    expect(catalog.downloaded).toEqual([]);
  });

  it("gives none for a latest version a never-published method does not have", async () => {
    expect(
      await readingsOfStoredMethod(fakeCatalog({ draft: DRAFT }), "mt_1", "latest"),
    ).toBeUndefined();
  });

  it("gives none when a catalog read fails", async () => {
    expect(await readingsOfStoredMethod(fakeCatalog({ draft: DRAFT }), "mt_1", 7)).toBeUndefined();
  });

  it("gives none past the size bound, downloading nothing", async () => {
    const big = `${ECHO_BUNDLE}\n# ${"x".repeat(READINGS_SOURCE_MAX_BYTES)}\n`;
    const catalog = fakeCatalog({ draft: { "probe.mthds": big } });

    expect(await readingsOfStoredMethod(catalog, "mt_1", "draft")).toBeUndefined();
    expect(catalog.downloaded).toEqual([]);
  });

  it("gives none when the texts arrive after the deadline", async () => {
    const catalog = fakeCatalog({ draft: DRAFT, delayMs: 200 });

    expect(await readingsOfStoredMethod(catalog, "mt_1", "draft", 20)).toBeUndefined();
  });

  it("gives none through a client that cannot read the catalog", async () => {
    expect(await readingsOfStoredMethod({}, "mt_1", "draft")).toBeUndefined();
  });
});
