# The first mate can check one account for new models

INF-8664's approved plan, part 3, adds Check for new models to each account row's menu in Settings → Intelligence: it reads that account's model list now, with no model turn.
It is an act a person chooses, as Recheck allowance is, so it is a catalog line rather than an excuse (primitives/app-actions.md, "What stays outside the catalog").

What the first mate is now told, in the new `models-check` line `app_state` serves under `intelligence`:

- When asked, check one account by its id; the answer names how it ended: checked, busy, signed-out, timed-out, missing, failed, or none when the account offers no check.
- The line's current value lists each account's id, provider and label, so the first mate can match the account the captain named.

The fixed context does not change: the catalog is read through `app_state`.
