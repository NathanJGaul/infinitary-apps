import type { QuotaProviderView, QuotaSnapshotView } from "@shared/quota";
import { describe, expect, it } from "vitest";
import { claudeQuotaWorld } from "../../../tests/helpers/claudeQuotaWorld";
import { CLAUDE_ASK_INTERVAL_MS, claudeRateLimitWaitMs } from "./fetchQuota";
import { mergeStaleProviders } from "./quotaService";

// INF-8652 part 1, approved by the captain: after a Claude quota 401 that
// renewal did not fix, the account sends nothing with that same sign-in until
// the saved sign-in changes, a turn is served on it, its login changes or a
// person rechecks; a 429 saves a per-account deadline on the account's row.
// Recheck asks once per press, also inside Claude's wait (the captain's
// answer to the plan's question 1).

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Clock times on the morning INF-8632 recorded, in its Pacific time (UTC-8). */
const pacific = (time: string) => Date.parse(`2026-12-03T${time}-08:00`);

const rowOf = (snapshot: QuotaSnapshotView, id: string): QuotaProviderView => {
  const row = snapshot.providers.find((provider) => provider.accountId === id);
  if (!row) throw new Error(`No row for ${id}`);
  return row;
};

describe("a replay of INF-8632's recorded morning", () => {
  it("sends the expired sign-in twice instead of the fourteen requests Claude refused", async () => {
    // INF-8632's record: the saved sign-in stopped working at about 5:24 AM;
    // the sensor ticked every five minutes; the app was updated at 8:43
    // (stopped 8:43:39, started 8:43:55); a turn served on the account at
    // 8:47:33 renewed the sign-in. Before this change the sensor sent it 14
    // times that Claude refused: ten 401s and four 429s with retry-after 3600,
    // drawn after runs of rejections. The stand-in plays that service: it
    // rejects the expired sign-in and, as recorded, limits the caller for an
    // hour after runs of three, three and four rejections.
    const world = claudeQuotaWorld(["acct"], pacific("05:23:38"));
    const runsBeforeALimit = [3, 3, 4];
    let rejectedInARow = 0;
    let limitedUntil = 0;
    world.answer((_account, token, at) => {
      if (at < limitedUntil)
        return { status: 429, retryAfter: String(Math.ceil((limitedUntil - at) / 1000)) };
      if (token === "acct-token-1" && at >= pacific("05:24:00")) {
        rejectedInARow += 1;
        if (rejectedInARow > (runsBeforeALimit[0] ?? 4)) {
          runsBeforeALimit.shift();
          rejectedInARow = 0;
          limitedUntil = at + HOUR;
          return { status: 429, retryAfter: "3600" };
        }
        return { status: 401 };
      }
      rejectedInARow = 0;
      return {
        status: 200,
        json: { five_hour: { utilization: 40, resets_at: "2099-01-01T00:00:00Z" } },
      };
    });

    let fetcher = world.open();
    let latest: QuotaSnapshotView | undefined;
    const tick = async (at: number) => {
      world.clock.now = at;
      latest = mergeStaleProviders((await fetcher("interval")).snapshot, latest, at);
      return rowOf(latest, "acct");
    };
    for (let at = pacific("05:23:38"); at <= pacific("08:43:38"); at += 5 * MINUTE) {
      const row = await tick(at);
      if (at > pacific("05:28:38")) {
        // Held: the last windows with their age, never zero, never "sign in again".
        expect(row).toMatchObject({ stale: true, reason: "renewal_unchanged" });
        expect(row.windows[0]?.percentRemaining).toBe(60);
      }
    }
    // The update: a new process with an empty ledger over the same rows.
    fetcher = world.open();
    await tick(pacific("08:43:58"));
    // The 8:47:33 turn: its session renews the saved sign-in.
    world.account("acct").token = "acct-token-2";
    world.account("acct").accepted += 1;
    const recovered = await tick(pacific("08:48:58"));
    for (let at = pacific("08:53:58"); at <= pacific("09:18:58"); at += 5 * MINUTE) await tick(at);

    // Answered, rejected twice, then answered on every five-minute tick from 8:48:58 to 9:18:58.
    expect(world.requests.map((request) => request.status)).toEqual([
      200, 401, 401, 200, 200, 200, 200, 200, 200, 200,
    ]);
    expect(world.sent("acct", 401).map((request) => request.at)).toEqual([
      pacific("05:28:38"),
      pacific("08:43:58"),
    ]);
    expect(world.sent("acct", 429)).toEqual([]);
    // The renewal after each rejection, and while held, again every 30 minutes
    // (INF-8807 part 1), none of which sends the rejected sign-in.
    expect(world.renewals.map((renewal) => renewal.at)).toEqual([
      pacific("05:28:38"),
      pacific("05:58:38"),
      pacific("06:28:38"),
      pacific("06:58:38"),
      pacific("07:28:38"),
      pacific("07:58:38"),
      pacific("08:28:38"),
      pacific("08:43:58"),
    ]);
    expect(recovered).toMatchObject({ status: "ok", stale: false });
    expect(recovered.windows[0]?.percentRemaining).toBe(60);
  });
});

