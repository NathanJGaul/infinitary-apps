import { offeringKey, SLOTS } from "@shared/modelSlots";
import { expect, type Mock, vi } from "vitest";
import type { CrewmateSpec } from "../../src/core/orchestrator/crewSession";
import type { AccountAttachment } from "../../src/core/orchestrator/crewSupervisorOptions";
import type { QuotaService } from "../../src/core/quota/quotaService";
import type { ServedPool } from "../../src/core/routing/computerPool";
import { ModelSlots } from "../../src/core/routing/modelSlots";
import { Router } from "../../src/core/routing/router";
import type { openInMemoryDatabase } from "../../src/core/storage/db";
import { DecisionStore } from "../../src/core/storage/decisionStore";
import { SettingsStore } from "../../src/core/storage/settingsStore";
import { fakeCrewmate, intentOf, reboot, type setup, tick } from "./crewHarness";

/**
 * A computer's served pool as the crew reads it (`ServedPool`), from a
 * stand-in's fields: choosing again past a failed open keeps its accounts,
 * and with no `servesNow` of its own no account there serves now.
 */
export function servedThere(pool: Partial<ServedPool>): ServedPool {
  const whole = {
    ...pool,
    passingOver: () => whole,
    servesNow: pool.servesNow ?? (() => false),
  } as ServedPool;
  return whole;
}

export const sol = { provider: "openai-codex", id: "gpt-6.1-sol" };
export const terra = { provider: "openai-codex", id: "gpt-6.1-terra" };
export const luna = { provider: "openai-codex", id: "gpt-6.1-luna" };
export const opus = { provider: "anthropic-claude", id: "claude-opus-5-5" };
// Two models on one custom connection.
export const served = "fm-custom-0123456789abcdef";
export const dawn = { provider: served, id: "dawn-2" };
export const dusk = { provider: served, id: "dusk-2" };

export type Ref = { provider: string; id: string };

export function signIns(models: Ref[]) {
  const providers = [...new Set(models.map((model) => model.provider))];
  return providers.map((providerId) => ({
    accountId:
      providerId === "anthropic-claude"
        ? "acct-claude"
        : providerId === "openai-codex"
          ? "acct-codex"
          : "acct-custom",
    accountLabel: "personal",
    providerId,
    models: models.filter((model) => model.provider === providerId),
  }));
}

/**
 * The real routing stack over sign-ins serving `models` (Sol and Terra on
 * one Codex sign-in unless given), seeded from the starter map. The Models
 * board offers `offered` - these and any a computer that runs work serves.
 */
export function realRouting(models: Ref[] = [sol, terra], offered: Ref[] = models) {
  let slots: ModelSlots | undefined;
  const make = (db: ReturnType<typeof openInMemoryDatabase>) => {
    const settings = new SettingsStore(db);
    slots = new ModelSlots({
      settings,
      accounts: () => signIns(offered),
      quotaModels: () => undefined,
    });
    // First activation: the starter map places Sol at high and Terra at medium.
    slots.reconcile();
    return new Router({
      decisions: new DecisionStore(db),
      settings,
      quota: {
        latestModels: () => ({
          generatedAt: "now",
          models: models.map((model) => ({
            provider:
              model.provider === "anthropic-claude"
                ? "claude"
                : model.provider === "openai-codex"
                  ? "codex"
                  : model.provider,
            id: model.id,
            label: model.id,
            effectivePercentRemaining: 80,
          })),
        }),
        latest: () => undefined,
      } as unknown as QuotaService,
      availableModels: () => models,
      slots,
    });
  };
  const board = () => {
    if (!slots) throw new Error("routing not built yet");
    return slots;
  };
  /** Settings → Intelligence → Models: `model` leaves every level. */
  const takeOffEveryLevel = (model: Ref) => {
    for (const slot of SLOTS) board().setSlotMembership(offeringKey(model), slot, false);
    expect(board().slotsOf(model)).toEqual([]);
  };
  /** Settings → Intelligence → Models: `model` takes high. */
  const placeHigh = (model: Ref) => board().setSlotMembership(offeringKey(model), "high", true);
  const takeSolOffEveryLevel = (to: Ref = terra) => {
    takeOffEveryLevel(sol);
    placeHigh(to);
  };
  return { make, takeSolOffEveryLevel, takeOffEveryLevel, placeHigh };
}

