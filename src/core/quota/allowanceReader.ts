import {
  ALLOWANCE_READER_OUTPUT_LIMIT,
  ALLOWANCE_READER_TIME_LIMIT_MS,
  type AllowanceReaderCheck,
} from "@shared/allowanceReader";
import type { QuotaWindowView } from "@shared/quota";
import { runBoundedCommand } from "../jobs/boundedCommand";
import { buildWindow, SESSION_WINDOW_SECONDS, WEEKLY_WINDOW_SECONDS } from "./pace";
import { claudeWindowLabel } from "./providers/claude";

/**
 * Runs an allowance reader and reads what it prints (docs/quota.md, "An
 * allowance reader"). The command is the person's, approved by their Save
 * in Settings: it runs from their home folder with `hostEnv()`, takes no
 * input, and may use any syntax the system command interpreter accepts.
 * Standard error is discarded, and nothing it prints is logged or kept but
 * the windows read from it.
 */

/**
 * The window ids a reading may name that keep their meaning, and Claude's
 * labels for them (`claudeWindowLabel`): Claude's own session and weekly
 * windows, their per-model weeklies, and a monthly one.
 */
const KNOWN_WINDOWS: Readonly<Record<string, { seconds?: number }>> = {
  five_hour: { seconds: SESSION_WINDOW_SECONDS },
  seven_day: { seconds: WEEKLY_WINDOW_SECONDS },
  seven_day_opus: { seconds: WEEKLY_WINDOW_SECONDS },
  seven_day_sonnet: { seconds: WEEKLY_WINDOW_SECONDS },
  monthly: {},
};

/** The most windows one reading may carry; more is not a reading. */
const MAX_WINDOWS = 16;
const MAX_ID = 64;
const MAX_LABEL = 40;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function shortText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text && text.length <= max ? text : undefined;
}

/**
 * One reading from a reader's standard output, or nothing when it is not
 * one. Every window needs an id and a `left_percent` from 0 to 100; a reset
 * must be an ISO 8601 time and a length a positive number of seconds.
 * Unknown fields are ignored. Any other shape is no reading, never a zero.
 *
 * A known id keeps its label and scope. Any other id is given one of
 * Infinitary's own (`reader_1`, `reader_2`, ...) so it bounds the whole
 * account: an id such as `seven_day_x` or `overage_y` would otherwise take
 * a model's scope or bound nothing (`classifyProviderWindows`).
 */
export function parseAllowanceReading(
  output: string,
  now: number,
): { windows: QuotaWindowView[]; plan?: string } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return undefined;
  }
  const root = record(parsed);
  if (!root || !Array.isArray(root.windows) || root.windows.length > MAX_WINDOWS) return undefined;
  if (root.plan !== undefined && shortText(root.plan, MAX_LABEL) === undefined) return undefined;
  const windows: QuotaWindowView[] = [];
  const seen = new Set<string>();
  let own = 0;
  for (const entry of root.windows) {
    const slot = record(entry);
    const id = shortText(slot?.id, MAX_ID);
    const left = slot?.left_percent;
    if (!slot || !id || typeof left !== "number" || !Number.isFinite(left)) return undefined;
    if (left < 0 || left > 100) return undefined;
    let resetsAtMs: number | undefined;
    if (slot.resets_at !== undefined) {
      resetsAtMs = typeof slot.resets_at === "string" ? Date.parse(slot.resets_at) : Number.NaN;
      if (!Number.isFinite(resetsAtMs)) return undefined;
    }
    const length = slot.window_seconds;
    if (
      length !== undefined &&
      (typeof length !== "number" || !(length > 0) || !Number.isFinite(length))
    )
      return undefined;
    if (slot.label !== undefined && shortText(slot.label, MAX_LABEL) === undefined)
      return undefined;
    if (seen.has(id)) continue;
    seen.add(id);
    const known = KNOWN_WINDOWS[id];
    own += known ? 0 : 1;
    const seconds = typeof length === "number" ? length : known?.seconds;
    windows.push(
      buildWindow({
        id: known ? id : `reader_${own}`,
        label:
          shortText(slot.label, MAX_LABEL) ??
          (known ? claudeWindowLabel(id) : id.slice(0, MAX_LABEL)),
        percentRemaining: left,
        ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
        ...(seconds !== undefined ? { windowSeconds: seconds } : {}),
        now,
      }),
    );
  }
  const plan = shortText(root.plan, MAX_LABEL);
  return { windows, ...(plan ? { plan } : {}) };
}

export type AllowanceReaderRun = (command: string) => Promise<AllowanceReaderCheck>;

/**
 * Runs the command once and reads its output. It never rejects: a command
 * that cannot start or exits with an error is `reader_failed`, one still
 * running at the time limit has its process group stopped and is
 * `reader_timeout`, and output past the limit or in any other shape is
 * `reader_unreadable`.
 */
export async function runAllowanceReader(
  command: string,
  options: { timeLimitMs?: number; now?: () => number } = {},
): Promise<AllowanceReaderCheck> {
  const ran = await runBoundedCommand(command, {
    timeLimitMs: options.timeLimitMs ?? ALLOWANCE_READER_TIME_LIMIT_MS,
    outputLimit: ALLOWANCE_READER_OUTPUT_LIMIT,
  });
  if (ran.kind === "timeout") return { ok: false, reason: "reader_timeout" };
  if (ran.kind === "too-much") return { ok: false, reason: "reader_unreadable" };
  if (ran.kind !== "exited" || ran.code !== 0) return { ok: false, reason: "reader_failed" };
  const reading = parseAllowanceReading(ran.output, (options.now ?? Date.now)());
  return reading ? { ok: true, ...reading } : { ok: false, reason: "reader_unreadable" };
}
