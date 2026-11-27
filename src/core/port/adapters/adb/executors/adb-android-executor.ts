import type { AppPilotExecutor } from "../../../../action/app-pilot-executor.ts";
import { readAndroidAsset } from "./adb-read-asset.ts";
import { interactWithInterstitial } from "./adb-interstitial.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type {
  AppPilotIdentity,
  AppPilotResult,
  AppTargetRequest,
  InstallRequest,
  LaunchRequest,
  LogsRequest,
  LogsResult,
  PointRequest,
  RbtConfigRequest,
  SwipeRequest,
} from "../../../app-pilot-operation-port.ts";
import { invalidArgument } from "../../../app-pilot-errors.ts";
import { AdbTransport } from "../adb-transport.ts";

interface AndroidTarget {
  id: string;
  version: string;
}

type AndroidTargetDiscovery =
  | { status: "connected"; target: AndroidTarget }
  | { status: "unavailable" }
  | { status: "failed"; code: string; message: string };

export type AdbExecutorHandshakeResult =
  | { status: "connected"; identity: AppPilotIdentity }
  | { status: "unavailable" }
  | { status: "failed"; code: string; message: string };

export class AdbAndroidExecutor {
  readonly id = "android";
  readonly platform = "android";

  constructor(private readonly transport: AdbTransport) {}

  async handshake(): Promise<AdbExecutorHandshakeResult> {
    const discovered = await this.discoverTarget();
    if (discovered.status !== "connected") return discovered;
    const targetId = discovered.target.id;
    const prepared = await this.prepareTarget(targetId);
    if (!prepared.ok) {
      return {
        status: "failed",
        code: prepared.code,
        message: prepared.message,
      };
    }
    return {
      status: "connected",
      identity: {
        transport: "adb",
        platform: { type: this.platform, version: discovered.target.version },
      },
    };
  }

  async resolveExecutor(identity: AppPilotIdentity, signal?: AbortSignal): Promise<AppPilotResult<AppPilotExecutor>> {
    const target = await this.requireTarget(identity, signal);
    if (!target.ok) return target;
    const id = target.value;
    return { ok: true, value: {
      readAsset: async (relativePath, appId) => {
        const app = stringArgument(appId, "appId");
        return app.ok ? readAndroidAsset(this.transport, id, app.value, relativePath) : app;
      },
      install: (request, signal) => this.install(id, request, signal),
      uninstall: (request, signal) => this.uninstall(id, request, signal),
      launch: (request, signal) => this.launch(id, request, signal),
      shutdown: (request, signal) => this.shutdown(id, request, signal),
      isRunning: (request, signal) => this.isRunning(id, request, signal),
      writeRbtConfig: (request, signal) => this.writeRbtConfig(id, request, signal),
      clearRbtConfig: (request, signal) => this.clearRbtConfig(id, request, signal),
      clearData: (request, signal) => this.clearData(id, request, signal),
      setNetwork: (connected, signal) => this.setNetwork(id, connected, signal),
      tap: (request, signal) => this.tap(id, request, signal),
      swipe: (request, signal) => this.swipe(id, request, signal),
      logs: (request, signal) => this.logs(id, request, signal),
      interactWithInterstitial: async (appId, step, ctx) => {
        const app = stringArgument(appId, "appId");
        return app.ok ? interactWithInterstitial(this.transport, id, app.value, step, ctx) : app;
      },
    } };
  }

