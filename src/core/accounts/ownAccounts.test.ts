import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { REFRESH_TOKEN_LAPSED } from "@shared/credentialHealth";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  seedAccountAuth,
  seedAccountRegistry,
  seedAccountStore,
} from "../../../tests/e2e/accountFixtures";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { absentKeychain } from "../host";
import { PiAccountBackend } from "../pi/piAccountBackend";
import type { QuotaHttp } from "../quota/http";
import { createOwnAccounts } from "./ownAccounts";

// INF-8661 part 10: the home and a computer that runs work build their own
// sign-ins with one function, differing only in whether macOS may ask, so the
// same facts read the same on both. INF-560, the captain's answer: "let the
// row say sign in again when the token has lapsed".
const KIMI = "acct_kimi_lapsed";

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const stop of stops.splice(0)) await stop();
});

/** Kimi Code's sign-in server, refusing the stored refresh token as a lapsed one. */
async function refusingSignInServer(): Promise<{ url: string; refreshes: () => number }> {
  let refreshes = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      if (request.url === "/api/oauth/token") refreshes += 1;
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "invalid_grant" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stops.push(() => new Promise((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, refreshes: () => refreshes };
}

/** A Kimi Code sign-in stored with an access token long expired, as Pi writes one. */
function seedLapsedKimi(dataDir: string): void {
  seedAccountStore(dataDir, "kimi-coding", KIMI);
  seedAccountAuth(dataDir, "kimi-coding", KIMI, {
    "kimi-coding": {
      type: "oauth",
      access: "kimi-old-token",
      refresh: "stub-refresh",
      expires: Date.parse("2026-08-02T00:00:00Z"),
    },
  });
  seedAccountRegistry(dataDir, [
    {
      id: KIMI,
      providerId: "kimi-coding",
      kind: "subscription_oauth",
      label: "Personal",
      enabled: true,
      createdAt: Date.parse("2026-08-01T00:00:00Z"),
    },
  ]);
}

describe.each([
  { computer: "the home", mayAsk: true },
  { computer: "a computer that runs work", mayAsk: false },
])("$computer's own sign-ins", ({ mayAsk }) => {
  it("say sign in again for a Pi account whose refresh token the provider refused, never asking its meter", async () => {
    const signIn = await refusingSignInServer();
    vi.stubEnv("KIMI_CODE_OAUTH_HOST", signIn.url);
    vi.stubEnv("PI_OFFLINE", "1");
    const dataDir = scratchDir("own-accounts-");
    seedLapsedKimi(dataDir);
    const meter: string[] = [];
    const http: QuotaHttp = async (url) => {
      meter.push(url);
      return { status: 500, json: {} };
    };
    // Building the account's runtime starts Pi's catalog refresh, which reads
    // auth.json under its lock after the reading returns; the test ends once
    // it settles so nothing writes into the folder as it is removed.
    let catalogRefreshed!: () => void;
    const settled = new Promise<void>((resolve) => {
      catalogRefreshed = resolve;
    });
    const own = createOwnAccounts({
      paths: { accountsDir: join(dataDir, "accounts") },
      store: {
        pi: new PiAccountBackend({
          modelsPath: join(dataDir, "pi-base", "models.json"),
          onCatalogRefreshed: catalogRefreshed,
        }),
        backends: [],
        packaged: false,
        claudeConfigDir: () => join(dataDir, "claude"),
        rail: "home",
      },
      claude: {
        access: async () => undefined,
        configDir: () => join(dataDir, "claude"),
        keychain: absentKeychain,
        mayAsk,
      },
    });

    const { snapshot } = await own.allowance.sensor({ http })("test");

    expect(snapshot.providers.find((row) => row.accountId === KIMI)).toMatchObject({
      status: "auth_required",
      reason: REFRESH_TOKEN_LAPSED,
      windows: [],
    });
    expect(signIn.refreshes()).toBeGreaterThan(0);
    expect(meter).toEqual([]);
    await settled;
  });
});
