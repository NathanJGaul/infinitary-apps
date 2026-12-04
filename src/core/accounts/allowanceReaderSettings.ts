import type { AllowanceReaderCheck } from "@shared/allowanceReader";
import type { DeviceSignIns } from "../devices/deviceSignIns";
import type { AccountVault } from "../pi/accountVault";
import type { OwnAllowance } from "./ownAccounts";

/**
 * Settings' Save, Remove and Check now for an allowance reader
 * (docs/quota.md, "An allowance reader"). A reader is saved and run on the
 * computer that keeps its account: this one, or, with `deviceId`, a
 * computer that runs work, where it is saved in that computer's own store.
 */
export function allowanceReaderSettings(options: {
  vault: AccountVault;
  allowance: Pick<OwnAllowance, "forget" | "checkReader">;
  refresh: (reason: string) => Promise<unknown>;
  signIns: Pick<DeviceSignIns, "setAllowanceReader" | "checkAllowanceReader">;
}): {
  setAllowanceReader: (
    accountId: string,
    command: string | null,
    deviceId?: string,
  ) => Promise<void>;
  checkAllowanceReader: (command: string, deviceId?: string) => Promise<AllowanceReaderCheck>;
} {
  const { vault, allowance, refresh, signIns } = options;
  return {
    setAllowanceReader: async (accountId, command, deviceId) => {
      if (deviceId) {
        await signIns.setAllowanceReader(deviceId, accountId, command);
        return;
      }
      vault.setAllowanceReader(accountId, command ?? undefined);
      allowance.forget(accountId);
      await refresh("demand");
    },
    checkAllowanceReader: (command, deviceId) =>
      deviceId ? signIns.checkAllowanceReader(deviceId, command) : allowance.checkReader(command),
  };
}
