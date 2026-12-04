import type { QuotaRenewal } from "@core/quota/auth";
import { describe, expect, it } from "vitest";
import { type ClaudeQuotaWorld, claudeQuotaWorld } from "../../../tests/helpers/claudeQuotaWorld";
import { CLAUDE_HOLD_RENEW_INTERVAL_MS } from "./fetchQuota";
import type { QuotaResponse } from "./http";

// INF-8652 part 1, the four rules its approved plan asks a machine to check:
// 1. One Claude account's hold or wait never changes when another account is asked.
// 2. After Claude rejects a sign-in, Infinitary sends that same sign-in again only after a
//    release fact (the saved sign-in or login changed, a turn was served on the account, a
//    person rechecked) or an app start.
// 3. No request goes out for an account before its saved deadline, across restarts, except a
//    person's Recheck, which the captain chose to let ask once per press.
// 4. Only a 401 starts a renewal or a hold: after any other answer the account is asked again
//    once its interval or Claude's wait is over; and a missing reading never shows as zero.
// INF-8807 part 1, approved by the captain at a 30-minute interval, adds the renewal timer:
// 5. While held, an account's renewal starts at most once per interval after one that ran and
//    did not renew it (unchanged, failed) or found the saved sign-in unreadable (the captain's
//    answer to the review's question), and again only on the next tick after one that could
//    not run (deferred); every other outcome, and rejected_after_renewal, gets no timer. Rule 2
//    covers the timer's tries: they never send the rejected sign-in.
// 6. A hold whose renewal ran and did not renew it, or found it unreadable, tries again on the
//    first tick an interval on.
// 7. One account's timer never moves another's: rule 1 compares renewals as well as requests.
// Each case is a seeded sequence of ticks, Rechecks, restarts, Claude's answers and release
// facts for two or three accounts, applied to the real fetcher; the rules are checked after
// every step.

const SEED = 0x8652;
const CASES = 200;
const STEPS = 40;
const MINUTE = 60_000;
const START = Date.parse("2026-12-03T13:00:00Z");
const TEN_MINUTES = 10 * MINUTE;
const DAY = 24 * 60 * MINUTE;

/** A small seeded generator (mulberry32), so every run tries the same sequences. */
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

/** How Claude answers an account's requests from now on. */
type Mode =
  | { kind: "ok"; usedPercent: number }
  | { kind: "status"; status: 401 | 403 | 500 }
  | { kind: "limited"; retryAfter: { seconds: number } | { dateIn: number } | "none" };

type Step =
  | { kind: "tick"; advance: number }
  | { kind: "recheck" }
  | { kind: "restart" }
  | { kind: "mode"; account: string; mode: Mode }
  | { kind: "rewrite"; account: string }
  | { kind: "login"; account: string }
  | { kind: "served"; account: string }
  | { kind: "renewal"; account: string; outcome: QuotaRenewal["outcome"] };

const pick = <T>(next: () => number, items: readonly T[]): T =>
  items[Math.floor(next() * items.length)] as T;

function modeOf(next: () => number): Mode {
  const roll = next();
  if (roll < 0.3) return { kind: "ok", usedPercent: pick(next, [0, 20, 55, 99]) };
  if (roll < 0.6) return { kind: "status", status: 401 };
  if (roll < 0.7) return { kind: "status", status: pick(next, [403, 500] as const) };
  return {
    kind: "limited",
    retryAfter: pick(next, [
      { seconds: 0 },
      { seconds: 120 },
      { seconds: 3600 },
      { seconds: 3 * 24 * 3600 },
      { dateIn: 45 * 60 },
      { dateIn: -60 },
      "none",
    ] as const),
  };
}

function stepOf(next: () => number, accounts: string[]): Step {
  const roll = next();
  const account = pick(next, accounts);
  if (roll < 0.45)
    return {
      kind: "tick",
      advance: pick(next, [0, MINUTE, 5 * MINUTE, 5 * MINUTE, 11 * MINUTE, 61 * MINUTE]),
    };
  if (roll < 0.5) return { kind: "recheck" };
  if (roll < 0.55) return { kind: "restart" };
  if (roll < 0.75) return { kind: "mode", account, mode: modeOf(next) };
  if (roll < 0.8) return { kind: "rewrite", account };
  if (roll < 0.83) return { kind: "login", account };
  if (roll < 0.88) return { kind: "served", account };
  return {
    kind: "renewal",
    account,
    outcome: pick(next, [
      "unchanged",
      "renewed",
      "deferred_session",
      "deferred_busy",
      "failed",
      "unreadable",
      "no_credential",
      "withheld",
    ] as const),
  };
}

