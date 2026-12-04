/**
 * Spent allowances held on one model of an account (`AccountRecord.modelHolds`),
 * by model id: a credits-only model the provider refused while the plan's
 * own allowance had room. The account serves its other models.
 *
 * A hold ends at `resetsAt`, when the store names another login, on the
 * captain's Try again (`AccountVault.tryPastSpent`), or when a reading shows
 * more usage credits left than `creditsLeft`, the least the sensor read
 * since it was held (`creditsRose`). The functions edit the row in place and
 * answer whether it changed, so the vault saves and announces it.
 */
export type ModelHold = { since: number; resetsAt: number; creditsLeft?: number };

type Row = { modelHolds?: Record<string, ModelHold> };

/**
 * Hold `model` until `resetsAt`. The same model refused again keeps the
 * hold it has, learning a new reset. Answers whether a new hold began, and
 * whether the row changed at all.
 */
function holdModel(
  row: Row,
  model: string,
  hold: { resetsAt: number; creditsLeft?: number },
  now: number,
): { began: boolean; changed: boolean } {
  const standing = row.modelHolds?.[model];
  if (standing && standing.resetsAt > now) {
    if (standing.resetsAt === hold.resetsAt) return { began: false, changed: false };
    row.modelHolds = { ...row.modelHolds, [model]: { ...standing, resetsAt: hold.resetsAt } };
    return { began: false, changed: true };
  }
  row.modelHolds = {
    ...row.modelHolds,
    [model]: {
      since: now,
      resetsAt: hold.resetsAt,
      ...(hold.creditsLeft !== undefined ? { creditsLeft: hold.creditsLeft } : {}),
    },
  };
  return { began: true, changed: true };
}

/** The hold standing on `model`, or undefined once its reset has passed. */
function standingHold(row: Row, model: string, now: number): ModelHold | undefined {
  const standing = row.modelHolds?.[model];
  return standing && standing.resetsAt > now ? { ...standing } : undefined;
}

/** The held models whose reset has passed. */
function lapsedHolds(row: Row, now: number): string[] {
  return Object.entries(row.modelHolds ?? {})
    .filter(([, hold]) => hold.resetsAt <= now)
    .map(([model]) => model);
}

/**
 * A reading showed this much of the account's usage credits left (0 while
 * they are spent or switched off). A hold observed against fewer ends:
 * credits were added. A lower reading is the sensor catching up with the
 * refusal, so the hold keeps it. Answers the models whose hold ends, and
 * whether the row changed.
 */
function creditsRose(row: Row, creditsLeft: number): { ended: string[]; changed: boolean } {
  const holds = row.modelHolds;
  if (!holds) return { ended: [], changed: false };
  const ended: string[] = [];
  let changed = false;
  const next: Record<string, ModelHold> = {};
  for (const [model, hold] of Object.entries(holds)) {
    if (hold.creditsLeft !== undefined && creditsLeft > hold.creditsLeft) {
      ended.push(model);
      continue;
    }
    if (hold.creditsLeft === undefined || creditsLeft < hold.creditsLeft) changed = true;
    next[model] = { ...hold, creditsLeft: Math.min(creditsLeft, hold.creditsLeft ?? creditsLeft) };
  }
  if (ended.length > 0) changed = true;
  if (!changed) return { ended, changed };
  if (Object.keys(next).length > 0) row.modelHolds = next;
  else delete row.modelHolds;
  return { ended, changed };
}

/** End the named holds, or every one. Answers whether any ended. */
function endHolds(row: Row, models?: readonly string[]): boolean {
  if (!row.modelHolds) return false;
  const kept = Object.entries(row.modelHolds).filter(
    ([model]) => models !== undefined && !models.includes(model),
  );
  if (kept.length === Object.keys(row.modelHolds).length) return false;
  if (kept.length > 0) row.modelHolds = Object.fromEntries(kept);
  else delete row.modelHolds;
  return true;
}

/** Where the book reads and saves the account rows (the vault, their one writer). */
export type ModelHoldRows = {
  row(accountId: string): Row | undefined;
  save(): void;
  /** A hold began or ended: serveability listeners hear it (`AccountVault.onCutOffChange`). */
  changed(accountId: string): void;
  now(): number;
};

/** The vault's model holds, over its rows. */
export class ModelHoldBook {
  constructor(private readonly rows: ModelHoldRows) {}

  /** Hold `model` on the account until `resetsAt` (`holdModel`). */
  hold(accountId: string, model: string, hold: { resetsAt: number; creditsLeft?: number }): void {
    const row = this.rows.row(accountId);
    if (!row) return;
    const held = holdModel(row, model, hold, this.rows.now());
    if (held.changed) this.rows.save();
    if (held.began) this.rows.changed(accountId);
  }

  /** The hold standing on one model of the account, until its reset. */
  held(accountId: string, model: string): ModelHold | undefined {
    const row = this.rows.row(accountId);
    if (!row) return undefined;
    const lapsed = lapsedHolds(row, this.rows.now());
    if (lapsed.length > 0) this.end(accountId, lapsed);
    return standingHold(row, model, this.rows.now());
  }

  /** Every hold standing on the account, until its reset, as its row reports them. */
  standing(accountId: string): { model: string; since: number; resetsAt: number }[] {
    const row = this.rows.row(accountId);
    const now = this.rows.now();
    return Object.entries(row?.modelHolds ?? {})
      .filter(([, hold]) => hold.resetsAt > now)
      .map(([model, hold]) => ({ model, since: hold.since, resetsAt: hold.resetsAt }));
  }

  /** A reading showed this much usage credits left (`creditsRose`); answers whether a hold ended. */
  noteCreditsLeft(accountId: string, creditsLeft: number): boolean {
    const row = this.rows.row(accountId);
    if (!row) return false;
    const rose = creditsRose(row, creditsLeft);
    if (rose.changed) this.rows.save();
    if (rose.ended.length > 0) this.rows.changed(accountId);
    return rose.ended.length > 0;
  }

  /** End the named holds on the account, or every one. */
  end(accountId: string, models?: readonly string[]): void {
    const row = this.rows.row(accountId);
    if (!row || !endHolds(row, models)) return;
    this.rows.save();
    this.rows.changed(accountId);
  }
}
