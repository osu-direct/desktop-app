import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFile } from "child_process";
import { processes } from "systeminformation";
import { runFile } from "./execUtil.js";
import { isLinux, isMac, isWindows } from "./platform.js";

/**
 * osu!stable (native Windows or Wine through osu-winello/Wineskin) and osu!lazer
 * (native Linux/macOS build) accept beatmaps in different ways:
 *
 * - stable on Windows and stable through osu-winello are launched with the file.
 * - lazer has no import flag; handing the beatmap to the client (its executable,
 *   its macOS app bundle or the desktop file association) makes it import it.
 * - stable through Wineskin has no bridge, its maps go into the Songs folder.
 */
export type OsuClient = "stable" | "lazer";

export interface OsuProcess {
  processId: number;
  client: OsuClient;
  /** Executable or bundle that can be handed a beatmap file. */
  path?: string;
}

/**
 * Process listing with full command lines. Under Wine the Windows executable
 * name only shows up in the arguments, and AppImages show their own path.
 */
const psListing = (): Promise<string> =>
  new Promise<string>((res) => {
    execFile("ps", ["-Ao", "pid=,args="], (err, stdout) =>
      res(err ? "" : stdout),
    );
  });

const lazerExecutables = new Set([
  "osu!",
  "osu",
  "osu!lazer",
  "osu-lazer",
  "osu!.appimage",
  "osu.appimage",
]);

const isLazerCommand = (command: string): boolean => {
  const lower = command.toLowerCase();
  if (lower.includes("/osu!.app/") || lower.includes("/osu.app/")) {
    return true;
  }
  return lazerExecutables.has(path.basename(lower));
};

const macAppBundle = (binary: string): string | undefined => {
  const marker = binary.toLowerCase().indexOf(".app/");
  return marker === -1 ? undefined : binary.slice(0, marker + 4);
};

/**
 * Find a running osu!, including stable under Wine (osu-winello on Linux,
 * Wineskin on macOS) and the native lazer build.
 */
export async function findOsuProcess(): Promise<OsuProcess | undefined> {
  if (isWindows) {
    const { list } = await processes();
    const match = list.find(
      (entry) => entry.name.toLowerCase() === "osu!.exe",
    );
    return match
      ? { processId: match.pid, client: "stable", path: match.path }
      : undefined;
  }

  for (const line of (await psListing()).split("\n")) {
    const match = /^\s*(\d+)\s+(\S+)/.exec(line);
    if (!match) continue;
    const processId = Number(match[1]);
    const command = match[2];

    if (/osu!?\.exe/i.test(line) && !/--osuhandler/i.test(line)) {
      return { processId, client: "stable" };
    }
    if (isLazerCommand(command)) {
      return { processId, client: "lazer", path: command };
    }
  }
  return undefined;
}

function findOnPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // not here, keep looking
    }
  }
  return undefined;
}

/** osu-winello installs an `osu-wine` launcher that knows how to reach osu!. */
function findOsuWine(): string | undefined {
  return isLinux ? findOnPath("osu-wine") : undefined;
}

/** osu!lazer AppImages are usually kept in ~/Applications on Linux. */
function findLazerAppImage(): string | undefined {
  const dir = path.join(os.homedir(), "Applications");
  try {
    const entry = fs
      .readdirSync(dir)
      .find((name) => /^osu[!-]?lazer.*\.appimage$|^osu!?\.appimage$/i.test(name));
    return entry ? path.join(dir, entry) : undefined;
  } catch {
    return undefined;
  }
}

/** Installed lazer executable on Linux. */
function findLazerLauncher(): string | undefined {
  if (!isLinux) return undefined;
  return findOnPath("osu-lazer") ?? findOnPath("osu!") ?? findLazerAppImage();
}

/** Installed lazer app bundle on macOS. */
function findLazerBundle(): string | undefined {
  if (!isMac) return undefined;
  for (const candidate of [
    "/Applications/osu!.app",
    path.join(os.homedir(), "Applications/osu!.app"),
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Desktop association for beatmaps, which osu-winello and lazer both set up. */
const oszHandlerRegistered = (): Promise<boolean> =>
  new Promise<boolean>((res) => {
    execFile(
      "xdg-mime",
      ["query", "default", "application/x-osu-beatmap-archive"],
      (err, stdout) => res(!err && stdout.trim().length > 0),
    );
  });

type ImportTarget =
  | { method: "exe"; path: string }
  | { method: "osu-wine"; path: string }
  | { method: "lazer-linux"; path: string }
  | { method: "lazer-mac"; bundle: string }
  | { method: "xdg-open" };

/**
 * Where a beatmap should go. The osu! that is actually running wins, an
 * installed lazer is only used when no osu! is running, so playing stable under
 * Wineskin or osu-winello never diverts maps into a lazer installation.
 */
async function resolveImportTarget(): Promise<ImportTarget | undefined> {
  const running = await findOsuProcess();

  if (isWindows) {
    return running?.client === "stable" && running.path
      ? { method: "exe", path: running.path }
      : undefined;
  }

  if (isMac) {
    // A running Wineskin stable has no import bridge; its maps are saved into
    // the Songs folder by the caller instead of going to another client.
    if (running?.client === "stable") return undefined;

    const runningBundle =
      running?.client === "lazer" && running.path
        ? macAppBundle(running.path)
        : undefined;
    const bundle = runningBundle ?? findLazerBundle();
    return bundle ? { method: "lazer-mac", bundle } : undefined;
  }

  if (running?.client === "stable") {
    const osuWine = findOsuWine();
    if (osuWine) return { method: "osu-wine", path: osuWine };
  } else if (running?.client === "lazer" && running.path) {
    return { method: "lazer-linux", path: running.path };
  } else {
    const lazer = findLazerLauncher();
    if (lazer) return { method: "lazer-linux", path: lazer };
  }

  return (await oszHandlerRegistered()) ? { method: "xdg-open" } : undefined;
}

/**
 * Whether a beatmap can be handed to osu! directly instead of being saved into
 * the songs folder.
 */
export async function canImportDirectly(): Promise<boolean> {
  return (await resolveImportTarget()) !== undefined;
}

export async function importBeatmap(file: string): Promise<boolean> {
  const target = await resolveImportTarget();
  if (!target) return false;

  switch (target.method) {
    case "exe":
      return runFile(path.dirname(target.path), target.path, [file]);
    case "osu-wine":
      return runFile(path.dirname(target.path), target.path, [
        "--osuhandler",
        file,
      ]);
    case "lazer-linux":
      return runFile(path.dirname(target.path), target.path, [file]);
    case "lazer-mac":
      return runFile(os.homedir(), "open", ["-a", target.bundle, file]);
    case "xdg-open":
      return runFile(os.homedir(), "xdg-open", [file]);
  }
}
