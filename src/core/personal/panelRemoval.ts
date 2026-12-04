import type { FmEvent } from "@shared/events";
import type { PersonalSnapshot } from "@shared/personal/manifest";
import type { PanelRemoveAnswer } from "@shared/personal/panelRemoval";
import { panelRemovedLine, personalPanelRemovedLine } from "./panelLines";
import type { PersonalRemoval } from "./personalExtensions";

/**
 * Removing one of the captain's panels: the one owner behind every door -
 * the first mate's `personalize remove`, a Settings → Panels row and the
 * main window's remove zone (`inf:plugins:remove`) - so each takes away the
 * same things and leaves the same feed line (docs/personal-panels.md, "Fix
 * forward, remove").
 *
 * A panel built in the personal workspace leaves it in one commit with its
 * saved data (`PersonalExtensions.remove`); one added from elsewhere goes
 * with its files, its record and its saved data (`PluginInstaller.uninstall`).
 * Either way its place in the arrangement is forgotten. The app's own
 * panels and a runbook's are never removed here: the first mate hides the
 * one and points to Runbooks for the other, and the window offers neither.
 * Only an id the core serves as a panel now reaches the disk.
 */
export type PanelRemovalDeps = {
  personal: () => PersonalSnapshot;
  removePersonal: (id: string) => Promise<PersonalRemoval>;
  uninstallPlugin: (id: string) => Promise<{ removed: boolean }>;
  clearPanel: (id: string) => void;
  broadcastEvent: (event: FmEvent) => void;
  /** A task's key and title, to name the one building a panel. */
  task?: (id: string) => { key: string; title: string } | undefined;
};

export async function removePanel(deps: PanelRemovalDeps, id: string): Promise<PanelRemoveAnswer> {
  const panel = deps.personal().extensions.find((extension) => extension.id === id);
  if (!panel) return { removed: false, why: "unknown" };
  if (panel.runbook) return { removed: false, why: "runbook" };
  if (panel.source === "installed") {
    const taken = await deps.uninstallPlugin(id);
    if (!taken.removed) return { removed: false, why: "unknown" };
    deps.clearPanel(id);
    deps.broadcastEvent({ type: "personalized", text: panelRemovedLine(panel.title, panel.by) });
    return { removed: true, title: panel.title, committed: false };
  }
  const result = await deps.removePersonal(id);
  if (result.building) {
    const task = deps.task?.(result.building);
    return {
      removed: false,
      why: "building",
      title: panel.title,
      task: { id: result.building, ...(task ? { key: task.key, title: task.title } : {}) },
    };
  }
  if (!result.removed) return { removed: false, why: "unknown" };
  deps.clearPanel(id);
  deps.broadcastEvent({ type: "personalized", text: personalPanelRemovedLine(panel.title) });
  return { removed: true, title: panel.title, committed: result.committed };
}

/** The core's parts that `removePanel` reads and changes, as `createServices` holds them. */
export type PanelRemovalParts = {
  personal: { snapshot: () => PersonalSnapshot; remove: (id: string) => Promise<PersonalRemoval> };
  pluginInstaller: { uninstall: (id: string) => Promise<{ removed: boolean }> };
  preferences: { clearPanel: (id: string) => unknown };
  broadcastEvent: (event: FmEvent) => void;
  tasks: { get: (id: string) => { key: string; title: string } | undefined | null };
};

export function panelRemovalDeps(parts: PanelRemovalParts): PanelRemovalDeps {
  return {
    personal: () => parts.personal.snapshot(),
    removePersonal: (id) => parts.personal.remove(id),
    uninstallPlugin: (id) => parts.pluginInstaller.uninstall(id),
    clearPanel: (id) => {
      parts.preferences.clearPanel(id);
    },
    broadcastEvent: parts.broadcastEvent,
    task: (id) => {
      const task = parts.tasks.get(id);
      return task ? { key: task.key, title: task.title } : undefined;
    },
  };
}
