import type { PullReview, PullReviewer } from "@shared/pullReview";
import { isSignInForgeFailure } from "../../forge";

type UserJson = { username?: string } | null | undefined;

/** One of a merge request's reviewers as `GET .../reviewers` lists them, with where their review stands. */
type ReviewerJson = { user?: UserJson; state?: string } | null;

/** A merge request's approvals as `GET .../approvals` answers. */
type ApprovalsJson = { approved_by?: ({ user?: UserJson } | null)[] } | null;

function named(user: UserJson): PullReviewer[] {
  return user?.username ? [{ name: user.username }] : [];
}

/**
 * A merge request's review fact from GitLab's own merge status
 * (`detailed_merge_status`): `requested_changes` is a reviewer asking for
 * changes, named by the reviewers list; `not_approved` waits on an approval,
 * from the reviewers not yet among those who approved. Any other status is
 * unknown, never none: GitLab reports one hold at a time, so a hold such as
 * `ci_must_pass` can stand in front of a `not_approved` it does not show.
 * `read` reads a path of the merge request; a list it cannot read names no
 * one, and the state still stands.
 */
export async function gitlabReview(
  status: string | undefined,
  reviewers: readonly { username?: string }[] | undefined,
  read: (part: "reviewers" | "approvals") => Promise<unknown>,
): Promise<PullReview> {
  if (status === "requested_changes") {
    const listed = await listOf<ReviewerJson>(read, "reviewers");
    const changesBy = listed.flatMap((item) =>
      item?.state === "requested_changes" ? named(item.user) : [],
    );
    return { state: "changes-requested", ...(changesBy.length ? { changesBy } : {}) };
  }
  if (status !== "not_approved") return { state: "unknown" };
  let approved: Set<string> | undefined;
  try {
    const answer = (await read("approvals")) as ApprovalsJson;
    approved = new Set(
      (answer?.approved_by ?? []).flatMap((item) => named(item?.user)).map((user) => user.name),
    );
  } catch (caught) {
    if (isSignInForgeFailure(caught)) throw caught;
  }
  // Without the approvals, who still owes one is not known: name no one.
  const waitsOn = approved
    ? (reviewers ?? []).flatMap((user) =>
        named(user).filter((reviewer) => !approved.has(reviewer.name)),
      )
    : [];
  return { state: "required", ...(waitsOn.length ? { waitsOn } : {}) };
}

async function listOf<T>(
  read: (part: "reviewers" | "approvals") => Promise<unknown>,
  part: "reviewers",
): Promise<T[]> {
  try {
    const answer = await read(part);
    return Array.isArray(answer) ? (answer as T[]) : [];
  } catch (caught) {
    if (isSignInForgeFailure(caught)) throw caught;
    return [];
  }
}
