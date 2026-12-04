import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { KeptFilesKeep, KeptFilesLength } from "@shared/keptFiles";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { OutsideReads } from "../integrations/outsideReads";
import { type AppPaths, appPathsFor } from "../paths";
import { openInMemoryDatabase } from "../storage/db";
import { WorkspaceService } from "../workspace/workspaceService";
import { APP_KEPT_PARTS, CLOSED_TASK_FILES_KEPT_MS, ClosedTaskFiles } from "./closedTaskFiles";
import { HANDOVER_IN_DIR_NAME } from "./handoverFiles";
import { KeptWorkingFiles } from "./keptWorkingFiles";
import { seedTask } from "./seedTask";
import { TaskService } from "./taskService";
import { provisionTaskTemp, TaskTempFiles, TEMP_DIR_NAME } from "./taskTemp";

/**
 * Keep a closed task's working files (INF-8658's approved plan;
 * docs/task-retention.md, "Keeping working files longer"): longer than a
 * week, the moments that delete a closed task's files today move them
 * apart instead, the timeline says until when, and they go when that time
 * ends. Every case runs over a scratch userData through the real task
 * writer, the real outside-data ledger and the real trash.
 */

const DAY = 24 * 60 * 60 * 1000;
const KEPT = [...APP_KEPT_PARTS].sort();

function setup(start: KeptFilesLength = "30-days") {
  const paths = appPathsFor(scratchDir("infinitary-kept-files-"));
  // 8 PM on April 11, 1970 in Los Angeles, where every case runs (the zone is pinned below): the UTC
  // day is already April 12, so a day read in UTC fails here on any runner, and each expected day is typed.
  let now = new Date(1970, 3, 11, 20).getTime();
  let length: KeptFilesLength = start;
  const tasks = new TaskService({ db: openInMemoryDatabase(), now: () => now, strict: true });
  const workspace = new WorkspaceService(paths, {
    pool: false,
    deleteTree: (dir) => rm(dir, { recursive: true, force: true }),
  });
  const reads = new OutsideReads(paths.integrationsDir);
  const kept = new KeptWorkingFiles({
    paths,
    tasks,
    length: () => length,
    outside: reads,
    deleteInBackground: (dir) => workspace.deleteInBackground(dir),
    now: () => now,
  });
  const leftovers = new ClosedTaskFiles({
    paths,
    tasks,
    deleteInBackground: (dir) => workspace.deleteInBackground(dir),
    now: () => now,
    keep: kept,
  });
  const temps = new TaskTempFiles({
    paths,
    tasks,
    deleteInBackground: (dir) => workspace.deleteInBackground(dir),
    now: () => now,
    keep: kept,
  });
  return {
    paths,
    tasks,
    workspace,
    reads,
    kept,
    leftovers,
    temps,
    now: () => now,
    pass: (ms: number) => {
      now += ms;
    },
    choose: (next: KeptFilesLength) => {
      length = next;
    },
    /** A task closed now, its folder holding the app's parts, evidence, scratch and derived files. */
    closed: (id: string) => {
      seedTask(tasks, { id, title: `Title of ${id}`, status: "cancelled" });
      plantFolder(paths, id);
      return tasks.get(id) as NonNullable<ReturnType<TaskService["get"]>>;
    },
  };
}

function plantFolder(paths: AppPaths, id: string): void {
  const folder = join(paths.crewmatesDir, id);
  for (const part of KEPT) {
    mkdirSync(join(folder, part), { recursive: true });
    writeFileSync(join(folder, part, "kept.txt"), part);
  }
  mkdirSync(join(folder, "evidence"), { recursive: true });
  writeFileSync(join(folder, "evidence", "after.png"), "x".repeat(3000));
  writeFileSync(join(folder, "build.log"), "z".repeat(1000));
  writeFileSync(join(folder, "completions.sqlite"), "c".repeat(500));
  writeFileSync(join(folder, "browser.json"), "{}");
}

const entries = (paths: AppPaths, id: string) => readdirSync(join(paths.crewmatesDir, id)).sort();
const keptDir = (paths: AppPaths, key: string) => join(paths.keptFilesDir, key);
const notesWith = (tasks: TaskService, id: string, field: string) =>
  tasks.timeline(id).filter((event) => event.data?.[field] !== undefined);

