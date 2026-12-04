import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { personalIdSchema, personalTitleSchema } from "@shared/personal/manifest";
import type { OffPanel, RemovablePanelSource } from "@shared/personal/panelRemoval";
import type { InstalledRoot } from "./framedPanels";
import { isPanelFolder } from "./liveWorkspace";

export async function hasOwnPanelFolder(root: string, id: string): Promise<boolean> {
  if (!personalIdSchema.safeParse(id).success) return false;
  const dir = join(root, id);
  return (
    (await lstat(dir).catch(() => null))?.isDirectory() === true && (await isPanelFolder(id, dir))
  );
}

async function metadata(
  root: string,
  id: string,
  source: RemovablePanelSource,
  by: string | null,
): Promise<OffPanel> {
  const title = await readFile(join(root, id, "manifest.json"), "utf8")
    .then((text) => personalTitleSchema.safeParse(JSON.parse(text)?.title))
    .catch(() => null);
  return { id, source, by, title: title?.success ? title.data : id };
}

function addedPanelMetadata(installed: InstalledRoot, record: { id: string; name: string }) {
  return personalIdSchema.safeParse(record.id).success
    ? metadata(installed.dir, record.id, "installed", record.name)
    : null;
}

export async function findOffPanel(
  workspace: string,
  installed: InstalledRoot | undefined,
  id: string,
  source: RemovablePanelSource,
): Promise<OffPanel | null> {
  if (source === "yours") {
    return (await hasOwnPanelFolder(workspace, id)) ? metadata(workspace, id, source, null) : null;
  }
  const record = installed?.list().find((panel) => panel.id === id);
  return installed && record ? addedPanelMetadata(installed, record) : null;
}

export async function listOffPanels(
  workspace: string,
  installed?: InstalledRoot,
): Promise<OffPanel[]> {
  const entries = await readdir(workspace, { withFileTypes: true }).catch(() => []);
  const own = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const panels = await Promise.all([
    ...own.map((id) => findOffPanel(workspace, undefined, id, "yours")),
    ...(installed?.list().map((record) => addedPanelMetadata(installed, record)) ?? []),
  ]);
  const found = panels.filter((panel) => panel !== null);
  const ownIds = new Set(
    found.filter((panel) => panel.source === "yours").map((panel) => panel.id),
  );
  const addedIds = new Set(
    found.filter((panel) => panel.source === "installed").map((panel) => panel.id),
  );
  return found.map(
    (panel): OffPanel =>
      (panel.source === "yours" ? addedIds : ownIds).has(panel.id)
        ? { ...panel, sharedData: true }
        : panel,
  );
}