  private async prepareTarget(targetId: string, signal?: AbortSignal): Promise<AppPilotResult<void>> {
    const wakeUp = await this.transport.execute([
      "-s", targetId, "shell", "input", "keyevent", "KEYCODE_WAKEUP",
    ], { signal });
    if (wakeUp.exitCode !== 0) {
      return failure(
        "android_wakeup_failed",
        wakeUp.stderr.trim() || wakeUp.stdout.trim() || "Failed to wake the Android device.",
      );
    }
    const windowState = await this.transport.execute(["-s", targetId, "shell", "dumpsys", "window"], { signal });
    if (windowState.exitCode !== 0) {
      return failure(
        "android_lock_state_failed",
        windowState.stderr.trim() || windowState.stdout.trim() || "Failed to inspect the Android lock state.",
      );
    }
    if (
      windowState.stdout.includes("mDreamingLockscreen=true")
      || windowState.stdout.includes("mShowingLockscreen=true")
    ) {
      const unlock = await this.transport.execute([
        "-s", targetId, "shell", "input", "swipe", "500", "1800", "500", "500", "300",
      ], { signal });
      if (unlock.exitCode !== 0) {
        return failure(
          "android_unlock_failed",
          unlock.stderr.trim() || unlock.stdout.trim() || "Failed to unlock the Android device.",
        );
      }
    }
    return { ok: true, value: undefined };
  }

