import { poolGateReads, type QuotaGateReads, quotaGateCleared } from "../routing/quotaGate";
import type { RoutingPool } from "../routing/router";

/**
 * Whether a quota-reset gate clears on the computer its task runs on, null
 * for the home (INF-8661 part 3, docs/quota.md "Which account serves"): the
 * one rule (`quotaGateCleared`) over the home's own reads, or over what that
 * computer serves and read of its allowance, as its pool carries them. A
 * computer whose pool cannot be read keeps the gate.
 */
export function quotaGateWhere(options: {
  home: QuotaGateReads;
  pool: (deviceId: string) => Promise<Pick<RoutingPool, "available" | "catalog" | "readings">>;
}): (ref: string, deviceId: string | null) => Promise<boolean> {
  return async (ref, deviceId) => {
    if (deviceId === null) return quotaGateCleared(ref, options.home);
    const pool = await options.pool(deviceId).catch(() => undefined);
    return pool ? quotaGateCleared(ref, poolGateReads(pool, options.home.slotsOf)) : false;
  };
}
