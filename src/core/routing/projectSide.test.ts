import { describe, expect, it, vi } from "vitest";
import { freshDatabase } from "../../../tests/helpers/database";
import type { ProjectRun } from "../storage/taskRecordTypes";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";
import { projectSides, type RunAccount } from "./projectSide";

/**
 * A task starting on a computer that runs work reads its project's plan side
 * twice, once to route and once to bind, each after a task write. An
 * alpha's freeze record showed that read listing every task of a long
 * record and holding the main thread 0.5 to 1.4 s each time; it reads only
 * the starting task's project's runs.
 */

function record() {
  const db = freshDatabase();
  let clock = 1_000;
  const tasks = new TaskService({ db, strict: true, now: () => clock });
  const site = tasks.projects.ensureForRepo({ id: "repo-site", name: "site" }).id;
  const docs = tasks.projects.ensureForRepo({ id: "repo-docs", name: "docs" }).id;
  const at = (time: number) => {
    clock = time;
  };
  // The site's older task ran on the personal plan, its newer one on the
  // work seat; the docs project's newest task ran on the personal plan.
  at(2_000);
  seedTask(tasks, {
    id: "site-older",
    title: "Older site work",
    repoId: "repo-site",
    accountId: "acct_max",
    status: "running",
  });
  at(3_000);
  seedTask(tasks, {
    id: "site-newer",
    title: "Newer site work",
    repoId: "repo-site",
    accountId: "acct_seat",
    status: "running",
  });
  at(4_000);
  seedTask(tasks, {
    id: "docs-work",
    title: "Docs work",
    repoId: "repo-docs",
    accountId: "acct_max",
    status: "running",
  });
  seedTask(tasks, {
    id: "site-filed",
    title: "Filed site work",
    repoId: "repo-site",
    status: "queued",
  });
  at(5_000);
  seedTask(tasks, {
    id: "site-new",
    title: "New site work",
    repoId: "repo-site",
    status: "queued",
  });
  return { db, tasks, site, docs };
}

const SIDES: Record<string, "work" | "personal"> = { acct_seat: "work", acct_max: "personal" };
const CLAUDE = "anthropic-claude";

/** A run's account where it ran: this Mac's by its id, a computer's by its key there. */
function accountOf(run: ProjectRun): RunAccount | undefined {
  if (run.deviceId)
    return { account: `acct_there@${run.deviceId}`, providerId: CLAUDE, side: "personal" };
  return run.accountId
    ? { account: run.accountId, providerId: CLAUDE, side: SIDES[run.accountId] }
    : undefined;
}

describe("a project's plan side", () => {
  it("is read from its own project's runs alone, newest first, without listing every task", () => {
    const { db, tasks } = record();
    try {
      const list = vi.spyOn(tasks, "list");
      const side = projectSides(tasks, accountOf);
      // The task write before each read, as a start makes, drops what was kept.
      tasks.refreshPresentation(["site-new"]);
      expect(side("site-new", CLAUDE)).toEqual({
        account: "acct_seat",
        providerId: CLAUDE,
        side: "work",
      });
      tasks.refreshPresentation(["site-new"]);
      expect(side("site-newer", CLAUDE)?.account).toBe("acct_max");
      expect(side("docs-work", CLAUDE)).toBeUndefined();
      expect(side("site-new", "openai-codex")).toBeUndefined();
      expect(list).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  // INF-8661 part 3: one reader for every computer, so a run on a computer
  // that runs work names the side as a run on this Mac does.
  it("reads a run on a computer that runs work as that computer's account, by its key there", () => {
    const { db, tasks } = record();
    try {
      tasks.placement.setDevice("site-filed", "mac-mini");
      const side = projectSides(tasks, accountOf);
      expect(side("site-new", CLAUDE)).toEqual({
        account: "acct_there@mac-mini",
        providerId: CLAUDE,
        side: "personal",
      });
    } finally {
      db.close();
    }
  });

  it("reads a project's tasks that ran on an account or a computer, oldest first, with the fields a side needs", () => {
    const { db, tasks, site } = record();
    try {
      tasks.placement.setDevice("site-filed", "mac-mini");
      expect(tasks.ranInProject(site)).toEqual([
        {
          id: "site-older",
          projectId: site,
          accountId: "acct_max",
          deviceId: null,
          createdAt: 2_000,
          startedAt: 2_000,
        },
        {
          id: "site-newer",
          projectId: site,
          accountId: "acct_seat",
          deviceId: null,
          createdAt: 3_000,
          startedAt: 3_000,
        },
        {
          id: "site-filed",
          projectId: site,
          accountId: null,
          deviceId: "mac-mini",
          createdAt: 4_000,
          startedAt: null,
        },
      ]);
    } finally {
      db.close();
    }
  });
});
