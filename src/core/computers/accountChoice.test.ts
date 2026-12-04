import type { AccountView } from "@shared/accounts";
import type { ComputerSignIns } from "@shared/signIns";
import { describe, expect, it } from "vitest";
import { computerSelectors } from "../../../tests/helpers/accountSelectors";
import { accountKey } from "../placed/placedAccounts";
import type { AccountDecisionInput } from "../storage/decisionStore";
import { AccountSelectors, SelectionMarks } from "./accountChoice";

/**
 * The captain's answers on the plan for more than one Claude subscription
 * (claude-seat-mix "keep-apart": work moves by itself only between plans of
 * one kind, and a card offers the switch across; claude-midtask "stay": a
 * spent account's work waits, and a card offers the move), applied on a
 * computer that runs work by the same selector this Mac's own accounts use
 * (INF-8661 part 3), and the comparison a start there records (INF-8747:
 * every candidate, why each was skipped, and why the winner won).
 */

const NOW = Date.parse("2026-12-03T12:00:00Z");
const DEVICE = "mac-mini";
const PROVIDER = "anthropic-claude";
const OPUS = "claude-opus-5-5";

function claude(id: string, extra: Partial<AccountView> = {}): AccountView {
  return {
    id,
    providerId: PROVIDER,
    kind: "subscription_oauth",
    label: `${id}@example.com`,
    enabled: true,
    connected: true,
    pinned: false,
    createdAt: 1,
    claudeLogin: "own-folder",
    ...extra,
  };
}

/** A Claude allowance reading there, with a five-hour window at `percentRemaining`. */
function reading(accountId: string, percentRemaining: number) {
  return {
    provider: "claude",
    label: "Claude",
    accountId,
    status: "ok" as const,
    stale: false,
    windows: [
      {
        id: "five_hour",
        label: "5h",
        percentRemaining,
        resetsAtMs: NOW + 3_600_000,
        windowSeconds: 5 * 3600,
      },
    ],
  };
}

function there(accounts: AccountView[], room: Record<string, number>): ComputerSignIns {
  return {
    providers: [],
    accounts,
    quota: {
      generatedAt: new Date(NOW).toISOString(),
      fetchedAt: NOW,
      providers: Object.entries(room).map(([id, percent]) => reading(id, percent)),
    },
    served: accounts.map((account) => ({
      accountId: account.id,
      models: [{ provider: PROVIDER, id: OPUS }],
    })),
  };
}

/** Every computer's selectors over one report, the project having last run on `ran` there. */
function selectorsFor(signIns: ComputerSignIns, ran?: string) {
  const base = computerSelectors(() => signIns, { now: () => NOW });
  const recorded: AccountDecisionInput[] = [];
  const decisions = {
    recordAccount: (input: AccountDecisionInput) => recorded.push(input),
    latestRouting: () => undefined,
  };
  const side = ran ? signIns.accounts.find((account) => account.id === ran)?.planSide : undefined;
  const crossings = new Map<string, string>();
  const selectors = new AccountSelectors({
    home: base.at(null),
    said: () => signIns,
    projectSide: () =>
      ran && side ? { account: accountKey(DEVICE, ran), providerId: PROVIDER, side } : undefined,
    decisions,
    marks: new SelectionMarks(() => NOW),
    crossings,
    now: () => NOW,
  });
  return { selectors, recorded };
}

