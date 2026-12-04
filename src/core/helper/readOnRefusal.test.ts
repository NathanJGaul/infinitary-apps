import { describe, expect, it } from "vitest";
import { readOnRefusal } from "./readOnRefusal";

// INF-8661's disagreement 18, settled by INF-8738: the Claude client on a
// computer that runs work pushes plan-window readings the home acts on at
// once for its own accounts; there, a refusal moves the allowance now too.
describe("a computer that runs work, hearing its Claude client's plan windows", () => {
  it("reads its allowance again each time a window starts or stops refusing, and not for a model that needs usage credits", () => {
    const reads: string[] = [];
    const heard = readOnRefusal((reason) => reads.push(reason));

    heard("acct-1", { status: "allowed", windowId: "five_hour", utilization: 0.4 });
    heard("acct-1", { status: "rejected", windowId: "five_hour", resetsAt: 1_800_000 });
    heard("acct-1", { status: "rejected", windowId: "five_hour", resetsAt: 1_800_000 });
    heard("acct-2", {
      status: "rejected",
      windowId: "five_hour",
      errorCode: "credits_required",
    });
    heard("acct-1", { status: "allowed", windowId: "five_hour", utilization: 0.1 });
    heard("acct-1", { status: "rejected" });

    // acct-1 refused once, then served again; nothing else moved a window.
    expect(reads).toEqual(["pushed", "pushed"]);
  });
});