describe("a replay of INF-8795's recorded evening", () => {
  // INF-8807 part 1, approved by the captain at a 30-minute interval: while a
  // Claude account is held after renewal_unchanged or renewal_failed, the
  // renewal is tried again every 30 minutes from the last try, never the
  // request with the rejected sign-in, and a try that renews asks once.
  it("tries the renewal every 30 minutes and asks once when a try renews", async () => {
    // INF-8795's record: the account read 20% of its weekly allowance left at
    // 4:42 PM; at 4:47 PM Claude rejected its sign-in and the renewal left the
    // saved sign-in unchanged; no turn was served on it that evening. Here the
    // client's third timed try rewrites the saved sign-in.
    const world = claudeQuotaWorld(["acct"], pacific("16:42:00"));
    world.answer((_account, token, at) =>
      token === "acct-token-1" && at >= pacific("16:47:00")
        ? { status: 401 }
        : {
            status: 200,
            json: {
              five_hour: { utilization: 30, resets_at: "2099-01-01T00:00:00Z" },
              seven_day: { utilization: 80, resets_at: "2099-01-01T00:00:00Z" },
            },
          },
    );
    world.account("acct").renew = () => {
      if (world.renewals.length < 4) return "unchanged";
      world.account("acct").token = "acct-token-2";
      return "renewed";
    };
    const fetcher = world.open();
    let latest: QuotaSnapshotView | undefined;
    const rows = new Map<number, QuotaProviderView>();
    for (let at = pacific("16:42:00"); at <= pacific("18:37:00"); at += 5 * MINUTE) {
      world.clock.now = at;
      latest = mergeStaleProviders((await fetcher("interval")).snapshot, latest, at);
      rows.set(at, rowOf(latest, "acct"));
    }

    expect(world.renewals.map((renewal) => renewal.at)).toEqual([
      pacific("16:47:00"),
      pacific("17:17:00"),
      pacific("17:47:00"),
      pacific("18:17:00"),
    ]);
    // Every five minutes until the rejection, nothing while held, one request
    // with the renewed sign-in at 6:17 PM, then every five minutes again.
    expect(world.requests.map((request) => [request.at, request.token, request.status])).toEqual([
      [pacific("16:42:00"), "acct-token-1", 200],
      [pacific("16:47:00"), "acct-token-1", 401],
      [pacific("18:17:00"), "acct-token-2", 200],
      [pacific("18:22:00"), "acct-token-2", 200],
      [pacific("18:27:00"), "acct-token-2", 200],
      [pacific("18:32:00"), "acct-token-2", 200],
      [pacific("18:37:00"), "acct-token-2", 200],
    ]);
    // Held: the 4:42 PM reading with its age, never "sign in again".
    expect(rows.get(pacific("17:47:00"))).toMatchObject({
      reason: "renewal_unchanged",
      stale: true,
    });
    expect(rows.get(pacific("17:47:00"))?.windows.map((window) => window.percentRemaining)).toEqual(
      [70, 20],
    );
    expect(rows.get(pacific("18:17:00"))).toMatchObject({
      status: "ok",
      reason: "renewal_succeeded",
      stale: false,
    });
  });

  it("keeps the hold after a failed or unreadable try with its new reason and waits one more interval", async () => {
    const world = claudeQuotaWorld(["acct", "sibling"], pacific("16:47:00"));
    world.answer((account) =>
      account === "acct"
        ? { status: 401 }
        : {
            status: 200,
            json: { five_hour: { utilization: 10, resets_at: "2099-01-01T00:00:00Z" } },
          },
    );
    // An unreadable saved sign-in, such as a locked keychain, gets the same
    // timer: the captain's answer to the review's question.
    const outcomes = ["unchanged", "failed", "unreadable", "unchanged"] as const;
    world.account("acct").renew = () => outcomes[world.renewals.length - 1] ?? "unchanged";
    world.account("sibling").renew = () => "unchanged";
    const fetcher = world.open();
    const reasons: (string | undefined)[] = [];
    for (let at = pacific("16:47:00"); at <= pacific("18:17:00"); at += 5 * MINUTE) {
      world.clock.now = at;
      reasons.push(rowOf((await fetcher("interval")).snapshot, "acct").reason);
    }
    expect(world.renewals.map((renewal) => [renewal.account, renewal.at])).toEqual([
      ["acct", pacific("16:47:00")],
      ["acct", pacific("17:17:00")],
      ["acct", pacific("17:47:00")],
      ["acct", pacific("18:17:00")],
    ]);
    expect(reasons.slice(5, 7)).toEqual(["renewal_unchanged", "renewal_failed"]);
    expect(reasons.slice(11, 13)).toEqual(["renewal_failed", "renewal_unreadable"]);
    expect(reasons.at(-1)).toBe("renewal_unchanged");
    expect(world.sent("acct")).toHaveLength(1);
    expect(world.sent("sibling")).toHaveLength(19);
  });

  it("gives no timer to a renewal that cannot renew this sign-in or one rejected after renewal", async () => {
    for (const outcome of ["no_credential", "unsupported", "withheld", "rewritten"] as const) {
      const world = claudeQuotaWorld(["acct"], pacific("16:47:00"));
      world.answer(() => ({ status: 401 }));
      world.account("acct").renew = () => {
        if (outcome !== "rewritten") return outcome;
        world.account("acct").token = `acct-token-${world.renewals.length + 1}`;
        return "renewed";
      };
      const fetcher = world.open();
      for (let at = pacific("16:47:00"); at <= pacific("18:47:00"); at += 5 * MINUTE) {
        world.clock.now = at;
        await fetcher("interval");
      }
      expect(world.renewals, outcome).toHaveLength(1);
      expect(world.sent("acct"), outcome).toHaveLength(outcome === "rewritten" ? 2 : 1);
    }
  });
});

