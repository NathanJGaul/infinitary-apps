import {
  type WorkspacePaths,
  WorkspaceService,
  type WorkspaceServiceOptions,
} from "./workspaceService";

/** The settings every computer's copy keeper states, so none is left at a default by omission. */
type Stated = "namingRule" | "knownHosts" | "pool" | "fetchTimeoutMs";

export type CopyKeeperOptions = Omit<WorkspaceServiceOptions, Stated> &
  Required<Pick<WorkspaceServiceOptions, Stated>>;

/**
 * The one build of a computer's copy keeper, the home's and each computer
 * that runs work's (docs/helper.md, "Its working copies"): its naming rule,
 * the hosts it signs in to, its pool of warm trees and how long a fetch may
 * take are each required, so a setting one computer reads is never missing
 * on another by accident. A computer that has none of one says so, as the
 * helper says no naming rule.
 */
export function copyKeeper(paths: WorkspacePaths, options: CopyKeeperOptions): WorkspaceService {
  return new WorkspaceService(paths, options);
}
