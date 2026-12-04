import { describe, expect, it } from "vitest";
import { openInMemoryDatabase } from "./db";
import { JobStore } from "./jobStore";

describe("JobStore", () => {
  it("gives the next process the rows the last one left: a job its quit stopped, one still running, and an exit not yet told", () => {
    const db = openInMemoryDatabase();
    const before = new JobStore(db);
    before.keep({ id: "j1", ownerId: "t1", command: "pnpm test", startedAt: 1 });
    before.keep({ id: "j2", ownerId: "t2", command: "sleep 600", startedAt: 2 });
    before.keep({ id: "j3", ownerId: "t1", command: "pnpm build", startedAt: 3 });
    before.keep({
      id: "j4",
      ownerId: "firstmate",
      command: "pnpm lint",
      startedAt: 4,
      exit: { exitCode: 1, durationMs: 900, tail: "2 problems" },
    });
    before.forget("j2", "t2");
    before.markStopped("j3", "t1", 60);

    // The next process reads what the quit left.
    expect(new JobStore(db).rows()).toEqual([
      { id: "j1", ownerId: "t1", command: "pnpm test", startedAt: 1 },
      { id: "j3", ownerId: "t1", command: "pnpm build", startedAt: 3, stoppedAt: 60 },
      {
        id: "j4",
        ownerId: "firstmate",
        command: "pnpm lint",
        startedAt: 4,
        exit: { exitCode: 1, durationMs: 900, tail: "2 problems" },
      },
    ]);
  });

  it("reads a row an older version marked stopped, with no stop time, as stopped at its start", () => {
    const db = openInMemoryDatabase();
    db.prepare(
      "INSERT INTO jobs (id, owner_id, command, started_at, stopped_by_quit) VALUES (?, ?, ?, ?, 1)",
    ).run("j1", "t1", "pnpm dev", 7);
    expect(new JobStore(db).rows()).toEqual([
      { id: "j1", ownerId: "t1", command: "pnpm dev", startedAt: 7, stoppedAt: 7 },
    ]);
  });
});
