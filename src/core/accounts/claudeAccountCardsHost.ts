import type { Said } from "@shared/i18n/said";
import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import { TICK_PERIOD_MS, type Ticker } from "../orchestrator/ticker";
import type { AccountVault } from "../pi/accountVault";
import type { AccountSelector } from "../routing/accountRouter";
import { waitingApart } from "../routing/projectSide";
import type { TaskRecord } from "../storage/taskRecords";
import { ClaudeAccountCards, type ClaudeAccountCardsOptions } from "./claudeAccountCards";
import { ClaudeRunoutMoves } from "./claudeRunoutMoves";

/**
 * The same-side Claude account a task on this Mac moves to by itself, or
 * undefined while it stays: only off an account a spent allowance cut off,
 * only for a task served a Claude model (`AccountSelector.runOutTarget`).
 * The run-out moves and the first mate's cut-off wake read this one rule,
 * so the wake never tells the first mate a task waits that is moving.
 */
export function claudeRunOutTarget(deps: {
  vault: Pick<AccountVault, "cutOff">;
  accounts: Pick<AccountSelector, "runOutTarget">;
  servedModel: (taskId: string) => { provider: string; id: string } | undefined;
}): (taskId: string, fromAccountId: string) => string | undefined {
  const spent = (accountId: string) => deps.vault.cutOff(accountId)?.class === "no_headroom";
  return (taskId, from) => {
    if (!spent(from)) return undefined;
    const model = deps.servedModel(taskId);
    if (!model || model.provider !== CLAUDE_PROVIDER_ID) return undefined;
    return deps.accounts.runOutTarget(CLAUDE_PROVIDER_ID, from, model.id);
  };
}

/**
 * The Claude accounts' own cards on this Mac (docs/claude-client.md), read
 * from the vault, the task list and the account selector, and synced each
 * tick, after the moves of work off an account that ran out: work that
 * moves by itself is never offered on the switch card. A failed sync is
 * logged, never thrown, so a card that cannot be raised never stops the
 * tick or the sign-in that asked for it.
 */
export function startClaudeAccountCards(deps: {
  vault: AccountVault;
  tasks: { listActive: () => TaskRecord[]; listOpen: () => TaskRecord[] };
  accounts: Pick<AccountSelector, "waitsApartOn" | "roomElsewhere" | "runOutTarget">;
  /** The model a started task is served on (`Router.servedChoice`). */
  servedModel: (taskId: string) => { provider: string; id: string } | undefined;
  /** `TaskMoves.switchAccount`. */
  switchAccount: (
    taskId: string,
    accountId: string,
    ranOut: { fromLabel: string },
  ) => Promise<{ ok: boolean; said: Said }>;
  /** A move that threw, said on the task with the account it could not leave. */
  couldNotMove: (taskId: string, fromLabel: string, error: unknown) => void;
  cards: ClaudeAccountCardsOptions["cards"];
  ticker: Pick<Ticker, "register">;
}): {
  sync: () => void;
  signInEnded: (accountId: string) => void;
  tasksChanged: () => void;
} {
  const { vault, tasks, accounts } = deps;
  const startedOn = (accountId: string) =>
    tasks.listActive().filter((record) => record.accountId === accountId && !record.deviceId);
  const spent = (accountId: string) => vault.cutOff(accountId)?.class === "no_headroom";
  const runOut = new ClaudeRunoutMoves({
    accounts: () => vault.list(CLAUDE_PROVIDER_ID),
    spent,
    tasksOn: startedOn,
    target: claudeRunOutTarget({ vault, accounts, servedModel: deps.servedModel }),
    move: deps.switchAccount,
    failed: deps.couldNotMove,
  });
  const claudeCards = new ClaudeAccountCards({
    accounts: () => vault.list(CLAUDE_PROVIDER_ID),
    organization: (accountId) => vault.organizationSync(accountId),
    onTerminalLogin: (accountId) => vault.binding(accountId).via === "default-login",
    onAccess: (accountId) => vault.accessSync(accountId) !== undefined,
    spent,
    waitingOn: (accountId) =>
      startedOn(accountId)
        .filter((record) => !runOut.movesByItself(record.id, accountId))
        .map((record) => record.title),
    waitingApart: (accountId) =>
      waitingApart(tasks.listOpen(), (id, from) => accounts.waitsApartOn(id, from), accountId).map(
        (record) => record.title,
      ),
    roomElsewhere: (accountId) => accounts.roomElsewhere(CLAUDE_PROVIDER_ID, accountId),
    planSide: (accountId) => vault.planSideSync(accountId),
    cards: deps.cards,
  });
  const guarded = (run: () => void) => {
    try {
      run();
    } catch (error) {
      console.warn("[claude-cards] could not sync:", error);
    }
  };
  const sync = () =>
    guarded(() => {
      runOut.sync();
      claudeCards.sync();
    });
  deps.ticker.register("claude-account-cards", TICK_PERIOD_MS, sync);
  // A task's turn ending is the moment a task left on a spent account can
  // move, so a change to the task record looks again for moves only, once
  // per run of changes. It runs after the write that told it: a change
  // listener must not write tasks itself (`TaskService.onChange`).
  let looking = false;
  const tasksChanged = () => {
    if (looking) return;
    looking = true;
    queueMicrotask(() => {
      looking = false;
      guarded(() => runOut.sync());
    });
  };
  return {
    sync,
    signInEnded: (accountId) => guarded(() => claudeCards.signInEnded(accountId)),
    tasksChanged,
  };
}
