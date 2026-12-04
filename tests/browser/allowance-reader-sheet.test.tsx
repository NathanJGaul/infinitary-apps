import type { AccountView } from "@shared/accounts";
import { CLAUDE_ACCESS_ALLOWANCE_TEXT } from "@shared/claudeAccess";
import * as m from "@shared/i18n/messages.generated";
import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import type { QuotaSnapshotView } from "@shared/quota";
import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { fakeBridge } from "./bridge";
import { shown } from "./devicesTab";
import { freshHome } from "./freshHome";
import { openSize, openWindow } from "./window";

/**
 * The allowance reader sheet (docs/quota.md, "An allowance reader"), the
 * reader-claude-access part of the approved hub allowance plan: on Claude
 * Code access the not-measured line names the reader, command search and
 * the row's menu open the sheet, Check now shows what one run read, and
 * only the person's press on Run it and save, after the whole command is
 * shown, sets it. Once Settings, Intelligence is open, command search and
 * the row's menu are walked with the arrow keys and picked with Enter, and
 * each button on the sheet is reached with Tab and pressed with Enter. The
 * row's actions button is focused directly, in place of tabbing to it.
 */

const ACCESS: AccountView = {
  id: "acct_claude_hub",
  providerId: CLAUDE_PROVIDER_ID,
  kind: "api_key",
  label: "Claude Code access",
  enabled: true,
  connected: true,
  pinned: false,
  createdAt: Date.now() - 86_400_000,
  access: "claude-settings",
};

const NOT_MEASURED: QuotaSnapshotView = {
  generatedAt: new Date().toISOString(),
  fetchedAt: Date.now(),
  providers: [
    {
      provider: "claude",
      label: "Claude",
      accountId: ACCESS.id,
      accountLabel: ACCESS.label,
      status: "not_measured",
      stale: false,
      windows: [],
      reason: "claude_access",
      detail: CLAUDE_ACCESS_ALLOWANCE_TEXT["claude-settings"],
    },
  ],
};

const COMMAND = "~/bin/hub-allowance --json --team platform";

const field = () =>
  document.querySelector<HTMLInputElement>(`[data-reader-command="${ACCESS.id}"]`);
const sheet = () => document.querySelector<HTMLElement>(`[data-reader-sheet="${ACCESS.id}"]`);

test("a Claude Code access row's allowance reader is checked and saved from the keyboard, only on Run it and save", async () => {
  let saved: string | undefined;
  const bridge = fakeBridge(freshHome());
  bridge.answer("inf:accounts:list", () => [
    { ...ACCESS, ...(saved ? { allowanceReader: saved } : {}) },
  ]);
  bridge.answer("inf:quota:snapshot", NOT_MEASURED);
  bridge.answer("inf:quota:opened", null);
  bridge.answer("inf:accounts:allowance-reader-check", {
    ok: true,
    windows: [{ id: "seven_day", label: "weekly", percentRemaining: 62 }],
  });
  bridge.answer("inf:accounts:allowance-reader", (_accountId, command) => {
    saved = command ?? undefined;
    return { ok: true };
  });
  await openSize();
  await openWindow(bridge);
  await userEvent.click(page.getByRole("button", { name: "Settings", exact: true }));
  await userEvent.click(page.getByRole("tab", { name: "Intelligence", exact: true }));
  const row = await shown(`[data-account-row="${ACCESS.id}"]`);

  // Section: the not-measured line names the reader.
  expect(row.querySelector(".fm-subs-state")?.textContent).toBe(
    `${CLAUDE_ACCESS_ALLOWANCE_TEXT["claude-settings"]} ${m.settingsSubscriptionsReaderLine()}`,
  );
  expect(row.querySelector("[data-reader-tag]")).toBeNull();

  // Section: command search finds the sheet by a word a person would type,
  // and opens it with focus on the command.
  bridge.push("inf:keyboard:command", { command: "commands.search" });
  await userEvent.keyboard("hub");
  const entry = () => document.querySelector<HTMLElement>('[data-command="allowance.reader"]');
  await expect.poll(entry).not.toBeNull();
  expect(entry()?.textContent).toContain(m.commandAllowanceReader());
  for (let step = 0; step < 20 && entry()?.getAttribute("aria-selected") !== "true"; step++)
    await userEvent.keyboard("{ArrowDown}");
  expect(entry()?.getAttribute("aria-selected")).toBe("true");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => document.activeElement === field() && field() !== null).toBe(true);

  // Section: Check now runs it once and shows what it read; nothing is saved.
  await userEvent.keyboard(COMMAND);
  await userEvent.keyboard("{Tab}");
  const focused = () => document.activeElement?.getAttribute("data-reader-action");
  expect(focused()).toBe("check");
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => sheet()?.querySelector("[data-reader-check]")?.textContent)
    .toBe(m.settingsReaderWindow({ label: "weekly", percent: "62" }));
  expect(bridge.requests("inf:accounts:allowance-reader-check")).toEqual([[COMMAND]]);
  expect(bridge.requests("inf:accounts:allowance-reader")).toEqual([]);

  // Section: Save shows the whole command first; Back leaves it unsaved.
  await userEvent.keyboard("{Tab}");
  expect(focused()).toBe("save");
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => sheet()?.querySelector("[data-reader-approve]")?.textContent)
    .toBe(COMMAND);
  expect(focused()).toBe("approve");
  expect(bridge.requests("inf:accounts:allowance-reader")).toEqual([]);

  // Section: Run it and save is the press that sets it; the row then carries the Reader tag.
  await userEvent.keyboard("{Enter}");
  await expect.poll(sheet).toBeNull();
  expect(bridge.requests("inf:accounts:allowance-reader")).toEqual([[ACCESS.id, COMMAND]]);
  await expect
    .poll(
      () =>
        row.isConnected &&
        document.querySelector(`[data-account-row="${ACCESS.id}"] [data-reader-tag]`)?.textContent,
    )
    .toBe(m.settingsSubscriptionsReaderTag());

  // Section: the row's menu, opened and walked with keys, opens the sheet
  // again with the saved command, and Escape closes it with nothing sent.
  const actions = page.getByRole("button", {
    name: m.settingsSubscriptionsRowActions({ account: ACCESS.label }),
    exact: true,
  });
  (actions.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  const item = () => document.querySelector<HTMLElement>('[data-menu-item="allowance-reader"]');
  await expect.poll(item).not.toBeNull();
  await expect.poll(() => document.activeElement?.hasAttribute("data-menu-item")).toBe(true);
  for (let step = 0; step < 20 && document.activeElement !== item(); step++)
    await userEvent.keyboard("{ArrowDown}");
  expect(document.activeElement).toBe(item());
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => document.activeElement === field() && field() !== null).toBe(true);
  expect(field()?.value).toBe(COMMAND);
  await userEvent.keyboard("{Escape}");
  await expect.poll(sheet).toBeNull();
  expect(bridge.requests("inf:accounts:allowance-reader")).toHaveLength(1);
  expect([...new Set(bridge.unanswered)]).toEqual([]);
});
