import type { Page } from "@playwright/test";

/**
 * Stops the page's virtual clock at the runner's present moment, so only
 * `page.clock.runFor` moves its time and fires its timers until
 * `page.clock.resume`.
 *
 * Playwright's clock keeps running with real time once installed, and
 * `pauseAt` refuses a moment the page's clock has already passed. A pause a
 * few milliseconds ahead of the runner's clock therefore fails whenever the
 * command takes longer than that to reach a busy renderer. A fixed time holds
 * the page's Date still at that moment while the command travels, so the
 * pause lands on it exactly; setting the system time to the same moment then
 * lets `runFor` move Date forward again.
 */
export async function pausePageClock(page: Page): Promise<void> {
  const now = Date.now();
  await page.clock.setFixedTime(now);
  await page.clock.pauseAt(now);
  await page.clock.setSystemTime(now);
}
