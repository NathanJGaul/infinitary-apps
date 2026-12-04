import { existsSync } from "node:fs";
import type { TaskRecord } from "../storage/taskRecords";
import { gitFailure } from "../workspace/git";
import type { TaskWorkspace, WorkspaceService } from "../workspace/workspaceService";
import { type ComputerCopiesSide, refuseUnkeptWork } from "./copies";

/**
 * Finds a task's working copy at the home: its record's, while it runs
 * here; else the folder of that name no record explains, read from git
 * itself (`WorkspaceService.workspaceAt`). A task on another computer has
 * its copy there, so here it has one only as a leftover.
 */
export function recordedCopy(
  tasks: { get: (taskId: string) => TaskRecord | undefined },
  workspace: Pick<WorkspaceService, "workspaceAt">,
): (taskId: string) => Promise<TaskWorkspace | null> {
  return async (taskId) => {
    const record = tasks.get(taskId);
    if (record?.worktreeDir && !record.deviceId)
      return {
        taskId,
        cwd: record.worktreeDir,
        branch: record.branch,
        repoDir: record.repoDir,
      };
    return workspace.workspaceAt(taskId);
  };
}

/** What the home's side reads and changes of its own working copies. */
export type HomeCopiesWorkspace = Pick<
  WorkspaceService,
  "listWorktreeDirs" | "taskWorkStatus" | "keepUnlandedWork" | "removeTaskWorktree"
>;

/**
 * The home's own working copies through the computer port (`./copies.ts`):
 * read and changed in place, so its kept work is already where the home
 * keeps it and taking it is nothing to do. `workspaceOf` finds a task's
 * copy: its record's, or the folder no record explains.
 */
export function homeCopies(
  workspace: HomeCopiesWorkspace,
  workspaceOf: (taskId: string) => Promise<TaskWorkspace | null>,
): ComputerCopiesSide {
  const copy = async (taskId: string) => {
    const found = await workspaceOf(taskId);
    if (!found) throw new Error("The task has no working copy here.");
    return found;
  };
  return {
    list: async () => workspace.listWorktreeDirs(),
    status: async (taskId) => {
      const found = await workspaceOf(taskId);
      if (!found?.cwd || !existsSync(found.cwd)) return { present: false };
      return { present: true, ...(await workspace.taskWorkStatus(found, { strict: true })) };
    },
    keep: async (taskId, options) => {
      const found = await copy(taskId);
      try {
        return await workspace.keepUnlandedWork(found, options);
      } catch (caught) {
        throw new Error(gitFailure(caught));
      }
    },
    take: async () => {},
    retire: async (taskId, kept) => {
      const found = await copy(taskId);
      // A folder already gone holds no edits, and its branch is still read;
      // one on disk must read whole, or nothing proves it holds no work.
      refuseUnkeptWork(
        await workspace.taskWorkStatus(found, {
          strict: Boolean(found.cwd) && existsSync(found.cwd),
          kept,
        }),
      );
      await workspace.removeTaskWorktree(found);
    },
  };
}
