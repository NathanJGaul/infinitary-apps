import { englishOf, said } from "@shared/i18n/said";
import {
  type KeptPullReview,
  type PullReview,
  reviewerHandles,
  reviewHolds,
  reviewWho,
} from "@shared/pullReview";
import type { ForgePull } from "../forge";
import type { TaskService } from "../tasks/taskService";

function sameReview(a: KeptPullReview | undefined, b: KeptPullReview | undefined): boolean {
  if (!a || !b) return a === b;
  return (
    a.number === b.number &&
    a.head === b.head &&
    a.state === b.state &&
    reviewerHandles(a.waitsOn) === reviewerHandles(b.waitsOn) &&
    reviewerHandles(a.changesBy) === reviewerHandles(b.changesBy) &&
    codeOwners(a) === codeOwners(b) &&
    a.signInMaySkip === b.signInMaySkip
  );
}

function codeOwners(review: PullReview): string {
  return (review.waitsOn ?? []).map((reviewer) => (reviewer.codeOwner ? "1" : "0")).join("");
}

/**
 * Whether pull request `number` is the task's own: with another pull
 * request selected, its own change's number; otherwise the number its
 * delivery holds, or any before one is recorded (`changeContext.ts`).
 */
function ownPull(tasks: TaskService, taskId: string, number: number): boolean {
  const delivery = tasks.get(taskId)?.delivery;
  const own = delivery?.checkTarget
    ? tasks.changeFor(taskId)?.handle?.number
    : (delivery?.prNumber ?? number);
  return own === number;
}

/**
 * Keep the review fact a reading of the task's own pull request carries on
 * its delivery (docs/forge.md, "A review the host requires"): the merge
 * card's words, its Approval state and a kept merge's review wait read it.
 * A pull request its host reads clean is held by no review, so the fact
 * goes; one read without a review fact, or with an unknown one at the
 * version already kept, keeps the last. A reading that changes nothing
 * writes nothing, and so does a reading of another pull request the task
 * reviews.
 *
 * A changes request the task did not hold before, while no runbook reads
 * the pull request's comments for its crewmate, tells the captain once that
 * the Pull request comments runbook would let the crew handle it (the
 * captain's answer to INF-8759's question 2): the crew otherwise waits for
 * their word, as it always has.
 */
export function observePullReview(
  tasks: TaskService,
  taskId: string,
  pull: ForgePull,
  at: number,
  commentsWatched: boolean,
): void {
  if (!ownPull(tasks, taskId, pull.number)) return;
  const before = tasks.get(taskId)?.delivery?.pullReview;
  const open = pull.state === "open" && !pull.merged;
  // A read the host could not answer says nothing new about the same version.
  const unsaid =
    pull.review?.state === "unknown" &&
    before?.number === pull.number &&
    before.head === pull.headSha;
  const next: KeptPullReview | undefined =
    open && pull.review && !unsaid
      ? { ...pull.review, number: pull.number, head: pull.headSha, at }
      : open && pull.readiness === "clean"
        ? undefined
        : before;
  if (sameReview(before, next)) return;
  tasks.delivery.recordChangeEvidence(taskId, { pullReview: next });
  if (next?.state !== "changes-requested" || commentsWatched) return;
  const told =
    before?.state === "changes-requested" &&
    before.number === next.number &&
    reviewerHandles(before.changesBy) === reviewerHandles(next.changesBy);
  if (told) return;
  const who = reviewWho(next);
  const fact = who
    ? said("mergeReviewChangesRunbook", { who })
    : said("mergeReviewChangesRunbookUnnamed");
  tasks.note(taskId, englishOf(fact), {
    news: true,
    feed: true,
    actor: "host",
    data: { feedLine: true, said: fact },
  });
}

/** The kept review of the task's pull request `number` at `head` while it holds the merge. */
export function heldPullReview(
  kept: KeptPullReview | undefined,
  number: number | undefined,
  head: string | undefined,
): KeptPullReview | undefined {
  return kept && kept.number === number && kept.head === head && reviewHolds(kept)
    ? kept
    : undefined;
}

/**
 * The kept review that holds the version the task's delivery offers: the
 * one fact the merge card's button words and its Approval state both read,
 * so the button never says it waits on a review the strip does not show.
 */
export function offeredPullReview(
  delivery: { pullReview?: KeptPullReview; prNumber?: number; headSha?: string } | null | undefined,
): KeptPullReview | undefined {
  return heldPullReview(delivery?.pullReview, delivery?.prNumber, delivery?.headSha);
}
