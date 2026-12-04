import type { ComputerReach } from "@shared/devices";
import { listsChange } from "../connection/contractChanges";
import type { DeviceSignIns } from "../devices/deviceSignIns";
import type { AccountChange, Computer } from "./computers";

export type DeviceComputerOptions = {
  signIns: DeviceSignIns;
  /** The one reach value (`reachFrom`). */
  reachOf: (deviceId: string) => ComputerReach;
  /** The contract changes its hello listed; undefined before it said hello. */
  changesOf: (deviceId: string) => readonly string[] | undefined;
};

/**
 * A computer that runs work through the computer port (`./computers.ts`):
 * its sign-ins as it last said them, and each change an order sent there
 * (`DeviceSignIns`, docs/helper.md "Its own sign-ins").
 */
export function deviceComputer(options: DeviceComputerOptions, deviceId: string): Computer {
  const { signIns } = options;
  const said = async () => {
    const last = signIns.lastSaid(deviceId);
    const asOf = signIns.saidAt(deviceId);
    return last && asOf !== undefined ? { signIns: last, asOf } : null;
  };
  return {
    id: deviceId,
    place: signIns.placeOf(deviceId) ?? null,
    reach: () => options.reachOf(deviceId),
    supports: (change) => listsChange(options.changesOf(deviceId), change),
    signIns: {
      said,
      fresh: async () => {
        await signIns.refresh(deviceId);
        return said();
      },
      set: async (change) => {
        await setThere(signIns, deviceId, change);
      },
    },
  };
}

function setThere(signIns: DeviceSignIns, deviceId: string, change: AccountChange) {
  switch (change.kind) {
    case "keep-going":
      return signIns.keepGoing(deviceId, change.accountId, change.on);
    case "remove":
      return signIns.signOut(deviceId, change.accountId);
    default:
      return signIns.setAccount(deviceId, change);
  }
}