describe("Claude's wait after a 429", () => {
  it("keeps one account unasked for Retry-After 3600 across a restart while a sibling keeps its pace", async () => {
    const world = claudeQuotaWorld(["limited", "sibling"], pacific("09:00:00"));
    const start = world.clock.now;
    world.answer((account) =>
      account === "limited" && world.sent("limited").length === 0
        ? { status: 429, retryAfter: "3600" }
        : {
            status: 200,
            json: { five_hour: { utilization: 10, resets_at: "2099-01-01T00:00:00Z" } },
          },
    );
    let fetcher = world.open();
    await fetcher("interval");
    expect(world.rows.get("limited")).toEqual({ until: start + HOUR, login: "limited-login" });
    expect(world.rows.has("sibling")).toBe(false);
    for (let minutes = 5; minutes <= 60; minutes += 5) {
      // The app restarts half way through Claude's hour.
      if (minutes === 30) fetcher = world.open();
      world.clock.now = start + minutes * MINUTE;
      const snapshot = (await fetcher("interval")).snapshot;
      if (minutes < 60) expect(rowOf(snapshot, "limited").status).toBe("rate_limited");
    }
    expect(world.sent("limited").map((request) => request.at - start)).toEqual([0, HOUR]);
    expect(world.sent("sibling")).toHaveLength(13);
    expect(world.renewals).toEqual([]);
    // An answer ends the saved wait.
    expect(world.rows.has("limited")).toBe(false);
  });

  it("reads Retry-After as seconds or a date, at least ten minutes and at most a day", () => {
    const now = Date.parse("2026-12-03T17:00:00Z");
    expect(claudeRateLimitWaitMs("Thu, 03 Dec 2026 18:00:00 GMT", now)).toBe(HOUR);
    expect(claudeRateLimitWaitMs("3600", now)).toBe(HOUR);
    expect(claudeRateLimitWaitMs("0", now)).toBe(10 * MINUTE);
    expect(claudeRateLimitWaitMs(undefined, now)).toBe(10 * MINUTE);
    expect(claudeRateLimitWaitMs("Thu, 03 Dec 2026 16:00:00 GMT", now)).toBe(10 * MINUTE);
    expect(claudeRateLimitWaitMs("soon", now)).toBe(10 * MINUTE);
    expect(claudeRateLimitWaitMs("259200", now)).toBe(24 * HOUR);
  });

  it("waits out a date Retry-After before the next unforced ask", async () => {
    const world = claudeQuotaWorld(["acct"], Date.parse("2026-12-03T17:00:00Z"));
    world.answer(() =>
      world.requests.length === 0
        ? { status: 429, retryAfter: "Thu, 03 Dec 2026 18:30:00 GMT" }
        : {
            status: 200,
            json: { five_hour: { utilization: 10, resets_at: "2099-01-01T00:00:00Z" } },
          },
    );
    const fetcher = world.open();
    await fetcher("interval");
    for (let minutes = 5; minutes <= 90; minutes += 5) {
      world.clock.now = Date.parse("2026-12-03T17:00:00Z") + minutes * MINUTE;
      await fetcher("interval");
    }
    expect(world.requests.map((request) => new Date(request.at).toISOString())).toEqual([
      "2026-12-03T17:00:00.000Z",
      "2026-12-03T18:30:00.000Z",
    ]);
  });

  it("lets a person's Recheck ask once per press inside the wait", async () => {
    const world = claudeQuotaWorld(["acct"], pacific("09:00:00"));
    world.answer(() => ({ status: 429, retryAfter: "3600" }));
    const fetcher = world.open();
    await fetcher("interval");
    world.clock.now += MINUTE;
    await fetcher("interval");
    await fetcher("demand");
    await fetcher("demand");
    expect(world.requests).toHaveLength(3);
    expect(world.renewals).toEqual([]);
  });
});

