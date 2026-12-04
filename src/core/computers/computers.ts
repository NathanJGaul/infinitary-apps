import type { AllowanceReaderCheck } from "@shared/allowanceReader";
import type { ComputerReach } from "@shared/devices";
import type { KnownForgeHost } from "@shared/forge";
import type { NamingRule } from "@shared/runbooks";
import type { ComputerSignIns, SignInPlace } from "@shared/signIns";
import type { ContractChangeName } from "../connection/contractChanges";
import type { TaskRecord } from "../storage/taskRecords";
import { copyKeeper } from "../workspace/copyKeeper";
import { REMOTE_TIMEOUT_MS } from "../workspace/git";
import type { WorkspacePaths, WorkspaceService } from "../workspace/workspaceService";
import type { ComputerCopiesSide } from "./copies";
import { type DeviceComputerOptions, deviceComputer } from "./deviceComputer";
import { type HomeComputerOptions, homeComputer } from "./homeComputer";
import { type HomeCopiesWorkspace, homeCopies, recordedCopy } from "./homeCopies";

/**
 * The computer port (docs/helper.md, "A new feature"; docs/architecture.md
 * §14): each rule at the home reads a computer's facts and sends it orders
 * through `ComputerPort.at`, where null is the home itself, and never asks
 * whether it is at home. Two adapters answer it: the home's own by direct
 * calls (`./homeComputer.ts`), and a computer that runs work's by its last
 * report and orders over the link (`./deviceComputer.ts`). What must differ
 * between them is a fact here - its reach, the report's age, what an older
 * contract lacks - which a rule handles for every computer alike.
 */

/** Where a computer stands from the home: `here` is the home itself, always in reach. */
export type Reach = "here" | ComputerReach;

/** A computer's sign-ins as it last said them, and when the home heard them. */
export type SaidSignIns = { signIns: ComputerSignIns; asOf: number };

/** One change to one of a computer's own accounts, saved only on that computer. */
export type AccountChange =
  | { kind: "rename"; accountId: string; label: string }
  | { kind: "set-enabled"; accountId: string; enabled: boolean }
  | { kind: "pin"; providerId: string; accountId: string | null }
  | { kind: "keep-going"; accountId: string; on: boolean }
  /** Saves its allowance reader there, or removes it with null (docs/quota.md, "An allowance reader"). */
  | { kind: "allowance-reader"; accountId: string; command: string | null }
  /** Signs the computer out of the account; its row goes. */
  | { kind: "remove"; accountId: string };

/** A computer's own sign-ins, read and changed from the home. */
export type ComputerSignInsSide = {
  /**
   * What it last said, with its age; null when it has said nothing since
   * the home started. The home's own is read now, so its age is now.
   */
  said: () => Promise<SaidSignIns | null>;
  /**
   * Asks it now and answers what it said then. An out-of-reach computer
   * answers what it said before, or null, and never throws.
   */
  fresh: () => Promise<SaidSignIns | null>;
  /**
   * Makes one change there and resolves once the next `said` shows it.
   * Refuses, in words a person reads, a computer out of reach, one too
   * old to take the change, or an account it does not hold.
   */
  set: (change: AccountChange) => Promise<void>;
  /** Check now: runs an allowance reader's command once there and answers what it read, saving nothing. */
  checkReader: (command: string) => Promise<AllowanceReaderCheck>;
};

export type Computer = {
  /** The device id; null is the home. */
  readonly id: string | null;
  /** How words name it (`signInPlace`); null for the home, whose words say no place. */
  readonly place: SignInPlace | null;
  reach: () => Reach;
  /** Whether its contract lists a change; the home's own always does. */
  supports: (change: ContractChangeName) => boolean;
  readonly signIns: ComputerSignInsSide;
  /** Its working copies, retired by one rule on every computer (`./copies.ts`). */
  readonly copies: ComputerCopiesSide;
};

export class ComputerPort {
  constructor(
    private readonly home: Computer,
    private readonly there: (deviceId: string) => Computer,
  ) {}

  /** The home for null, or the computer that runs work with that id. */
  at(deviceId: string | null): Computer {
    return deviceId === null ? this.home : this.there(deviceId);
  }
}

/**
 * The home's copy keeper: the naming runbook's rule, the hosts the person
 * signs in to, the pool's own limits and the dispatch fetch's bound.
 */
export function homeCopyKeeper(
  paths: WorkspacePaths,
  namingRule: () => NamingRule | null,
  knownHosts: () => readonly KnownForgeHost[],
): WorkspaceService {
  return copyKeeper(paths, { namingRule, knownHosts, pool: {}, fetchTimeoutMs: REMOTE_TIMEOUT_MS });
}

/** The home's own working copies on the port: a running task's by its record, a leftover by its folder. */
export function homeCopiesOf(
  tasks: { get: (taskId: string) => TaskRecord | undefined },
  workspace: HomeCopiesWorkspace & Pick<WorkspaceService, "workspaceAt">,
): ComputerCopiesSide {
  return homeCopies(workspace, recordedCopy(tasks, workspace));
}

/** The port over the home's own adapter and one for each computer that runs work. */
export function computerPortOf(home: HomeComputerOptions, there: DeviceComputerOptions) {
  return new ComputerPort(homeComputer(home), (deviceId) => deviceComputer(there, deviceId));
}