describe("a closed task's working files kept longer", () => {
  // Pinned so the typed days above hold on every runner, whatever its own zone.
  let zone: string | undefined;
  beforeEach(() => {
    zone = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
  });
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  it("move apart a week after the close instead of going, saying until when", async () => {
    const { paths, tasks, workspace, kept, leftovers, pass, closed } = setup("30-days");
    const task = closed("kept-a");
    const closedAt = task.closedAt as number;
    pass(CLOSED_TASK_FILES_KEPT_MS);
    await leftovers.sweep();
    await workspace.deletionsSettled();

    expect(entries(paths, "kept-a")).toEqual(KEPT);
    const dir = keptDir(paths, task.key);
    expect(readdirSync(dir).sort()).toEqual(
      [".kept.json", "ABOUT THESE FILES.txt", "build.log", "evidence"].sort(),
    );
    expect(readFileSync(join(dir, "evidence", "after.png"), "utf8")).toHaveLength(3000);
    const about = readFileSync(join(dir, "ABOUT THESE FILES.txt"), "utf8");
    expect(about).toContain(`${task.key}: Title of kept-a`);
    expect(about).toContain("They are not the task's record.");
    expect(about).toContain("The task closed on April 11, 1970.");
    expect(about).toContain("Infinitary keeps these files until May 11, 1970, then deletes them.");
    // Owner-only: the folder and each task's folder in it.
    expect(statSync(paths.keptFilesDir).mode & 0o777).toBe(0o700);
    expect(statSync(dir).mode & 0o777).toBe(0o700);

    const [keptNote, ...moreKept] = notesWith(tasks, "kept-a", "keptFiles");
    expect(moreKept).toEqual([]);
    expect(keptNote?.text).toBe(
      `leftover files kept apart until 1970-05-11: the evidence folder and 1 other thing its crewmate left, 4 KB`,
    );
    expect(keptNote?.data).toEqual({
      keptFiles: ["build.log", "evidence"],
      bytes: 4000,
      keptUntil: closedAt + 30 * DAY,
      news: false,
      // Saved as a fact, so the timeline words it in the reader's language.
      said: {
        m: "taskKeptLeftovers",
        a: {
          until: "1970-05-11",
          what: { m: "taskLeftoversEvidenceAnd", a: { count: 1, size: "4 KB" } },
        },
      },
    });
    // What the app derives goes as today, said in its own note.
    expect(
      notesWith(tasks, "kept-a", "removedFiles").map((event) => event.data?.removedFiles),
    ).toEqual([["browser.json", "completions.sqlite"]]);
    expect(kept.view()).toEqual({
      length: "30-days",
      bytes: 4000,
      tasks: 1,
      goes: { week: 1, "30-days": 0, "90-days": 0, year: 0, forever: 0 },
    });
  });

  it("move the temporary folder apart at the close, without what came from outside", async () => {
    const { paths, tasks, reads, temps, now } = setup("90-days");
    seedTask(tasks, { id: "temp-a", title: "temp-a", status: "idle" });
    const folder = join(paths.crewmatesDir, "temp-a");
    provisionTaskTemp(folder);
    const temp = join(folder, TEMP_DIR_NAME);
    writeFileSync(join(temp, "download.zip"), "d".repeat(2000));
    mkdirSync(join(temp, HANDOVER_IN_DIR_NAME), { recursive: true });
    writeFileSync(join(temp, HANDOVER_IN_DIR_NAME, "sheet.csv"), "from outside");
    writeFileSync(join(temp, HANDOVER_IN_DIR_NAME, "mine.txt"), "from the person");
    reads.saved("temp-a", "sheet.csv", "Google Sheets", now());
    mkdirSync(join(temp, "answers"), { recursive: true });
    writeFileSync(join(temp, "answers", "long.txt"), "a long tool answer");
    tasks.close("temp-a", { status: "dropped", reason: "cancelled", actor: "captain" });
    const key = (tasks.get("temp-a") as { key: string }).key;
    await temps.sweep();

    expect(existsSync(temp)).toBe(false);
    const moved = join(keptDir(paths, key), TEMP_DIR_NAME);
    expect(readdirSync(moved).sort()).toEqual(["download.zip", HANDOVER_IN_DIR_NAME]);
    expect(readdirSync(join(moved, HANDOVER_IN_DIR_NAME))).toEqual(["mine.txt"]);
    expect(reads.filesOf("temp-a")).toEqual([]);
    expect(notesWith(tasks, "temp-a", "tempKept").map((event) => event.text)).toEqual([
      `temporary files kept apart until 1970-07-10, 2 KB`,
    ]);
  });

  it("go once the chosen time after the close ends, and at once under a shorter choice", async () => {
    const { paths, tasks, workspace, kept, leftovers, pass, choose, closed } = setup("90-days");
    const early = closed("early");
    pass(20 * DAY);
    const late = closed("late");
    pass(CLOSED_TASK_FILES_KEPT_MS);
    await leftovers.sweep();
    expect(kept.view().tasks).toBe(2);

    pass(90 * DAY - 20 * DAY - CLOSED_TASK_FILES_KEPT_MS - 1);
    await kept.sweep();
    expect(existsSync(keptDir(paths, early.key))).toBe(true);
    pass(1);
    await kept.sweep();
    await workspace.deletionsSettled();
    expect(existsSync(keptDir(paths, early.key))).toBe(false);
    expect(existsSync(keptDir(paths, late.key))).toBe(true);
    expect(notesWith(tasks, "early", "keptRemoved").map((event) => event.text)).toEqual([
      "kept working files removed, 4 KB",
    ]);

    // Seventy days after the later close: 30 days ends it at once.
    expect(kept.view().goes["30-days"]).toBe(1);
    choose("30-days");
    await kept.sweep();
    await workspace.deletionsSettled();
    expect(existsSync(keptDir(paths, late.key))).toBe(false);
    expect(kept.view()).toMatchObject({ tasks: 0, bytes: 0 });
    expect(readdirSync(paths.worktreeTrashDir)).toEqual([]);
  });

  it("go as today under a week, and when the pass comes after the chosen time", async () => {
    const week = setup("week");
    week.closed("weekly");
    week.pass(CLOSED_TASK_FILES_KEPT_MS);
    await week.leftovers.sweep();
    expect(entries(week.paths, "weekly")).toEqual(KEPT);
    expect(existsSync(week.paths.keptFilesDir)).toBe(false);

    const late = setup("30-days");
    late.closed("off-for-a-month");
    late.pass(31 * DAY);
    await late.leftovers.sweep();
    expect(entries(late.paths, "off-for-a-month")).toEqual(KEPT);
    expect(existsSync(late.paths.keptFilesDir)).toBe(false);
    expect(notesWith(late.tasks, "off-for-a-month", "keptFiles")).toEqual([]);
  });

  it("all go on Remove, and the index is read back from each task's entry", async () => {
    const { paths, workspace, reads, tasks, leftovers, pass, closed } = setup("forever");
    closed("one");
    closed("two");
    pass(CLOSED_TASK_FILES_KEPT_MS);
    await leftovers.sweep();
    // A later start whose index a crash cut short.
    writeFileSync(join(paths.keptFilesDir, "index.json"), "{");
    const reopened = new KeptWorkingFiles({
      paths,
      tasks,
      length: () => "forever",
      outside: reads,
      deleteInBackground: (dir) => workspace.deleteInBackground(dir),
      now: () => 200 * DAY,
    });
    expect(reopened.view()).toMatchObject({ tasks: 2, bytes: 8000 });
    expect(reopened.view().goes.forever).toBe(0);
    await reopened.removeAll();
    await workspace.deletionsSettled();
    // Every task's kept folder went; the index stays, listing none.
    expect(readdirSync(paths.keptFilesDir)).toEqual(["index.json"]);
    expect(reopened.view()).toMatchObject({ tasks: 0, bytes: 0 });
    expect(readdirSync(paths.worktreeTrashDir)).toEqual([]);
  });

  // The captain's purge answer on INF-8658: Remove deletes kept files, including those an earlier
  // release kept on this computer, whose entries carry no keptAt.
  it("go on Remove when an earlier release kept them without saying when", async () => {
    const { paths, kept, workspace } = setup("forever");
    const entry = { taskId: "old", key: "OLD-1", closedAt: 1000, bytes: 3000 };
    mkdirSync(join(paths.keptFilesDir, "OLD-1", "evidence"), { recursive: true });
    writeFileSync(join(paths.keptFilesDir, "OLD-1", "evidence", "after.png"), "x".repeat(3000));
    writeFileSync(join(paths.keptFilesDir, "OLD-1", ".kept.json"), `${JSON.stringify(entry)}\n`);
    writeFileSync(
      join(paths.keptFilesDir, "index.json"),
      `${JSON.stringify({ entries: [entry] })}\n`,
    );
    expect(kept.view()).toMatchObject({ tasks: 1, bytes: 3000 });
    await kept.removeAll();
    await workspace.deletionsSettled();
    expect(readdirSync(paths.keptFilesDir)).toEqual(["index.json"]);
    expect(kept.view()).toMatchObject({ tasks: 0, bytes: 0 });
  });

  // The captain's choice on the review: a work computer's temporary folder still goes at the close
  // ("Delete it at the close as today, until part 2"); only its other working files wait.
  it("send a work computer clean-temp at the close and hold clean-files until the chosen time ends", async () => {
    const { paths, tasks, kept, now, pass, choose } = setup("30-days");
    seedTask(tasks, { id: "away", title: "away", status: "cancelled", deviceId: "mini" });
    const orders: string[] = [];
    const leftovers = new ClosedTaskFiles({
      paths,
      tasks,
      deleteInBackground: () => {},
      now,
      keep: kept,
      placed: {
        inReach: () => true,
        remove: async (record) => {
          orders.push(`files ${record.id}`);
          return { removedFiles: ["evidence"], bytes: 10 };
        },
      },
    });
    const temps = new TaskTempFiles({
      paths,
      tasks,
      deleteInBackground: () => {},
      now,
      keep: kept,
      removePlaced: async (record) => {
        orders.push(`temp ${record.id}`);
        return { status: "removed", bytes: 5 };
      },
    });
    const both = async () => {
      await leftovers.sweep();
      await temps.sweep();
    };
    await both();
    expect(orders).toEqual(["temp away"]);
    pass(CLOSED_TASK_FILES_KEPT_MS);
    await both();
    pass(30 * DAY - CLOSED_TASK_FILES_KEPT_MS - 1);
    await both();
    expect(orders).toEqual(["temp away"]);
    pass(1);
    await both();
    expect(orders).toEqual(["temp away", "files away"]);

    // Another, closed now: a shorter choice frees it at the next passes.
    seedTask(tasks, { id: "later", title: "later", status: "cancelled", deviceId: "mini" });
    pass(CLOSED_TASK_FILES_KEPT_MS);
    await both();
    expect(orders.slice(2)).toEqual(["temp later"]);
    choose("week");
    await both();
    expect(orders.slice(3)).toEqual(["files later"]);
  });

  // INF-8658's plan, part 2: a computer that lists kept-files-there is sent each order at the usual
  // moment with what to keep there; one without it is held as above until it gains the change.
  it("send a computer that keeps files there each order at its usual moment with the keep", async () => {
    const { paths, tasks, reads, kept, now, pass } = setup("30-days");
    const task = seedTask(tasks, {
      id: "away",
      title: "Footer colors",
      status: "cancelled",
      deviceId: "mini",
    });
    reads.saved("away", "sheet.csv", "Google Sheets", now());
    let lists = false;
    const orders: { order: string; keep?: KeptFilesKeep }[] = [];
    const leftovers = new ClosedTaskFiles({
      paths,
      tasks,
      deleteInBackground: () => {},
      now,
      keep: kept,
      placed: {
        inReach: () => true,
        keepsThere: () => lists,
        remove: async (_record, keep) => {
          orders.push({ order: "files", ...(keep ? { keep } : {}) });
          return { removedFiles: [], bytes: 0, keptFiles: ["evidence"], keptBytes: 2048 };
        },
      },
    });
    const temps = new TaskTempFiles({
      paths,
      tasks,
      deleteInBackground: () => {},
      now,
      keep: kept,
      keepsThere: () => lists,
      removePlaced: async (_record, keep) => {
        orders.push({ order: "temp", ...(keep ? { keep } : {}) });
        return keep ? { status: "kept", bytes: 1024 } : { status: "removed", bytes: 1024 };
      },
    });
    const both = async () => {
      await leftovers.sweep();
      await temps.sweep();
    };
    lists = true;
    await both();
    const closedAt = task.closedAt as number;
    const keep = {
      key: task.key,
      title: "Footer colors",
      closedAt,
      until: closedAt + 30 * DAY,
      at: closedAt,
      outside: ["sheet.csv"],
    };
    expect(orders).toEqual([{ order: "temp", keep }]);
    // The ledger forgets what the computer deleted before keeping the folder.
    expect(reads.filesOf("away")).toEqual([]);
    expect(notesWith(tasks, "away", "tempKept")).toHaveLength(1);

    pass(CLOSED_TASK_FILES_KEPT_MS);
    await both();
    // The ledger named nothing more, so this order names nothing from outside.
    const { outside: _named, ...plain } = keep;
    expect(orders.slice(1)).toEqual([
      { order: "files", keep: { ...plain, at: closedAt + CLOSED_TASK_FILES_KEPT_MS } },
    ]);
    const keptNote = notesWith(tasks, "away", "keptFiles");
    expect(keptNote.map((event) => event.text)).toEqual([
      "leftover files kept apart until 1970-05-11: the evidence folder, 2 KB",
    ]);
    expect(keptNote[0]?.data).toMatchObject({ deviceId: "mini", keptUntil: closedAt + 30 * DAY });

    // Before the update its temporary folder went at the close and its other files waited;
    // once updated, the next pass sends them with the keep.
    lists = false;
    seedTask(tasks, { id: "older", title: "older", status: "cancelled", deviceId: "mini" });
    await both();
    pass(CLOSED_TASK_FILES_KEPT_MS);
    await both();
    expect(orders.slice(2).map(({ order, keep }) => [order, keep?.key])).toEqual([
      ["temp", undefined],
    ]);
    pass(DAY);
    await both();
    expect(orders).toHaveLength(3);
    lists = true;
    await both();
    expect(orders.slice(3).map(({ order, keep }) => [order, keep?.key])).toEqual([
      ["files", tasks.get("older")?.key],
    ]);
  });
});
