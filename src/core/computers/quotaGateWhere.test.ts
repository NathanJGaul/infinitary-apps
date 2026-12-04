import type { AccountView } from "@shared/accounts";
import type { QuotaProviderView } from "@shared/quota";
import { type ComputerSignIns, devicePlace } from "@shared/signIns";
import { describe, expect, it } from "vitest";
import { computerSelectors } from "../../../tests/helpers/accountSelectors";
import { PlacedAccounts } from "../placed/placedAccounts";
import type { QuotaGateReads } from "../routing/quotaGate";
import { quotaGateWhere } from "./quotaGateWhere";

/**
 * INF-8661 part 3 (disagreement 10): a task waiting for an allowance's reset
 * waits on the allowance of the computer it runs on. A task on a computer
 * that runs work goes on once that computer's own sign-in has room again,
 * whatever this Mac's reads; a task here still reads this Mac's.
 */

const NOW = Date.parse("2026-12-04T09:00:00.000Z");
const ASTRA = { provider: "openai-codex", id: "gpt-6-astra", name: "GPT-6 Astra" };

/** A Codex reading of one sign-in, its weekly window at `percent`. */
function codexReading(accountId: string, percent: number): QuotaProviderView {
  return {
    provider: "codex",
    label: "Codex",
    accountId,
    status: "ok",
    stale: false,
    windows: [{ id: "weekly", label: "weekly", percentRemaining: percent }],
  };
}

/** The Mac mini's report: one Codex sign-in serving GPT-6 Astra, read at `percent`. */
function miniSays(percent: number): ComputerSignIns {
  const account: AccountView = {
    id: "mini-codex",
    providerId: "openai-codex",
    kind: "subscription_oauth",
    label: "dev@example.com",
    enabled: true,
    connected: true,
    pinned: false,
    createdAt: NOW - 86_400_000,
  };
  return {
    providers: [],
    accounts: [account],
    quota: {
      generatedAt: new Date(NOW).toISOString(),
      fetchedAt: NOW,
      providers: [codexReading("mini-codex", percent)],
    },
    served: [{ accountId: "mini-codex", models: [{ provider: ASTRA.provider, id: ASTRA.id }] }],
  } as ComputerSignIns;
}

/** This Mac's own reads: the same model on its own Codex sign-in, read at `percent`. */
function homeReads(percent: number): QuotaGateReads {
  return {
    availableModels: () => [{ provider: ASTRA.provider, id: ASTRA.id }],
    slotsOf: () => ["high"],
    quota: {
      latest: () => ({ providers: [codexReading("home-codex", percent)] }),
      latestModels: () => ({
        models: [
          {
            provider: "codex",
            id: ASTRA.id,
            label: ASTRA.name,
            effectivePercentRemaining: percent,
          },
        ],
      }),
    },
  };
}

function gateOver(home: number, mini: number) {
  const said = miniSays(mini);
  const accounts = new PlacedAccounts({
    signIns: async () => said,
    saidSignIns: () => said,
    catalogModels: () => [ASTRA],
    placeOf: (deviceId) => devicePlace([{ id: "mini", name: "Mac mini" }], deviceId),
    selectors: () => computerSelectors(() => said, { now: () => NOW }),
    now: () => NOW,
  });
  return quotaGateWhere({
    home: homeReads(home),
    pool: (deviceId) => accounts.served(deviceId),
  });
}

describe("a wait for an allowance's reset, on the computer its task runs on", () => {
  it("clears there once that computer's sign-in has room, while this Mac's is spent", async () => {
    const cleared = gateOver(0, 40);
    expect(await cleared("codex", "mini")).toBe(true);
    expect(await cleared("bucket:high", "mini")).toBe(true);
    expect(await cleared("codex", null)).toBe(false);
  });

  it("holds there while that computer's sign-in is spent, though this Mac's has room", async () => {
    const cleared = gateOver(60, 0);
    expect(await cleared("codex", "mini")).toBe(false);
    expect(await cleared("bucket:high", "mini")).toBe(false);
    expect(await cleared("codex", null)).toBe(true);
  });

  it("holds while that computer's pool cannot be read", async () => {
    const cleared = quotaGateWhere({
      home: homeReads(60),
      pool: async () => {
        throw new Error("Mac mini did not say what it serves now.");
      },
    });
    expect(await cleared("codex", "mini")).toBe(false);
  });
});