export type Harness = ReturnType<typeof setup>;

export function routedModels(h: Harness, taskId: string): string[] {
  return (
    h.db
      .prepare("SELECT model FROM routing_decisions WHERE task_id = ? ORDER BY id")
      .all(taskId) as { model: string }[]
  ).map((row) => row.model);
}

/** The timeline lines saying the task routed again because its model left every level. */
export function reroutedNotes(h: Harness, taskId: string): string[] {
  return h.tasks
    .timeline(taskId)
    .filter((entry) => entry.kind === "note" && entry.data && "rerouted" in entry.data)
    .map((entry) => entry.text);
}

/** The timeline lines saying the task waits because no other model can take it. */
export function waitNotes(h: Harness, taskId: string): string[] {
  return h.tasks
    .timeline(taskId)
    .filter((entry) => entry.kind === "note" && entry.data && "modelWait" in entry.data)
    .map((entry) => entry.text);
}

export function accountPicks(h: Harness, taskId: string): string[] {
  return (
    h.db
      .prepare(
        "SELECT provider, account_id FROM decisions WHERE kind = 'account' AND task_id = ? ORDER BY id",
      )
      .all(taskId) as { provider: string; account_id: string | null }[]
  ).map((row) => `${row.provider}/${row.account_id}`);
}

/**
 * Relaunch the app and steer the task, so it reopens; answers what the
 * reopen asked for, if it opened one. `accounts` is the relaunch's account
 * surface, and `whilePicking`, when given, runs while its account pick waits.
 */
export async function relaunchAndSteer(
  h: Harness,
  taskId: string,
  opened: Ref = terra,
  accounts?: AccountAttachment,
): Promise<CrewmateSpec | undefined> {
  const specs: CrewmateSpec[] = [];
  const boot = fakeCrewmate({ model: opened });
  const relaunched = reboot(
    h,
    vi.fn(async () => boot),
    {
      specs,
      router: h.router as unknown as Router,
      ...(accounts ? { accounts } : {}),
    },
  );
  await relaunched.steer.steerCrewmate(taskId, "carry on").catch(() => undefined);
  await tick();
  if (specs.length > 0) {
    boot.finishPrompt();
    await tick();
  }
  await relaunched.disposeAll();
  expect(specs.length).toBeLessThanOrEqual(1);
  return specs[0];
}

/**
 * An account surface whose pick waits until `release`, running `whilePicking`
 * first; it records its pick only when the move asks it to.
 */
export function pausedAccounts(
  accountId: string | undefined,
  whilePicking: () => void,
): { accounts: AccountAttachment; recorded: Mock<() => void>; release: () => void } {
  const recorded = vi.fn();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const accounts: AccountAttachment = {
    selectForSpawn: vi.fn(async () => accountId),
    pickForSpawn: vi.fn(async () => {
      whilePicking();
      await gate;
      return { ...(accountId ? { accountId } : {}), record: recorded, selected: () => {} };
    }),
    reselectForResume: vi.fn(async (_taskId: string, held: string | null) => ({
      ...(held ? { accountId: held } : {}),
      changed: false,
    })),
    labelOf: () => "personal",
  };
  return { accounts, recorded, release: () => release() };
}

export async function startedOnSol(h: Harness, crewmate: ReturnType<typeof fakeCrewmate>) {
  const { taskId } = await h.supervisor.intake.commission({
    title: "Read the project",
    intent: intentOf("read the project and report"),
  });
  await tick();
  expect(h.specs[0]?.model).toEqual(sol);
  crewmate.finishPrompt();
  await tick();
  await h.supervisor.disposeAll();
  return taskId;
}
