import { type DeviceView, deviceRunsWork } from "@shared/devices";
import {
  KEPT_FILES_LENGTHS,
  KEPT_FILES_MS,
  type KeptFilesComputers,
  type KeptFilesLength,
  type KeptFilesView,
} from "@shared/keptFiles";
import type { WorkOrderResponse } from "@shared/work";
import type { OutsideReads } from "../integrations/outsideReads";
import type { Ticker } from "../orchestrator/ticker";
import type { PlacedSessions } from "../placed/placedSessions";
import type { WorkDevices } from "../placed/workDevices";
import type { SettingsStore } from "../storage/settingsStore";
import type { WorkspaceService } from "../workspace/workspaceService";
import { ClosedTaskFiles, type ClosedTaskFilesOptions } from "./closedTaskFiles";
import { KeptFilesElsewhere } from "./keptFilesElsewhere";
import { KeptWorkingFiles, type KeptWorkingFilesOptions } from "./keptWorkingFiles";
import type { LeftoverPrograms } from "./leftoverPrograms";
import { TaskTempFiles, type TaskTempFilesOptions, type TempRemoval } from "./taskTemp";

/** Settings → General's Keep a closed task's working files, over its passes. */
export type KeptFilesControl = {
  view(): KeptFilesView;
  /** Saves the length, then runs every pass, so a shorter time deletes what it ends at once. */
  setLength(length: KeptFilesLength): Promise<KeptFilesView>;
  /** Deletes every kept file for good, here now and on each computer that runs work at its next pass (Remove, and a purge). */
  removeAll(): Promise<KeptFilesView>;
  /** The Kept working files folder on this computer. */
  folder(): string;
  /** What each computer keeps, this one first, then each computer that runs work keeping any. */
  computers(): KeptFilesComputers;
};

/** A computer's answer to `inf:session:clean-temp`, as the temporary folder pass reads it. */
export function tempRemovalOf(result: WorkOrderResponse<"inf:session:clean-temp">): TempRemoval {
  if (result.status === "removed")
    return { status: result.kept ? "kept" : "removed", bytes: result.bytes };
  if (result.status === "pending")
    return { status: "pending", bytes: 0, reason: result.reason ?? "safe removal is uncertain" };
  return { status: "absent", bytes: 0 };
}

