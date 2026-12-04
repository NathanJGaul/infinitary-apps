import type { AllowanceReaderCheck } from "@shared/allowanceReader";
import type { DeviceView } from "@shared/devices";
import { afterEach, describe, expect, it } from "vitest";
import { LISTED, ownStore } from "../../../tests/helpers/computerContract";
import { DeviceOutOfReachError } from "../connection/connection";
import { CONTRACT_CHANGES } from "../connection/contractChanges";
import { DeviceSignIns } from "../devices/deviceSignIns";
import type { HeldForges } from "./forges";
import { SignInHost } from "./signIns";

/**
 * The reader-claude-access part of the approved hub allowance plan: the
 * allowance reader of a computer's own Claude account is saved and checked
 * there, from Settings at its home. Real parts: the home's `DeviceSignIns`,
 * the computer's `SignInHost` and its account vault. Stand-ins: the link
 * between the two, called directly, and the reader's run, whose
 * behavior allowanceReader.integration.test.ts owns.
 */

const MINI: DeviceView = { id: "mini", kind: "work", name: "Mac mini", pairedAt: 1 };
const NO_FORGES = { signIns: [], hosts: [] };

const closes: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) await close();
});

async function world() {
  const { vault, accounts } = await ownStore("infinitary-allowance-reader-orders-");
  const reads: string[] = [];
  const checked: string[] = [];
  const answer: AllowanceReaderCheck = { ok: false, reason: "reader_timeout" };
  let signIns: DeviceSignIns | undefined;
  const host = new SignInHost({
    accounts: {
      vault,
      providers: () => [],
      allowance: () => null,
      readAllowance: async (reason) => {
        reads.push(reason);
        return null;
      },
      setKeepGoingOnCredits: (accountId, on) => vault.setKeepGoingOnCredits(accountId, on),
      noteCutOff: () => {},
      checkReader: async (command) => {
        checked.push(command);
        return answer;
      },
      setAllowanceReader: (accountId, command) => {
        vault.setAllowanceReader(accountId, command);
        reads.push("demand");
      },
      accountList: LISTED,
      close: () => {},
    },
    forges: { view: () => NO_FORGES, cancel: () => {} } as unknown as HeldForges,
    tell: async (channel, args) => {
      if (!signIns) throw new DeviceOutOfReachError();
      const [said] = args as [never];
      return channel === "inf:work:sign-ins" ? signIns.changed(MINI.id, said) : { ok: true };
    },
    log: () => {},
    homeChanges: () => CONTRACT_CHANGES.names,
  });
  signIns = new DeviceSignIns({
    devices: () => [MINI],
    work: {
      ask: (_deviceId, channel, args) => host.answer(channel, args),
      onWorkDevice: () => () => {},
      inReach: () => true,
      version: () => ({
        contract: "16.0.0",
        takesWork: true,
        changes: [...CONTRACT_CHANGES.names],
      }),
    },
    emit: () => {},
    broadcastEvent: () => {},
  });
  const there = signIns;
  closes.push(async () => {
    there.dispose();
    await host.close();
  });
  await there.refresh(MINI.id);
  const row = (accountId: string) =>
    there.view()[0]?.signIns?.accounts.find((account) => account.id === accountId);
  return { vault, accounts, signIns: there, reads, checked, row };
}

describe("an allowance reader on a computer that runs work", () => {
  it("saves the command there, reads the allowance with it, and shows it on the row at home", async () => {
    const w = await world();
    await w.signIns.setAllowanceReader(MINI.id, w.accounts.claude, "  hub-usage --json  ");
    // Saved there, trimmed, and read with at once.
    expect(w.vault.allowanceReader(w.accounts.claude)).toBe("hub-usage --json");
    expect(w.reads).toContain("demand");
    expect(w.row(w.accounts.claude)?.allowanceReader).toBe("hub-usage --json");
    expect(w.row(w.accounts.second)?.allowanceReader).toBeUndefined();

    await w.signIns.setAllowanceReader(MINI.id, w.accounts.claude, null);
    expect(w.vault.allowanceReader(w.accounts.claude)).toBeUndefined();
    expect(w.row(w.accounts.claude)?.allowanceReader).toBeUndefined();
  });

  it("runs Check now there and answers what it read, saving nothing", async () => {
    const w = await world();
    await expect(w.signIns.checkAllowanceReader(MINI.id, "hub-usage --json")).resolves.toEqual({
      ok: false,
      reason: "reader_timeout",
    });
    expect(w.checked).toEqual(["hub-usage --json"]);
    expect(w.vault.allowanceReader(w.accounts.claude)).toBeUndefined();
  });

  it("refuses a command that is empty or holds a NUL before it reaches that computer's vault", async () => {
    const w = await world();
    for (const command of ["   ", "hub\0usage"])
      await expect(
        w.signIns.setAllowanceReader(MINI.id, w.accounts.claude, command),
      ).rejects.toThrow();
    expect(w.vault.allowanceReader(w.accounts.claude)).toBeUndefined();
  });
});
