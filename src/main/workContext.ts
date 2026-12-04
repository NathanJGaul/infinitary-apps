import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import {
  launchctlAt,
  type ServiceManager,
  systemLaunchctl,
  systemSystemctl,
} from "@core/helper/background";
import { appLauncher } from "@core/helper/launcher";
import { type HelperPlace, helperPlace } from "@core/helper/place";
import { type Launchctl, type Launcher, userConfigHome } from "@core/helper/serviceLifecycle";
import { windowsAccount } from "@core/helper/windowsTask";
import { hostEnv } from "@core/hostEnv";
import { hostPlatform } from "@core/platform";
import { findOnPath } from "@core/userBin";
import { SETTING_PREFIXES, settingFrom } from "@shared/envSettings";
import type { BuildFlavor } from "@shared/userDataFolders";
import { app } from "electron";
import { folderSpellingFor, readPackageJsonAt, runFlavor, sourceRunIsolated } from "./userDataDir";

/**
 * Where this user's work lives and how its background starts
 * (docs/helper.md, "Where it keeps its data", "In the background"), as the
 * work mode (./work.ts) and the app's window (./app.ts) both read it: the
 * window of a computer that joined at its first launch sets that computer's
 * work up there, and the window of a computer a command or its address added
 * controls its home with the grant its work keeps.
 */

/**
 * What a development run's background carries of its own environment: these
 * settings under either of their names (`@shared/envSettings`), and Pi's
 * offline switch.
 */
const DEVELOPMENT_STAND_INS = [
  "HELPER_DATA_DIR",
  "FOLDER_SPELLING",
  "DEVICE_NAME",
  "LAUNCHCTL",
  "SYSTEMCTL",
  "SCHTASKS",
  "CLAUDE_CLI",
  "SYSTEM_GIT",
  "RUN_NOTE_HOLD",
] as const;
const CARRIED_STAND_INS: readonly string[] = [
  ...DEVELOPMENT_STAND_INS.flatMap((name) => SETTING_PREFIXES.map((prefix) => `${prefix}${name}`)),
  "PI_OFFLINE",
];

export type WorkContext = {
  place: HelperPlace;
  /**
   * The background starts this app again as it was started here, for work
   * from another computer: the program itself, never the Ubuntu, Fedora or
   * Arch package's launcher (`appLauncher`'s `program`).
   */
  launcher: Launcher;
  /**
   * How the person's own run agent starts this app (./commandStarter.ts):
   * through the package's launcher, which turns Chromium's sandbox off only
   * where it cannot start, as in a container (docs/linux-packages.md, "The
   * sandbox").
   */
  personLauncher: Launcher;
  /** Null when nothing may be set up in the background, as in a test. */
  serviceManager: ServiceManager | null;
  backgroundEnv: Readonly<Record<string, string>>;
};

/**
 * The flavor of this run's folders and every name derived from them - its
 * background and run labels, its standby lock, the folder it looks for on
 * another computer. A run from source opens the person's own folders, as the
 * window does (./userDataDir.ts `runFlavor`), unless its data or its work is
 * isolated: then it keeps the development flavor's folders and names.
 */
export function ownRunFlavor(isolatedUserData?: string): BuildFlavor {
  return runFlavor({
    packaged: app.isPackaged,
    readAppPackageJson: readPackageJsonAt(app.getAppPath()),
    isolated: sourceRunIsolated({
      env: process.env,
      hasUserDataDirSwitch: app.commandLine.hasSwitch("user-data-dir"),
      isolatedUserData,
    }),
  });
}

/**
 * The work context. `isolatedUserData` is the app's own userData folder
 * when a test isolated it: then the work folder sits inside it unless the
 * test named one, and nothing is set up in the background unless the test
 * stands in its own service manager.
 */
export function workContext(isolatedUserData?: string): WorkContext {
  const env = process.env;
  const named = !app.isPackaged && Boolean(settingFrom(env, "HELPER_DATA_DIR")?.trim());
  const flavor = ownRunFlavor(isolatedUserData);
  const platform = hostPlatform();
  // Whose folders it reads: this build's own, or a development run's
  // stand-in for Infinitary's, which rehearses the one-time move of its work
  // (docs/helper.md, "Under the other name"), as the window's does.
  const place = helperPlace({
    packaged: app.isPackaged,
    flavor,
    appData: app.getPath("appData"),
    env,
    spelling: folderSpellingFor({ packaged: app.isPackaged, env }),
  });
  const isolated = !app.isPackaged && (named || Boolean(isolatedUserData));
  // A development run may stand in its own launchctl or systemctl, so a test
  // never loads a real agent, and its background carries the stand-ins it
  // was started with; one whose data a test isolated with no stand-in sets
  // up nothing in the background. An installed app reads neither.
  const standIn = app.isPackaged
    ? undefined
    : (platform === "linux"
        ? settingFrom(env, "SYSTEMCTL")
        : platform === "win32"
          ? settingFrom(env, "SCHTASKS")
          : settingFrom(env, "LAUNCHCTL")
      )?.trim();
  const starts = {
    packaged: app.isPackaged,
    platform,
    execPath: process.execPath,
    appDir: app.getAppPath(),
    resourcesDir: process.resourcesPath,
    env,
  };
  return {
    place:
      isolatedUserData && !named ? { ...place, dataDir: join(isolatedUserData, "work") } : place,
    launcher: appLauncher({ ...starts, program: true }),
    personLauncher: appLauncher(starts),
    serviceManager: standIn
      ? serviceManagerAt(platform, launchctlAt(standIn), env)
      : isolated
        ? null
        : systemServiceManager(platform, env),
    backgroundEnv: app.isPackaged
      ? {}
      : Object.fromEntries(
          CARRIED_STAND_INS.flatMap((name) => {
            const value = env[name];
            return value ? [[name, value]] : [];
          }),
        ),
  };
}

/**
 * This computer's own service manager for background work: launchd on a
 * Mac, this user's own Task Scheduler on Windows, in its system folder, and
 * on Linux this user's systemd where the search path finds its systemctl.
 * Without it Linux reports unavailable startup rather than confusing an
 * unsupported setup with a test that deliberately sets up nothing.
 */
function systemServiceManager(platform: string, env: NodeJS.ProcessEnv): ServiceManager | null {
  if (platform === "darwin") return { launchctl: systemLaunchctl };
  if (platform === "win32")
    return serviceManagerAt(
      platform,
      systemSystemctl(join(env.SystemRoot?.trim() || "C:\\Windows", "System32", "schtasks.exe")),
      env,
    );
  if (platform !== "linux") return null;
  const systemctl = findOnPath("systemctl", hostEnv());
  return systemctl
    ? serviceManagerAt(platform, systemSystemctl(systemctl), env)
    : {
        systemctl: async () => ({ ok: false, output: "" }),
        configHome: userConfigHome(env, homedir()),
        runtime: () => "unavailable",
      };
}

function serviceManagerAt(
  platform: string,
  program: Launchctl,
  env: NodeJS.ProcessEnv,
): ServiceManager {
  // Task Scheduler's task runs as this account, in its signed-in session.
  if (platform === "win32")
    return { schtasks: program, account: windowsAccount(env, userInfo().username) };
  if (platform !== "linux") return { launchctl: program };
  return { systemctl: program, configHome: userConfigHome(env, homedir()) };
}
