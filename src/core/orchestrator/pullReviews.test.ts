import type { KeptPullReview } from "@shared/pullReview";
import { describe, expect, it } from "vitest";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import type { ForgePull } from "../forge";
import { openInMemoryDatabase } from "../storage/db";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";
import { heldPullReview, observePullReview } from "./pullReviews";

// Intent: INF-8759's approved plan, piece 1 - every reading of a task's pull
// request records the review fact the host gives on its delivery, and unknown
// never reads as none; and the captain's answer to its question 2: the crew
// keeps waiting for their word on a changes request, and when the Pull
// request comments runbook is off the app tells them about that runbook.

const HEAD = "a".repeat(40);
const NEWER = "b".repeat(40);

function fixture() {
  const tasks = new TaskService({ db: openInMemoryDatabase(), strict: true });
  seedTask(tasks, { id: "invite", title: "Expire old invites", status: "idle" });
  seedDelivery(tasks, "invite", { prNumber: 12, headSha: HEAD });
  return tasks;
}

/** GitHub's reading of #12 held for its code owners' review. */
function pull(fields: Partial<ForgePull> = {}): ForgePull {
  return {
    number: 12,
    url: "https://github.com/octo/invites/pull/12",
    state: "open",
    merged: false,
    headSha: HEAD,
    base: "main",
    readiness: "blocked",
    review: {
      state: "required",
      waitsOn: [{ name: "octo/web-owners", team: true, codeOwner: true }],
    },
    ...fields,
  };
}

const kept = (tasks: TaskService) => tasks.get("invite")?.delivery?.pullReview;
const runbookLines = (tasks: TaskService) =>
  tasks
    .timeline("invite")
    .filter((event) => event.kind === "note" && event.text.includes("Pull request comments"))
    .map((event) => event.text);

describe("the review a task's pull request reading keeps", () => {
  it("keeps the host's review fact at the version it read", () => {
    const tasks = fixture();
    observePullReview(tasks, "invite", pull(), 5_000, false);
    expect(kept(tasks)).toEqual({
      state: "required",
      waitsOn: [{ name: "octo/web-owners", team: true, codeOwner: true }],
      number: 12,
      head: HEAD,
      at: 5_000,
    });
  });

  it("drops it once the host reads the pull request clean", () => {
    const tasks = fixture();
    observePullReview(tasks, "invite", pull(), 5_000, false);
    const { review: _gone, ...clean } = pull({ readiness: "clean" });
    observePullReview(tasks, "invite", clean, 6_000, false);
    expect(kept(tasks)).toBeUndefined();
  });

  it("keeps the last fact through a reading that carries none or cannot say, never reading it as none", () => {
    const tasks = fixture();
    observePullReview(tasks, "invite", pull(), 5_000, false);
    const { review: _none, ...silent } = pull({ readiness: "computing" });
    observePullReview(tasks, "invite", silent, 6_000, false);
    expect(kept(tasks)).toMatchObject({ state: "required", at: 5_000 });
    observePullReview(tasks, "invite", pull({ review: { state: "unknown" } }), 7_000, false);
    expect(kept(tasks)).toMatchObject({ state: "required", at: 5_000 });
    // A newer version starts from what the host says of it.
    observePullReview(
      tasks,
      "invite",
      pull({ headSha: NEWER, review: { state: "unknown" } }),
      8_000,
      false,
    );
    expect(kept(tasks)).toMatchObject({ state: "unknown", head: NEWER });
  });

  it("tells the captain once about the Pull request comments runbook while it is off", () => {
    const tasks = fixture();
    const changes = pull({ review: { state: "changes-requested", changesBy: [{ name: "bob" }] } });
    observePullReview(tasks, "invite", changes, 5_000, false);
    observePullReview(tasks, "invite", { ...changes }, 6_000, false);
    expect(runbookLines(tasks)).toEqual([
      "@bob asked for changes on the pull request. Your crew waits for your word. To let it answer review comments on its own, turn on Pull request comments in Settings, Runbooks.",
    ]);
  });

  it("says nothing of the runbook while it is on", () => {
    const tasks = fixture();
    const changes = pull({ review: { state: "changes-requested", changesBy: [{ name: "bob" }] } });
    observePullReview(tasks, "invite", changes, 5_000, true);
    expect(kept(tasks)).toMatchObject({ state: "changes-requested" });
    expect(runbookLines(tasks)).toEqual([]);
  });

  // INF-8780 review, f15: the fact is the task's own pull request's; a
  // reading of another one the task reviews keeps nothing and tells nothing.
  it("keeps nothing from another pull request the task reads", () => {
    const tasks = fixture();
    observePullReview(tasks, "invite", pull(), 5_000, false);
    const other = pull({
      number: 31,
      review: { state: "changes-requested", changesBy: [{ name: "carol" }] },
    });
    observePullReview(tasks, "invite", other, 6_000, false);
    expect(kept(tasks)).toMatchObject({ number: 12, state: "required", at: 5_000 });
    expect(runbookLines(tasks)).toEqual([]);
  });
});

describe("the review that holds the version on offer", () => {
  const review: KeptPullReview = {
    state: "required",
    waitsOn: [{ name: "alice" }],
    number: 12,
    head: HEAD,
    at: 1,
  };

  it("holds only for the same pull request at the same version, while it still waits", () => {
    expect(heldPullReview(review, 12, HEAD)).toBe(review);
    expect(heldPullReview(review, 12, NEWER)).toBeUndefined();
    expect(heldPullReview(review, 13, HEAD)).toBeUndefined();
    expect(heldPullReview({ ...review, state: "approved" }, 12, HEAD)).toBeUndefined();
    expect(heldPullReview({ ...review, state: "unknown" }, 12, HEAD)).toBeUndefined();
  });
});
