import { expect, test } from "@playwright/test";
import * as m from "../../src/shared/i18n/messages.generated";
import { cardBody } from "./frames";
import { launchApp } from "./launch";
import { mainProcessSettled } from "./mainProcess";
import { SPAWN_PROMPT_MARKER } from "./mockProvider";
import { promptInput } from "./prompt";
import {
  COPY_CARD_TITLE,
  COPY_EMAIL_MARKUP,
  COPY_EMAIL_TEXT,
  COPY_PROMPT_MARKER,
  copyCard,
} from "./scenarios/copyCard";
import { shownCard } from "./stack";
import { pressKey } from "./windowKeys";
import {
  clipboardMarkup,
  clipboardWords,
  DISPOSABLE_DESKTOP,
  holdOnClipboard,
  watchWindowMenus,
} from "./windowMenu";

/** Words already on the clipboard, so a press that copied nothing cannot pass for one that did. */
const EARLIER_WORDS = "words copied before the journey";

/**
 * Intent: issue #501. Text a card holds for the captain to copy and send, such as an email, gets a
 * Copy button, and a press on it - Enter here, from the keyboard - puts exactly those words on the
 * clipboard, ready to paste into an email, and says Copied, while the card's other words get no
 * button.
 * Portable: the system clipboard only on the disposable Linux CI desktop (`watchWindowMenus`).
 */
test("an email on a card copies whole from its Copy button, and the button says Copied", async () => {
  const a = await launchApp({ withMockProvider: true, scenarios: [copyCard] });
  try {
    const prompt = promptInput(a.page);
    await prompt.fill(`${SPAWN_PROMPT_MARKER} ${COPY_PROMPT_MARKER}`);
    await pressKey(prompt, "Enter");
    await expect(shownCard(a.page, COPY_CARD_TITLE)).toBeVisible({ timeout: 60_000 });
    await mainProcessSettled(a.app);
    await watchWindowMenus(a.app);
    await holdOnClipboard(a.app, EARLIER_WORDS);

    const body = cardBody(a.page, COPY_CARD_TITLE);
    const copyNamed = (name: string) => body.getByRole("button", { name, exact: true });
    const copy = copyNamed(m.cardNoteCopy());
    // One button, on the email: the paragraph about the work beside it has none.
    await expect(copy).toHaveCount(1);
    await expect(body.locator("blockquote").getByRole("button")).toHaveCount(1);

    await pressKey(copy, "Enter");
    await expect(copyNamed(m.cardNoteCopied())).toBeVisible();
    await expect.poll(() => clipboardWords(a.app)).toBe(COPY_EMAIL_TEXT);
    // Its formatted copy is the email's bare markup, without the card's colors or fonts, so pasted
    // into an email it takes the email's look.
    if (DISPOSABLE_DESKTOP) expect(await clipboardMarkup(a.app)).toBe(COPY_EMAIL_MARKUP);
    // A moment later the button says Copy again, for the next press.
    await expect(copy).toBeVisible();
  } finally {
    await a.close();
  }
});
