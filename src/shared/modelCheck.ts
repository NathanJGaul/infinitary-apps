import { z } from "zod";
import { isCustomApiProvider } from "./customApi.ts";
import { BEDROCK_PROVIDER_ID } from "./providers.ts";

/**
 * Check for new models (INF-8664's approved plan, part 3;
 * docs/model-lists.md, "Checking one account now"): one account's model
 * list read now, on the person's press, sending no model turn.
 */

/**
 * How one account's check ended, as the row says it:
 * - `checked`: the read ran and its answer is in the lists;
 * - `busy`: a session held the account's store, or its sign-in is running,
 *   so the read waits for the next allowance reading;
 * - `signed-out`, `timed-out`, `missing` (the provider's program is not on
 *   the computer): why the read could not answer;
 * - `failed`: any other answer, which keeps the lists as they were;
 * - `none`: nothing to check - the account is gone, paused, or its provider
 *   has no free read (Bedrock, custom connections).
 */
export const MODEL_CHECK_OUTCOMES = [
  "checked",
  "busy",
  "signed-out",
  "timed-out",
  "missing",
  "failed",
  "none",
] as const;
export type ModelCheckOutcome = (typeof MODEL_CHECK_OUTCOMES)[number];

export const modelCheckSchema = z.object({ outcome: z.enum(MODEL_CHECK_OUTCOMES) });
export type ModelCheck = z.infer<typeof modelCheckSchema>;

/**
 * Whether a provider's accounts can be checked with no send the person
 * approves: Bedrock's check sends a request per model, which AWS may bill,
 * and a custom connection's listing sends the person's key to their server.
 */
export function checksModelsFree(providerId: string): boolean {
  return providerId !== BEDROCK_PROVIDER_ID && !isCustomApiProvider(providerId);
}
