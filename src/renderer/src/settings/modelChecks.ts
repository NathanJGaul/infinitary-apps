import type { AccountView } from "@shared/accounts";
import * as m from "@shared/i18n/messages.generated";
import { checksModelsFree, type ModelCheckOutcome } from "@shared/modelCheck";
import { catalogEntry } from "@shared/providers";
import { create } from "zustand";

/**
 * Check for new models (docs/model-lists.md, "Checking one account now"):
 * what each of this Mac's account rows says about its last check, kept in a
 * store so the row's menu item and the command search entry, which runs
 * from anywhere, tell the same row.
 */

/** A row's line: its check running, or how it ended in the row's words. */
export type ModelCheckLine =
  | { state: "running" }
  | { state: "done"; outcome: ModelCheckOutcome | "refused"; text: string };

/**
 * How long "Checked just now" and a failure's line stay under the row: past
 * a minute "just now" is no longer true, and the lists show the result.
 */
export const CHECK_LINE_SHOWN_MS = 60_000;

export const useModelChecks = create<{ lines: Readonly<Record<string, ModelCheckLine>> }>(() => ({
  lines: {},
}));

function setLine(accountId: string, line: ModelCheckLine | undefined): void {
  useModelChecks.setState((state) => {
    const { [accountId]: _was, ...rest } = state.lines;
    return { lines: line ? { ...rest, [accountId]: line } : rest };
  });
}

/** The row's words for how a check ended. */
export function checkLineText(outcome: ModelCheckOutcome, providerName: string): string {
  switch (outcome) {
    case "checked":
      return m.settingsSubscriptionsModelCheckDone();
    case "busy":
      return m.settingsSubscriptionsModelCheckBusy();
    case "signed-out":
      return m.settingsSubscriptionsModelCheckSignedOut();
    case "timed-out":
      return m.settingsSubscriptionsModelCheckTimedOut();
    case "missing":
      return m.settingsSubscriptionsModelCheckMissing({ provider: providerName });
    case "failed":
      return m.settingsSubscriptionsModelCheckFailed();
    case "none":
      return m.settingsSubscriptionsModelCheckNone();
  }
}

/**
 * Whether a row offers Check for new models: one of this Mac's own accounts,
 * switched on, whose provider has a read that sends nothing the person must
 * approve. A computer that runs work's rows build their own menu without it.
 */
export function offersModelCheck(account: Pick<AccountView, "providerId" | "enabled">): boolean {
  return account.enabled && checksModelsFree(account.providerId);
}

/**
 * Checks one account now and tells its row. A second press while the check
 * runs starts nothing more. Never rejects: a refused request is told on the
 * row in its own words.
 */
export async function checkModels(account: Pick<AccountView, "id" | "providerId">): Promise<void> {
  const accountId = account.id;
  const providerName = catalogEntry(account.providerId)?.name ?? account.providerId;
  if (useModelChecks.getState().lines[accountId]?.state === "running") return;
  setLine(accountId, { state: "running" });
  let done: ModelCheckLine;
  try {
    const { outcome } = await window.infinitary.models.check(accountId);
    done = { state: "done", outcome, text: checkLineText(outcome, providerName) };
  } catch (error) {
    done = {
      state: "done",
      outcome: "refused",
      text:
        error instanceof Error && error.message
          ? error.message
          : m.settingsSubscriptionsModelCheckFailed(),
    };
  }
  setLine(accountId, done);
  setTimeout(() => {
    if (useModelChecks.getState().lines[accountId] === done) setLine(accountId, undefined);
  }, CHECK_LINE_SHOWN_MS);
}
