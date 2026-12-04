import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileSizeWords } from "@shared/attachments";
import { type SaidPart, said, saidLine, saidPart } from "@shared/i18n/said";
import {
  KEPT_FILES_LENGTHS,
  KEPT_FILES_MS,
  type KeptFilesKeep,
  type KeptFilesLength,
  type KeptFilesView,
  keepsLonger,
} from "@shared/keptFiles";
import type { AppPaths } from "../paths";
import { lstat, mkdir, rename, rm } from "../plainFs";
import {
  type KeptEntry,
  keepParts,
  keepTempFolder,
  keptFolderName,
  keptRoot,
  keptTaskFolder,
  readKeptIndex,
  writeKeptEntry,
  writeKeptIndex,
} from "./keptFilesFolder";
import { trashParts } from "./taskLeftovers";
import type { TaskService } from "./taskService";
import { TEMP_DIR_NAME } from "./taskTemp";

/**
 * Kept working files (INF-8658's approved plan; docs/task-retention.md,
 * "Keeping working files longer"): while the person keeps a closed task's
 * working files longer than a week, the passes that would delete them -
 * the temporary folder at the close, evidence and the crewmate's other
 * leftovers a week on - move them here instead, one rename per part, into
 * `kept-files/<task key>/` beside a note saying they are not the task's
 * record. They go once the chosen time after the close ends, as leftovers
 * go today; `forever` never ends.
 *
 * Never moved here: the app's own parts of the task folder (the passes never
 * hand them over), what the app derives (`NEVER_KEPT_PARTS`), and anything
 * Google's clock owns - the hand-over files the outside-data ledger names
 * and the long tool answers in `temp/answers/` - which go at the moment the
 * files would have gone today, so no pass has to reach this folder.
 *
 * One writer: this class. It keeps an index, `index.json`, with each kept
 * task's close and bytes, so the row's size and the expiry pass read one
 * file, never walk the folder; each task's `.kept.json` holds the same
 * entry, so an unreadable index is rebuilt from them.
 */

type TasksReader = Pick<TaskService, "get" | "note">;

export type KeptWorkingFilesOptions = {
  paths: Pick<AppPaths, "keptFilesDir" | "worktreeTrashDir" | "crewmatesDir">;
  tasks: TasksReader;
  /** The person's chosen length, read at each decision so a change applies at once. */
  length: () => KeptFilesLength;
  /** The files from outside the ledger names in a task's hand-over folder, and their removal from it. */
  outside: {
    filesOf: (taskId: string) => readonly { file: string }[];
    removed: (taskId: string, files: readonly string[]) => void;
  };
  /**
   * When the person last pressed Remove or purged, on the home's clock, so
   * a computer that runs work deletes what it kept before (`keptBy`);
   * absent before the first.
   */
  removals?: { last: () => number | undefined; record: (at: number) => void };
  deleteInBackground: (dir: string) => void;
  now: () => number;
};

/** The day kept files go, as the timeline says it ("2027-03-03"), the same in every language. */
function dayOf(until: number): string {
  // This computer's calendar day, as the note in the folder and the person read it; toISOString would give UTC's.
  const at = new Date(until);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
}

/** "the evidence folder and 2 other things its crewmate left, 1.4 GB", as a fact. */
export function leftoversSaid(names: readonly string[], bytes: number): SaidPart {
  const size = fileSizeWords(bytes);
  const count = names.filter((name) => name !== "evidence").length;
  if (!names.includes("evidence")) return saidPart("taskLeftoversOthers", { count, size });
  return count > 0
    ? saidPart("taskLeftoversEvidenceAnd", { count, size })
    : saidPart("taskLeftoversEvidence", { size });
}

/** The timeline's note for leftovers moved apart, kept until `until` (Infinity: until removed). */
export function keptLeftoversNote(until: number, names: readonly string[], bytes: number) {
  const what = leftoversSaid(names, bytes);
  return saidLine(
    Number.isFinite(until)
      ? said("taskKeptLeftovers", { until: dayOf(until), what })
      : said("taskKeptLeftoversForever", { what }),
  );
}

/** The timeline's note for a temporary folder moved apart at the close. */
export function keptTempNote(until: number, bytes: number) {
  const size = fileSizeWords(bytes);
  return saidLine(
    Number.isFinite(until)
      ? said("taskKeptTemp", { until: dayOf(until), size })
      : said("taskKeptTempForever", { size }),
  );
}

export class KeptWorkingFiles {
  private entries = new Map<string, KeptEntry>();
  private running: Promise<void> | undefined;
  private again = false;

