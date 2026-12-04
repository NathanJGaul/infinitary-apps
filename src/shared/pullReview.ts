import { z } from "zod";

/**
 * Whether a pull request still needs a person's review before its host lets
 * it merge, as the host says it (docs/forge.md, "A review the host
 * requires"): `required` an approval the branch's rules ask for has not
 * come; `changes-requested` a reviewer asked for changes; `approved` the
 * review the rules ask for is given; `none` no review holds the merge;
 * `unknown` the host could not say. Unknown never reads as none.
 */
export const PULL_REVIEW_STATES = [
  "required",
  "changes-requested",
  "approved",
  "none",
  "unknown",
] as const;
export type PullReviewState = (typeof PULL_REVIEW_STATES)[number];

/**
 * One person or team a review waits on or heard from, by the handle the host
 * names them by (`alice`, a team's `acme/web-owners`); `codeOwner` when the
 * host asked them as a code owner.
 */
export const pullReviewerSchema = z.strictObject({
  name: z.string().min(1),
  team: z.literal(true).optional(),
  codeOwner: z.literal(true).optional(),
});
export type PullReviewer = z.infer<typeof pullReviewerSchema>;

/** The review fact a forge reads with a pull request. */
export const pullReviewSchema = z.strictObject({
  state: z.enum(PULL_REVIEW_STATES),
  /** Who the host asked and has not answered yet. */
  waitsOn: z.array(pullReviewerSchema).optional(),
  /** Whose newest review asks for changes. */
  changesBy: z.array(pullReviewerSchema).optional(),
  /**
   * The host lets the signed-in account merge without this review, as an
   * administrator under rules that allow it: the captain's click merges at
   * once, so the card offers a plain merge and says so (INF-8780 f1, the
   * captain's answer).
   */
  signInMaySkip: z.literal(true).optional(),
});
export type PullReview = z.infer<typeof pullReviewSchema>;

/** The review fact as a task's delivery keeps it: read on `head`, at `at`. */
export const keptPullReviewSchema = pullReviewSchema.extend({
  number: z.number().int().positive(),
  head: z.string().min(1),
  at: z.number(),
});
export type KeptPullReview = z.infer<typeof keptPullReviewSchema>;

/** Whether the review still holds the merge: someone must approve, or asked for changes. */
export function reviewHolds(review: Pick<PullReview, "state"> | null | undefined): boolean {
  return review?.state === "required" || review?.state === "changes-requested";
}

/** A reviewer's handle as people write it where the project lives: `@alice`, `@acme/web-owners`. */
export function reviewerHandle(reviewer: PullReviewer): string {
  return reviewer.name.startsWith("@") ? reviewer.name : `@${reviewer.name}`;
}

/** Handles joined in the order the host gave them, each once: `@alice, @acme/web-owners`. */
export function reviewerHandles(reviewers: readonly PullReviewer[] | undefined): string {
  return [...new Set((reviewers ?? []).map(reviewerHandle))].join(", ");
}

/**
 * Who the review waits on, as one line's fill: the reviewers who asked for
 * changes, or else those asked and not yet answered; empty when the host
 * names no one.
 */
export function reviewWho(review: PullReview): string {
  return reviewerHandles(
    review.state === "changes-requested" && review.changesBy?.length
      ? review.changesBy
      : review.waitsOn,
  );
}

/** The handles of the reviewers the review waits on who were asked as code owners, each once. */
export function codeOwnerHandles(review: PullReview): string {
  return reviewerHandles((review.waitsOn ?? []).filter((reviewer) => reviewer.codeOwner));
}
