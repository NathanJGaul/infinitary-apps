import type { ClaudeRateLimit } from "../claude/claudeEvents";

/**
 * A plan window the Claude client says just refused, or stopped refusing,
 * moves the account's allowance now rather than at the next pass, as at the
 * home (`recordClaudeRateLimit`): here by reading the allowance again, which
 * the home then hears. A refusal for a model that needs usage credits is
 * the model's, not the window's.
 */
export function readOnRefusal(
  read: (reason: "pushed") => void,
): (accountId: string, reading: ClaudeRateLimit) => void {
  const refused = new Map<string, boolean>();
  return (accountId, reading) => {
    if (!reading.windowId) return;
    const key = `${accountId}\u0000${reading.windowId}`;
    const now = reading.status === "rejected" && reading.errorCode !== "credits_required";
    if ((refused.get(key) ?? false) === now) return;
    refused.set(key, now);
    read("pushed");
  };
}