/** Home wiring for what a closed task leaves on disk (docs/task-retention.md); each owner keeps its own passes. */
export function startHomeTaskFiles({
  paths,
  tasks,
  placed,
  workspace,
  leftoverPrograms,
  workDevices,
  ticker,
  settings,
  outsideReads,
  devices,
  devicesReadable,
  homeName,
}: {
  paths: ClosedTaskFilesOptions["paths"] & KeptWorkingFilesOptions["paths"];
  tasks: ClosedTaskFilesOptions["tasks"] & TaskTempFilesOptions["tasks"];
  placed: Pick<PlacedSessions, "removeClosedTaskFiles" | "removeClosedTaskTemp">;
  workspace: Pick<WorkspaceService, "deleteInBackground">;
  leftoverPrograms: Pick<LeftoverPrograms, "settled">;
  workDevices: Pick<WorkDevices, "onWorkDevice" | "inReach" | "ask" | "version">;
  ticker: Pick<Ticker, "now" | "register">;
  settings: Pick<
    SettingsStore,
    | "getKeptFilesLength"
    | "setKeptFilesLength"
    | "getKeptFilesRemovedAt"
    | "setKeptFilesRemovedAt"
    | "getKeptFilesThere"
    | "setKeptFilesThere"
  >;
  outsideReads: Pick<OutsideReads, "filesOf" | "removed">;
  /** The home's list of devices, for the computers that run work and their names. */
  devices: () => readonly Pick<DeviceView, "id" | "kind" | "name">[];
  /** Whether the home's list of devices could be read (`Pairing.readable`). */
  devicesReadable: () => boolean;
  homeName: () => string;
}): KeptFilesControl {
  const removals = {
    last: () => settings.getKeptFilesRemovedAt(),
    record: (at: number) => settings.setKeptFilesRemovedAt(at),
  };
  // Kept working files: while the person keeps them longer than a week the
  // two passes below move them apart instead of deleting them, and this
  // pass deletes them once the chosen time after each close ends.
  const kept = new KeptWorkingFiles({
    paths,
    tasks,
    length: () => settings.getKeptFilesLength(),
    outside: outsideReads,
    removals,
    deleteInBackground: (dir) => workspace.deleteInBackground(dir),
    now: ticker.now,
  });
  void kept.sweep();
  ticker.register("kept-working-files", 60 * 60 * 1000, () => kept.sweep());
  // The same files kept on each computer that runs work end on this
  // computer's clock too: pass now, at each renewed contact and hourly.
  const elsewhere = new KeptFilesElsewhere({
    work: workDevices,
    computers: () =>
      devicesReadable()
        ? devices()
            .filter((device) => deviceRunsWork(device.kind))
            .map((device) => device.id)
        : null,
    length: () => settings.getKeptFilesLength(),
    removals,
    saved: {
      read: () => settings.getKeptFilesThere(),
      write: (held) => settings.setKeptFilesThere(held),
    },
    tasks,
    now: ticker.now,
  });
  void elsewhere.sweep();
  workDevices.onWorkDevice((contact) => {
    if (contact.contact === "in-reach") void elsewhere.sweep();
  });
  ticker.register("kept-working-files-elsewhere", 60 * 60 * 1000, () => elsewhere.sweep());
  const keepsThere = (deviceId: string) => elsewhere.keepsThere(deviceId);
  // A closed task's leftover files go a week after its close, unless a live
  // task builds on it, was filed from it or waits on it
  // (docs/task-retention.md): pass now, at each close or renewed contact,
  // and hourly so a running app crosses the week without another close.
  const closedTaskFiles = new ClosedTaskFiles({
    paths,
    tasks,
    placed: {
      inReach: (deviceId) => workDevices.inReach(deviceId),
      keepsThere,
      remove: async (record, keep) => {
        const result = await placed.removeClosedTaskFiles(record, keep);
        // The row counts what that computer keeps from its answer to the next pass.
        if (keep && result.keptFiles?.length) void elsewhere.sweep();
        return result;
      },
    },
    deleteInBackground: (dir) => workspace.deleteInBackground(dir),
    now: ticker.now,
    keep: kept,
  });
  closedTaskFiles.watch();
  void closedTaskFiles.sweep();
  workDevices.onWorkDevice((contact) => {
    if (contact.contact === "in-reach") void closedTaskFiles.sweep();
  });
  ticker.register("closed-task-files", 60 * 60 * 1000, () => closedTaskFiles.sweep());
  // A provisioned temporary folder goes at the close, not after a week, and
  // a removal that could not finish is tried again on the same clocks.
  const taskTempFiles = new TaskTempFiles({
    paths,
    tasks,
    keepsThere,
    removePlaced: async (record, keep) => {
      const result = tempRemovalOf(await placed.removeClosedTaskTemp(record, keep));
      if (result.status === "kept") void elsewhere.sweep();
      return result;
    },
    leftoversSettled: (taskId) => leftoverPrograms.settled(taskId),
    deleteInBackground: (dir) => workspace.deleteInBackground(dir),
    now: ticker.now,
    keep: kept,
  });
  taskTempFiles.watch();
  void taskTempFiles.sweep();
  workDevices.onWorkDevice((contact) => {
    if (contact.contact === "in-reach") void taskTempFiles.sweep();
  });
  ticker.register("task-temp-files", 60 * 60 * 1000, () => taskTempFiles.sweep());
  // The row's counts of what each length would delete include the files
  // kept on other computers, so a shorter choice says all that goes.
  const view = (): KeptFilesView => {
    const here = kept.view();
    const now = ticker.now();
    const there = [...elsewhere.heldBy().values()].flat();
    const goes = Object.fromEntries(
      KEPT_FILES_LENGTHS.map((length) => [
        length,
        here.goes[length] +
          there.filter((task) => task.closedAt + KEPT_FILES_MS[length] <= now).length,
      ]),
    ) as KeptFilesView["goes"];
    return { ...here, goes };
  };
  return {
    view,
    setLength: async (length) => {
      settings.setKeptFilesLength(length);
      await Promise.all([
        kept.sweep(),
        elsewhere.sweep(),
        closedTaskFiles.sweep(),
        taskTempFiles.sweep(),
      ]);
      return view();
    },
    removeAll: async () => {
      await kept.removeAll();
      await elsewhere.sweep();
      return view();
    },
    folder: () => kept.folder(),
    computers: () => {
      const here = kept.view();
      const names = new Map(devices().map((device) => [device.id, device.name]));
      const others = [...elsewhere.heldBy()]
        .filter(([, tasks]) => tasks.length > 0)
        .map(([deviceId, tasks]) => ({
          computer: names.get(deviceId) ?? deviceId,
          here: false,
          bytes: Math.round(tasks.reduce((sum, task) => sum + task.bytes, 0)),
          tasks: tasks.length,
        }))
        .sort((a, b) => a.computer.localeCompare(b.computer));
      return [
        { computer: homeName(), here: true, bytes: here.bytes, tasks: here.tasks },
        ...others,
      ];
    },
  };
}