  constructor(private readonly options: KeptWorkingFilesOptions) {
    this.entries = this.read();
  }

  /**
   * When a closed task's files, due to go now, are kept until instead:
   * its close plus the chosen length, or null when that is not later than
   * now, or the person keeps them no longer than a week, so they go as today.
   */
  keptUntil(closedAt: number): number | null {
    const length = this.options.length();
    if (!keepsLonger(length)) return null;
    const until = closedAt + KEPT_FILES_MS[length];
    return until > this.options.now() ? until : null;
  }

  /**
   * Whether the home holds back a cleanup order to the computer that runs
   * a task closed at `closedAt`: before its close plus the chosen length,
   * so its files wait in place there until that time ends.
   */
  holdsElsewhere(closedAt: number): boolean {
    const length = this.options.length();
    return keepsLonger(length) && closedAt + KEPT_FILES_MS[length] > this.options.now();
  }

  /**
   * What a computer that runs work is sent with a cleanup order for a task
   * closed at `closedAt`, so it keeps the files there instead
   * (`kept-files-there.md`): null when they go as before. It also names
   * the files from outside the task's temporary folder holds, which go
   * there before that folder is kept, whichever order carries it.
   */
  keepThere(taskId: string, closedAt: number): KeptFilesKeep | null {
    const until = this.keptUntil(closedAt);
    if (until === null) return null;
    const record = this.options.tasks.get(taskId);
    const keptBy = this.options.removals?.last();
    const outside = this.outsideOf(taskId);
    return {
      key: record?.key || taskId,
      title: record?.title ?? "",
      closedAt,
      until: Number.isFinite(until) ? until : null,
      at: this.options.now(),
      ...(keptBy !== undefined ? { keptBy } : {}),
      ...(outside.length > 0 ? { outside } : {}),
    };
  }

  /**
   * A computer that runs work answered that it kept these parts of a task's
   * folder under `keep`: when the temporary folder is among them, the files
   * from outside it named went first, so the ledger forgets them.
   */
  keptThere(taskId: string, keep: KeptFilesKeep, kept: readonly string[]): void {
    if (keep.outside && keep.outside.length > 0 && kept.includes(TEMP_DIR_NAME))
      this.options.outside.removed(taskId, keep.outside);
  }

  /**
   * Moves these leftovers of a task's folder apart: what the app derives
   * goes to the trash as today, a temporary folder first loses what
   * Google's clock owns, and everything else is renamed into the task's
   * kept folder. A part that cannot be renamed stays in place and the call
   * throws, so the pass tries again; nothing kept is ever deleted here.
   */
  async keepApart(
    taskId: string,
    closedAt: number,
    folder: string,
    names: readonly string[],
  ): Promise<{ keptFiles: string[]; removedFiles: string[]; bytes: number; removedBytes: number }> {
    const outside = names.includes(TEMP_DIR_NAME) ? this.outsideOf(taskId) : [];
    const kept = await keepParts({
      folder,
      names,
      outside,
      into: () => this.folderFor(taskId, closedAt),
      kept: (bytes) => this.add(taskId, closedAt, bytes),
      trash: this.trash(taskId),
    });
    if (outside.length > 0) this.options.outside.removed(taskId, outside);
    return kept;
  }

  /**
   * A provisioned temporary folder at its task's close: what Google's clock
   * owns goes, then the folder is renamed into the task's kept folder as
   * `temp`. Answers whether it moved.
   */
  async keepTemp(taskId: string, closedAt: number, temp: string): Promise<boolean> {
    const outside = this.outsideOf(taskId);
    const kept = await keepTempFolder({
      temp,
      outside,
      into: () => this.folderFor(taskId, closedAt),
      trash: this.trash(taskId),
    });
    // Gone from the hand-over folder whether or not the rest moved.
    if (outside.length > 0) this.options.outside.removed(taskId, outside);
    if (kept.moved) this.add(taskId, closedAt, kept.bytes);
    return kept.moved;
  }

  /**
   * One pass: every kept task whose chosen time after its close has ended
   * goes to the trash and is deleted in the background, with a quiet note on
   * its timeline. Never throws; a folder that cannot move is tried again.
   */
  sweep(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          await Promise.resolve();
          this.again = false;
          await this.expire().catch((caught) => {
            console.warn("[tasks] the pass over kept working files failed:", caught);
          });
        } while (this.again);
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  async settled(): Promise<void> {
    await this.running;
  }

