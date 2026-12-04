import { cpSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  SCREEN_READER_MANIFEST,
  writeScreenReaderRunbook,
} from "../../../tests/helpers/cardSectionRunbook";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  reboot,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { PI_CONTROL_PROFILE } from "../pi/controlProfile";
import type { CrewMachines } from "../placed/crewMachines";
import { Runbooks } from "../runbooks/runbooks";
import { seedProject } from "../workspace/seedProject";

// Intent: INF-8259's approved plan - only a task whose conversation was
// served a crew section that asks for a card section has a story without it
// refused, so the host records at the conversation's opening which card
// sections its served guidance asks for, and never asks a crewmate on a
// computer whose app cannot give sections.

fakeCrewTimersEachTest();

// A person's own runbook, in their runbooks folder, whose crew section asks every story for its section.
const PERSONAL = scratchDir("inf-served-section-asks-");
cpSync(writeScreenReaderRunbook(), join(PERSONAL, SCREEN_READER_MANIFEST.id), { recursive: true });
const ASKED = [["screen-reader"]];

function personalRunbooks(on: boolean) {
  return new Runbooks(
    join(process.cwd(), "resources/runbooks"),
    {
      getRunbookStates: () => ({ [SCREEN_READER_MANIFEST.id]: on }),
      setRunbookStates: () => {},
    },
    () => [],
    PERSONAL,
  );
}

async function opened(on: boolean) {
  const runbooks = personalRunbooks(on);
  const crewmate = fakeCrewmate();
  const h = setup(crewmate, { runbooks });
  seedProject(h.db, {
    id: "meterlab",
    name: "Meterlab",
    path: scratchDir("inf-served-section-asks-"),
    origin: "https://github.com/octo/meterlab.git",
    delivery: "queue-pr",
  });
  const { taskId } = await h.supervisor.intake.commission({
    title: "Load saved readings whole",
    intent: intentOf("a saved meter reading loses its unit"),
    repoId: "meterlab",
    shape: { kind: "fix" },
  });
  await vi.waitFor(() => expect(crewmate.promptCalls).toHaveLength(1));
  return { h, crewmate, taskId, served: () => h.tasks.get(taskId)?.delivery?.servedSectionAsks };
}

async function served(on: boolean) {
  return (await opened(on)).served();
}

/**
 * The task's conversation reopened on another computer, whose app does or
 * does not list story sections: one that does not cannot send them from its
 * prepare_change, so it is never asked for one.
 */
async function reopenedElsewhere(listsSections: boolean) {
  const first = await opened(true);
  first.crewmate.finishPrompt();
  await tick();
  await first.h.supervisor.disposeAll();
  first.h.tasks.placement.setDevice(first.taskId, "mac-mini");
  const boot = fakeCrewmate();
  const factory = {
    backend: "pi" as const,
    controlProfile: PI_CONTROL_PROFILE,
    open: async () => boot,
  };
  const machines = {
    computers: () => [],
    folders: () => ({ work: "/Users/kun/work/wt", sessions: "/Users/kun/work/sessions" }),
    factories: () => ({ pi: factory, claude: { ...factory, backend: "claude" as const } }),
    ready: () => true,
    nameOf: () => "Mac mini",
    placeOf: () => ({ where: "on Mac mini", name: "Mac mini" }),
    served: async () => ({ accounts: new Map() }),
    servingAccount: () => undefined,
    accountOf: () => undefined,
    signInsOf: async () => null,
    cutOffOf: () => undefined,
    knows: () => false,
    listsChange: (_machine: string, change: string) => listsSections && change === "story-sections",
  } as unknown as CrewMachines;
  const fresh = reboot(
    first.h,
    vi.fn(async () => boot),
    {
      machines,
      runbooks: personalRunbooks(true),
    },
  );
  await fresh.steer.steerCrewmate(first.taskId, "carry on");
  await vi.waitFor(() => expect(boot.promptCalls.length).toBeGreaterThan(0));
  const asks = first.served();
  await fresh.disposeAll();
  return asks;
}

describe("the card sections a crewmate's conversation was told to give", () => {
  it("records the section a served crew section asks for", async () => {
    expect(await served(true)).toEqual(ASKED);
  });

  it("records none while the runbook is off", async () => {
    expect(await served(false)).toBeUndefined();
  });

  it("records none for a conversation on a computer whose app cannot give sections", async () => {
    expect(await reopenedElsewhere(false)).toEqual([]);
    expect(await reopenedElsewhere(true)).toEqual(ASKED);
  });
});
