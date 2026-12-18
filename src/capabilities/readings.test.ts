import { describe, expect, it } from "vitest";

import { READINGS_MAX_SITES, defaultReadings } from "mthds/readings";

import {
  READINGS_CAP,
  READINGS_COMPACTED_CODE,
  READINGS_SOURCE_CAP,
  boundReadings,
  methodReadingsSchema,
  readingsOfTree as outcomeOfTree,
  readingsOfValidated as outcomeOfValidated,
} from "./readings.js";
import type { ReadingsOutcome } from "./readings.js";

const encoder = new TextEncoder();

/** The readings an outcome carries, `undefined` when it carries none. */
function readingsOf(outcome: ReadingsOutcome | undefined) {
  return outcome?.outcome === "read" ? outcome.readings : undefined;
}

function readingsOfTree(...args: Parameters<typeof outcomeOfTree>) {
  return readingsOf(outcomeOfTree(...args));
}

function readingsOfValidated(...args: Parameters<typeof outcomeOfValidated>) {
  return readingsOf(outcomeOfValidated(...args));
}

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

  it("reads from the main pipe the root METHODS.toml names, resolved as a runner resolves it", () => {
    const manifest =
      '[package]\naddress = "github.com/acme/pair"\nmain_pipe = "second"\n\n[exports.pair]\npipes = ["second"]\n';
    const readings = readingsOfTree([
      file("METHODS.toml", manifest),
      file("pair.mthds", TWO_PIPES_BUNDLE),
    ]);

    expect(readings?.mainPipe).toBe("pair.second");
    expect(readings?.inputs.map((input) => input.name)).toEqual(["note"]);
  });

  it("reads from no main pipe when the manifest cannot be read, as a run would have none", () => {
    const readings = readingsOfTree([
      file("METHODS.toml", "[package\nmain_pipe ="),
      file("probe.mthds", ECHO_BUNDLE),
    ]);

    expect(readings?.mainPipe).toBeNull();
    expect(readings?.diagnostics).toContainEqual(
      expect.objectContaining({ code: "invalid-manifest" }),
    );
  });

  it("never carries a bundle's source text in a TOML parse diagnostic", () => {
    // The faulty line holds a marker: a parse error that quoted the line it
    // failed on would carry it, and with it whatever the line held.
    const marker = "SOURCE-LINE-MARKER-7f3a";
    const broken = `domain = "leak"\n\n[pipe.leak]\ndescription = "${marker}" = [unclosed\n`;
    const readings = readingsOfTree([file("broken.mthds", broken)]);

    const parseErrors = readings?.diagnostics.filter((d) => d.code === "toml-parse-error");
    expect(parseErrors).toHaveLength(1);
    expect(parseErrors?.[0]?.message).toMatch(/line \d+, column \d+/);
    expect(JSON.stringify(readings)).not.toContain(marker);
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

  it("reads from no main pipe when several bundles declare one and no manifest settles it", () => {
    // As the runner refuses it: no first-wins between the bundles' main_pipe.
    const other = ECHO_BUNDLE.replace('domain = "probe"', 'domain = "other"');
    const readings = readingsOfTree([file("a.mthds", ECHO_BUNDLE), file("b.mthds", other)]);

    expect(readings?.mainPipe).toBeNull();
    expect(readings?.diagnostics).toContainEqual(
      expect.objectContaining({ severity: "error", code: "ambiguous-main-pipe" }),
    );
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

// ── a valid verdict's echo ───────────────────────────────────────────

describe("readingsOfValidated", () => {
  it("reads the texts the verdict echoes, from the entry pipe it names", () => {
    const readings = readingsOfValidated([TWO_PIPES_BUNDLE], "pair.second");

    expect(readings).toEqual(
      defaultReadings({ bundles: [TWO_PIPES_BUNDLE], mainPipe: "pair.second" }),
    );
    expect(readings?.mainPipe).toBe("pair.second");
  });

  it("names each bundle by its tree path when the tree sent holds exactly the echoed texts", () => {
    const tree = [file("METHODS.toml", "[package]\n"), file("probe.mthds", ECHO_BUNDLE)];

    expect(readingsOfValidated([ECHO_BUNDLE], "probe.echo", tree)).toEqual(
      defaultReadings({
        bundles: [{ name: "probe.mthds", content: ECHO_BUNDLE }],
        mainPipe: "probe.echo",
      }),
    );
  });

  it("reads the echo, not the tree, when the two differ", () => {
    const tree = [file("pair.mthds", TWO_PIPES_BUNDLE)];

    expect(readingsOfValidated([ECHO_BUNDLE], "probe.echo", tree)?.mainPipe).toBe("probe.echo");
  });

  it("reads from no entry pipe when the verdict names none, with the package's warning", () => {
    // The bundle declares main_pipe = "echo", which a verdict naming no entry must not bring back.
    const readings = readingsOfValidated([ECHO_BUNDLE], null);

    expect(readings).toEqual(defaultReadings({ bundles: [ECHO_BUNDLE], mainPipe: null }));
    expect(readings?.mainPipe).toBeNull();
    expect(readings?.sites).toEqual({});
    expect(readings?.diagnostics).toContainEqual(
      expect.objectContaining({ severity: "warning", code: "missing-main-pipe" }),
    );
  });

  it("gives none for an echo that is absent, empty or not a list of texts", () => {
    expect(readingsOfValidated(undefined, "probe.echo")).toBeUndefined();
    expect(readingsOfValidated([], "probe.echo")).toBeUndefined();
    expect(readingsOfValidated([ECHO_BUNDLE, 7], "probe.echo")).toBeUndefined();
    expect(readingsOfValidated("probe", "probe.echo")).toBeUndefined();
  });

  it("reads nothing past the bound on source text, and says how large the texts were", () => {
    // Just over the bound, across two bundles: the package is never called.
    const padding = `# ${"x".repeat(READINGS_SOURCE_CAP / 2)}\n`;
    const texts = [ECHO_BUNDLE + padding, TWO_PIPES_BUNDLE + padding];
    const bytes = texts.reduce((total, text) => total + encoder.encode(text).length, 0);
    expect(bytes).toBeGreaterThan(READINGS_SOURCE_CAP);

    expect(outcomeOfValidated(texts, "probe.echo")).toEqual({
      outcome: "source-too-large",
      bytes,
    });
    expect(outcomeOfTree([file("a.mthds", texts[0]!), file("b.mthds", texts[1]!)])).toEqual({
      outcome: "source-too-large",
      bytes,
    });
    // At the bound exactly, they are read.
    const atCap =
      ECHO_BUNDLE +
      `#${"x".repeat(READINGS_SOURCE_CAP - encoder.encode(ECHO_BUNDLE).length - 2)}\n`;
    expect(encoder.encode(atCap).length).toBe(READINGS_SOURCE_CAP);
    expect(outcomeOfValidated([atCap], "probe.echo")?.outcome).toBe("read");
  });

  it("keeps readings whose source or severity carries a value a later package adds", () => {
    const readings = readingsOfValidated([ECHO_BUNDLE], "probe.echo")!;
    const later = {
      ...readings,
      inputs: readings.inputs.map((input) => ({
        ...input,
        role: { ...input.role, source: { from: "inferred", rule: "role.later" } },
      })),
      diagnostics: [{ severity: "info", code: "later", message: "a later severity" }],
    };

    expect(methodReadingsSchema.safeParse(later).success).toBe(true);
  });
});

// ── the bound ────────────────────────────────────────────────────────

/** A sequence of `steps` LLM steps, each reading the value the one before wrote. */
function chain(steps: number): string {
  let text = `domain = "chain"\nmain_pipe = "main"\n\n[concept]\nX = "x"\n\n[pipe.main]\ntype = "PipeSequence"\ndescription = "d"\ninputs = { x0 = "X" }\noutput = "X"\nsteps = [\n`;
  for (let index = 0; index < steps; index++) {
    text += `  { pipe = "s${index}", result = "x${index + 1}" },\n`;
  }
  text += "]\n\n";
  for (let index = 0; index < steps; index++) {
    text += `[pipe.s${index}]\ntype = "PipeLLM"\ndescription = "d"\ninputs = { x${index} = "X" }\noutput = "X"\nprompt = "@x${index}"\n\n`;
  }
  return text;
}

/**
 * A method whose every level runs the level below it twice: `depth` pipes of
 * text, and a tree of sites twice as large at each level, which an unbounded
 * walk would take exponential time and space to read.
 */
function fanOut(depth: number): string {
  let text = `domain = "fan"\nmain_pipe = "l0"\n\n[concept]\nX = "x"\n\n`;
  for (let level = 0; level < depth; level++) {
    text += `[pipe.l${level}]\ntype = "PipeSequence"\ndescription = "d"\ninputs = { x = "X" }\noutput = "X"\nsteps = [\n  { pipe = "l${level + 1}", result = "x" },\n  { pipe = "l${level + 1}", result = "x" },\n]\n\n`;
  }
  text += `[pipe.l${depth}]\ntype = "PipeLLM"\ndescription = "d"\ninputs = { x = "X" }\noutput = "X"\nprompt = "@x"\n`;
  return text;
}

function bytesOf(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

describe("boundReadings", () => {
  it("keeps readings within the cap whole", () => {
    const readings = readingsOfTree([file("probe.mthds", ECHO_BUNDLE)])!;

    expect(boundReadings(readings)).toEqual({ outcome: "whole", readings });
  });

  it("past the cap, leaves out sites and values and says so in a diagnostic", () => {
    const readings = readingsOfTree([file("chain.mthds", chain(40))])!;
    expect(bytesOf(readings)).toBeGreaterThan(READINGS_CAP);

    const bounded = boundReadings(readings);

    expect(bounded.outcome).toBe("compacted");
    if (bounded.outcome === "omitted") return;
    expect(bounded.readings).not.toHaveProperty("sites");
    expect(bounded.readings).not.toHaveProperty("values");
    expect(bounded.readings).toMatchObject({
      standardVersion: readings.standardVersion,
      mainPipe: "chain.main",
      inputs: readings.inputs,
      pipes: readings.pipes,
      thread: readings.thread,
    });
    expect(bounded.readings.diagnostics.at(-1)).toMatchObject({
      severity: "warning",
      code: READINGS_COMPACTED_CODE,
    });
    expect(bytesOf(bounded.readings)).toBeLessThanOrEqual(READINGS_CAP);
    // The output schema reads the compact form too.
    expect(methodReadingsSchema.safeParse(bounded.readings).success).toBe(true);
  });

  it("past the cap again, leaves out the thread and each pipe's sites too, keeping readings-truncated", () => {
    // 2^40 sites unbounded; the package stops at its cap, quickly.
    const started = performance.now();
    const readings = readingsOfTree([file("fan.mthds", fanOut(40))])!;
    expect(performance.now() - started).toBeLessThan(2000);
    expect(Object.keys(readings.sites)).toHaveLength(READINGS_MAX_SITES);
    const { sites: _sites, values: _values, ...firstForm } = readings;
    expect(bytesOf(firstForm)).toBeGreaterThan(READINGS_CAP);

    const bounded = boundReadings(readings);

    expect(bounded.outcome).toBe("compacted");
    if (bounded.outcome === "omitted") return;
    expect(bounded.readings).not.toHaveProperty("sites");
    expect(bounded.readings).not.toHaveProperty("values");
    expect(bounded.readings).not.toHaveProperty("thread");
    expect(bounded.readings.pipes["fan.l0"]).not.toHaveProperty("sites");
    expect(bounded.readings.pipes["fan.l0"]).toMatchObject({ pipe: "fan.l0" });
    expect(bounded.readings.inputs).toEqual(readings.inputs);
    expect(bounded.readings.diagnostics.map((d) => d.code)).toEqual([
      "readings-truncated",
      READINGS_COMPACTED_CODE,
    ]);
    expect(bytesOf(bounded.readings)).toBeLessThanOrEqual(READINGS_CAP);
    expect(methodReadingsSchema.safeParse(bounded.readings).success).toBe(true);
  });

  it("gives none when even the smaller compact form is past the cap, with its size", () => {
    const bounded = boundReadings(readingsOfTree([file("chain.mthds", chain(400))])!);

    expect(bounded.outcome).toBe("omitted");
    if (bounded.outcome !== "omitted") return;
    expect(bounded.bytes).toBeGreaterThan(READINGS_CAP);
  });
});
