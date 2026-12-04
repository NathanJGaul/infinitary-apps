import type { CoreInvokeChannel, InvokeRequest, InvokeResponse } from "@shared/ipc";
import type { CoreServices } from "../coreServices";

type AccountHandlers = {
  [C in Extract<
    CoreInvokeChannel,
    | "inf:accounts:remove"
    | "inf:accounts:rename"
    | "inf:accounts:set-enabled"
    | "inf:accounts:keep-going"
    | "inf:accounts:pin"
    | "inf:accounts:allowance-reader"
    | "inf:accounts:allowance-reader-check"
  >]: (...args: InvokeRequest<C>) => Promise<InvokeResponse<C>> | InvokeResponse<C>;
};

/**
 * Where each account or project sign-in change names the computer that runs
 * work it is for (`computer-account-settings`), by its request's index:
 * the dispatcher reads that computer's own accounts or sign-ins for its trail.
 */
export const CHANGES_THERE: Partial<Record<string, number>> = {
  "inf:accounts:keep-going": 2,
  "inf:accounts:allowance-reader": 2,
  "inf:accounts:use-saved-resets": 2,
  "inf:accounts:rename": 2,
  "inf:accounts:set-enabled": 2,
  "inf:accounts:pin": 2,
  "inf:accounts:remove": 1,
  "inf:forges:sign-out": 1,
};

/**
 * An account's own settings and its disconnect, on the computer that holds
 * it: this Mac's own, or a computer that runs work's own (docs/helper.md,
 * "Its own sign-ins"), each through the computer port. The core dispatcher
 * validates requests and authority before these calls.
 */
export function accountHandlers(services: CoreServices): AccountHandlers {
  const at = (deviceId: string | undefined) => services.computerPort.at(deviceId ?? null).signIns;
  return {
    "inf:accounts:remove": async (accountId, deviceId) => {
      await at(deviceId).set({ kind: "remove", accountId });
      return { ok: true as const };
    },
    "inf:accounts:rename": async (accountId, label, deviceId) => {
      await at(deviceId).set({ kind: "rename", accountId, label });
      return { ok: true as const };
    },
    "inf:accounts:set-enabled": async (accountId, enabled, deviceId) => {
      await at(deviceId).set({ kind: "set-enabled", accountId, enabled });
      return { ok: true as const };
    },
    "inf:accounts:keep-going": async (accountId, on, deviceId) => {
      await services.setKeepGoingOnCredits(accountId, on, deviceId);
      return { ok: true as const };
    },
    "inf:accounts:allowance-reader": async (accountId, command, deviceId) => {
      await services.setAllowanceReader(accountId, command, deviceId);
      return { ok: true as const };
    },
    "inf:accounts:allowance-reader-check": (command, deviceId) =>
      services.checkAllowanceReader(command, deviceId),
    "inf:accounts:pin": async (providerId, accountId, deviceId) => {
      await at(deviceId).set({ kind: "pin", providerId, accountId });
      return { ok: true as const };
    },
  };
}
