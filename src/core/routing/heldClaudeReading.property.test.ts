import type { AccountView } from "@shared/accounts";
import type { QuotaProviderView, QuotaWindowView } from "@shared/quota";
import { compareBandRank } from "@shared/quotaSignals";
import { afterEach, describe, expect, it, vi } from "vitest";
import { choiceOver } from "../../../tests/helpers/accountSelectors";
import { effectiveFromProvider } from "../quota/catalog";
import { openInMemoryDatabase } from "../storage/db";
import { DecisionStore } from "../storage/decisionStore";
import { type AccountPool, AccountSelector } from "./accountRouter";
import { computerPool } from "./computerPool";

// INF-8807 part 2, the two rules its approved plan asks a machine to check:
// 1. A held Claude row's reading counts only before its window's reset: routing reads it through
//    exactly the windows of its last reading whose known reset is still ahead, a window with no
//    reset time never counts, and every other stale row (a 429 wait, a network failure, a carried
//    renewal_succeeded marker) is quota unknown.
// 2. The same facts give the same pick on both sides: the home's account selector and a computer
//    that runs work, read from the same rows at the same time, bind the same Claude account,
//    wherever the band and spend priority of the two best accounts do not tie. Ties are counted
//    and left out: there the two sides already broke ties differently before this change, which
//    INF-8732 makes one rule.
// Each case is a seeded set of two to four Claude accounts, each fresh, held or stale for another
// reason, with session, weekly and Fable weekly windows whose resets fall before or after the read
// time or are missing, read at a time up to two days after the readings.

const SEED = 0x8807;
const CASES = 300;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.parse("2026-12-03T00:42:00Z");

/** A small seeded generator (mulberry32), so every run tries the same cases. */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const pick = <T>(next: () => number, items: readonly T[]): T =>
  items[Math.floor(next() * items.length)] as T;

type Kind = "fresh" | "held" | "other-stale";
const HELD_REASONS = ["renewal_unchanged", "renewal_failed", "renewal_deferred_session"] as const;
const OTHER_REASONS = ["rate_limited", undefined, "renewal_succeeded"] as const;

/**
 * One window as Claude's parser shapes it: its reset falls within one window length after the
 * reading was measured, so before or after the read time for an old held reading, or is absent.
 */
function windowOf(
  next: () => number,
  id: string,
  label: string,
  windowSeconds: number,
  measuredAt: number,
): QuotaWindowView {
  const resetsAtMs =
    next() < 0.1 ? undefined : measuredAt + Math.ceil(next() * windowSeconds * 1000);
  return {
    id,
    label,
    percentRemaining: Math.round(next() * 100),
    windowSeconds,
    ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
  };
}

function accountRow(
  next: () => number,
  accountId: string,
  readAt: number,
): {
  row: QuotaProviderView;
  kind: Kind;
} {
  const kind = pick(next, ["fresh", "held", "held", "other-stale"] as const);
  const measuredAt = kind === "fresh" ? readAt - MINUTE : readAt - Math.ceil(next() * 2 * DAY);
  const windows = [
    windowOf(next, "five_hour", "session", 18_000, measuredAt),
    windowOf(next, "seven_day", "weekly", 604_800, measuredAt),
    ...(next() < 0.5 ? [windowOf(next, "model:fable", "Fable weekly", 604_800, measuredAt)] : []),
  ];
  const reason =
    kind === "held"
      ? pick(next, HELD_REASONS)
      : kind === "other-stale"
        ? pick(next, OTHER_REASONS)
        : undefined;
  return {
    kind,
    row: {
      provider: "claude",
      label: "Claude",
      accountId,
      accountLabel: accountId,
      status: "ok",
      stale: kind !== "fresh",
      measuredAt,
      windows,
      ...(reason ? { reason } : {}),
    },
  };
}

/** Rule 1's expected headroom, worked out from the windows by hand. */
function expectedLeft(
  row: QuotaProviderView,
  kind: Kind,
  readAt: number,
  fable: boolean,
): number | undefined {
  if (kind === "other-stale") return undefined;
  const counted = row.windows.filter(
    (window) =>
      (window.id !== "model:fable" || fable) &&
      (kind === "fresh" || (window.resetsAtMs !== undefined && window.resetsAtMs > readAt)),
  );

  if (counted.length === 0) return undefined;
  return Math.min(...counted.map((window) => window.percentRemaining ?? 0));
}

