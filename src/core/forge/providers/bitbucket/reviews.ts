import type { PullReview, PullReviewer } from "@shared/pullReview";

/** One person on a Bitbucket Cloud pull request, as its own reading lists them. */
export type CloudParticipantJson = {
  user?: { nickname?: string; username?: string } | null;
  /** `REVIEWER` or `PARTICIPANT`. */
  role?: string;
  approved?: boolean;
  /** `approved`, `changes_requested`, or null for no review yet. */
  state?: string | null;
};

/**
 * Bitbucket Cloud's merge checks that hold a pull request for an approval
 * (its branch restrictions' kinds).
 */
const APPROVAL_CHECKS = new Set(["minimum_approvals", "minimum_default_reviewer_approvals"]);

function cloudName(participant: CloudParticipantJson): PullReviewer[] {
  const name = participant.user?.nickname ?? participant.user?.username;
  return name ? [{ name }] : [];
}

/**
 * A Bitbucket Cloud pull request's review fact from its participants and the
 * kinds of its blocking merge checks: a participant whose review asks for
 * changes is a changes request; a blocking approval check waits on the
 * reviewers who have not approved; any other hold is not a review.
 */
export function cloudReview(
  participants: readonly CloudParticipantJson[] | undefined,
  blockingKinds: readonly string[],
): PullReview {
  const people = participants ?? [];
  const changesBy = people.flatMap((person) =>
    person.state === "changes_requested" ? cloudName(person) : [],
  );
  if (changesBy.length || blockingKinds.includes("no_changes_requested"))
    return { state: "changes-requested", ...(changesBy.length ? { changesBy } : {}) };
  if (!blockingKinds.some((kind) => APPROVAL_CHECKS.has(kind))) return { state: "none" };
  const waitsOn = people.flatMap((person) =>
    person.role === "REVIEWER" && person.approved !== true ? cloudName(person) : [],
  );
  return { state: "required", ...(waitsOn.length ? { waitsOn } : {}) };
}

/** One reviewer on a Bitbucket Data Center pull request. */
export type DataCenterReviewerJson = {
  user?: { name?: unknown; slug?: unknown } | null;
  /** `APPROVED`, `NEEDS_WORK` or `UNAPPROVED`. */
  status?: unknown;
  approved?: unknown;
};

function dataCenterName(reviewer: DataCenterReviewerJson): PullReviewer[] {
  const name = reviewer.user?.slug ?? reviewer.user?.name;
  return typeof name === "string" && name ? [{ name }] : [];
}

/**
 * A Data Center pull request held by merge vetoes, read from its reviewers'
 * typed statuses, never the vetoes' words: a reviewer marking it needs work
 * is a changes request; reviewers who have not approved are who it waits
 * on; with no reviewer to name, the server did not say whether the veto is
 * a review, so it is unknown.
 */
export function dataCenterReview(
  reviewers: readonly DataCenterReviewerJson[] | undefined,
): PullReview {
  const people = reviewers ?? [];
  const changesBy = people.flatMap((person) =>
    person.status === "NEEDS_WORK" ? dataCenterName(person) : [],
  );
  if (changesBy.length) return { state: "changes-requested", changesBy };
  const waitsOn = people.flatMap((person) =>
    person.status !== "APPROVED" && person.approved !== true ? dataCenterName(person) : [],
  );
  return waitsOn.length ? { state: "required", waitsOn } : { state: "unknown" };
}
