import {
  app,
  BrowserWindow,
  dialog,
  Event,
  ipcMain,
  Menu,
  Notification,
  screen,
  shell,
  Tray,
} from "electron";
import {
  attachTitlebarToWindow,
  setupTitlebar,
} from "custom-electron-titlebar/main";
import * as path from "path";
import * as fs from "fs";
import * as configStorage from "./configStorage.js";
import os from "os";
import { runFileDetached } from "./execUtil.js";
import { canImportDirectly, importBeatmap } from "./osuPlatform.js";
import {
  isMac,
  isWindows,
  savedBeatmapHint,
  supportsOverlay,
} from "./platform.js";
import { version } from "./appInfo.js";
import { muteApp, unmuteApp } from "./volumeUtil.js";
import { fileURLToPath } from "url";

const gotTheLock = app.requestSingleInstanceLock();

const isDev = "ELECTRON_IS_DEV" in process.env || !app.isPackaged;

let tray: Tray | undefined;

let overlayKeybind: string = "F6";

let mainWindow: BrowserWindow | undefined;
let settingsWindow: BrowserWindow;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

setupTitlebar();
configStorage.init();

function openSettings() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show();
    settingsWindow.focus();
    return;
  }

  const point = screen.getCursorScreenPoint();
  const { bounds } = screen.getDisplayNearestPoint(point);

  settingsWindow = new BrowserWindow({
    parent: mainWindow,
    x: bounds.x,
    y: bounds.y,
    icon: path.join(__dirname, "..", "assets", "logo.png"),
    // macOS displays modal windows as sheets, which have no title bar and no
    // window controls, so the dialog is only modal on Windows and Linux. As a
    // child window it still stays on top of the main window.
    modal: !isMac,
    width: 500,
    height: 290,
    title: "Settings",
    type: "dialog",
    minimizable: false,
    maximizable: false,
    resizable: false,
    titleBarStyle: "default",
    frame: true,
    webPreferences: {
      nodeIntegrationInWorker: true,
      preload: path.join(__dirname, "settings_preload.js"),
      nodeIntegration: true,
    },
  });

  settingsWindow.center();
  settingsWindow.show();
  settingsWindow.loadFile(path.join(__dirname, "..", "html", "settings.html"));
  if (isDev) {
    settingsWindow.webContents.openDevTools({ mode: "detach" });
  }
}

function createWindow() {
  if (mainWindow) {
    mainWindow.restore();
    mainWindow.focus();
    return;
  }
  const windowWidth = 1740;
  const windowHeight = 1035;

  const point = screen.getCursorScreenPoint();
  const { bounds } = screen.getDisplayNearestPoint(point);

  mainWindow = new BrowserWindow({
    titleBarStyle: "hidden",
    x: bounds.x,
    y: bounds.y,
    width: windowWidth,
    height: windowHeight,
    frame: false,
    show: false,
    webPreferences: {
      nodeIntegrationInWorker: true,
      preload: path.join(__dirname, "preload.js"),
      nodeIntegration: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith("https://osu.direct")) {
      shell.openExternal(url);
    }
    return { action: "deny" };
  });

  mainWindow.setSize(windowWidth, windowHeight);
  mainWindow.center();

  mainWindow.webContents.setUserAgent("osu.direct " + version);

  mainWindow.webContents.addListener("will-navigate", async (e, i) => {
    if (i.endsWith("/settings")) {
      e.preventDefault();
      openSettings();
    }
  });

  mainWindow.webContents.on("did-finish-load", () => mainWindow?.show());
  mainWindow.on("close", () => {
    const alreadyMinimized = configStorage.get("minimized");
    if (!alreadyMinimized) {
      new Notification({
        title: "osu.direct Desktop App",
        body: "I am here! Just click the Tray Icon to re-open the app.",
        icon: path.join(__dirname, "..", "assets", "logo.png"),
      }).show();
      configStorage.set("minimized", "true");
    }
    mainWindow = undefined;
  });

  mainWindow.hide();

  attachTitlebarToWindow(mainWindow);

  const menu = Menu.buildFromTemplate([]);
  Menu.setApplicationMenu(menu);

  mainWindow.loadURL("https://new.osu.direct/browse");

  if (isDev) {
    mainWindow.webContents.openDevTools({ mode: "detach" });
  }
}

