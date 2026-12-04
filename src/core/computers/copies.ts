import { holdsUnmergedWork, type UnmergedWork } from "../workspace/unmergedWork";
import type { KeptWork } from "../workspace/workspaceService";

/**
 * A computer's working copies, read and retired from the home through the
 * computer port (`./computers.ts`), and the one rule that removes one
 * (`retireCopy`), whether its task closed or no record explains it.
 * The home's own copies answer by direct calls (`./homeCopies.ts`); a
 * computer that runs work's answer by orders over the link
 * (`PlacedCopies.copiesOn`), and that computer checks the same reading
 * before it deletes anything (`WorkingCopies.retire`).
 */

/** What a task's working copy holds that never merged, or that it has none. */
export type CopyStatus =
  | { present: false }
  | (UnmergedWork & {
      present: true;
      /**
       * Where the project it was cloned from lives, as its clone saved it;
       * null for a computer's own local workspace, absent where nobody says.
       */
      origin?: string | null;
      /** The branch its checkout is on, absent when detached or unread. */
      branch?: string | null;
    });

export type ComputerCopiesSide = {
  /** The tasks it holds a working copy or a folder for. */
  list: () => Promise<string[]>;
  status: (taskId: string) => Promise<CopyStatus>;
  /**
   * Saves what the copy holds that never merged as one commit on the
   * task's kept ref there; null when nothing is unmerged, unless
   * `keepAlways` asks for the save anyway. Throws when it cannot save.
   */
  keep: (taskId: string, options?: { keepAlways?: boolean }) => Promise<KeptWork | null>;
  /**
   * Brings the kept commit into the home's repository `repoDir`, on the
   * task's kept ref. The home's own copy holds it there already.
   */
  take: (taskId: string, kept: KeptWork, repoDir: string) => Promise<void>;
  /**
   * Removes the copy, which holds no work beyond `kept` (the commit the
   * home holds, or null for none): refuses with `CopyHoldsUnkeptWork`, or
   * over the link with that computer's words, when it does.
   */
  retire: (taskId: string, kept: string | null) => Promise<void>;
};

/** A copy holding edits or commits that neither merged nor are kept at the home: it stays. */
export class CopyHoldsUnkeptWork extends Error {
  constructor() {
    // i18n-exempt: an error's message, which reaches Error through super
    super("This task's working copy holds unmerged work the home has not kept.");
  }
}

/**
 * The check every side makes before it deletes a copy: `unkept` is the
 * one reading (`unmergedWork`) taken against the commit the home holds.
 */
export function refuseUnkeptWork(unkept: UnmergedWork): void {
  if (holdsUnmergedWork(unkept)) throw new CopyHoldsUnkeptWork();
}

export type CopyRetirement =
  /** Gone, with what it held saved first when anything never merged. */
  | { outcome: "removed"; kept: KeptWork | null }
  /** It stays exactly as it was: its save failed, or it holds work the save did not. */
  | { outcome: "kept"; reason: string }
  /** It stays: its work has nowhere at the home to be kept (`retireCopy`'s `home`). */
  | { outcome: "nowhere"; kept: KeptWork };

/**
 * The one rule that removes a task's working copy on any computer
 * (docs/helper.md, "Its working copies"): what it holds that never merged
 * is saved as one commit there, that commit is brought to the home's
 * repository `home` names, and only then is the copy removed, by a side
 * that checks first it holds nothing beyond the kept commit. No step
 * guesses: a save that fails, or a copy holding work the save did not,
 * keeps the copy as it was; a kept commit with no repository at the home
 * keeps it too. A step that fails on the way, as over a link, throws, and
 * the copy stays until the next try.
 */
export async function retireCopy(
  side: ComputerCopiesSide,
  taskId: string,
  options: {
    keepAlways?: boolean;
    /** The home's repository for the kept work, read once a save is made; undefined has none. */
    home: (kept: KeptWork) => Promise<string | undefined>;
  },
): Promise<CopyRetirement> {
  let kept: KeptWork | null;
  try {
    kept = await side.keep(taskId, options.keepAlways ? { keepAlways: true } : {});
  } catch (caught) {
    return { outcome: "kept", reason: messageOf(caught) };
  }
  if (kept) {
    const repoDir = await options.home(kept);
    if (!repoDir) return { outcome: "nowhere", kept };
    await side.take(taskId, kept, repoDir);
  }
  try {
    await side.retire(taskId, kept?.sha ?? null);
  } catch (caught) {
    if (caught instanceof CopyHoldsUnkeptWork) return { outcome: "kept", reason: caught.message };
    throw caught;
  }
  return { outcome: "removed", kept };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