describe("only a 401 renews or holds", () => {
  it("keeps 401, 429 and 403 apart, each account on its own", async () => {
    const world = claudeQuotaWorld(["rejected", "limited", "forbidden"], pacific("09:00:00"));
    const status = { rejected: 401, limited: 429, forbidden: 403 } as Record<string, number>;
    world.answer((account) => ({ status: status[account] ?? 200, retryAfter: "0" }));
    const fetcher = world.open();
    const start = world.clock.now;
    for (let minutes = 0; minutes <= 10; minutes += 5) {
      world.clock.now = start + minutes * MINUTE;
      const snapshot = (await fetcher("interval")).snapshot;
      expect(rowOf(snapshot, "rejected")).toMatchObject({
        status: "unavailable",
        reason: "renewal_unchanged",
        windows: [],
      });
    }
    expect(world.renewals.map((renewal) => renewal.account)).toEqual(["rejected"]);
    expect(world.sent("rejected")).toHaveLength(1);
    expect(world.sent("limited").map((request) => request.at - start)).toEqual([0, 10 * MINUTE]);
    expect(world.sent("forbidden").map((request) => request.at - start)).toEqual([
      0,
      CLAUDE_ASK_INTERVAL_MS,
      2 * CLAUDE_ASK_INTERVAL_MS,
    ]);
    expect(world.rows.has("rejected")).toBe(false);
    expect(world.rows.has("forbidden")).toBe(false);
  });

  it("holds a sign-in rejected again after a renewal that rewrote it, still saying sign in again", async () => {
    const world = claudeQuotaWorld(["acct"], pacific("09:00:00"));
    world.answer(() => ({ status: 401 }));
    world.account("acct").renew = () => {
      world.account("acct").token = "acct-token-2";
      return "renewed";
    };
    const fetcher = world.open();
    const first = (await fetcher("interval")).snapshot;
    expect(rowOf(first, "acct")).toMatchObject({
      status: "auth_required",
      reason: "rejected_after_renewal",
    });
    world.clock.now += 5 * MINUTE;
    const next = (await fetcher("interval")).snapshot;
    expect(rowOf(next, "acct")).toMatchObject({ reason: "rejected_after_renewal" });
    expect(world.requests.map((request) => request.token)).toEqual([
      "acct-token-1",
      "acct-token-2",
    ]);
  });
});

