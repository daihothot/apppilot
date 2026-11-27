import { readZipEntry } from "../../../../asset/zip-entry.ts";
import type { AppPilotFailure, AppPilotResult } from "../../../app-pilot-operation-port.ts";
import type { AdbTransport } from "../adb-transport.ts";

export async function readAndroidAsset(
  adb: AdbTransport, targetId: string, appId: string, relativePath: string,
): Promise<AppPilotResult<Buffer>> {
  // adb passes these command strings to a remote shell. Both input sources require quoting.
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const disconnected = new Error("The Android target disconnected. Call identify again.");
  const connectionLost = /device\s+(?:'[^']+'\s+)?(?:not found|offline|unauthorized)|no devices\/emulators found|(?:error:\s*)transport (?:error|is closing)|^error: closed/m;
  const unavailable: AppPilotFailure = {
    ok: false, code: "execution_selection_unavailable", message: disconnected.message, requiresIdentify: true,
  };
  try {
    const found = await adb.execute(["-s", targetId, "shell", "pm path " + quote(appId)]);
    if (connectionLost.test(found.stderr + "\n" + found.stdout)) return unavailable;
    const packagePaths = found.stdout.split(/\r?\n/).flatMap(line => line.startsWith("package:") ? [line.slice(8)] : []);
    // Android's package manager returns 1 with empty output for an uninstalled package.
    if (!packagePaths.length && !found.stdout.trim() && !found.stderr.trim() && (found.exitCode === 0 || found.exitCode === 1)) {
      return { ok: false, code: "app_not_installed", message: "Android package is not installed: " + appId };
    }
    if (found.exitCode !== 0 || !packagePaths.length || packagePaths.some(path => !path.startsWith("/") || /\p{Cc}/u.test(path))) {
      throw new Error(found.stderr.trim() || "Could not determine the installed APK paths.");
    }

    // A split may provide the asset if it is absent from the base APK.
    const base = packagePaths.findIndex(path => path.endsWith("/base.apk"));
    if (base > 0) packagePaths.unshift(...packagePaths.splice(base, 1));
    for (const apkPath of packagePaths) {
      const apk = quote(apkPath);
      const stat = await adb.execute(["-s", targetId, "shell", "stat -c %s " + apk]);
      if (connectionLost.test(stat.stderr + "\n" + stat.stdout)) return unavailable;
      const size = Number(stat.stdout.trim());
      if (stat.exitCode !== 0 || !/^\d+$/.test(stat.stdout.trim()) || !Number.isSafeInteger(size) || size < 22) {
        throw new Error(stat.stderr.trim() || "Could not determine the installed APK size.");
      }
      const content = await readZipEntry("assets/" + relativePath, size, async (offset, length) => {
        const suffix = size - offset;
        const command = "tail -c " + suffix + " " + apk + (length === suffix ? "" : " | head -c " + length);
        const result = await adb.readBytes(["-s", targetId, "exec-out", command]);
        const shortRead = result.stdout.length !== length;
        const preview = shortRead ? result.stdout.toString("utf8", 0, 256).trimStart() : "";
        if (connectionLost.test(result.stderr) || connectionLost.test(preview)) throw disconnected;
        if (result.exitCode !== 0 || shortRead) {
          const reason = result.stderr.trim() || "Could not read the requested APK byte range.";
          if (!shortRead) throw new Error(reason);
          // exec-out can mix diagnostics with bytes from the asset. Report known shell
          // prefixes only because arbitrary output can contain asset data or credentials.
          const diagnostic = /^(?:\/system\/bin\/)?(?:tail|head|sh|adb|toybox):(?:[ \t]+(?:cannot open|can't open|cannot read|read error|permission denied|no such file or directory|invalid argument|unexpected EOF)\b)?/i.exec(preview)?.[0]
            ?? /^(?:permission denied|no such file or directory|unexpected EOF)\b/i.exec(preview)?.[0];
          const extent = " Expected " + length + " bytes, received " + result.stdout.length + ".";
          throw new Error(reason + extent + (diagnostic ? " stdout: " + diagnostic : ""));
        }
        return result.stdout;
      });
      if (content !== undefined) return { ok: true, value: content };
    }
    return { ok: false, code: "asset_not_found", message: "Asset not found: " + relativePath };
  } catch (error) {
    if (error === disconnected) return unavailable;
    return { ok: false, code: "asset_unreadable", message: error instanceof Error ? error.message : String(error) };
  }
}