function pool(ids: string[]): AccountPool {
  return {
    list: () => ids.map((id) => ({ id, providerId: "anthropic-claude", label: id, enabled: true })),
    pinnedAccount: () => undefined,
    connectedSync: () => true,
    withheldReason: () => undefined,
    markSelected: () => {},
  };
}

function views(ids: string[]): AccountView[] {
  return ids.map((id) => ({
    id,
    providerId: "anthropic-claude",
    kind: "subscription_oauth",
    label: id,
    enabled: true,
    connected: true,
    pinned: false,
    createdAt: 1,
  }));
}

afterEach(() => {
  vi.useRealTimers();
});

describe("a held Claude row's reading in routing, across seeded cases", () => {
  it("counts only the windows whose known reset is still ahead, and nothing of other stale rows", () => {
    const next = random(SEED);
    for (let index = 0; index < CASES; index++) {
      const readAt = START + Math.floor(next() * 2 * DAY);
      const { row, kind } = accountRow(next, `acct_${index}`, readAt);
      for (const fable of [false, true]) {
        const model = fable ? "claude-fable-5-2" : "claude-opus-5-5";
        const left = effectiveFromProvider(row, readAt, model).effectivePercentRemaining;
        expect({ index, kind, fable, left }).toEqual({
          index,
          kind,
          fable,
          left: expectedLeft(row, kind, readAt, fable),
        });
      }
    }
  });

  it("binds the same account on the home and on a computer that runs work", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const next = random(SEED + 1);
    const decisions = new DecisionStore(openInMemoryDatabase());
    let held = 0;
    let ties = 0;
    for (let index = 0; index < CASES; index++) {
      const readAt = START + Math.floor(next() * 2 * DAY);
      const count = 2 + Math.floor(next() * 3);
      const ids = Array.from({ length: count }, (_, at) => `acct_${index}_${at}`);
      const rows = ids.map((id) => accountRow(next, id, readAt));
      // Every fresh account keeps some allowance, so neither side faces only spent accounts.
      for (const { row, kind } of rows)
        if (kind === "fresh")
          for (const window of row.windows)
            window.percentRemaining = Math.max(1, window.percentRemaining ?? 1);
      const latest = {
        generatedAt: new Date(readAt).toISOString(),
        fetchedAt: readAt,
        providers: rows.map(({ row }) => row),
      };
      vi.setSystemTime(readAt);
      const home = await new AccountSelector({
        pool: pool(ids),
        quota: { latest: () => latest },
        flagshipAccountId: () => null,
        decisions,
      }).selectForSpawn(`task-${index}`, "anthropic-claude", { model: "claude-opus-5-5" });
      const there = computerPool(
        "Mac mini",
        { providers: [], accounts: views(ids), quota: latest },
        [{ provider: "anthropic-claude", id: "claude-opus-5-5", name: "Claude Opus 5.5" }],
        readAt,
        choiceOver(
          "Mac mini",
          { providers: [], accounts: views(ids), quota: latest },
          () => readAt,
        ),
      ).accounts.get("anthropic-claude");
      // Where band and spend priority tie, the home prefers a measured account, then more
      // headroom, and a computer keeps the order it listed its accounts; INF-8732 makes that one
      // rule. Those cases are counted, not compared.
      const ranked = rows
        .map(({ row }) => effectiveFromProvider(row, readAt, "claude-opus-5-5"))
        .sort(compareBandRank);
      const [first, second] = ranked;
      if (first && second && compareBandRank(first, second) === 0) {
        ties++;
        continue;
      }
      expect({ index, there }).toEqual({ index, there: home });
      if (rows.find(({ row }) => row.accountId === home)?.kind === "held") held++;
    }
    // The cases reach the rule: a held account wins on both sides in some of them.
    expect(held).toBeGreaterThan(0);
    expect(ties).toBeLessThan(CASES / 10);
  });
});
