import type { ComputerSignIns } from "@shared/signIns";
import {
  AccountSelectors,
  choiceThere,
  SelectionMarks,
} from "../../src/core/computers/accountChoice";
import type { AccountAttachment } from "../../src/core/orchestrator/crewSupervisorOptions";
import { AccountSelector, type AccountSelectorOptions } from "../../src/core/routing/accountRouter";
import type { PoolChoice } from "../../src/core/routing/computerPool";

/**
 * Every computer's account selector as the home composes it
 * (`HomeRouting.selectors`), for a harness with no home accounts of its
 * own: each computer that runs work chooses over what it last said
 * (`said`), by the one rule, and the home chooses over `home`, or holds no
 * account. A pick is recorded in `decisions` when one is given.
 */
export function computerSelectors(
  said: (deviceId: string) => ComputerSignIns | null | undefined,
  options: {
    now?: () => number;
    decisions?: AccountSelectorOptions["decisions"];
    /** This Mac's own selector, over its vault; absent, one that holds no account. */
    home?: AccountSelector;
  } = {},
): AccountSelectors {
  const now = options.now ?? Date.now;
  const decisions = options.decisions ?? {
    recordAccount: () => 0,
    latestRouting: () => undefined,
  };
  const crossings = new Map<string, string>();
  const home =
    options.home ??
    new AccountSelector({
      pool: {
        list: () => [],
        pinnedAccount: () => undefined,
        connectedSync: () => undefined,
        withheldReason: () => undefined,
        markSelected: () => {},
        planSideSync: () => undefined,
      },
      quota: { latest: () => undefined },
      flagshipAccountId: () => null,
      decisions,
      crossings,
    });
  return new AccountSelectors({
    home,
    said: (deviceId) => said(deviceId) ?? null,
    projectSide: () => undefined,
    decisions,
    marks: new SelectionMarks(now),
    crossings,
    now,
  });
}

/**
 * How a computer's routing pool binds its accounts over one report, as the
 * home binds it (`PlacedAccounts.served`): by that computer's selector.
 */
export function choiceOver(
  deviceId: string,
  signIns: ComputerSignIns | null | undefined,
  now: () => number = Date.now,
): PoolChoice {
  return choiceThere(
    computerSelectors(() => signIns, { now }).over(deviceId, () => signIns),
    signIns,
  );
}

/**
 * The account surface the crew consumes (`AccountAttachment`), as the home
 * wires it (`startHomeCrew`): a start or resume on a computer that runs work
 * asks that computer's selector, one here asks this Mac's.
 */
export function homeAttachment(selectors: AccountSelectors): AccountAttachment {
  const home = selectors.at(null);
  return {
    selectForSpawn: (taskId, provider, crew, deviceId) =>
      selectors.at(deviceId ?? null).selectForSpawn(taskId, provider, crew),
    pickForSpawn: (taskId, provider, crew) => home.pickForSpawn(taskId, provider, crew),
    reselectForResume: (taskId, accountId, model, deviceId) =>
      selectors.at(deviceId ?? null).reselectForResume(taskId, accountId, model),
    labelOf: (accountId) => home.labelOf(accountId),
    servingState: () => home.servingState(),
    serves: (accountId, model) => home.servesNow(accountId, model),
  };
}
