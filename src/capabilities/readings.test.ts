import { describe, expect, it } from "vitest";

import { defaultReadings } from "mthds/readings";

import {
  READINGS_CAP,
  READINGS_COMPACTED_CODE,
  boundReadings,
  methodReadingsSchema,
  readingsOfTree,
  readingsOfValidated,
} from "./readings.js";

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

  it("reads the bundles' own main pipe when the verdict names no entry pipe", () => {
    expect(readingsOfValidated([ECHO_BUNDLE], undefined)?.mainPipe).toBe("probe.echo");
  });

  it("gives none for an echo that is absent, empty or not a list of texts", () => {
    expect(readingsOfValidated(undefined, "probe.echo")).toBeUndefined();
    expect(readingsOfValidated([], "probe.echo")).toBeUndefined();
    expect(readingsOfValidated([ECHO_BUNDLE, 7], "probe.echo")).toBeUndefined();
    expect(readingsOfValidated("probe", "probe.echo")).toBeUndefined();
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

  it("gives none when even the compact form is past the cap, with its size", () => {
    const bounded = boundReadings(readingsOfTree([file("chain.mthds", chain(120))])!);

    expect(bounded.outcome).toBe("omitted");
    if (bounded.outcome !== "omitted") return;
    expect(bounded.bytes).toBeGreaterThan(READINGS_CAP);
  });
});