function registerIPCHandles() {
  ipcMain.handle(
    "download",
    async (_e, data: { filename: string; data: ArrayBuffer }) => {
      const songsDir = (): string =>
        (configStorage.get("songs_dir") ?? { val: "" }).val as string;

      const askForSongsDir = (keptAt?: string) => {
        openSettings();
        return {
          message:
            "Please set your osu! songs directory!" +
            (keptAt ? ` The beatmap is kept at ${keptAt}.` : ""),
          failed: true,
        };
      };

      const mapName = data.filename
        .substring(0, data.filename.length - 4)
        .split(" ")
        .splice(1)
        .join(" ");

      const bytes = new Uint8Array(data.data);

      if (await canImportDirectly()) {
        const tempFile = path.join(os.tmpdir(), data.filename);
        await fs.promises.writeFile(tempFile, bytes);

        if (await importBeatmap(tempFile)) {
          return { message: "Successfully imported into osu!", failed: false };
        }

        // The client did not take the file (e.g. a failing osu-wine handler),
        // so keep the beatmap instead of leaving it in the temp folder.
        const folder = songsDir();
        if (!folder || folder == "") return askForSongsDir(tempFile);

        await fs.promises.copyFile(tempFile, path.join(folder, data.filename));
        await fs.promises.unlink(tempFile).catch(() => {});
        return {
          message:
            `Could not import ${mapName} into osu!, saved it to ${folder}.` +
            savedBeatmapHint,
          failed: false,
        };
      }

      const folder = songsDir();
      if (!folder || folder == "") return askForSongsDir();

      await fs.promises.writeFile(path.join(folder, data.filename), bytes);
      return {
        message: `Saved ${mapName} to ${folder}.${savedBeatmapHint}`,
        failed: false,
      };
    },
  );

  ipcMain.handle("update-client", async () => {
    if (!isWindows) {
      return {
        message: "Automatic updates are only supported in the Windows build.",
        failed: true,
      };
    }
    const tempFolder = os.tmpdir();
    const osuDirectUpdateFile = path.join(
      tempFolder,
      "osu.direct-desktop-update.exe",
    );
    const downloadRequest = await fetch("https://osu.direct/download/stable", {
      method: "GET",
      headers: {
        "User-Agent": "osu.direct " + version,
      },
    });
    if (!downloadRequest.ok) {
      return {
        message:
          "Failed to download update, please download manually from website.",
        failed: true,
      };
    }
    const fileArray = await downloadRequest.arrayBuffer();
    await fs.promises.writeFile(osuDirectUpdateFile, new Uint8Array(fileArray));
    runFileDetached(tempFolder, osuDirectUpdateFile);
    app.quit();
    return {
      message: "Successfully downloaded update.",
      failed: false,
    };
  });

  ipcMain.handle("browse-folder", async () => {
    const openFolderDialog = await dialog.showOpenDialog(settingsWindow, {
      properties: ["openDirectory"],
    });
    if (openFolderDialog.canceled || openFolderDialog.filePaths.length <= 0) {
      return "";
    }
    return openFolderDialog.filePaths[0];
  });

  ipcMain.handle("get-settings", async () => {
    const allSettings = configStorage.getAll();
    return allSettings;
  });

  ipcMain.handle("get-keybind", async () => {
    return overlayKeybind;
  });

  ipcMain.on("set-keybind", async (_e: Event, keybind: string) => {
    overlayKeybind = keybind;
    configStorage.set("overlay_keybind", keybind);
  });

  ipcMain.on("set-folder", async (_e: Event, folder: string) => {
    configStorage.set("songs_dir", folder);
  });

  ipcMain.on("set-osu-mute", async (_e: Event, mute: string) => {
    configStorage.set("mute_osu", mute);
  });

  ipcMain.on("preview-play", async () => {
    const muteOsuOnPreview = configStorage.get("mute_osu")?.val ?? true;
    if (muteOsuOnPreview) {
      muteApp("osu!");
    }
  });

  ipcMain.on("preview-stop", async () => {
    const muteOsuOnPreview = configStorage.get("mute_osu")?.val ?? true;
    if (muteOsuOnPreview) {
      unmuteApp("osu!");
    }
  });
}

if (!gotTheLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    registerIPCHandles();
    createWindow();

    app.on("activate", function () {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });

    tray = new Tray(path.join(__dirname, "..", "assets", "logo.png"));
    const contextMenu = Menu.buildFromTemplate([
      { label: "Show", click: () => createWindow() },
      { role: "quit" },
    ]);
    tray.setToolTip("osu.direct Desktop App");
    tray.on("double-click", () => createWindow());
    tray.setContextMenu(contextMenu);

    const overlayKey = configStorage.get("overlay_keybind");
    if (overlayKey) overlayKeybind = overlayKey.val as string;

    if (supportsOverlay) {
      const { startOverlayWatcher } = await import("./overlay.js");
      startOverlayWatcher({ isDev, getKeybind: () => overlayKeybind });
    }
  });

  app.on("window-all-closed", async () => {
    /* if (process.platform !== "darwin") {
      app.quit();
    } */
  });
}
