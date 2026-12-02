import { BrowserWindow, screen, WebContents } from "electron";
import * as path from "path";
import { fileURLToPath } from "url";
import { Window, windowManager } from "node-window-manager";
import { version } from "./appInfo.js";
import { keyNameToHex } from "./keyUtil.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * asdf-overlay only publishes Windows binaries, so it is an optional dependency
 * and this module is only loaded when the app runs on Windows.
 *
 * The declarations below describe the parts of the asdf-overlay API used here so
 * the project still type checks on platforms where the packages are not
 * installed.
 */
type InputState = "Pressed" | "Released";
type PercentLength = { ty: "percent" | "length"; value: number };
type GpuLuid = { low: number; high: number };
type Key = { code: number; extended: boolean };
type KeyboardInput =
  | { kind: "Key"; key: Key; state: InputState }
  | { kind: "Char" | "Ime" };

interface Overlay {
  event: {
    once(
      event: "added",
      listener: (
        id: number,
        width: number,
        height: number,
        luid: GpuLuid,
      ) => void,
    ): unknown;
    on(
      event: "keyboard_input",
      listener: (id: number, input: KeyboardInput) => void,
    ): unknown;
    on(event: "input_blocking_ended", listener: (id: number) => void): unknown;
    on(
      event: "resized",
      listener: (id: number, width: number, height: number) => void,
    ): unknown;
  };
  setPosition(id: number, x: PercentLength, y: PercentLength): Promise<void>;
  setAnchor(id: number, x: PercentLength, y: PercentLength): Promise<void>;
  setMargin(
    id: number,
    top: PercentLength,
    right: PercentLength,
    bottom: PercentLength,
    left: PercentLength,
  ): Promise<void>;
  listenInput(id: number, cursor: boolean, keyboard: boolean): Promise<void>;
  blockInput(id: number, block: boolean): Promise<void>;
}

type OverlayWindow = { id: number; overlay: Overlay };

interface OverlayConnection {
  disconnect(): Promise<void>;
}

interface OverlayCore {
  Overlay: { attach(dllDir: string, pid: number): Promise<Overlay> };
  defaultDllDir(): string;
  length(value: number): PercentLength;
}

interface OverlayElectronSurface {
  ElectronOverlaySurface: {
    connect(
      window: OverlayWindow,
      luid: GpuLuid,
      contents: WebContents,
    ): OverlayConnection;
  };
}

interface OverlayElectronInput {
  ElectronOverlayInput: {
    connect(window: OverlayWindow, contents: WebContents): OverlayConnection;
  };
}

// Typed as plain string so TypeScript does not try to resolve these modules on
// platforms where the optional dependencies are not installed.
const corePackage: string = "@asdf-overlay/core";
const surfacePackage: string = "@asdf-overlay/electron/surface";
const inputPackage: string = "@asdf-overlay/electron/input";

interface OverlayModules {
  core: OverlayCore;
  ElectronOverlaySurface: OverlayElectronSurface["ElectronOverlaySurface"];
  ElectronOverlayInput: OverlayElectronInput["ElectronOverlayInput"];
}

let modulesPromise: Promise<OverlayModules> | undefined;

function loadOverlayModules(): Promise<OverlayModules> {
  modulesPromise ??= (async () => {
    const core = (await import(corePackage)) as OverlayCore;
    const { ElectronOverlaySurface } = (await import(
      surfacePackage
    )) as OverlayElectronSurface;
    const { ElectronOverlayInput } = (await import(
      inputPackage
    )) as OverlayElectronInput;
    return { core, ElectronOverlaySurface, ElectronOverlayInput };
  })();
  return modulesPromise;
}

export interface OverlayOptions {
  isDev: boolean;
  getKeybind: () => string;
}

let injectedWindow: Window | undefined;

