import type { AxiError } from "axi-sdk-js";
import { describe, expect, it } from "vitest";
import { type CaptainConnection, captainAxi } from "./captainCommands";
import { parseAxiArguments } from "./cli";

/**
 * INF-7814: `card act --answer` on a checkbox question, driven through the
 * command against a stand-in app that keeps what each press sent. An empty
 * value leaves the question's boxes unticked, as the window sends it, and a
 * value the question does not offer is refused before anything is sent.
 */

const BODY = [
  "<fieldset data-inf-options-only><legend>Which checks?</legend>",
  '<label><input type="checkbox" name="checks" value="unit"> Unit</label>',
  '<label><input type="checkbox" name="checks" value="e2e"> Journeys</label>',
  "</fieldset>",
  "<fieldset><legend>Which parts?</legend>",
  '<label><input type="checkbox" name="parts" value="docs"> Docs</label>',
  '<label><input type="checkbox" name="parts" value="code"> Code</label>',
  '<label><input type="checkbox" name="parts" value="else" data-inf-write-in> Something else</label>',
  "</fieldset>",
].join("");

function press(argv: string[]) {
  const pressed: unknown[][] = [];
  const values: Record<string, unknown> = {
    "inf:cards:list": [
      {
        id: "card-checks",
        title: "Which checks run?",
        body: BODY,
        actions: [{ id: "go", label: "Go", default: true }],
      },
    ],
    "inf:tasks:board": { tasks: [], projects: [] },
    "inf:cards:act": {},
  };
  const connection = {
    call: async (_command, _op, input) => {
      const { channel, args } = input as { channel: string; args: unknown[] };
      if (channel === "inf:cards:act") pressed.push(args);
      return { kind: "answer", answer: { data: { value: values[channel] } } };
    },
  } as CaptainConnection;
  const card = captainAxi("0.0.0", async () => connection).commands.card;
  if (!card) throw new Error("the command has no card noun");
  return card
    .run(parseAxiArguments(["act", "card-checks", "go", ...argv], card.flags), connection)
    .then(
      () => ({
        answers: (pressed[0]?.[3] as { answers?: unknown } | null)?.answers,
        refused: undefined,
      }),
      (error: AxiError) => ({ answers: pressed.length > 0 ? "sent" : undefined, refused: error }),
    );
}

describe("a checkbox question answered from the command", () => {
  it("leaves every box unticked with an empty value, and ticks each box named once", async () => {
    expect((await press(["--answer", "checks="])).answers).toEqual([
      { name: "checks", values: [], changed: true },
    ]);
    expect(
      (
        await press([
          "--answer",
          "checks=unit",
          "--answer",
          "checks=e2e",
          "--answer",
          "checks=unit",
        ])
      ).answers,
    ).toEqual([{ name: "checks", values: ["unit", "e2e"], changed: true }]);
  });

  it("refuses a box the question does not offer, or an empty value beside a tick, and sends nothing", async () => {
    for (const argv of [
      ["--answer", "checks=all"],
      ["--answer", "checks=", "--answer", "checks=unit"],
    ]) {
      const { answers, refused } = await press(argv);
      expect(answers).toBeUndefined();
      expect(refused?.code).toBe("VALIDATION_ERROR");
      expect(refused?.message).toContain("checks");
    }
  });

  it("still takes words of your own under a question with a Something else row", async () => {
    expect((await press(["--answer", "parts=the release note"])).answers).toEqual([
      { name: "parts", values: ["the release note"], changed: true },
    ]);
  });
});