describe("keeping a project's work to one plan side on a computer", () => {
  const seat = claude("seat", { planSide: "work" });
  const max = claude("max", { planSide: "personal" });

  it("binds the side's own account there even when the other side has more room", () => {
    const { selectors } = selectorsFor(there([seat, max], { seat: 20, max: 90 }), "seat");
    const at = selectors.at(DEVICE);
    expect(at.crewAccount(PROVIDER, OPUS, undefined, "task")).toBe("seat");
    expect(at.offers("max", "task")).toBe(false);
    expect(at.offers("seat", "task")).toBe(true);
  });

  it("keeps an account whose row names no side, as an older computer's does", () => {
    const unsaid = claude("older");
    const { selectors } = selectorsFor(
      there([seat, unsaid, max], { seat: 0, older: 30, max: 90 }),
      "seat",
    );
    const at = selectors.at(DEVICE);
    expect(at.offers("older", "task")).toBe(true);
    expect(at.offers("max", "task")).toBe(false);
    expect(at.crewAccount(PROVIDER, OPUS, undefined, "task")).toBe("older");
  });

  it("waits apart on the spent side's account there until the captain moves the work across", () => {
    const spentSeat = claude("seat", {
      planSide: "work",
      cutOff: { class: "no_headroom", since: NOW - 60_000, resetsAt: NOW + 3_600_000 },
    });
    const { selectors } = selectorsFor(there([spentSeat, max], { seat: 40, max: 90 }), "seat");
    expect(selectors.waitsApartOn("task", DEVICE, accountKey(DEVICE, "seat"))).toBe(true);
    // Another computer's account, or this Mac's, is not the one it waits on.
    expect(selectors.waitsApartOn("task", "other-computer", accountKey(DEVICE, "seat"))).toBe(
      false,
    );
    selectors.cross("task", accountKey(DEVICE, "max"));
    expect(selectors.waitsApartOn("task", DEVICE, accountKey(DEVICE, "seat"))).toBe(false);
    expect(selectors.at(DEVICE).crewAccount(PROVIDER, OPUS, undefined, "task")).toBe("max");
  });
});

describe("where work waiting on a spent account there could move", () => {
  const spent = claude("max", {
    planSide: "personal",
    cutOff: { class: "no_headroom", since: NOW - 60_000, resetsAt: NOW + 3_600_000 },
  });

  it("moves by itself only to an account of the same side, and the card offers the rule's pick across", () => {
    const signIns = there(
      [spent, claude("seat", { planSide: "work" }), claude("pro", { planSide: "personal" })],
      { max: 0, seat: 95, pro: 40 },
    );
    const at = selectorsFor(signIns).selectors.at(DEVICE);
    expect(at.runOutTarget(PROVIDER, "max", OPUS)).toBe("pro");
    expect(at.roomElsewhere(PROVIDER, "max")).toEqual({ accountId: "seat", side: "work" });
  });

  it("moves nowhere by itself when only the other side has room", () => {
    const signIns = there([spent, claude("seat", { planSide: "work" })], { max: 0, seat: 95 });
    const at = selectorsFor(signIns).selectors.at(DEVICE);
    expect(at.runOutTarget(PROVIDER, "max", OPUS)).toBeUndefined();
    expect(at.roomElsewhere(PROVIDER, "max")?.accountId).toBe("seat");
  });

  it("offers nothing when no other account there serves with allowance left", () => {
    const signIns = there(
      [spent, claude("pro", { planSide: "personal" }), claude("off", { enabled: false })],
      { max: 0, pro: 0, off: 90 },
    );
    const at = selectorsFor(signIns).selectors.at(DEVICE);
    expect(at.runOutTarget(PROVIDER, "max", OPUS)).toBeUndefined();
    expect(at.roomElsewhere(PROVIDER, "max")).toBeUndefined();
  });
});

describe("what a start on a computer records", () => {
  it("records every account there, why each was skipped and why the winner won, by its key there", async () => {
    const signIns = there(
      [
        claude("room"),
        claude("low"),
        claude("off", { enabled: false }),
        claude("out", { needsReauth: true }),
        claude("noclient", { detail: "Claude Code is not installed on this Mac." }),
      ],
      { room: 80, low: 10 },
    );
    const { selectors, recorded } = selectorsFor(signIns);
    const accountId = await selectors.at(DEVICE).selectForSpawn("task", PROVIDER, { model: OPUS });
    expect(accountId).toBe("room");
    expect(recorded).toHaveLength(1);
    const [row] = recorded;
    expect(row?.accountId).toBe("room@mac-mini");
    expect(row?.facts).toMatchObject({ kind: "account-candidates", computer: DEVICE });
    const statuses =
      row?.facts?.kind === "account-candidates"
        ? row.facts.candidates.map((candidate) => [candidate.accountId, candidate.status])
        : [];
    expect(statuses).toEqual([
      ["room@mac-mini", "picked"],
      ["low@mac-mini", "eligible"],
      ["off@mac-mini", "skipped: disabled"],
      ["out@mac-mini", "skipped: needs sign in"],
      ["noclient@mac-mini", "skipped: withheld (Claude Code is not installed on this Mac.)"],
    ]);
    expect(row?.reasons.some((reason) => reason.startsWith("picked room@example.com"))).toBe(true);
  });
});
