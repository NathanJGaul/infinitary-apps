import type { QuotaSnapshotView } from "@shared/quota";
import { describe, expect, it, vi } from "vitest";
import { runAccountWhere } from "../computers/accountChoice";
import { openInMemoryDatabase } from "../storage/db";
import { DecisionStore } from "../storage/decisionStore";
import { type AccountPool, AccountSelector } from "./accountRouter";
import type { PlacedWorkData } from "./placedWork";
import { type ProjectTasks, projectSides, waitingApart } from "./projectSide";

/** This Mac's project-side reader over its own accounts, as `homeRouting` composes it. */
/** The home's plan-side reader (`startHomeRouting`) over this pool, with no other computer. */
function homeSides(tasks: ProjectTasks, pool: AccountPool) {
  const sides = projectSides(
    tasks,
    runAccountWhere(
      {
        get: (accountId) => pool.list().find((row) => row.id === accountId),
        planSideSync: (accountId) => pool.planSideSync?.(accountId),
      },
      { accountOf: () => undefined, said: () => null },
    ),
  );
  return {
    projectSide: (taskId: string, provider: string) => sides(taskId, provider)?.side,
  };
}

const snapshot = (
  rows: { accountId: string; percent: number | undefined }[],
): QuotaSnapshotView => ({
  generatedAt: "2026-08-17T12:00:00Z",
  fetchedAt: Date.parse("2026-08-17T12:00:00Z"),
  providers: rows.map((row) => ({
    provider: "codex",
    label: "Codex",
    accountId: row.accountId,
    accountLabel: row.accountId,
    status: "ok" as const,
    stale: false,
    windows:
      row.percent === undefined
        ? []
        : [{ id: "weekly", label: "weekly", percentRemaining: row.percent }],
  })),
});

function pool(
  accounts: {
    id: string;
    enabled?: boolean;
    connected?: boolean;
    withheld?: string;
    lastSelectedAt?: number;
  }[],
  pinned?: string,
): AccountPool & { marked: string[] } {
  const marked: string[] = [];
  return {
    marked,
    list: (providerId?: string) =>
      accounts
        .filter(() => providerId === undefined || providerId === "openai-codex")
        .map((account) => ({
          id: account.id,
          providerId: "openai-codex",
          label: account.id,
          enabled: account.enabled ?? true,
          ...(account.lastSelectedAt !== undefined
            ? { lastSelectedAt: account.lastSelectedAt }
            : {}),
        })),
    pinnedAccount: () => pinned,
    connectedSync: (accountId) => accounts.find((account) => account.id === accountId)?.connected,
    withheldReason: (accountId) => accounts.find((account) => account.id === accountId)?.withheld,
    markSelected: (accountId) => {
      marked.push(accountId);
    },
  };
}

