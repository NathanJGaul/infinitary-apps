import type { Scenario } from "../mockProvider";

/**
 * Marker prompt (a ready-to-send email on a card, `tests/e2e/card-copy.spec.ts`): the mock
 * crewmate finishes its work with a note holding an email for the captain to send, marked
 * `data-inf-copy`, beside a paragraph about the work that is not marked.
 */
export const COPY_PROMPT_MARKER = "draft the delay email";

export const COPY_CARD_TITLE = "The email about the delayed order is ready to send";

/** The paragraph beside the email, which no Copy button copies. */
export const COPY_CARD_LEAD =
  "I drafted the email to the customer whose order is late, with the new delivery date from the warehouse.";

/** The email's paragraphs as the card writes them, the sign-off's two lines split by a line break. */
const EMAIL = [
  "Hi Dana,",
  "Your order of two desk lamps left our warehouse a day late, so it now arrives on Thursday, December 10.",
  "I am sorry for the wait. Reply to this email if Thursday does not work for you.",
  ["Best regards,", "Sam"],
] as const;

/**
 * The email as a person pasting it reads it: one line per line the card shows, a blank line
 * between paragraphs.
 */
export const COPY_EMAIL_TEXT = EMAIL.map((part) =>
  typeof part === "string" ? part : part.join("\n"),
).join("\n\n");

/** The email's markup as the card's body writes it, and as its Copy button copies it. */
export const COPY_EMAIL_MARKUP = EMAIL.map(
  (part) => `<p>${typeof part === "string" ? part : part.join("<br>")}</p>`,
).join("");

export const copyCard: Scenario =
  () =>
  ({ isFirstmate, wantsStream, latestUserTail, hasToolResults }) => {
    if (isFirstmate || !wantsStream || !latestUserTail.includes(COPY_PROMPT_MARKER)) return;
    if (hasToolResults) return { text: "done" };
    return {
      calls: [
        {
          name: "emit_card",
          args: {
            id: "delay-email",
            title: COPY_CARD_TITLE,
            body: `<p>${COPY_CARD_LEAD}</p><blockquote data-inf-copy>${COPY_EMAIL_MARKUP}</blockquote>`,
          },
        },
      ],
    };
  };
