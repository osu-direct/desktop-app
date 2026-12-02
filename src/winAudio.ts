import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * Per application mute on Windows.
 *
 * Windows has no command line for muting a single application, so the Windows
 * Core Audio session API (IAudioSessionManager2 / ISimpleAudioVolume) is called
 * through a small C# class compiled by PowerShell at runtime. PowerShell ships
 * with Windows, so nothing has to be bundled or redistributed, and the sessions
 * are the same ones the Volume Mixer shows.
 */
const csharp = String.raw`
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class OsuDirectAudioSession
{
    private const int ClsCtxAll = 23;

    [ComImport]
    [Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    private class MmDeviceEnumerator
    {
    }

    private enum EDataFlow
    {
        Render = 0,
        Capture = 1,
        All = 2
    }

    private enum ERole
    {
        Console = 0,
        Multimedia = 1,
        Communications = 2
    }

    [ComImport]
    [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceEnumerator
    {
        int EnumAudioEndpoints(EDataFlow dataFlow, int stateMask, out IntPtr devices);

        int GetDefaultAudioEndpoint(EDataFlow dataFlow, ERole role, out IMMDevice device);
    }

    [ComImport]
    [Guid("D666063F-1587-4E43-81F1-B948E807363F")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDevice
    {
        int Activate(
            ref Guid iid,
            int clsCtx,
            IntPtr activationParams,
            [MarshalAs(UnmanagedType.IUnknown)] out object instance);
    }

    [ComImport]
    [Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionManager2
    {
        // IAudioSessionManager: GetAudioSessionControl, GetSimpleAudioVolume
        int GetAudioSessionControl(Guid audioSessionGuid, int streamFlags, out IntPtr sessionControl);

        int GetSimpleAudioVolume(Guid audioSessionGuid, int streamFlags, out IntPtr audioVolume);

        int GetSessionEnumerator(out IAudioSessionEnumerator sessionEnumerator);
    }

    [ComImport]
    [Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionEnumerator
    {
        int GetCount(out int sessionCount);

        int GetSession(int sessionIndex, out IAudioSessionControl session);
    }

    [ComImport]
    [Guid("F4B1A599-7266-4319-A8CA-E70ACB11E8CD")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionControl
    {
        int GetState(out int state);

        int GetDisplayName(out IntPtr displayName);

        int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string displayName, IntPtr eventContext);

        int GetIconPath(out IntPtr iconPath);

        int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string iconPath, IntPtr eventContext);

        int GetGroupingParam(out Guid groupingParam);

        int SetGroupingParam(ref Guid groupingParam, IntPtr eventContext);

        int RegisterAudioSessionNotification(IntPtr client);

        int UnregisterAudioSessionNotification(IntPtr client);
    }

    [ComImport]
    [Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionControl2
    {
        // IAudioSessionControl
        int GetState(out int state);

        int GetDisplayName(out IntPtr displayName);

        int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string displayName, IntPtr eventContext);

        int GetIconPath(out IntPtr iconPath);

        int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string iconPath, IntPtr eventContext);

        int GetGroupingParam(out Guid groupingParam);

        int SetGroupingParam(ref Guid groupingParam, IntPtr eventContext);

        int RegisterAudioSessionNotification(IntPtr client);

        int UnregisterAudioSessionNotification(IntPtr client);

        // IAudioSessionControl2
        int GetSessionIdentifier(out IntPtr sessionIdentifier);

        int GetSessionInstanceIdentifier(out IntPtr sessionInstanceIdentifier);

        int GetProcessId(out uint processId);

        int IsSystemSoundsSession();

        int SetDuckingPreference([MarshalAs(UnmanagedType.Bool)] bool optOut);
    }

    [ComImport]
    [Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ISimpleAudioVolume
    {
        int SetMasterVolume(float level, IntPtr eventContext);

        int GetMasterVolume(out float level);

        int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, IntPtr eventContext);

        int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
    }

    /// <summary>
    /// Mutes or unmutes every audio session of the given process name.
    /// Returns the number of sessions changed, or -1 when no audio endpoint
    /// could be opened.
    /// </summary>
    public static int SetMuted(string processName, bool mute)
    {
        var enumerator = (IMMDeviceEnumerator)new MmDeviceEnumerator();

        IMMDevice device;
        if (enumerator.GetDefaultAudioEndpoint(EDataFlow.Render, ERole.Multimedia, out device) != 0)
        {
            return -1;
        }

        Guid iid = typeof(IAudioSessionManager2).GUID;
        object manager;
        if (device.Activate(ref iid, ClsCtxAll, IntPtr.Zero, out manager) != 0)
        {
            return -1;
        }

        IAudioSessionEnumerator sessions;
        if (((IAudioSessionManager2)manager).GetSessionEnumerator(out sessions) != 0)
        {
            return -1;
        }

        int count;
        if (sessions.GetCount(out count) != 0)
        {
            return -1;
        }

        int changed = 0;
        for (int i = 0; i < count; i++)
        {
            IAudioSessionControl control;
            if (sessions.GetSession(i, out control) != 0 || control == null)
            {
                continue;
            }

            var control2 = control as IAudioSessionControl2;
            if (control2 == null)
            {
                continue;
            }

            uint processId;
            if (control2.GetProcessId(out processId) != 0 || processId == 0)
            {
                continue;
            }

            string name;
            try
            {
                name = Process.GetProcessById((int)processId).ProcessName;
            }
            catch (ArgumentException)
            {
                continue;
            }
            catch (InvalidOperationException)
            {
                continue;
            }

            if (!string.Equals(name, processName, StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            var volume = control as ISimpleAudioVolume;
            if (volume != null && volume.SetMute(mute, IntPtr.Zero) == 0)
            {
                changed++;
            }
        }

        return changed;
    }
}
`;

// Note: the closing "@ of the here-string must start its own line, so the script
// is assembled line by line instead of being one indented template.
const script = [
  "param(",
  "  [Parameter(Mandatory = $true)][ValidateSet('mute', 'unmute')][string]$Action,",
  "  [Parameter(Mandatory = $true)][string]$ProcessName",
  ")",
  "",
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -Language CSharp -TypeDefinition @'",
  csharp,
  "'@",
  "",
  "$mute = $Action -eq 'mute'",
  "$changed = [OsuDirectAudioSession]::SetMuted($ProcessName, $mute)",
  "if ($changed -lt 0) { exit 2 }",
  "exit 0",
  "",
].join("\n");

let scriptPath: string | undefined;

function ensureScript(): string {
  if (scriptPath && fs.existsSync(scriptPath)) return scriptPath;

  const dir = path.join(os.tmpdir(), "osu-direct-desktop");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "app-audio.ps1");
  fs.writeFileSync(file, script, "utf8");
  scriptPath = file;
  return file;
}

/**
 * Mute or unmute every audio session of `appName` (a process name such as
 * "osu!"), resolving to whether PowerShell managed to run the request.
 */
export const setAppMuted = (
  appName: string,
  muted: boolean,
): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    let file: string;
    try {
      file = ensureScript();
    } catch {
      resolve(false);
      return;
    }

    execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        file,
        muted ? "mute" : "unmute",
        appName,
      ],
      { timeout: 15000, windowsHide: true },
      (err) => resolve(err == null),
    );
  });