describe("AccountSelector", () => {
  // INF-5438 round 6 finding 9: a wait for a model compares what a pick reads
  // of each account - here one account's window for one model, spent and
  // then recovered - so the wait ends when that account can serve again.
  it("reads one account's window for one model recovering as a change, as the pick does", async () => {
    const reading = (percent: number): QuotaSnapshotView => {
      const view = snapshot([{ accountId: "acct_a", percent: 80 }]);
      const row = view.providers[0];
      if (!row) throw new Error("no row");
      row.windows = [
        ...row.windows,
        { id: "model:gpt-6.1-terra:7d", label: "Terra weekly", percentRemaining: percent },
      ];
      return view;
    };
    let latest = reading(0);
    const selector = new AccountSelector({
      pool: pool([{ id: "acct_a" }]),
      quota: { latest: () => latest },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(openInMemoryDatabase()),
    });
    const spent = selector.servingState();
    latest = reading(0);
    expect(selector.servingState()).toBe(spent);
    latest = reading(40);
    expect(selector.servingState()).not.toBe(spent);
  });

  // INF-5438 round 8 finding 9: an account whose allowance is spent does not
  // serve a model now, as a pick reads it, and serves it again once it recovers.
  it("reads an account with spent allowance as serving nothing now", () => {
    let percent = 0;
    const selector = new AccountSelector({
      pool: pool([{ id: "acct_a" }]),
      quota: { latest: () => snapshot([{ accountId: "acct_a", percent }]) },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(openInMemoryDatabase()),
    });
    const terra = { provider: "openai-codex", id: "gpt-6.1-terra" };
    expect(selector.servesNow("acct_a", terra)).toBe(false);
    percent = 40;
    expect(selector.servesNow("acct_a", terra)).toBe(true);
  });

  it("selects the best-headroom account at spawn and records the decision", async () => {
    const db = openInMemoryDatabase();
    const accounts = pool([{ id: "acct_a" }, { id: "acct_b" }]);
    const selector = new AccountSelector({
      pool: accounts,
      quota: {
        latest: () =>
          snapshot([
            { accountId: "acct_a", percent: 20 },
            { accountId: "acct_b", percent: 70 },
          ]),
      },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(db),
    });
    const chosen = await selector.selectForSpawn("task-1", "openai-codex");
    expect(chosen).toBe("acct_b");
    expect(accounts.marked).toEqual(["acct_b"]);
    const row = db
      .prepare("SELECT provider, account_id, reasons_json FROM account_decisions WHERE task_id = ?")
      .get("task-1") as { provider: string; account_id: string; reasons_json: string };
    expect(row.provider).toBe("openai-codex");
    expect(row.account_id).toBe("acct_b");
    expect(JSON.parse(row.reasons_json).join(" ")).toContain("most headroom");
  });

  it("binds only an account of the provider whose sign-in lists the routed model", async () => {
    const db = openInMemoryDatabase();
    const accounts = pool([{ id: "acct_a" }, { id: "acct_b" }]);
    const selector = new AccountSelector({
      pool: accounts,
      // The roomier account's plan does not list Terra; the other's does.
      quota: {
        latest: () =>
          snapshot([
            { accountId: "acct_a", percent: 20 },
            { accountId: "acct_b", percent: 70 },
          ]),
      },
      accountModels: () => [
        { accountId: "acct_a", models: [{ provider: "openai-codex", id: "gpt-6.1-terra" }] },
        { accountId: "acct_b", models: [{ provider: "openai-codex", id: "gpt-6.1-sol" }] },
      ],
      flagshipAccountId: () => null,
      decisions: new DecisionStore(db),
    });
    const pick = await selector.pickForSpawn("task-1", "openai-codex", { model: "gpt-6.1-terra" });
    expect(pick.accountId).toBe("acct_a");
    // Nothing is written until the move that uses it commits.
    expect(accounts.marked).toEqual([]);
    pick.record();
    pick.selected();
    expect(accounts.marked).toEqual(["acct_a"]);
    expect(await selector.selectForSpawn("task-2", "openai-codex", { model: "gpt-6.1-sol" })).toBe(
      "acct_b",
    );
  });

  it("prefers an account whose list confirms the routed model over one with no list", async () => {
    const db = openInMemoryDatabase();
    const accounts = pool([{ id: "acct_a" }, { id: "acct_b" }]);
    const selector = new AccountSelector({
      pool: accounts,
      // The roomier account has read no list yet; the other's lists Terra.
      quota: {
        latest: () =>
          snapshot([
            { accountId: "acct_a", percent: 70 },
            { accountId: "acct_b", percent: 20 },
          ]),
      },
      accountModels: () => [
        { accountId: "acct_b", models: [{ provider: "openai-codex", id: "gpt-6.1-terra" }] },
      ],
      flagshipAccountId: () => null,
      decisions: new DecisionStore(db),
    });
    expect(
      await selector.selectForSpawn("task-1", "openai-codex", { model: "gpt-6.1-terra" }),
    ).toBe("acct_b");
    // With no account confirming the model, the one with no list still serves.
    expect(await selector.selectForSpawn("task-2", "openai-codex", { model: "gpt-6.1-luna" })).toBe(
      "acct_a",
    );
  });

  // INF-443 piece 2: the record shows each account's reading and fate.
  it("saves every account's reading and what became of it", async () => {
    const db = openInMemoryDatabase();
    const selector = new AccountSelector({
      pool: pool([{ id: "acct_a" }, { id: "acct_b" }, { id: "acct_c", enabled: false }]),
      quota: {
        latest: () =>
          snapshot([
            { accountId: "acct_a", percent: 20 },
            { accountId: "acct_b", percent: 70 },
          ]),
      },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(db),
    });
    await selector.selectForSpawn("task-1", "openai-codex");
    const row = db
      .prepare("SELECT facts_json FROM decisions WHERE kind = 'account' AND task_id = ?")
      .get("task-1") as { facts_json: string };
    expect(JSON.parse(row.facts_json)).toEqual({
      kind: "account-candidates",
      candidates: [
        { accountId: "acct_a", label: "acct_a", percentRemaining: 20, status: "eligible" },
        { accountId: "acct_b", label: "acct_b", percentRemaining: 70, status: "picked" },
        { accountId: "acct_c", label: "acct_c", status: "skipped: disabled" },
      ],
    });
  });

  it("returns undefined when the provider has no accounts (base runtime serves)", async () => {
    const selector = new AccountSelector({
      pool: pool([]),
      quota: { latest: () => undefined },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(openInMemoryDatabase()),
    });
    expect(await selector.selectForSpawn("task-1", "openai-codex")).toBeUndefined();
  });

  it("protects the flagship account from crewmate selection", async () => {
    const selector = new AccountSelector({
      pool: pool([{ id: "acct_flag" }, { id: "acct_b" }]),
      quota: {
        latest: () =>
          snapshot([
            { accountId: "acct_flag", percent: 90 },
            { accountId: "acct_b", percent: 25 },
          ]),
      },
      flagshipAccountId: () => "acct_flag",
      decisions: new DecisionStore(openInMemoryDatabase()),
    });
    expect(await selector.selectForSpawn("task-1", "openai-codex")).toBe("acct_b");
  });

  it("keeps a healthy recorded account at resume without a new decision", async () => {
    const db = openInMemoryDatabase();
    const selector = new AccountSelector({
      pool: pool([{ id: "acct_a", connected: true }]),
      quota: { latest: () => undefined },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(db),
    });
    const result = await selector.reselectForResume("task-1", "acct_a");
    expect(result).toEqual({ accountId: "acct_a", changed: false });
    expect(db.prepare("SELECT COUNT(*) AS n FROM account_decisions").get()).toEqual({ n: 0 });
  });

  it("re-selects a sibling at resume when the recorded account is gone", async () => {
    const db = openInMemoryDatabase();
    db.prepare(
      "INSERT INTO decisions (kind, task_id, provider, model, bucket, reasons_json, at) VALUES ('routing', ?, ?, ?, ?, ?, ?)",
    ).run("task-1", "openai-codex", "gpt-5.5", "medium", "[]", Date.now());
    const selector = new AccountSelector({
      pool: pool([{ id: "acct_b", connected: true }]),
      quota: { latest: () => snapshot([{ accountId: "acct_b", percent: 50 }]) },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(db),
    });
    const result = await selector.reselectForResume("task-1", "acct_removed");
    expect({ accountId: result.accountId, changed: result.changed }).toEqual({
      accountId: "acct_b",
      changed: true,
    });
    // The pick is written only once the resumed conversation is accepted.
    const picks = () =>
      db.prepare("SELECT account_id FROM decisions WHERE kind = 'account'").all() as {
        account_id: string;
      }[];
    expect(picks()).toEqual([]);
    result.record?.();
    expect(picks()).toEqual([{ account_id: "acct_b" }]);
  });

  it("reports a change with no replacement when nothing can serve the resume", async () => {
    const db = openInMemoryDatabase();
    const selector = new AccountSelector({
      pool: pool([]),
      quota: { latest: () => undefined },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(db),
    });
    expect(await selector.reselectForResume("task-1", "acct_removed")).toEqual({ changed: true });
    expect(vi.isMockFunction(selector.selectForSpawn)).toBe(false);
  });
});

