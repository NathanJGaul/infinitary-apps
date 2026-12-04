import { fileSizeWords } from "@shared/attachments";
import { said, saidLine } from "@shared/i18n/said";
import {
  KEPT_FILES_MS,
  KEPT_FILES_ORDER,
  type KeptFilesLength,
  type KeptFilesThere,
  keptFilesOrders,
} from "@shared/keptFiles";
import { contractChange, listsChange } from "../connection/contractChanges";
import type { WorkDevices } from "../placed/workDevices";
import type { TaskService } from "./taskService";

/** Computers that keep a closed task's working files there (`kept-files-there.md`). */
export const KEPT_FILES_THERE = contractChange("kept-files-there");

/**
 * Kept working files on the computers that run work (docs/task-retention.md,
 * "Keeping working files longer"): the home's own clock decides when they
 * end there, as it does here. At each pass it sends every computer in reach
 * that lists `kept-files-there` the order to delete what the chosen time no
 * longer keeps and what was kept before the person's last Remove, and keeps
 * each computer's answer so the row counts its files by computer.
 *
 * A computer out of reach keeps its files until its next contact's pass,
 * and its last answer stays counted meanwhile, across a restart too: each
 * answer is saved, so a shorter choice made before that computer answers
 * again still counts what it would delete there.
 */
export class KeptFilesElsewhere {
  /** Each computer's last answer: the tasks whose files it keeps. */
  private readonly held: Map<string, readonly KeptFilesThere[]>;
  private running: Promise<void> | undefined;
  private again = false;

  constructor(
    private readonly options: {
      work: Pick<WorkDevices, "ask" | "inReach" | "version">;
      /** The computers on the home's list that run work; null while that list is unreadable. */
      computers: () => readonly string[] | null;
      length: () => KeptFilesLength;
      removals: { last: () => number | undefined };
      /** Where each computer's last answer is kept across a restart. */
      saved: {
        read: () => Record<string, readonly KeptFilesThere[]>;
        write: (held: Record<string, readonly KeptFilesThere[]>) => void;
      };
      tasks: Pick<TaskService, "get" | "note">;
      now: () => number;
    },
  ) {
    this.held = new Map(Object.entries(options.saved.read()));
  }

  /** The computer lists `kept-files-there`, so cleanup orders to it may carry a `keep`. */
  keepsThere(deviceId: string): boolean {
    return listsChange(this.options.work.version(deviceId)?.changes, KEPT_FILES_THERE);
  }

  /** Each computer's kept tasks, as its last answer said them. */
  heldBy(): ReadonlyMap<string, readonly KeptFilesThere[]> {
    return this.held;
  }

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
          await this.pass();
        } while (this.again);
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  private async pass(): Promise<void> {
    const computers = this.options.computers();
    // An unreadable list holds no device yet loses none, so it drops no saved answer.
    if (computers === null) return;
    const listed = new Set(computers);
    // A computer taken off the list deleted what it kept (docs/helper.md, "Removed").
    const before = this.held.size;
    for (const deviceId of this.held.keys()) if (!listed.has(deviceId)) this.held.delete(deviceId);
    if (this.held.size !== before) this.save();
    for (const deviceId of listed) {
      if (!this.options.work.inReach(deviceId) || !this.keepsThere(deviceId)) continue;
      await this.passOn(deviceId).catch((caught) => {
        console.warn("[tasks] the pass over kept working files on a computer failed:", caught);
      });
    }
  }

  private save(): void {
    this.options.saved.write(Object.fromEntries(this.held));
  }

  private async passOn(deviceId: string): Promise<void> {
    const ms = KEPT_FILES_MS[this.options.length()];
    const keptBy = this.options.removals.last();
    const request = {
      closedBy: Number.isFinite(ms) ? this.options.now() - ms : null,
      ...(keptBy !== undefined ? { keptBy } : {}),
    };
    const answer = keptFilesOrders[KEPT_FILES_ORDER].response.parse(
      await this.options.work.ask(deviceId, KEPT_FILES_ORDER, [request]),
    );
    this.held.set(deviceId, answer.tasks);
    this.save();
    for (const gone of answer.removed) {
      if (!this.options.tasks.get(gone.task)) continue;
      const line = saidLine(said("taskKeptRemoved", { size: fileSizeWords(gone.bytes) }));
      this.options.tasks.note(gone.task, line.text, {
        news: false,
        data: { said: line.said, keptRemoved: gone.closedAt, bytes: gone.bytes, deviceId },
      });
    }
  }
}
