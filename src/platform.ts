/**
 * Platform identity and capabilities, defined once for the whole app.
 *
 * This module intentionally has no imports so it can be used from the main
 * process, preload scripts and the overlay module alike.
 */
export const isWindows = process.platform === "win32";
export const isLinux = process.platform === "linux";
export const isMac = process.platform === "darwin";

/**
 * The in-game overlay is built on asdf-overlay, which only ships a Windows
 * addon and DLLs, so it cannot run on a Linux or macOS host even when osu!
 * itself runs under Wine.
 */
export const supportsOverlay = isWindows;

/** Per application volume control (Windows audio sessions, pactl on Linux). */
export const supportsAppMute = !isMac;

/** Hint for beatmaps that were saved instead of handed to a running client. */
export const savedBeatmapHint = isWindows
  ? ""
  : " Start osu! (or press F5 in stable) to load it.";
