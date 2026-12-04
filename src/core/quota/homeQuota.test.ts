import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { type AccountBackend, statusFromHealth } from "../accounts/accountBackend";
import { createOwnAccounts } from "../accounts/ownAccounts";
import { CLAUDE_HAIKU_CATALOG_VERSION, type ClaudeModelRow } from "../claude/claudeModelCatalog";
import { acquireSessionLease, resetStoreLeasesForTest } from "../claude/claudeStoreLease";
import { absentKeychain } from "../host";
import { openInMemoryDatabase } from "../storage/db";
import { CLAUDE_ASK_INTERVAL_MS } from "./fetchQuota";
import { startHomeQuota } from "./homeQuota";

// No allowance request leaves the test: Claude's usage answers as its
// recorded shape does, and every other request is refused.
vi.mock("./http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./http")>();
  return {
    ...actual,
    createQuotaHttp: () => async (url: string) =>
      url === "https://api.anthropic.com/api/oauth/usage"
        ? {
            status: 200,
            json: {
              five_hour: {
                utilization: 27,
                resets_at: new Date(Date.now() + 2 * 3_600_000).toISOString(),
              },
            },
          }
        : { status: 503 },
  };
});

afterEach(() => resetStoreLeasesForTest());

const bridge = { prompt: async () => "answer", notify: () => {}, openExternal: async () => {} };

const ROWS: ClaudeModelRow[] = [
  { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5" },
  { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet 5.5" },
];

/**
 * The home's wiring as the app makes it (src/core/services.ts): a list read
 * that settles rebuilds the catalog and pushes the snapshot again, and a
 * deferred list read is tried again at each allowance read. Two Claude
 * accounts, each with its own store, both held by a session.
 */
async function heldHome(options: { held?: boolean; plan?: string } = {}) {
  const dir = scratchDir("infinitary-home-quota-");
  const claude: AccountBackend = {
    id: "claude",
    authTypes: () => ["oauth"],
    login: async () => {},
    logout: async () => undefined,
    health: async () => ({
      state: "healthy",
      authType: "oauth",
      stamp: { login: "login", written: "file:1", client: CLAUDE_HAIKU_CATALOG_VERSION },
    }),
    renew: async () => ({ outcome: "renewed" }),
    status: async () => statusFromHealth({ state: "healthy", authType: "oauth" }),
    binding: (account) => ({ via: "own-folder", configDir: join(dir, account.accountId) }),
  };
  const reads: string[] = [];
  let pushes = 0;
  let onSettled = () => {};
  const store = createOwnAccounts({
    paths: { accountsDir: join(dir, "accounts") },
    store: {
      backends: [claude],
      packaged: false,
      claudeConfigDir: () => join(dir, "default"),
      claudeList: {
        read: async (configDir) => {
          reads.push(configDir);
          return ROWS;
        },
        clientVersion: async () => CLAUDE_HAIKU_CATALOG_VERSION,
      },
      rail: { protectedIds: () => [] },
      onSettled: () => onSettled(),
    },
    claude: {
      access: async () => undefined,
      configDir: () => join(dir, "default"),
      keychain: absentKeychain,
      mayAsk: true,
    },
  });
  const first = await store.vault.add(CLAUDE_PROVIDER_ID, "oauth", bridge);
  const second = await store.vault.add(CLAUDE_PROVIDER_ID, "oauth", bridge);
  const ids = [first.id, second.id];
  // Each account's login, as Claude Code saves it in the account's own folder.
  const login = (accountId: string, plan: string) => {
    mkdirSync(join(dir, accountId), { recursive: true });
    writeFileSync(
      join(dir, accountId, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: `access-${accountId}`,
          expiresAt: Date.now() + 3_600_000,
          subscriptionType: plan,
        },
      }),
    );
  };
  if (options.plan) for (const id of ids) login(id, options.plan);
  const releases =
    options.held === false
      ? []
      : [
          await acquireSessionLease(join(dir, first.id)),
          await acquireSessionLease(join(dir, second.id)),
        ];
  const home = startHomeQuota({
    standIns: {},
    db: openInMemoryDatabase(),
    own: store,
    auth: { catalogModels: () => [] } as never,
    broadcast: () => {
      pushes += 1;
    },
  });
  // A cap on pushes, so a wiring that loops fails this test instead of hanging it.
  onSettled = () => {
    if (pushes < 100) home.quota.recatalog();
  };
  return { store, home, reads, pushes: () => pushes, releases, ids, login, dir };
}

/** Lets every promise the reads chained settle; a loop on microtasks alone never stops. */
async function settle() {
  for (let turn = 0; turn < 50; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

// INF-8671 review: a deferred read's settle pushes the snapshot again, so a
// retry started from the push started itself, and two held stores read in
// turn froze the core.
describe("a list read a session's hold deferred", () => {
  it("is tried again once per allowance read, never by the push its own settle makes", async () => {
    const home = await heldHome();
    await home.home.quota.refresh("startup");
    // A Settings open reads one account, then the other: each read is
    // deferred and its settle pushes the snapshot, and nothing starts again.
    await home.store.served.refresh(home.ids[0] as string);
    await home.store.served.refresh(home.ids[1] as string);
    await settle();
    expect(home.pushes()).toBe(3);

    // The next allowance read pushes once and tries both again, each settle
    // pushing once.
    await home.home.quota.refresh("interval");
    await settle();
    expect(home.pushes()).toBe(6);
    expect(home.reads).toEqual([]);

    home.releases[0]?.();
    await home.home.quota.refresh("interval");
    await settle();
    expect(home.reads).toHaveLength(1);
  });
});

// INF-8664's approved plan, part 2: an allowance reading naming another plan
// than the account's previous reading reads that account's list once.
describe("a Claude account's plan", () => {
  it("reads the account's list once when a reading names a new plan, and not for the first or an unchanged one", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const home = await heldHome({ held: false, plan: "pro" });
      const [changed, kept] = home.ids as [string, string];
      const readsOf = (accountId: string) =>
        home.reads.filter((folder) => folder === join(home.dir, accountId)).length;
      await home.home.quota.refresh("startup");
      await settle();
      expect([readsOf(changed), readsOf(kept)]).toEqual([0, 0]);

      // Past Claude's ask interval, so each account is read again.
      home.login(changed, "max");
      vi.setSystemTime(Date.now() + CLAUDE_ASK_INTERVAL_MS);
      await home.home.quota.refresh("interval");
      await settle();
      expect([readsOf(changed), readsOf(kept)]).toEqual([1, 0]);

      vi.setSystemTime(Date.now() + CLAUDE_ASK_INTERVAL_MS);
      await home.home.quota.refresh("interval");
      await settle();
      expect([readsOf(changed), readsOf(kept)]).toEqual([1, 0]);
    } finally {
      vi.useRealTimers();
    }
  });
});
