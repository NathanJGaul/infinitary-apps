import { existsSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { HERE } from "@shared/deviceNames";
import { git } from "./git";

/**
 * The one reading of what a task's working copy holds that never merged
 * (docs/helper.md, "Its working copies"), on every computer: the home's
 * close, a discard's warning, a computer that runs work's status and
 * retire orders, its removal, and the leftover rule all read it here.
 */

/** A task's working copy as git sees it: its folder, the repository it belongs to and its branch. */
export type CopyAt = { cwd: string; repoDir: string; branch: string };

/** What removing a working copy would lose. */
export type UnmergedWork = {
  /** Edits in the folder, tracked or untracked (ignored files are not work), that the kept commit does not hold. */
  dirty: boolean;
  /** Commits of its checkout and of its task branch on neither the main line nor in the kept commit. */
  unlandedCommits: number;
};

/** Whether removing the copy would lose anything. */
export function holdsUnmergedWork(work: UnmergedWork): boolean {
  return work.dirty || work.unlandedCommits > 0;
}

/**
 * Reads what removing the working copy would lose, against `mainLine` (the
 * refs that count as merged: the repository's checked-out HEAD and its
 * tracked integration refs) and `kept`, the commit its work was saved in.
 *
 * A missing folder holds no edits and its branch alone holds commits; a
 * missing branch holds none. `strict` refuses instead: the folder must be
 * there and readable, since a verified release cannot infer that missing
 * means safe. A folder on disk that is not the root of its own checkout
 * throws in strict mode; otherwise only its branch is counted.
 */
export async function unmergedWork(
  copy: CopyAt,
  mainLine: readonly string[],
  options: { strict?: boolean; kept?: string | null } = {},
): Promise<UnmergedWork> {
  const { strict = false, kept = null } = options;
  let dirty = false;
  try {
    // No folder is no working copy here: `git -C ""` would read the
    // process's own folder instead.
    if (!copy.cwd) throw new Error(`The task has no working copy on ${HERE.this}.`);
    dirty = (await git(copy.cwd, ["status", "--porcelain"])) !== "";
  } catch (caught) {
    if (strict) throw caught;
  }
  let unlandedCommits = 0;
  try {
    const tips = await workTips(copy).catch(async (caught: unknown) => {
      if (strict) throw caught;
      const branchTip = await commitAt(copy.repoDir, copy.branch);
      return branchTip ? [branchTip] : [];
    });
    if (tips.length > 0) {
      unlandedCommits = await countCommits(copy.repoDir, tips, [
        ...(kept ? [kept] : []),
        ...mainLine,
      ]);
      // Edits the kept commit already holds are kept: its tree is the
      // folder's whole state when it was saved.
      if (dirty && kept && tips[0])
        dirty =
          (await worktreeTree(copy.cwd, tips[0])) !==
          (await git(copy.repoDir, ["rev-parse", `${kept}^{tree}`]));
    }
  } catch (caught) {
    if (strict) throw caught;
  }
  return { dirty, unlandedCommits };
}

/**
 * The commits a working copy's work stands on: its checkout's while the
 * folder is on disk, first, and its branch's head when that differs.
 * Throws when a folder on disk cannot be read as a checkout of its own.
 */
export async function workTips(copy: CopyAt): Promise<string[]> {
  const { cwd, repoDir, branch } = copy;
  const branchTip = await commitAt(repoDir, branch);
  let tip = branchTip;
  if (cwd && existsSync(cwd)) {
    await assertCheckoutRoot(cwd);
    tip = await git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]);
  }
  return [...new Set([tip, branchTip].filter((sha): sha is string => Boolean(sha)))];
}

/**
 * The tree of the folder's whole state laid over `tip`, written through a
 * temporary index so the crewmate's own index is untouched.
 */
export async function worktreeTree(cwd: string, tip: string): Promise<string> {
  const index = resolve(cwd, await git(cwd, ["rev-parse", "--git-path", "infinitary-kept-index"]));
  const env = { GIT_INDEX_FILE: index };
  try {
    await git(cwd, ["read-tree", tip], { env });
    await git(cwd, ["add", "-A"], { env });
    return await git(cwd, ["write-tree"], { env });
  } finally {
    await rm(index, { force: true });
  }
}

/** Commits reachable from `from` and from none of `not`. */
export async function countCommits(
  repoDir: string,
  from: readonly string[],
  not: readonly string[],
): Promise<number> {
  const count = await git(repoDir, ["rev-list", "--count", ...from, "--not", ...not]);
  return Number.parseInt(count, 10) || 0;
}

/**
 * Refuses a directory that is not the root of its own checkout: `git -C`
 * walks up to any enclosing repository, and reading THAT repository's
 * status would say nothing about this tree.
 */
export async function assertCheckoutRoot(cwd: string): Promise<void> {
  const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (realpathSync(top) !== realpathSync(cwd)) {
    throw new Error(`${cwd} is not a checkout of its own`);
  }
}

async function commitAt(repoDir: string, ref: string): Promise<string | null> {
  if (!ref) return null;
  try {
    return (await git(repoDir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])) || null;
  } catch {
    return null;
  }
}
