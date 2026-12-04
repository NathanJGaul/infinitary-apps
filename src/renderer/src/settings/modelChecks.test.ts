import { ANTIGRAVITY_PROVIDER_ID } from "@shared/antigravity";
import type { ModelCheck } from "@shared/modelCheck";
import { BEDROCK_PROVIDER_ID, CLAUDE_PROVIDER_ID } from "@shared/providers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHECK_LINE_SHOWN_MS, checkModels, offersModelCheck, useModelChecks } from "./modelChecks";

/**
 * INF-8664's approved plan, part 3: "Check for new models in each account
 * row's menu ... It starts that account's read now and says 'Checked just
 * now' or why it failed ... It skips Bedrock, custom connections and rows of
 * computers that run work."
 */

const CLAUDE = { id: "acct_claude", providerId: CLAUDE_PROVIDER_ID };
const CUSTOM_PROVIDER_ID = "fm-custom-0123456789abcdef";

describe("which rows offer Check for new models", () => {
  it("offers it on a switched-on subscription, Antigravity included", () => {
    expect(offersModelCheck({ providerId: CLAUDE_PROVIDER_ID, enabled: true })).toBe(true);
    expect(offersModelCheck({ providerId: ANTIGRAVITY_PROVIDER_ID, enabled: true })).toBe(true);
    expect(offersModelCheck({ providerId: "openrouter", enabled: true })).toBe(true);
  });

  it("leaves it off Bedrock, custom connections and a paused account", () => {
    expect(offersModelCheck({ providerId: BEDROCK_PROVIDER_ID, enabled: true })).toBe(false);
    expect(offersModelCheck({ providerId: CUSTOM_PROVIDER_ID, enabled: true })).toBe(false);
    expect(offersModelCheck({ providerId: CLAUDE_PROVIDER_ID, enabled: false })).toBe(false);
  });
});

describe("the line a check leaves under its row", () => {
  let answer: (value: ModelCheck) => void;
  const check = vi.fn<(accountId: string) => Promise<ModelCheck>>();

  beforeEach(() => {
    vi.useFakeTimers();
    useModelChecks.setState({ lines: {} });
    check.mockReset();
    check.mockImplementation(
      () =>
        new Promise<ModelCheck>((resolve) => {
          answer = resolve;
        }),
    );
    vi.stubGlobal("window", { infinitary: { models: { check } } });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("says it is checking, then Checked just now, and is gone after a minute", async () => {
    const pressed = checkModels(CLAUDE);
    expect(useModelChecks.getState().lines[CLAUDE.id]).toEqual({ state: "running" });
    answer({ outcome: "checked" });
    await pressed;
    expect(useModelChecks.getState().lines[CLAUDE.id]).toEqual({
      state: "done",
      outcome: "checked",
      text: "Checked just now",
    });
    vi.advanceTimersByTime(CHECK_LINE_SHOWN_MS - 1);
    expect(useModelChecks.getState().lines[CLAUDE.id]).toBeDefined();
    vi.advanceTimersByTime(1);
    expect(useModelChecks.getState().lines[CLAUDE.id]).toBeUndefined();
  });

  it("starts one check for a second press while the first runs", async () => {
    const first = checkModels(CLAUDE);
    await checkModels(CLAUDE);
    answer({ outcome: "checked" });
    await first;
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("names the provider whose program is missing", async () => {
    const pressed = checkModels(CLAUDE);
    answer({ outcome: "missing" });
    await pressed;
    expect(useModelChecks.getState().lines[CLAUDE.id]).toMatchObject({
      outcome: "missing",
      text: "Not checked: Claude isn't installed on this computer.",
    });
  });

  it("tells a refused request in its own words, and in the failure's words when it has none", async () => {
    check.mockRejectedValueOnce(new Error("Update Infinitary on the MacBook before checking."));
    await checkModels(CLAUDE);
    expect(useModelChecks.getState().lines[CLAUDE.id]).toMatchObject({
      outcome: "refused",
      text: "Update Infinitary on the MacBook before checking.",
    });

    useModelChecks.setState({ lines: {} });
    check.mockRejectedValueOnce(new Error(""));
    await checkModels(CLAUDE);
    expect(useModelChecks.getState().lines[CLAUDE.id]).toMatchObject({
      outcome: "refused",
      text: "The check failed. It tries again on its own later.",
    });
  });
});
