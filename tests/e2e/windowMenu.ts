import type { ElectronApplication, Page } from "@playwright/test";
import { readInMain } from "./mainProcess";

/**
 * The disposable Linux CI desktop, the one place a journey may use the system clipboard: there the
 * window's copy fills the clipboard Electron's edit flags read, so a menu's Paste can be picked.
 */
export const DISPOSABLE_DESKTOP = process.platform === "linux" && process.env.CI === "true";

/** A row of a menu the window popped: an item with whether it can be picked, or the line between items. */
export type ShownRow = { id: string; enabled: boolean } | "separator";

/** Where a menu the window popped was placed: at a point, or at the pointer when `x` and `y` are absent. */
export type ShownPlacement = { x?: number; y?: number; sourceType?: string };

type Watch = {
  menus: Electron.Menu[];
  placements: ShownPlacement[];
  held: () => Promise<string>;
  hold: (words: string) => Promise<void>;
};

/**
 * Watches the window's own right-click menus (docs/keyboard.md, "Copy with the pointer") from the
 * main process: each menu the window pops is kept for `shownMenus` and `pickInMenu` and drawn
 * nowhere, since a native menu would hold the main process until it closes.
 *
 * The window's copy command reaches the system clipboard only on `DISPOSABLE_DESKTOP`. Anywhere
 * else it goes to a private clipboard here, so a run never replaces the clipboard of the computer
 * it runs on: copy keeps the selection of the frame holding focus, as the system's copy would.
 * A menu's Paste follows that computer's own clipboard, so a journey picks it only on
 * `DISPOSABLE_DESKTOP`.
 */
export async function watchWindowMenus(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ BrowserWindow, Menu, clipboard }, system) => {
    const contents = BrowserWindow.getAllWindows()[0]?.webContents;
    if (!contents) throw new Error("no window to watch");
    const watch: Watch = {
      menus: [],
      placements: [],
      held: async () => clipboard.readText(),
      hold: async (words) => clipboard.writeText(words),
    };
    Menu.prototype.popup = function (this: Electron.Menu, options?: Electron.PopupOptions) {
      watch.menus.push(this);
      watch.placements.push({ x: options?.x, y: options?.y, sourceType: options?.sourceType });
    };
    if (!system) {
      let held = "";
      let copying: Promise<unknown> = Promise.resolve();
      watch.held = async () => {
        await copying;
        return held;
      };
      watch.hold = async (words) => {
        held = words;
      };
      contents.copy = () => {
        copying = (contents.focusedFrame ?? contents.mainFrame)
          .executeJavaScript("getSelection().toString()")
          .then((words: unknown) => {
            held = String(words);
          });
      };
    }
    (globalThis as { windowMenuWatch?: Watch }).windowMenuWatch = watch;
  }, DISPOSABLE_DESKTOP);
}

/** Every menu the window popped since `watchWindowMenus`, in order, each as its rows. */
export function shownMenus(app: ElectronApplication): Promise<ShownRow[][]> {
  return readInMain(() =>
    app.evaluate(() => {
      const watch = (globalThis as { windowMenuWatch?: Watch }).windowMenuWatch;
      if (!watch) throw new Error("watchWindowMenus first");
      return watch.menus.map((menu) =>
        menu.items.map(
          (item): ShownRow =>
            item.type === "separator" ? "separator" : { id: item.id, enabled: item.enabled },
        ),
      );
    }),
  );
}

/** Where each menu the window popped since `watchWindowMenus` was placed, in order. */
export function shownPlacements(app: ElectronApplication): Promise<ShownPlacement[]> {
  return readInMain(() =>
    app.evaluate(() => {
      const watch = (globalThis as { windowMenuWatch?: Watch }).windowMenuWatch;
      if (!watch) throw new Error("watchWindowMenus first");
      return watch.placements;
    }),
  );
}

/**
 * Picks the item `id` in the newest menu the window popped, as the person's click would; a
 * greyed-out item refuses, since the person cannot click it.
 */
export async function pickInMenu(app: ElectronApplication, id: string): Promise<void> {
  await app.evaluate((_, id) => {
    const watch = (globalThis as { windowMenuWatch?: Watch }).windowMenuWatch;
    const item = watch?.menus.at(-1)?.getMenuItemById(id);
    if (!item) throw new Error(`no ${id} in the window's newest menu`);
    if (!item.enabled) throw new Error(`${id} is greyed out in the window's newest menu`);
    item.click();
  }, id);
}

/** The words the window's copy command last put on the clipboard. */
export function clipboardWords(app: ElectronApplication): Promise<string> {
  return readInMain(() =>
    app.evaluate(() => {
      const watch = (globalThis as { windowMenuWatch?: Watch }).windowMenuWatch;
      if (!watch) throw new Error("watchWindowMenus first");
      return watch.held();
    }),
  );
}

/**
 * The formatted words (HTML) the window's copy command last put on the system clipboard, read only
 * on `DISPOSABLE_DESKTOP`: anywhere else the copy goes to the private clipboard `watchWindowMenus`
 * keeps, which holds plain words alone.
 */
export function clipboardMarkup(app: ElectronApplication): Promise<string> {
  if (!DISPOSABLE_DESKTOP)
    throw new Error("only the disposable Linux CI desktop has a clipboard to read");
  return readInMain(() => app.evaluate(({ clipboard }) => clipboard.readHTML()));
}

/** Puts `words` on the clipboard, so a later copy that copied nothing cannot pass for one that did. */
export async function holdOnClipboard(app: ElectronApplication, words: string): Promise<void> {
  await app.evaluate((_, words) => {
    const watch = (globalThis as { windowMenuWatch?: Watch }).windowMenuWatch;
    if (!watch) throw new Error("watchWindowMenus first");
    return watch.hold(words);
  }, words);
}

/** A right click at a point of the window, as the person's pointer gives one. */
export async function rightClickAt(page: Page, point: { x: number; y: number }): Promise<void> {
  await page.mouse.click(point.x, point.y, { button: "right" });
}