/** What Claude would answer, with a Retry-After read from the mode. */
function respond(mode: Mode, at: number): QuotaResponse {
  if (mode.kind === "ok")
    return {
      status: 200,
      json: { five_hour: { utilization: mode.usedPercent, resets_at: "2099-01-01T00:00:00Z" } },
    };
  if (mode.kind === "status") return { status: mode.status };
  if (mode.retryAfter === "none") return { status: 429 };
  if ("seconds" in mode.retryAfter)
    return { status: 429, retryAfter: String(mode.retryAfter.seconds) };
  return { status: 429, retryAfter: new Date(at + mode.retryAfter.dateIn * 1000).toUTCString() };
}

/** Claude's wait as the rule states it: the longer of ten minutes and Retry-After, at most a day. */
function waitOf(mode: Mode): number {
  if (mode.kind !== "limited" || mode.retryAfter === "none") return TEN_MINUTES;
  const asked = "seconds" in mode.retryAfter ? mode.retryAfter.seconds : mode.retryAfter.dateIn;
  return Math.min(DAY, Math.max(TEN_MINUTES, asked * 1000));
}

type Sent = { at: number; token: string; status: number };
type Renewal = { at: number; outcome: QuotaRenewal["outcome"] };

/** The timer allows a tick this early, so timer drift never skips a try. */
const TICK_DRIFT_MS = 2_000;

/**
 * Run one sequence on a fresh world, checking rules 2 to 6 after every step,
 * and answer each account's requests and renewals for rules 1 and 7.
 */
