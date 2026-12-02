import { execFile } from "child_process";
import { setAppMuted } from "./winAudio.js";
import { isLinux, supportsAppMute } from "./platform.js";

const runCommand = (file: string, args: string[]): Promise<string> => {
  return new Promise<string>((res, rej) => {
    execFile(file, args, (err, stdout) => (err ? rej(err) : res(stdout)));
  });
};

// Matches stable (osu!.exe, osu!.exe through osu-winello) and osu!lazer
// (the `osu!` binary or an AppImage) audio streams.
const osuSinkInput = /osu!|osu\.exe|osu-wine|osu[-.]?lazer|osu\.appimage/i;

/**
 * Sink input ids of osu! in PulseAudio/PipeWire, used to mute osu! on Linux.
 */
const findOsuSinkInputs = async (): Promise<number[]> => {
  let listing: string;
  try {
    listing = await runCommand("pactl", ["list", "sink-inputs"]);
  } catch {
    return [];
  }

  const ids: number[] = [];
  for (const block of listing.split(/^Sink Input #/m).slice(1)) {
    const id = Number.parseInt(block, 10);
    if (!Number.isNaN(id) && osuSinkInput.test(block)) ids.push(id);
  }
  return ids;
};

const setOsuSinkMute = async (mute: boolean): Promise<void> => {
  const ids = await findOsuSinkInputs();
  await Promise.all(
    ids.map((id) =>
      runCommand("pactl", [
        "set-sink-input-mute",
        `${id}`,
        mute ? "1" : "0",
      ]).catch(() => ""),
    ),
  );
};

export const muteApp = (app: string) => {
  if (!supportsAppMute) return;
  if (isLinux) {
    void setOsuSinkMute(true);
    return;
  }
  void setAppMuted(app, true);
};

export const unmuteApp = (app: string) => {
  if (!supportsAppMute) return;
  if (isLinux) {
    void setOsuSinkMute(false);
    return;
  }
  void setAppMuted(app, false);
};