/**
 * The cut-off contract (W1 S7): an account withheld by a fact beside its
 * credential - a standing cut-off, a missing client - is out of the running,
 * and the spawn's account row says why, even when it belongs to a provider
 * routing never reached because the pool had already dropped its models.
 */
describe("an account withheld from serving", () => {
  it("is skipped with its reason, and a withheld account elsewhere is named too", async () => {
    const db = openInMemoryDatabase();
    const accounts = pool([
      { id: "acct_held", connected: true, withheld: "refused" },
      { id: "acct_ok", connected: true },
    ]);
    const claude = {
      id: "acct_claude",
      providerId: "anthropic-claude",
      label: "Claude",
      enabled: true,
    };
    const selector = new AccountSelector({
      pool: {
        ...accounts,
        list: (providerId?: string) =>
          providerId === undefined
            ? [...accounts.list(), claude]
            : providerId === claude.providerId
              ? [claude]
              : accounts.list(providerId),
        withheldReason: (accountId) =>
          accountId === claude.id ? "signed_out" : accounts.withheldReason(accountId),
      },
      quota: {
        latest: () =>
          snapshot([
            { accountId: "acct_held", percent: 95 },
            { accountId: "acct_ok", percent: 20 },
          ]),
      },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(db),
    });

    expect(await selector.selectForSpawn("task-1", "openai-codex")).toBe("acct_ok");
    const [row] = db
      .prepare("SELECT reasons_json FROM account_decisions WHERE task_id = ?")
      .all("task-1") as { reasons_json: string }[];
    expect(JSON.parse(row?.reasons_json ?? "[]")).toEqual(
      expect.arrayContaining([
        "skipped acct_held: withheld (refused)",
        "skipped Claude (anthropic-claude): withheld (signed_out)",
      ]),
    );
  });
});