async function run(
  accounts: string[],
  steps: Step[],
  check: boolean,
): Promise<Map<string, { sent: Sent[]; renewed: Renewal[] }>> {
  const world: ClaudeQuotaWorld = claudeQuotaWorld(accounts, START);
  const modes = new Map<string, Mode>(accounts.map((id) => [id, { kind: "ok", usedPercent: 20 }]));
  const renewals = new Map<string, QuotaRenewal["outcome"]>(
    accounts.map((id) => [id, "unchanged"]),
  );
  // Numbered per account, so leaving out another account's facts names the same sign-ins.
  const issued = new Map<string, number>(accounts.map((id) => [id, 1]));
  const fresh = (id: string) => {
    issued.set(id, (issued.get(id) ?? 1) + 1);
    return `${id}-token-${issued.get(id)}`;
  };
  const renewed = new Map<string, Renewal[]>(accounts.map((id) => [id, []]));
  for (const id of accounts) {
    world.account(id).renew = () => {
      const outcome = renewals.get(id) ?? "unchanged";
      if (outcome === "renewed") world.account(id).token = fresh(id);
      renewed.get(id)?.push({ at: world.clock.now, outcome });
      return outcome;
    };
  }
  world.answer((id, _token, at) => respond(modes.get(id) ?? { kind: "status", status: 500 }, at));

  // Rule 2: each account's rejected sign-in, and whether a release fact came since.
  const rejected = new Map<string, { token: string; released: boolean }>();
  // Rule 3: each account's saved deadline, under the login it was given to.
  const deadline = new Map<string, { until: number; login: string }>();
  // Rule 4: each account's last answer, and when it must be asked again after one other than 401.
  const lastStatus = new Map<string, number>();
  const dueAt = new Map<string, number>();
  // Rules 5 and 6: each account's last renewal while it is still held.
  const holding = new Map<string, Renewal>();
  const release = (id: string) => {
    const standing = rejected.get(id);
    if (standing) standing.released = true;
    holding.delete(id);
  };

  let fetcher = world.open();
  for (const step of steps) {
    switch (step.kind) {
      case "mode":
        modes.set(step.account, step.mode);
        continue;
      case "renewal":
        renewals.set(step.account, step.outcome);
        continue;
      case "rewrite":
        world.account(step.account).token = fresh(step.account);
        holding.delete(step.account);
        continue;
      case "login":
        world.account(step.account).login = `${fresh(step.account)}-login`;
        release(step.account);
        deadline.delete(step.account);
        dueAt.delete(step.account);
        continue;
      case "served":
        world.account(step.account).accepted += 1;
        release(step.account);
        continue;
      case "restart":
        fetcher = world.open();
        for (const id of accounts) {
          release(id);
          dueAt.delete(id);
        }
        continue;
    }
    if (step.kind === "tick") world.clock.now += step.advance;
    const forced = step.kind === "recheck";
    const before = world.requests.length;
    const renewalsBefore = new Map(accounts.map((id) => [id, renewed.get(id)?.length ?? 0]));
    if (forced) for (const id of accounts) release(id);
    const snapshot = (await fetcher(forced ? "demand" : "interval")).snapshot;
    const now = world.clock.now;
    const sent = world.requests.slice(before);
    if (!check) continue;

    for (const id of accounts) {
      const mine = sent.filter((request) => request.account === id);
      const login = world.account(id).login;
      for (const request of mine) {
        const standing = rejected.get(id);
        // Rule 2.
        expect(
          standing && standing.token === request.token && !standing.released,
          `${id} sent its rejected sign-in again with no release fact at ${now - START}`,
        ).toBeFalsy();
        // Rule 3.
        const wait = deadline.get(id);
        if (!forced && wait && wait.login === login)
          expect(now, `${id} asked inside Claude's wait`).toBeGreaterThanOrEqual(wait.until);
        if (request.status === 401) rejected.set(id, { token: request.token, released: false });
        if (request.status === 429) {
          const mode = modes.get(id) as Mode;
          deadline.set(id, { until: now + waitOf(mode), login });
        } else if (request.status === 200) deadline.delete(id);
      }
      // Rule 4: only a 401 renews.
      const tried = (renewed.get(id) ?? []).slice(renewalsBefore.get(id) ?? 0);
      if (tried.length > 0)
        expect(
          lastStatus.get(id) === 401 || mine[0]?.status === 401,
          `${id} renewed with no 401 standing`,
        ).toBe(true);
      const last = mine.at(-1);
      // Rules 5 and 6: a tick that sent nothing for a held account may only be its timer's try.
      const standing = holding.get(id);
      const timed =
        standing?.outcome === "unchanged" ||
        standing?.outcome === "failed" ||
        standing?.outcome === "unreadable";
      const deferred =
        standing?.outcome === "deferred_session" || standing?.outcome === "deferred_busy";
      if (!forced && mine.length === 0) {
        if (tried.length > 0)
          expect(
            deferred ||
              (timed && now >= (standing?.at ?? 0) + CLAUDE_HOLD_RENEW_INTERVAL_MS - TICK_DRIFT_MS),
            `${id} renewed off its timer at ${now - START}`,
          ).toBe(true);
        if (timed && now >= (standing?.at ?? 0) + CLAUDE_HOLD_RENEW_INTERVAL_MS)
          expect(tried.length, `${id} skipped its timer's try at ${now - START}`).toBe(1);
      }
      const lastTry = tried.at(-1);
      if (mine.length > 0 && last?.status !== 401) holding.delete(id);
      else if (lastTry) holding.set(id, lastTry);
      if (last) lastStatus.set(id, last.status);
      // Rule 4: only a 401 holds. After any other answer the account is asked
      // again on the first unforced tick once its interval or wait is over.
      const due = dueAt.get(id);
      const wait = deadline.get(id);
      const waiting = wait !== undefined && wait.login === login && now < wait.until;
      if (!forced && due !== undefined && now >= due && !waiting)
        expect(mine.length, `${id} was not asked again after a non-401 answer`).toBeGreaterThan(0);
      if (last && last.status !== 401) dueAt.set(id, now + 5 * MINUTE);
      else if (last) dueAt.delete(id);
      // Rule 4: a missing reading never shows as zero.
      const row = snapshot.providers.find((provider) => provider.accountId === id);
      const mode = modes.get(id) as Mode;
      for (const window of row?.windows ?? []) {
        if (window.percentRemaining === 0)
          expect(mode.kind === "ok" && mode.usedPercent >= 100, `${id} showed zero`).toBe(true);
      }
    }
  }
  return new Map(
    accounts.map((id) => [
      id,
      {
        sent: world
          .sent(id)
          .map((request) => ({ at: request.at, token: request.token, status: request.status })),
        renewed: renewed.get(id) ?? [],
      },
    ]),
  );
}

describe("Claude's quota hold and wait, over generated sequences", () => {
  it(`keeps the plans' seven rules in ${CASES} seeded cases`, async () => {
    const next = random(SEED);
    for (let index = 0; index < CASES; index += 1) {
      const accounts = next() < 0.5 ? ["a", "b"] : ["a", "b", "c"];
      const steps = Array.from({ length: STEPS }, () => stepOf(next, accounts));
      const all = await run(accounts, steps, true);
      // Rules 1 and 7: account "a" alone, with every other account's facts
      // left out and its answers always good, sends exactly the same requests
      // and tries its renewal at exactly the same times.
      const alone = await run(
        accounts,
        steps.filter((step) => !("account" in step) || step.account === "a"),
        false,
      );
      expect(alone.get("a"), `case ${index}: another account changed a's requests`).toEqual(
        all.get("a"),
      );
    }
  });
});
