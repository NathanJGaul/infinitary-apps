/**
 * The account a task placed on a computer that runs work starts on
 * (INF-8661 part 3, docs/helper.md "A task's model"): that computer's
 * selector picks among its own accounts by the one rule; only while that
 * computer's sign-ins are unread does the account placement chose stand,
 * and a pick the rule refused over a report that was read stands for none.
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { AUTOMATIC_COMPUTER, placementSnapshotSchema } from "@shared/placement";
import type { ComputerSignIns } from "@shared/signIns";
import { describe, expect, it, vi } from "vitest";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { PI_CONTROL_PROFILE } from "../pi/controlProfile";
import type { AutomaticPlacement } from "../placed/automaticPlacement";
import type { CrewMachines } from "../placed/crewMachines";
import type { SessionSpec } from "../session/session";
import type { TaskRecord } from "../storage/taskRecords";
import { seedTask } from "../tasks/seedTask";
import type { AccountAttachment } from "./crewSupervisorOptions";

vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

fakeCrewTimersEachTest();

const MACHINE = "875ece86-3e09-4c54-a108-15fafad9b31b";
const NAME = "the Mac mini";
const MOCK = { provider: "fm-mock", id: "mock-1" };
/** The account Automatic named when it placed the task there. */
const PLACED_ON = "acct-placed-there";

/** A task Automatic places on the Mac mini, whose sign-ins say `said`, and a selector there that picks `picks`. */
async function placedStart(said: ComputerSignIns | null, picks: string | undefined) {
  const crew = fakeCrewmate();
  const work = scratchDir("placed-account-");
  const opened: SessionSpec[] = [];
  const machines = {
    computers: () => [MACHINE],
    nameOf: () => NAME,
    placeOf: () => ({ who: NAME, where: `on ${NAME}` }),
    ready: () => true,
    signInsOf: async () => said,
    served: async () => undefined,
    signInWait: () => undefined,
    accountOf: () => undefined,
    cutOffOf: () => undefined,
    servingAccount: () => undefined,
    takesCheckDeclarations: () => true,
    folders: () => ({
      work,
      sessions: join(work, "sessions"),
      evidence: join(work, "evidence"),
      temp: join(work, "temp"),
    }),
    prepare: async (_machine: string, id: string) => ({ cwd: work, branch: `fm/task-${id}` }),
    checkedOut: async () => null,
    factories: () => ({
      pi: {
        backend: "pi",
        controlProfile: PI_CONTROL_PROFILE,
        open: async (spec: SessionSpec) => {
          opened.push(spec);
          return crew;
        },
      },
    }),
    install: async () => ({ outcome: "skipped" }),
  } as unknown as CrewMachines;
  const automatic = {
    choose: async (record: TaskRecord) => {
      h.tasks.placement.commitPlacement(record.id, () =>
        placementSnapshotSchema.parse({
          version: 1,
          at: Date.parse("2026-12-03T20:40:00Z"),
          computerId: MACHINE,
          computerName: NAME,
          physicalComputerId: "b".repeat(64),
          orderId: "order-1",
          demand: { cpu: 0.5, memoryBytes: 2 * 1024 ** 3 },
          model: MOCK,
          acceptedFallback: false,
          requirements: { tools: [] },
          candidateCount: 1,
          candidates: [],
        }),
      );
      return {
        computerId: MACHINE,
        accountId: PLACED_ON,
        routed: { choice: MOCK, bucket: "high", rule: "R8" },
      };
    },
  } as unknown as Pick<AutomaticPlacement, "choose">;
  const selectForSpawn = vi.fn(async () => picks);
  const accounts: AccountAttachment = {
    selectForSpawn,
    reselectForResume: async () => ({ changed: false }),
    labelOf: () => undefined,
  };
  const h = setup(crew, { machines, automatic, accounts });
  const path = scratchDir("placed-account-repo-");
  execFileSync("git", ["-C", path, "init", "--initial-branch=main"], { stdio: "ignore" });
  // An origin makes the scratch project one a computer that runs work can take; no network call follows.
  execFileSync(
    "git",
    ["-C", path, "remote", "add", "origin", "https://github.com/infinitary-labs/example.git"],
    { stdio: "ignore" },
  );
  const repo = (await h.repos.setup({ kind: "adopt", path, name: "example" })).repo;
  h.repos.setRunsOn(repo.id, AUTOMATIC_COMPUTER);
  const task = seedTask(h.tasks, {
    id: "8732aaaa",
    title: "Placed work",
    repoId: repo.id,
    prompt: "do the placed work",
    status: "queued",
    shape: { kind: "chore", deliverable: "change" },
  });
  await h.supervisor.starts.dispatchQueuedTask(task.id);
  await tick();
  return { opened, selectForSpawn, taskId: task.id, h };
}

/** A Mac mini that said what it holds: one account, which the rule refused. */
const read: ComputerSignIns = { providers: [], accounts: [], quota: null };

describe("the account a placed start runs on", () => {
  it("runs on the account that computer's selector picks there", async () => {
    const { opened, selectForSpawn, taskId } = await placedStart(read, "acct-picked-there");
    expect(selectForSpawn).toHaveBeenCalledWith(taskId, MOCK.provider, { model: MOCK.id }, MACHINE);
    expect(opened[0]?.binding?.accountId).toBe("acct-picked-there");
  });

  it("keeps placement's account while that computer has not said what it holds", async () => {
    const { opened } = await placedStart(null, undefined);
    expect(opened[0]?.binding?.accountId).toBe(PLACED_ON);
  });

  it("names no account when that computer said what it holds and the rule picked none", async () => {
    const { opened } = await placedStart(read, undefined);
    expect(opened).toHaveLength(1);
    expect(opened[0]?.binding?.accountId).toBeUndefined();
  });
});
