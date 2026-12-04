# Text to copy and send gets a Copy button

Issue #501 asked that text on a card meant to be copied and sent, such as an email to a customer, copy in one press, since selecting it by hand is slow and easy to get wrong.
The card frame now draws a Copy button at the start of each element a body marks `data-inf-copy`; a press copies the element's words with the window's own copy command (`docs/card-authoring.md`, "Text to copy and send").

What the first mate and every crewmate are now told:

- Text the captain will copy and send, such as an email, sits in one element marked `data-inf-copy`, which the app gives a Copy button.

Home: the card authoring text (`CARD_AUTHORING`, `src/core/prompts/cardContract.ts`), one sentence beside the message box starter it resembles.
The fixed context grows by about 30 tokens for the first mate and for a crewmate.