  view(): KeptFilesView {
    const now = this.options.now();
    const entries = [...this.entries.values()];
    const goes = Object.fromEntries(
      KEPT_FILES_LENGTHS.map((length) => [
        length,
        entries.filter((entry) => entry.closedAt + KEPT_FILES_MS[length] <= now).length,
      ]),
    ) as KeptFilesView["goes"];
    return {
      length: this.options.length(),
      bytes: Math.round(entries.reduce((sum, entry) => sum + entry.bytes, 0)),
      tasks: entries.length,
      goes,
    };
  }

  /** The Kept working files folder, made owner-only when it is not there yet. */
  folder(): string {
    return keptRoot(this.options.paths.keptFilesDir);
  }

  /**
   * Deletes every kept file for good, on the person's Remove or a purge:
   * the whole folder moves to the trash in one rename and is deleted below
   * the UI.
   */
  async removeAll(): Promise<void> {
    await this.running;
    // Computers that run work delete what they kept before now at their next pass.
    this.options.removals?.record(this.options.now());
    const dir = this.options.paths.keptFilesDir;
    const stat = await lstat(dir).catch(() => undefined);
    this.entries = new Map();
    if (!stat) return;
    await mkdir(this.options.paths.worktreeTrashDir, { recursive: true });
    const aside = join(
      this.options.paths.worktreeTrashDir,
      `kept-files-${randomUUID().slice(0, 8)}`,
    );
    const moved = await rename(dir, aside).then(
      () => true,
      () => false,
    );
    if (moved) this.options.deleteInBackground(aside);
    else await rm(dir, { recursive: true, force: true });
  }

  private async expire(): Promise<void> {
    const length = this.options.length();
    const now = this.options.now();
    const ended = [...this.entries.values()].filter(
      (entry) => entry.closedAt + KEPT_FILES_MS[length] <= now,
    );
    if (ended.length === 0) return;
    try {
      for (const entry of ended) await this.expireOne(entry);
    } finally {
      // One write for the whole pass, so a shorter choice over many tasks never rewrites the index per task.
      this.write();
    }
  }

  private async expireOne(entry: KeptEntry): Promise<void> {
    const dir = join(this.options.paths.keptFilesDir, keptFolderName(entry.key));
    const bytes = await trashParts(
      this.options.paths.keptFilesDir,
      (await lstat(dir).catch(() => undefined)) ? [keptFolderName(entry.key)] : [],
      this.options.paths.worktreeTrashDir,
      entry.taskId,
      this.options.deleteInBackground,
    );
    this.entries.delete(entry.key);
    if (this.options.tasks.get(entry.taskId)) {
      const gone = bytes || entry.bytes;
      const line = saidLine(said("taskKeptRemoved", { size: fileSizeWords(gone) }));
      this.options.tasks.note(entry.taskId, line.text, {
        news: false,
        data: { said: line.said, keptRemoved: entry.closedAt, bytes: gone },
      });
    }
  }

  private outsideOf(taskId: string): string[] {
    return this.options.outside.filesOf(taskId).map((entry) => entry.file);
  }

  private trash(taskId: string) {
    return {
      dir: this.options.paths.worktreeTrashDir,
      taskId,
      deleteInBackground: this.options.deleteInBackground,
    };
  }

  /** The task's kept folder, owner-only, with its note written. */
  private async folderFor(taskId: string, closedAt: number): Promise<string> {
    const record = this.options.tasks.get(taskId);
    return keptTaskFolder(this.options.paths.keptFilesDir, {
      key: record?.key ?? taskId,
      title: record?.title ?? "",
      closedAt,
      until: closedAt + KEPT_FILES_MS[this.options.length()],
    });
  }

  private add(taskId: string, closedAt: number, bytes: number): void {
    const key = this.options.tasks.get(taskId)?.key ?? taskId;
    const earlier = this.entries.get(key);
    // A task closed again keeps its earlier files with its newest close.
    const entry: KeptEntry = {
      taskId,
      key,
      closedAt: Math.max(earlier?.closedAt ?? closedAt, closedAt),
      bytes: (earlier?.bytes ?? 0) + bytes,
    };
    this.entries.set(key, entry);
    writeKeptEntry(this.options.paths.keptFilesDir, entry);
    this.write();
  }

  private read(): Map<string, KeptEntry> {
    return readKeptIndex(this.options.paths.keptFilesDir);
  }

  private write(): void {
    writeKeptIndex(this.options.paths.keptFilesDir, this.entries.values());
  }
}
