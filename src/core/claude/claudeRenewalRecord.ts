import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { RenewalOutcome } from "../accounts/credentialHealth";
import { redactObserveText } from "../observe/redact";

/**
 * The local record of Claude sign-in renewals on this computer
 * (docs/claude-renew-probe.md, "The record"): one JSON line per renewal,
 * the newest `RENEWAL_RECORD_MAX` kept. It is read by a person or a crewmate
 * looking into why a renewal did not renew, and is never sent anywhere
 * (docs/sharing.md, "What the app reads and never sends").
 *
 * What a line may hold is closed: the account by its internal id, typed
 * outcomes, the client's version, a duration, and the client's own lines
 * about its sign-in refresh and the step's error, each passed through
 * `redactObserveText` with email addresses replaced, and capped. Never a
 * token, the store's contents or an email.
 */

export const RENEWAL_RECORD_MAX = 200;
/** The most refresh lines one record keeps: the newest. */
export const RENEWAL_LINES_MAX = 20;
/** The most characters one kept line or error keeps. */
export const RENEWAL_LINE_CHARS = 500;

/**
 * How the client step ended: it answered the usage read, refused or failed
 * it, ran out of time, or no client is installed here.
 */
export type RenewalStepEnd = "answered" | "failed" | "timed_out" | "no_client";

/** How a renewal's client step went, its lines already chosen and cleaned. */
export type ClaudeRenewalStep = {
  ended: RenewalStepEnd;
  /** Whether the usage answer carried plan windows (`rate_limits` present). */
  planWindows?: boolean;
  lines: string[];
  error?: string;
};

export type ClaudeRenewalLine = {
  at: string;
  account: string;
  outcome: RenewalOutcome["outcome"];
  /** Absent when the step did not run: a deferral, no credential, or nothing to renew. */
  step?: RenewalStepEnd;
  planWindows?: boolean;
  client?: string;
  ms: number;
  lines?: string[];
  error?: string;
};

// The client's debug and error lines that speak of its sign-in refresh, such
// as Claude Code's "OAuth refresh failed (expected): <error message>". Its
// oauth_refresh_* failure types are analytics codes it does not print.
const REFRESH_LINE = /oauth|refresh/i;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;

/** One line or error made fit to keep: redacted, no email, one line, capped. */
export function cleanRenewalText(text: string): string {
  const one = redactObserveText(text).replace(EMAIL, "[email]").replace(/\s+/g, " ").trim();
  return one.length > RENEWAL_LINE_CHARS ? `${one.slice(0, RENEWAL_LINE_CHARS - 1)}…` : one;
}

/**
 * Collects the refresh lines of a client's streamed output, keeping only
 * the newest `RENEWAL_LINES_MAX` and the unfinished tail of the stream, so
 * a long debug run holds little in memory.
 */
export function refreshLineCollector(): { write: (text: string) => void; lines: () => string[] } {
  const kept: string[] = [];
  let tail = "";
  // Inside a line too long to hold, dropped up to its end: kept in parts, a
  // token split across them would escape redaction.
  let dropping = false;
  const take = (line: string) => {
    if (!REFRESH_LINE.test(line)) return;
    const clean = cleanRenewalText(line);
    if (!clean) return;
    kept.push(clean);
    if (kept.length > RENEWAL_LINES_MAX) kept.shift();
  };
  return {
    write: (text) => {
      const parts = (tail + text).split(/\r?\n/);
      tail = parts.pop() ?? "";
      for (const part of parts) {
        if (dropping) dropping = false;
        else take(part);
      }
      if (tail.length > RENEWAL_LINE_CHARS * 8) {
        tail = "";
        dropping = true;
      }
    },
    lines: () => {
      if (tail && !dropping) {
        take(tail);
        tail = "";
      }
      return [...kept];
    },
  };
}

/**
 * The record file's one writer in this process: appends are serialized, a
 * write is whole (written beside and renamed over), and a record that cannot
 * be written is lost without failing the renewal.
 */
export class ClaudeRenewalRecord {
  private writing: Promise<void> = Promise.resolve();

  constructor(
    readonly path: string,
    private readonly max = RENEWAL_RECORD_MAX,
  ) {}

  append(line: ClaudeRenewalLine): Promise<void> {
    const next = this.writing.then(async () => {
      try {
        const kept = [...(await this.existing()), JSON.stringify(line)].slice(-this.max);
        // The data folder of a computer that runs work keeps its folders 0700
        // and its files 0600 (docs/helper.md); this file does too everywhere.
        await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
        const beside = `${this.path}.writing`;
        await writeFile(beside, kept.map((each) => `${each}\n`).join(""), {
          encoding: "utf8",
          mode: 0o600,
        });
        await rename(beside, this.path);
      } catch {
        // A record that cannot be written is lost; the renewal's outcome stands.
      }
    });
    this.writing = next;
    return next;
  }

  /** The kept records, oldest first; a torn or foreign line is skipped. */
  async read(): Promise<ClaudeRenewalLine[]> {
    return (await this.existing()).flatMap((each) => {
      try {
        return [JSON.parse(each) as ClaudeRenewalLine];
      } catch {
        return [];
      }
    });
  }

  private async existing(): Promise<string[]> {
    const text = await readFile(this.path, "utf8").catch(() => "");
    return text.split("\n").filter((each) => each.trim() !== "");
  }
}

const writers = new Map<string, ClaudeRenewalRecord>();

/** The one writer for `path` in this process, so two backends never interleave. */
export function claudeRenewalRecordAt(path: string): ClaudeRenewalRecord {
  let writer = writers.get(path);
  if (!writer) {
    writer = new ClaudeRenewalRecord(path);
    writers.set(path, writer);
  }
  return writer;
}