  private async install(targetId: string, request: InstallRequest, signal?: AbortSignal): Promise<AppPilotResult<void>> {
    const artifactPath = stringArgument(request.artifactPath, "artifactPath");
    if (!artifactPath.ok) return artifactPath;
    return this.command(["-s", targetId, "install", "-r", artifactPath.value], "android_install_failed", signal);
  }
  private async uninstall(targetId: string, request: AppTargetRequest, signal?: AbortSignal): Promise<AppPilotResult<void>> {
    const appId = stringArgument(request.appId, "appId");
    if (!appId.ok) return appId;
    return this.command(["-s", targetId, "uninstall", appId.value], "android_uninstall_failed", signal);
  }
  private async launch(targetId: string, request: LaunchRequest, signal?: AbortSignal): Promise<AppPilotResult<void>> {
    const appId = stringArgument(request.appId, "appId");
    if (!appId.ok) return appId;
    const parameterEntries = Object.entries(request.parameters ?? {});
    const prepared = await this.prepareTarget(targetId, signal);
    if (!prepared.ok) return prepared;
    if (parameterEntries.length === 0) {
      return this.command(
        ["-s", targetId, "shell", "monkey", "-p", appId.value, "1"],
        "android_launch_failed", signal,
      );
    }
    const resolved = await this.transport.execute([
      "-s",
      targetId,
      "shell",
      "cmd",
      "package",
      "resolve-activity",
      "--brief",
      "-a",
      "android.intent.action.MAIN",
      "-c",
      "android.intent.category.LAUNCHER",
      appId.value,
    ], { signal });
    const component = resolved.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.includes("/"))
      .at(-1);
    if (resolved.exitCode !== 0 || !component) {
      return failure(
        "android_launch_failed",
        resolved.stderr.trim() || `No launcher activity was found for ${appId.value}.`,
      );
    }
    return this.command([
      "-s",
      targetId,
      "shell",
      "am",
      "start",
      "-n",
      component,
      ...parameterEntries.flatMap(([key, value]) => ["--es", key, value]),
    ], "android_launch_failed", signal);
  }
  private async shutdown(targetId: string, request: AppTargetRequest, signal?: AbortSignal): Promise<AppPilotResult<void>> {
    const appId = stringArgument(request.appId, "appId");
    if (!appId.ok) return appId;
    return this.command(["-s", targetId, "shell", "am", "force-stop", appId.value], "android_shutdown_failed", signal);
  }
  private async tap(targetId: string, request: PointRequest, signal?: AbortSignal): Promise<AppPilotResult<void>> {
    const x = numberArgument(request.x, "x");
    if (!x.ok) return x;
    const y = numberArgument(request.y, "y");
    if (!y.ok) return y;
    return this.command(["-s", targetId, "shell", "input", "tap", String(x.value), String(y.value)], "android_tap_failed", signal);
  }
  private async writeRbtConfig(targetId: string, request: RbtConfigRequest, signal?: AbortSignal): Promise<AppPilotResult<void>> {
    const appId = stringArgument(request.appId, "appId");
    if (!appId.ok) return appId;
    signal?.throwIfAborted();
    const directory = `/sdcard/Android/data/${appId.value}/files/GuruRbt`;
    const localDirectory = mkdtempSync(join(tmpdir(), "apppilot-rbt-config-"));
    try {
      const file = join(localDirectory, "rbt-config.json");
      writeFileSync(file, JSON.stringify(request.entries));
      for (const args of [
        ["-s", targetId, "shell", "mkdir", "-p", directory],
        ["-s", targetId, "push", file, `${directory}/rbt-config.json.tmp`],
        ["-s", targetId, "shell", "mv", "-f", `${directory}/rbt-config.json.tmp`, `${directory}/rbt-config.json`],
      ]) {
        const result = await this.command(args, "rbt_config_write_failed", signal);
        if (!result.ok) return result;
      }
      return { ok: true, value: undefined };
    } catch (error) {
      return failure("rbt_config_write_failed", error instanceof Error ? error.message : String(error));
    } finally {
      rmSync(localDirectory, { recursive: true, force: true });
    }
  }
  private async isRunning(targetId: string, request: AppTargetRequest, signal?: AbortSignal): Promise<AppPilotResult<boolean>> {
    const appId = stringArgument(request.appId, "appId");
    if (!appId.ok) return appId;
    const result = await this.transport.execute(["-s", targetId, "shell", "pidof", appId.value], { signal });
    if (result.exitCode !== 0 && result.exitCode !== 1) {
      return failure("environment_action_failed", result.stderr.trim() || "Android process state could not be read.");
    }
    return { ok: true, value: !!result.stdout.trim() };
  }

  private async clearData(targetId: string, request: AppTargetRequest, signal?: AbortSignal): Promise<AppPilotResult<void>> {
    const appId = stringArgument(request.appId, "appId");
    if (!appId.ok) return appId;
    const result = await this.transport.execute(["-s", targetId, "shell", "pm", "clear", appId.value], { signal });
    return result.exitCode === 0 && result.stdout.trim() === "Success"
      ? { ok: true, value: undefined }
      : failure("environment_action_failed", result.stderr.trim() || result.stdout.trim() || "Android app data could not be cleared.");
  }

  private async setNetwork(targetId: string, connected: boolean, signal?: AbortSignal): Promise<AppPilotResult<void>> {
    for (const service of ["wifi", "data"]) {
      const result = await this.command(["-s", targetId, "shell", "svc", service, connected ? "enable" : "disable"], "environment_action_failed", signal);
      if (!result.ok) return result;
    }
    return { ok: true, value: undefined };
  }

  private async clearRbtConfig(targetId: string, request: AppTargetRequest, signal?: AbortSignal): Promise<AppPilotResult<void>> {
    const appId = stringArgument(request.appId, "appId");
    if (!appId.ok) return appId;
    const directory = `/sdcard/Android/data/${appId.value}/files/GuruRbt`;
    return this.command([
      "-s", targetId, "shell", "rm", "-f", `${directory}/rbt-config.json`, `${directory}/rbt-config.json.tmp`,
    ], "rbt_config_clear_failed", signal);
  }
  private async swipe(targetId: string, request: SwipeRequest, signal?: AbortSignal): Promise<AppPilotResult<void>> {
    const fromX = numberArgument(request.fromX, "fromX");
    if (!fromX.ok) return fromX;
    const fromY = numberArgument(request.fromY, "fromY");
    if (!fromY.ok) return fromY;
    const toX = numberArgument(request.toX, "toX");
    if (!toX.ok) return toX;
    const toY = numberArgument(request.toY, "toY");
    if (!toY.ok) return toY;
    return this.command(["-s", targetId, "shell", "input", "swipe", String(fromX.value), String(fromY.value), String(toX.value), String(toY.value), "400"], "android_swipe_failed", signal);
  }
  private async logs(targetId: string, request: LogsRequest, signal?: AbortSignal): Promise<AppPilotResult<LogsResult>> {
    const outputPath = stringArgument(request.outputPath, "outputPath");
    if (!outputPath.ok) return outputPath;
    const offset = request.offset ?? 0;
    if (!Number.isFinite(offset)) return invalidArgument("offset", "must be a finite number");
    if (offset !== 0) return failure("android_logs_offset_unsupported", "ADB logcat supports offset 0 only.");
    const result = await this.transport.execute(["-s", targetId, "logcat", "-d"], { signal });
    if (result.exitCode !== 0) return failure("android_logs_failed", result.stderr.trim() || "ADB logcat failed.");
    const output = request.match
      ? result.stdout.split(/\r?\n/).filter((line) => line.includes(request.match!)).join("\n")
      : result.stdout;
    const directory = resolve(outputPath.value);
    mkdirSync(directory, { recursive: true });
    const path = join(directory, `logcat-${Date.now()}.txt`);
    writeFileSync(path, output);
    return { ok: true, value: { path, ...(request.match ? { count: output ? output.split(/\r?\n/).length : 0 } : {}) } };
  }

  private async requireTarget(identity: AppPilotIdentity, signal?: AbortSignal): Promise<AppPilotResult<string>> {
    if (identity.transport !== "adb" || identity.platform.type !== this.platform) {
      return unavailable("The discovered ADB Android platform is no longer selected.");
    }
    if (identity.target !== undefined) {
      return unavailable("ADB does not support a target in its execution identity. Call identify again.");
    }
    const discovered = await this.discoverTarget(signal);
    if (discovered.status === "unavailable") {
      return unavailable("The discovered Android device is no longer available. Call identify again.");
    }
    if (discovered.status === "failed") {
      return unavailable(`${discovered.code}: ${discovered.message} Call identify again.`);
    }
    if (discovered.target.version !== identity.platform.version) {
      return unavailable(`Android platform version changed from ${identity.platform.version} to ${discovered.target.version}. Call identify again.`);
    }
    return { ok: true, value: discovered.target.id };
  }

  private async discoverTarget(signal?: AbortSignal): Promise<AndroidTargetDiscovery> {
    const listed = await this.transport.execute(["devices", "-l"], { signal });
    if (listed.exitCode !== 0) {
      return { status: "failed", code: "adb_status_failed", message: listed.stderr.trim() || "ADB devices failed." };
    }
    const devices = listed.stdout.split(/\r?\n/).slice(1)
      .map((line) => line.trim().split(/\s+/))
      .filter((tokens) => tokens.length >= 2 && tokens[1] === "device");
    if (devices.length === 0) return { status: "unavailable" };
    if (devices.length !== 1) {
      return { status: "failed", code: "android_device_ambiguous", message: "Exactly one connected Android device is required." };
    }
    const id = devices[0]![0]!;
    const version = await this.transport.execute(["-s", id, "shell", "getprop", "ro.build.version.release"], { signal });
    if (version.exitCode !== 0 || !version.stdout.trim()) {
      return { status: "failed", code: "android_identity_failed", message: version.stderr.trim() || "Android version is unavailable." };
    }
    return { status: "connected", target: { id, version: version.stdout.trim() } };
  }

  private async command(args: string[], code: string, signal?: AbortSignal): Promise<AppPilotResult<void>> {
    const result = await this.transport.execute(args, { signal });
    return result.exitCode === 0
      ? { ok: true, value: undefined }
      : failure(code, result.stderr.trim() || `${result.executable} failed.`);
  }
}

function failure<T = never>(code: string, message: string): AppPilotResult<T> {
  return { ok: false, code, message };
}

function unavailable<T = never>(message: string): AppPilotResult<T> {
  return { ok: false, code: "execution_selection_unavailable", message, requiresIdentify: true };
}

function stringArgument(value: string | undefined, name: string): AppPilotResult<string> {
  return value?.trim()
    ? { ok: true, value }
    : invalidArgument(name);
}

function numberArgument(value: number | undefined, name: string): AppPilotResult<number> {
  return value !== undefined && Number.isFinite(value)
    ? { ok: true, value }
    : invalidArgument(name, "must be a finite number");
}
