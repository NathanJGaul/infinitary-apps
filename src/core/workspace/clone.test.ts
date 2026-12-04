import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { cloneProject } from "./clone";
import { APP_GIT_IDENTITY, git } from "./git";

/**
 * The one clone both computers make of a project (docs/helper.md, "One
 * rule on every computer"): what each kind of clone holds, and the one
 * answer an empty remote gets. Real git against a bare
 * repository on disk; nothing reaches the network.
 */

vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

const TIMEOUT_MS = 60_000;

/** A project where it lives: `main` and `docs` branches and a `v1` tag. */
async function origin() {
  const root = scratchDir("infinitary-clone-");
  const bare = join(root, "origin.git");
  await git(root, ["init", "--quiet", "--bare", "--initial-branch=main", bare]);
  const seed = join(root, "seed");
  await git(root, ["clone", "--quiet", bare, seed]);
  writeFileSync(join(seed, "README.md"), "# website\n");
  await git(seed, ["add", "-A"]);
  await git(seed, [...APP_GIT_IDENTITY, "commit", "-q", "-m", "chore: start the website"]);
  await git(seed, ["tag", "v1"]);
  await git(seed, ["push", "--quiet", "origin", "HEAD:main", "HEAD:docs", "v1"]);
  return { root, bare, main: await git(seed, ["rev-parse", "HEAD"]) };
}

describe("the one clone of a project", () => {
  it("gives the home every branch and tag, with the default branch checked out tracking origin", async () => {
    const { root, bare, main } = await origin();
    const dir = join(root, "home");
    expect(await cloneProject(bare, dir, { bare: false, timeoutMs: TIMEOUT_MS })).toEqual({
      empty: false,
    });
    expect(await git(dir, ["symbolic-ref", "--short", "HEAD"])).toBe("main");
    expect(await git(dir, ["rev-parse", "HEAD"])).toBe(main);
    expect(await git(dir, ["rev-parse", "--abbrev-ref", "main@{upstream}"])).toBe("origin/main");
    expect(await git(dir, ["rev-parse", "origin/docs"])).toBe(main);
    expect(await git(dir, ["rev-parse", "v1^{commit}"])).toBe(main);
    expect(await git(dir, ["symbolic-ref", "refs/remotes/origin/HEAD"])).toBe(
      "refs/remotes/origin/main",
    );
    expect(await git(dir, ["status", "--short"])).toBe("");
  });

  it("gives a computer that runs work a bare repository holding the default branch alone", async () => {
    const { root, bare, main } = await origin();
    const dir = join(root, "there.git");
    expect(await cloneProject(bare, dir, { bare: true, timeoutMs: TIMEOUT_MS })).toEqual({
      empty: false,
    });
    expect(await git(dir, ["rev-parse", "--is-bare-repository"])).toBe("true");
    expect(await git(dir, ["symbolic-ref", "HEAD"])).toBe("refs/heads/main");
    expect(await git(dir, ["for-each-ref", "--format=%(refname) %(objectname)"])).toBe(
      [
        `refs/heads/main ${main}`,
        `refs/remotes/origin/HEAD ${main}`,
        `refs/remotes/origin/main ${main}`,
      ].join("\n"),
    );
  });

  it.each([false, true])(
    "answers an empty remote as empty, bare %s, with nothing fetched",
    async (bareClone) => {
      const root = scratchDir("infinitary-clone-empty-");
      const empty = join(root, "empty.git");
      await git(root, ["init", "--quiet", "--bare", "--initial-branch=main", empty]);
      const dir = join(root, "copy");
      expect(await cloneProject(empty, dir, { bare: bareClone, timeoutMs: TIMEOUT_MS })).toEqual({
        empty: true,
      });
      expect(await git(dir, ["for-each-ref"])).toBe("");
      expect(await git(dir, ["remote", "get-url", "origin"])).toBe(empty);
    },
  );

  it("names the home's unborn branch as the empty remote does, tracking origin", async () => {
    const root = scratchDir("infinitary-clone-empty-");
    const empty = join(root, "empty.git");
    await git(root, ["init", "--quiet", "--bare", "--initial-branch=trunk", empty]);
    const dir = join(root, "home");
    await cloneProject(empty, dir, { bare: false, timeoutMs: TIMEOUT_MS });
    expect(await git(dir, ["symbolic-ref", "--short", "HEAD"])).toBe("trunk");
    expect(await git(dir, ["config", "branch.trunk.remote"])).toBe("origin");
    expect(await git(dir, ["config", "branch.trunk.merge"])).toBe("refs/heads/trunk");
  });

  it("refuses a remote with branches but no default branch, and leaves no folder behind", async () => {
    const { root, bare } = await origin();
    await git(bare, ["symbolic-ref", "HEAD", "refs/heads/gone"]);
    const dir = join(root, "copy");
    await expect(cloneProject(bare, dir, { bare: false, timeoutMs: TIMEOUT_MS })).rejects.toThrow(
      "The project's origin declares no default branch.",
    );
    expect(existsSync(dir)).toBe(false);
  });
});