async function injectOverlay({ isDev, getKeybind }: OverlayOptions) {
  const osuWindow = windowManager
    .getWindows()
    .find((window) => window.getTitle().startsWith("osu!"));
  if (osuWindow) {
    if (injectedWindow) return;
    injectedWindow = osuWindow;
    const { core, ElectronOverlaySurface, ElectronOverlayInput } =
      await loadOverlayModules();
    const pid = osuWindow.processId;
    const overlay = await core.Overlay.attach(
      core.defaultDllDir().replace("app.asar", "app.asar.unpacked"),
      pid,
    );
    const [id, width, height, luid] = await new Promise<
      [number, number, number, GpuLuid]
    >((resolve) =>
      overlay.event.once("added", (id, width, height, luid) =>
        resolve([id, width, height, luid]),
      ),
    );
    const point = screen.getCursorScreenPoint();
    const { displayFrequency } = screen.getDisplayNearestPoint(point);
    const window: OverlayWindow = { id, overlay };
    await overlay.setPosition(id, core.length(0), core.length(0));
    await overlay.setAnchor(id, core.length(0), core.length(0));
    await overlay.setMargin(
      id,
      core.length(0),
      core.length(0),
      core.length(0),
      core.length(0),
    );

    let surface: OverlayConnection | null = null;
    await overlay.listenInput(id, false, true);

    const overlayWindow = new BrowserWindow({
      webPreferences: {
        offscreen: {
          useSharedTexture: true,
          sharedTexturePixelFormat: "argb",
        },
        transparent: true,
        backgroundThrottling: false,
        preload: path.join(__dirname, "preload_overlay.js"),
        nodeIntegration: true,
      },
      show: false,
    });
    overlayWindow.setSize(width, height, false);
    overlayWindow.webContents.frameRate = displayFrequency;

    let overlayInput: OverlayConnection | null = null;

    let shiftState: InputState = "Released";
    let ctrlState: InputState = "Released";
    let altState: InputState = "Released";
    let metaState: InputState = "Released";

    let block = false;

    overlay.event.on("keyboard_input", (_, input) => {
      const parts = getKeybind()
        .split("+")
        .map((p) => p.toUpperCase());
      const mainKey = parts[parts.length - 1];
      const mainKeyCode = Number(keyNameToHex(mainKey));

      const needsCtrl = parts.includes("CTRL");
      const needsShift = parts.includes("SHIFT");
      const needsAlt = parts.includes("ALT");
      const needsMeta = parts.includes("META");

      if (input.kind === "Key") {
        const key = input.key;
        if (key.code === 0x10 || key.code === 0xa0 || key.code === 0xa1) {
          shiftState = input.state;
        } else if (
          key.code === 0x11 ||
          key.code === 0xa2 ||
          key.code === 0xa3
        ) {
          ctrlState = input.state;
        } else if (
          key.code === 0x12 ||
          key.code === 0xa4 ||
          key.code === 0xa5
        ) {
          altState = input.state;
        } else if (
          key.code === 0x5b ||
          key.code === 0x5c ||
          key.code === 0xf1
        ) {
          metaState = input.state;
        }
      }

      const modifiersMatch =
        (ctrlState === "Pressed") === needsCtrl &&
        (shiftState === "Pressed") === needsShift &&
        (altState === "Pressed") === needsAlt &&
        (metaState === "Pressed") === needsMeta;

      if (
        (input.kind === "Key" &&
          input.state === "Released" &&
          input.key.code === mainKeyCode &&
          modifiersMatch) ||
        (block &&
          input.kind === "Key" &&
          input.state === "Released" &&
          input.key.code === 0x1b)
      ) {
        block = !block;

        if (block) {
          overlayInput = ElectronOverlayInput.connect(
            window,
            overlayWindow.webContents,
          );
          surface = ElectronOverlaySurface.connect(
            window,
            luid,
            overlayWindow.webContents,
          );
          overlayWindow.webContents.startPainting();
          overlayWindow.webContents.invalidate();
          overlayWindow.focusOnWebView();
          if (isDev) overlayWindow.webContents.openDevTools({ mode: "detach" });
        }
        void overlay.blockInput(id, block);

        return;
      }
    });

    overlay.event.on("input_blocking_ended", () => {
      block = false;
      overlayWindow.webContents.stopPainting();
      overlayWindow.blurWebView();
      void surface?.disconnect().then(() => {
        surface = null;
      });
      void overlayInput?.disconnect().then(() => {
        overlayInput = null;
      });
    });

    overlay.event.on("resized", (windowId, width, height) => {
      if (windowId !== id) {
        return;
      }
      overlayWindow.setSize(width, height);
    });

    overlayWindow.webContents.stopPainting();
    overlayWindow.webContents.setUserAgent("osu.direct-overlay " + version);
    await overlayWindow.loadURL("https://osu.direct/browse");
  } else {
    injectedWindow = undefined;
  }
}

/**
 * Start the in-game overlay. Only call this on Windows: asdf-overlay has no
 * build for other platforms.
 */
export function startOverlayWatcher(options: OverlayOptions) {
  setInterval(() => {
    void injectOverlay(options);
  }, 1000);
}