/**
 * A subscription with no quota reading anywhere must still be selectable.
 * Unknown quota is not zero quota - reading it as empty would bench a whole
 * subscription that is probably fine. OpenRouter is the standing example:
 * Infinitary reads no allowance for it.
 */
describe("selecting an account of a provider with no quota reading at all", () => {
  function openRouterPool(ids: string[]): AccountPool & { marked: string[] } {
    const marked: string[] = [];
    return {
      marked,
      list: (providerId?: string) =>
        ids
          .filter(() => providerId === undefined || providerId === "openrouter")
          .map((id) => ({ id, providerId: "openrouter", label: id, enabled: true })),
      pinnedAccount: () => undefined,
      connectedSync: () => true,
      withheldReason: () => undefined,
      markSelected: (accountId) => {
        marked.push(accountId);
      },
    };
  }

  it("still binds one, and records that the choice had no headroom to compare", async () => {
    const db = openInMemoryDatabase();
    const accounts = openRouterPool(["acct_or1", "acct_or2"]);
    const selector = new AccountSelector({
      pool: accounts,
      // The snapshot has no OpenRouter rows at all, because nothing measures it.
      quota: { latest: () => snapshot([]) },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(db),
    });

    const chosen = await selector.selectForSpawn("task-or", "openrouter");
    expect(chosen).toBeDefined();
    expect(accounts.marked).toEqual([chosen]);
    const [row] = db
      .prepare("SELECT account_id, reasons_json FROM account_decisions WHERE task_id = ?")
      .all("task-or") as { account_id: string; reasons_json: string }[];
    expect(row?.account_id).toBe(chosen);
    // The "why this account" record still says something a person can read.
    expect(JSON.parse(row?.reasons_json ?? "[]").length).toBeGreaterThan(0);
  });
});

