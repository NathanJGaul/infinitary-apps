import { join } from "node:path";
import {
  KEPT_FILES_ORDER,
  type KeptFilesKeep,
  type KeptFilesThere as KeptTaskThere,
  keptFilesOrders,
} from "@shared/keptFiles";
import { lstat } from "../plainFs";
import {
  type KeptEntry,
  keepParts,
  keepTempFolder,
  keptFolderName,
  keptTaskFolder,
  readKeptIndex,
  writeKeptEntry,
  writeKeptIndex,
} from "../tasks/keptFilesFolder";
import { trashParts } from "../tasks/taskLeftovers";

/** What this computer derives in a task's folder besides the home's own: its background jobs' rows. */
const DERIVED_HERE: ReadonlySet<string> = new Set(["jobs.json"]);

/**
 * Kept working files on a computer that runs work (docs/helper.md, "Kept
 * working files"; docs/task-retention.md, "Keeping working files longer"):
 * while its home keeps a closed task's working files longer than a week,
 * the cleanup orders that would delete them here carry a `keep`, and the
 * files move instead into this computer's own `kept-files/<task key>/`,
 * outside the task's folder, beside the same note the home writes. They
 * leave only on the home's `inf:computer:kept-files` order, which carries
 * the home's own clock, never on this computer's.
 *
 * The folder may have two writers in one process - the helper's own orders
 * and the conversations' - so each change reads the index from disk and
 * writes it back in the same turn of the event loop, and nothing is held in
 * memory between calls.
 */
export class KeptFilesThere {
  readonly dir: string;

  constructor(
    dataDir: string,
    private readonly trashDir: string,
    private readonly deleteInBackground: (dir: string) => void,
  ) {
    this.dir = join(dataDir, "kept-files");
  }

  /** Moves a closed task's leftovers apart instead of deleting them (`inf:session:clean-files`). */
  async keepLeftovers(
    task: string,
    folder: string,
    names: readonly string[],
    keep: KeptFilesKeep,
  ): Promise<{ removedFiles: string[]; bytes: number; keptFiles: string[]; keptBytes: number }> {
    await this.dropRemoved(keep);
    const kept = await keepParts({
      folder,
      names,
      outside: keep.outside ?? [],
      into: () => this.folderFor(keep),
      kept: (bytes) => this.add(task, keep, bytes),
      trash: this.trash(task),
      derived: DERIVED_HERE,
    });
    return {
      removedFiles: kept.removedFiles,
      bytes: kept.removedBytes,
      keptFiles: kept.keptFiles,
      keptBytes: kept.bytes,
    };
  }

  /** Moves a closed task's provisioned temporary folder apart (`inf:session:clean-temp`). */
  async keepTemp(task: string, temp: string, keep: KeptFilesKeep): Promise<boolean> {
    await this.dropRemoved(keep);
    const kept = await keepTempFolder({
      temp,
      outside: keep.outside ?? [],
      into: () => this.folderFor(keep),
      trash: this.trash(task),
    });
    if (kept.moved) this.add(task, keep, kept.bytes);
    return kept.moved;
  }

  /**
   * The home's pass (`inf:computer:kept-files`): each task's kept files
   * whose close is at or before `closedBy`, or that were kept at or before
   * `keptBy`, go to the trash and are deleted; answers what stays and what went.
   */
  async pass(args: unknown) {
    const [{ closedBy, keptBy }] = keptFilesOrders[KEPT_FILES_ORDER].request.parse(args);
    const ended = [...readKeptIndex(this.dir).values()].filter((entry) =>
      endedBy(entry, closedBy, keptBy),
    );
    const removed: KeptTaskThere[] = [];
    for (const entry of ended) {
      const bytes = await this.removeOne(entry);
      removed.push({ ...answerOf(entry), bytes: bytes || entry.bytes });
    }
    const tasks = [...readKeptIndex(this.dir).values()].map(answerOf);
    return { tasks, removed };
  }

  /** A Remove the home heard since these files' first move here: what was kept before it goes first. */
  private async dropRemoved(keep: KeptFilesKeep): Promise<void> {
    if (keep.keptBy === undefined) return;
    const earlier = readKeptIndex(this.dir).get(keep.key);
    if (earlier && endedBy(earlier, null, keep.keptBy)) await this.removeOne(earlier);
  }

  private async removeOne(entry: KeptEntry): Promise<number> {
    const name = keptFolderName(entry.key);
    const bytes = await trashParts(
      this.dir,
      (await lstat(join(this.dir, name)).catch(() => undefined)) ? [name] : [],
      this.trashDir,
      entry.taskId,
      this.deleteInBackground,
    );
    const entries = readKeptIndex(this.dir);
    entries.delete(entry.key);
    writeKeptIndex(this.dir, entries.values());
    return bytes;
  }

  private folderFor(keep: KeptFilesKeep): Promise<string> {
    return keptTaskFolder(this.dir, {
      key: keep.key,
      title: keep.title,
      closedAt: keep.closedAt,
      until: keep.until ?? Number.POSITIVE_INFINITY,
    });
  }

  private add(task: string, keep: KeptFilesKeep, bytes: number): void {
    const entries = readKeptIndex(this.dir);
    const earlier = entries.get(keep.key);
    // A task closed again keeps its earlier files with its newest close.
    const entry: KeptEntry = {
      taskId: task,
      key: keep.key,
      closedAt: Math.max(earlier?.closedAt ?? keep.closedAt, keep.closedAt),
      bytes: (earlier?.bytes ?? 0) + bytes,
      keptAt: earlier?.keptAt ?? keep.at,
    };
    entries.set(keep.key, entry);
    writeKeptEntry(this.dir, entry);
    writeKeptIndex(this.dir, entries.values());
  }

  private trash(task: string) {
    return { dir: this.trashDir, taskId: task, deleteInBackground: this.deleteInBackground };
  }
}

function endedBy(entry: KeptEntry, closedBy: number | null, keptBy: number | undefined): boolean {
  if (closedBy !== null && entry.closedAt <= closedBy) return true;
  return keptBy !== undefined && entry.keptAt !== undefined && entry.keptAt <= keptBy;
}

function answerOf(entry: KeptEntry): KeptTaskThere {
  return {
    task: entry.taskId,
    key: entry.key,
    closedAt: entry.closedAt,
    bytes: Math.round(entry.bytes),
  };
}
