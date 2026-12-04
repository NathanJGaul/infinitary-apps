import { describe, expect, it } from "vitest";
import { runBoundedCommand } from "./boundedCommand";

/**
 * The bounded runner a saved command goes through (docs/quota.md, "An
 * allowance reader"; docs/custom-api.md, "Token commands"). Its contract
 * says it never rejects; the review of the allowance reader found a command
 * that cannot start, run with a caller's signal, rejecting instead. Real
 * parts: Node's spawn, which refuses a command holding a NUL before any
 * process starts.
 */
describe("a saved command that cannot start", () => {
  it("ends as failed, never a rejection, with or without a caller's signal", async () => {
    const limits = { timeLimitMs: 5_000, outputLimit: 1_024 };
    await expect(runBoundedCommand("hub\0usage", limits)).resolves.toEqual({ kind: "failed" });
    await expect(
      runBoundedCommand("hub\0usage", { ...limits, signal: new AbortController().signal }),
    ).resolves.toEqual({ kind: "failed" });
  });
});