// The captain's claude-seat-mix answer: work moves between accounts of one
// side by itself, and only the captain's click crosses to the other.
describe("AccountSelector keeps work and personal plans apart", () => {
  const sides: Record<string, "work" | "personal"> = {
    seat: "work",
    max: "personal",
    pro: "personal",
  };
  const sided = (pinned?: string) => ({
    ...pool([{ id: "seat" }, { id: "max" }, { id: "pro", lastSelectedAt: 5 }], pinned),
    planSideSync: (accountId: string) => sides[accountId],
  });
  const selector = (
    accountPool: AccountPool,
    flagship: string | null,
    percents: (number | undefined)[],
  ) =>
    new AccountSelector({
      pool: accountPool,
      quota: {
        latest: () =>
          snapshot([
            { accountId: "seat", percent: percents[0] },
            { accountId: "max", percent: percents[1] },
            { accountId: "pro", percent: percents[2] },
          ]),
      },
      flagshipAccountId: () => flagship,
      decisions: new DecisionStore(openInMemoryDatabase()),
    });

  it("stays on the first mate's side when nothing is pinned", async () => {
    const picked = await selector(sided(), "max", [95, 10, 40]).selectForSpawn(
      "t1",
      "openai-codex",
    );
    expect(picked).toBe("pro");
  });

  // Review finding F4: once the side has no room the task waits there. No
  // account on the other side is bound, and routing ranks the model by the
  // spent pin, so it reads that allowance spent and holds the work.
  it("stays on the pinned account's side once the pin is spent", async () => {
    const accounts = selector(sided("seat"), null, [0, 30, 60]);
    const picked = await accounts.selectForSpawn("t1", "openai-codex");
    expect(picked).toBeUndefined();
    const placed: PlacedWorkData = {
      work: [],
      samples: [],
      readings: snapshot([
        { accountId: "seat", percent: 0 },
        { accountId: "max", percent: 30 },
        { accountId: "pro", percent: 60 },
      ]).providers,
    };
    expect(accounts.crewAccount("openai-codex", "gpt-5.5", placed, "t1")).toBe("seat");
  });

  // The captain's keep-apart answer: a project keeps to the kind of plan its
  // work first ran on, a work seat or a personal plan.
  it("keeps each project on the side its earlier task ran on, and a new project on the pin's", async () => {
    const hour = 3_600_000;
    const task = (id: string, projectId: string, accountId: string | null, startedAt: number) => ({
      id,
      projectId,
      accountId,
      createdAt: startedAt - hour,
      startedAt: accountId ? startedAt : null,
    });
    const records = [
      task("task-acme-1", "project-acme", "max", 1 * hour),
      task("task-acme-2", "project-acme", "seat", 2 * hour),
      task("task-home-1", "project-home", "max", 3 * hour),
      task("task-acme-3", "project-acme", null, 4 * hour),
      task("task-home-2", "project-home", null, 5 * hour),
      task("task-new-1", "project-new", null, 6 * hour),
    ];
    const tasks = {
      get: (id: string) => records.find((row) => row.id === id),
      ranInProject: (projectId: string) => records.filter((row) => row.projectId === projectId),
      onChange: () => () => {},
    };
    const accountPool = sided("pro");
    const pick = (taskId: string, percents: number[]) =>
      new AccountSelector({
        pool: accountPool,
        quota: {
          latest: () =>
            snapshot([
              { accountId: "seat", percent: percents[0] },
              { accountId: "max", percent: percents[1] },
              { accountId: "pro", percent: percents[2] },
            ]),
        },
        flagshipAccountId: () => null,
        decisions: new DecisionStore(openInMemoryDatabase()),
        projectSide: homeSides(tasks, accountPool).projectSide,
      }).selectForSpawn(taskId, "openai-codex");
    // The pinned personal plan is spent; each project still keeps its side.
    expect(await pick("task-acme-3", [20, 90, 0])).toBe("seat");
    expect(await pick("task-home-2", [90, 20, 0])).toBe("max");
    expect(await pick("task-new-1", [90, 20, 0])).toBe("max");
  });

  // The captain's keep-apart answer and review finding F4: work waiting to
  // start on its project's spent side is the switch card's to move, the
  // click moves it across, and the project then follows where it ran.
  it("moves waiting work across on the captain's click, and its project follows where it ran", async () => {
    const hour = 3_600_000;
    const records = [
      {
        id: "task-1",
        projectId: "project-acme",
        accountId: "max" as string | null,
        startedAt: hour,
      },
      {
        id: "task-2",
        projectId: "project-acme",
        accountId: null as string | null,
        startedAt: null,
      },
      {
        id: "task-3",
        projectId: "project-acme",
        accountId: null as string | null,
        startedAt: null,
      },
    ].map((row) => ({
      ...row,
      createdAt: 0,
      startedAt: row.startedAt as number | null,
      deviceId: null,
      gate: { kind: "quota-reset" as const, ref: "bucket:medium" },
    }));
    const listeners: (() => void)[] = [];
    const tasks = {
      get: (id: string) => records.find((row) => row.id === id),
      ranInProject: (projectId: string) => records.filter((row) => row.projectId === projectId),
      onChange: (listener: () => void) => {
        listeners.push(listener);
        return () => {};
      },
    };
    const accountPool = sided();
    let percents = [80, 0, 0];
    const { projectSide } = homeSides(tasks, accountPool);
    const accounts = new AccountSelector({
      pool: accountPool,
      quota: {
        latest: () =>
          snapshot([
            { accountId: "seat", percent: percents[0] },
            { accountId: "max", percent: percents[1] },
            { accountId: "pro", percent: percents[2] },
          ]),
      },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(openInMemoryDatabase()),
      projectSide,
    });
    const waiting = (from: string) =>
      waitingApart(records, (id, account) => accounts.waitsApartOn(id, account), from).map(
        (row) => row.id,
      );
    // Every personal plan is spent: both waiting tasks wait on the project's
    // personal account, and neither binds the work seat by itself.
    expect(waiting("max")).toEqual(["task-2", "task-3"]);
    expect(await accounts.selectForSpawn("task-2", "openai-codex")).toBeUndefined();
    // The captain's click on the switch card moves the work across.
    for (const id of waiting("max")) accounts.cross(id, "seat");
    expect(waiting("max")).toEqual([]);
    expect(await accounts.selectForSpawn("task-2", "openai-codex")).toBe("seat");
    // It ran on the seat; once the personal plans have room again, the
    // project's next task keeps to the work side its newest task ran on.
    const [, moved, unstarted] = records;
    if (!moved || !unstarted) throw new Error("The record lists both waiting tasks.");
    moved.accountId = "seat";
    moved.startedAt = 2 * hour;
    for (const listener of listeners) listener();
    percents = [80, 90, 90];
    records.push({ ...unstarted, id: "task-4" });
    for (const listener of listeners) listener();
    expect(await accounts.selectForSpawn("task-4", "openai-codex")).toBe("seat");
  });

  // INF-8296's plan: work off an account that ran out goes to the same side's
  // most room, then an account with no reading, never one still held spent.
  it("moves work that ran out to the same side's most room, then to an unread account", () => {
    expect(selector(sided(), null, [95, 0, 40]).runOutTarget("openai-codex", "max")).toBe("pro");
    expect(selector(sided(), null, [95, 0, undefined]).runOutTarget("openai-codex", "max")).toBe(
      "pro",
    );
    // A spent allowance the pool still holds on "pro", whatever its reading says.
    expect(
      selector({ ...sided(), heldSpent: (id) => id === "pro" }, null, [95, 0, 40]).runOutTarget(
        "openai-codex",
        "max",
      ),
    ).toBeUndefined();
    expect(selector(sided(), null, [95, 0, 0]).runOutTarget("openai-codex", "max")).toBeUndefined();
  });

  it("offers the captain room on either side, never on the account work waits on", () => {
    expect(selector(sided(), "max", [95, 0, 0]).roomElsewhere("openai-codex", "pro")).toEqual({
      accountId: "seat",
      side: "work",
    });
    // The spent account is never its own room, even reading the most left.
    expect(selector(sided(), null, [95, 40, 0]).roomElsewhere("openai-codex", "seat")).toEqual({
      accountId: "max",
      side: "personal",
    });
  });
});