describe("what ends a held rejection", () => {
  const held = async () => {
    const world = claudeQuotaWorld(["acct", "sibling"], pacific("09:00:00"));
    world.answer((_account, token) =>
      token.endsWith("token-1") && token.startsWith("acct")
        ? { status: 401 }
        : {
            status: 200,
            json: { five_hour: { utilization: 10, resets_at: "2099-01-01T00:00:00Z" } },
          },
    );
    const fetcher = world.open();
    await fetcher("interval");
    world.clock.now += 5 * MINUTE;
    await fetcher("interval");
    expect(world.sent("acct")).toHaveLength(1);
    const later = async (reason = "interval") => {
      world.clock.now += 5 * MINUTE;
      return rowOf((await fetcher(reason)).snapshot, "acct");
    };
    return { world, later };
  };

  it("a rewritten saved sign-in", async () => {
    const { world, later } = await held();
    world.account("acct").token = "acct-token-2";
    expect(await later()).toMatchObject({ status: "ok" });
    expect(world.sent("acct").map((request) => request.status)).toEqual([401, 200]);
  });

  it("a turn served on the account, asking once with the same sign-in", async () => {
    const { world, later } = await held();
    world.account("acct").accepted += 1;
    await later();
    await later();
    expect(world.sent("acct").map((request) => request.token)).toEqual([
      "acct-token-1",
      "acct-token-1",
    ]);
    expect(world.renewals.filter((renewal) => renewal.account === "acct")).toHaveLength(2);
  });

  it("another login", async () => {
    const { world, later } = await held();
    world.account("acct").login = "another-login";
    await later();
    expect(world.sent("acct")).toHaveLength(2);
  });

  it("a person's Recheck, which renews first and then asks once", async () => {
    const { world, later } = await held();
    const order: string[] = [];
    world.account("acct").renew = () => {
      order.push(`renew, ${world.sent("acct").length} sent`);
      return "unchanged";
    };
    await later("demand");
    expect(order).toEqual(["renew, 1 sent"]);
    expect(world.sent("acct")).toHaveLength(2);
    // Held again: the next tick sends nothing.
    await later();
    expect(world.sent("acct")).toHaveLength(2);
  });

  it("nothing else: the sibling's pace and answers leave the hold alone", async () => {
    const { world, later } = await held();
    for (let tick = 0; tick < 6; tick += 1) await later();
    expect(world.sent("acct")).toHaveLength(1);
    expect(world.sent("sibling")).toHaveLength(8);
  });

  it("a renewal that could not run is tried again on the next tick, never the request", async () => {
    const world = claudeQuotaWorld(["acct"], pacific("09:00:00"));
    world.answer((_account, token) =>
      token === "acct-token-1"
        ? { status: 401 }
        : {
            status: 200,
            json: { five_hour: { utilization: 10, resets_at: "2099-01-01T00:00:00Z" } },
          },
    );
    let live = true;
    world.account("acct").renew = () => {
      if (live) return "deferred_session";
      world.account("acct").token = "acct-token-2";
      return "renewed";
    };
    const fetcher = world.open();
    const first = (await fetcher("interval")).snapshot;
    expect(rowOf(first, "acct")).toMatchObject({ reason: "renewal_deferred_session" });
    world.clock.now += 5 * MINUTE;
    await fetcher("interval");
    expect(world.sent("acct")).toHaveLength(1);
    expect(world.renewals).toHaveLength(2);
    live = false;
    world.clock.now += 5 * MINUTE;
    const renewed = (await fetcher("interval")).snapshot;
    expect(rowOf(renewed, "acct")).toMatchObject({ status: "ok", reason: "renewal_succeeded" });
    expect(world.sent("acct").map((request) => request.status)).toEqual([401, 200]);
  });
});
