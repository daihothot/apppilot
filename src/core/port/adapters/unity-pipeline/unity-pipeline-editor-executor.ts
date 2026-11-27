import { setTimeout as delay } from "node:timers/promises";
import type { AppPilotExecutor } from "../../../action/app-pilot-executor.ts";
import { EDITOR_CLEAR_DATA_SCRIPT } from "./editor-clear-data-script.ts";
import {
  UnityPipelineTool,
  type UnityPipelineTransportResponse,
} from "./unity-pipeline-tool.ts";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  AppPilotFailure,
  AppPilotIdentity,
  AppPilotResult,
  IdentifyRequest,
  RbtConfigRequest,
} from "../../app-pilot-operation-port.ts";
import type { UnityPipelinePlatformExecutor } from "./unity-pipeline-platform-executor.ts";

const UNITY_EDITOR_PLATFORM_TYPE = "unity_editor";

export interface UnityPipelineEditorExecutorOptions {
  readinessTimeoutMs?: number;
  pollIntervalMs?: number;
  commandTimeoutSeconds?: number;
}

interface UnityEditorState {
  status: string;
  compiling: boolean;
  domainReloadInProgress: boolean;
  playMode: string;
  unityVersion: string;
}

type UnityEditorStateResult = AppPilotResult<UnityEditorState>;

/** Executes the Unity Editor lifecycle through Unity Pipeline. */
export class UnityPipelineEditorExecutor implements UnityPipelinePlatformExecutor {
  readonly platformType = UNITY_EDITOR_PLATFORM_TYPE;
  private readonly readinessTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly commandTimeoutSeconds: number;

  constructor(
    private readonly unityPipeline = new UnityPipelineTool(),
    options: UnityPipelineEditorExecutorOptions = {},
  ) {
    this.readinessTimeoutMs = options.readinessTimeoutMs ?? 60_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 250;
    this.commandTimeoutSeconds = options.commandTimeoutSeconds ?? 5;
  }

  async identify(options?: Pick<IdentifyRequest, "projectPath">): Promise<AppPilotResult<AppPilotIdentity> | undefined> {
    const instance = await this.readInstance(options?.projectPath);
    if (!instance || !instance.ok) return instance;
    return {
      ok: true,
      value: {
        transport: "unity-pipeline",
        platform: { type: this.platformType, version: instance.value.version },
        target: instance.value.project,
      },
    };
  }

  private async readInstance(projectPath?: string, signal?: AbortSignal): Promise<AppPilotResult<{ version: string; project: string }> | undefined> {
    const status = await this.invoke("status", signal);
    if (!status.success || status.status !== "completed") {
      return failure("unity_editor_status_failed", status.error ?? "The connected Unity Editor status could not be read.");
    }
    // UnityPipelineTool owns decoding the external status response.
    const { instances } = status.result as { instances: Array<{ version: string; project: string }> };
    if (projectPath !== undefined) {
      const requested = projectPath.trim() ? normalizeProjectPath(projectPath) : undefined;
      const matches = requested === undefined ? [] : instances.filter(instance => normalizeProjectPath(instance.project) === requested);
      if (!matches.length) return failure("unity_editor_not_found", "No open Unity Editor matches project: " + projectPath);
      if (matches.length !== 1) return failure("unity_editor_ambiguous", "Multiple Unity Editors match project: " + projectPath);
      return { ok: true, value: matches[0]! };
    }
    if (!instances.length) return undefined;
    if (instances.length !== 1) return failure("unity_editor_ambiguous", "Exactly one connected Unity Editor is required.");
    return { ok: true, value: instances[0]! };
  }

  async resolveExecutor(identity: AppPilotIdentity, signal?: AbortSignal): Promise<AppPilotResult<AppPilotExecutor>> {
    const project = await this.readProject(identity, signal);
    if (!project.ok) {
      return failure("execution_selection_unavailable", project.code + ": " + project.message + " Call identify again.", true);
    }
    const path = project.value;
    return { ok: true, value: {
      readAsset: async relativePath => this.readAsset(path, relativePath),
      launch: (request, signal) => this.start(identity, request.parameters, signal, path),
      shutdown: (_request, signal) => this.stop(identity, signal, path),
      isRunning: (_request, signal) => this.isRunning(identity, path, signal),
      writeRbtConfig: (request, signal) => this.writeRbtConfig(path, request, signal),
      clearRbtConfig: (_request, signal) => this.clearRbtConfig(path, signal),
      clearData: (_request, signal) => this.clearData(identity, path, signal),
    } };
  }

  private readAsset(projectPath: string, relativePath: string): AppPilotResult<Buffer> {
    try {
      const root = realpathSync(join(projectPath, "Library"));
      const file = realpathSync(join(root, relativePath));
      const pathFromRoot = relative(root, file);
      if (isAbsolute(pathFromRoot) || pathFromRoot === ".." || pathFromRoot.startsWith(".." + sep) ||
          !statSync(file).isFile()) {
        return failure("asset_unreadable", "Asset is not a file inside the Editor Library: " + relativePath);
      }
      return { ok: true, value: readFileSync(file) };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return failure("asset_not_found", "Asset not found: " + relativePath);
      return failure("asset_unreadable", error instanceof Error ? error.message : String(error));
    }
  }

  async start(identity: AppPilotIdentity, parameters?: Readonly<Record<string, string>>, signal?: AbortSignal, projectPath?: string): Promise<AppPilotResult<void>> {
    const project = projectPath === undefined ? await this.readProject(identity, signal) : { ok: true as const, value: projectPath };
    if (!project.ok) return project;
    const path = project.value;
    const current = await this.readEditorState(path, signal);
    if (!current.ok) return current;
    const identityResult = this.requireIdentity(current.value, identity);
    if (!identityResult.ok) return identityResult;
    const availability = this.requireAvailableState(current.value);
    if (!availability.ok) return availability;
    if (current.value.compiling) {
      return failure("unity_editor_compiling", "The Unity Editor is compiling; execution must stop until it is stable.");
    }
    if (current.value.domainReloadInProgress) {
      return failure("unity_editor_domain_reload", "The Unity Editor domain reload is in progress; execution must stop until it is stable.");
    }
    if (current.value.playMode === "playing") return success();

    signal?.throwIfAborted();
    const directory = join(path, "Library", "GuruLaunch");
    const file = join(directory, "launch-args.json");
    try {
      if (parameters && Object.keys(parameters).length) {
        mkdirSync(directory, { recursive: true });
        writeFileSync(`${file}.tmp`, JSON.stringify(parameters));
        renameSync(`${file}.tmp`, file);
      } else {
        rmSync(file, { force: true });
      }
    } catch (error) {
      return failure("unity_launch_args_write_failed", error instanceof Error ? error.message : String(error));
    }
    const play = await this.invoke("editor_play", signal, path);
    if (!play.success || play.status !== "completed") {
      return failure("unity_play_mode_start_failed", "The Unity Editor did not accept the Play Mode start request.");
    }
    return this.waitForEditorPlayMode(identity, "playing", path, signal);
  }

  private async writeRbtConfig(projectPath: string, request: RbtConfigRequest, signal?: AbortSignal): Promise<AppPilotResult<void>> {
    signal?.throwIfAborted();
    const directory = join(projectPath, "Library", "GuruRbt");
    const file = join(directory, "rbt-config.json");
    try {
      mkdirSync(directory, { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify(request.entries));
      renameSync(`${file}.tmp`, file);
      return success();
    } catch (error) {
      return failure("rbt_config_write_failed", error instanceof Error ? error.message : String(error));
    }
  }

  private async isRunning(identity: AppPilotIdentity, projectPath: string, signal?: AbortSignal): Promise<AppPilotResult<boolean>> {
    const current = await this.readEditorState(projectPath, signal);
    if (!current.ok) return current;
    const verified = this.requireIdentity(current.value, identity);
    return verified.ok ? { ok: true, value: current.value.playMode === "playing" } : verified;
  }

  private async clearData(identity: AppPilotIdentity, projectPath: string, signal?: AbortSignal): Promise<AppPilotResult<void>> {
    const running = await this.isRunning(identity, projectPath, signal);
    if (!running.ok) return running;
    if (running.value) return failure("rbt_config_target_running", "Stop Unity before clearing its app data.");
    signal?.throwIfAborted();
    const file = join(projectPath, "Library", "AppPilot", "AppPilotEditorClearData.cs");
    try {
      mkdirSync(join(projectPath, "Library", "AppPilot"), { recursive: true });
      writeFileSync(file, EDITOR_CLEAR_DATA_SCRIPT);
      const response = await this.unityPipeline.execute({ operation: "run_script", projectPath, file, entry: "AppPilotEditorClearData.Execute", timeoutSeconds: 60, signal });
      if (!response.success) return failure("environment_action_failed", response.error ?? JSON.stringify(response.errors));
      const result = response.result as { success?: boolean; error?: string; result?: { cleared?: boolean } } | undefined;
      if (!result?.success || result.result?.cleared !== true) return failure("environment_action_failed", JSON.stringify(response.result));
      return success();
    } catch (error) { return failure("environment_action_failed", error instanceof Error ? error.message : String(error)); }
    finally { rmSync(file, { force: true }); }
  }

  private async clearRbtConfig(projectPath: string, signal?: AbortSignal): Promise<AppPilotResult<void>> {
    signal?.throwIfAborted();
    const file = join(projectPath, "Library", "GuruRbt", "rbt-config.json");
    try {
      rmSync(file, { force: true });
      rmSync(`${file}.tmp`, { force: true });
      return success();
    } catch (error) {
      return failure("rbt_config_clear_failed", error instanceof Error ? error.message : String(error));
    }
  }

  private async readProject(identity: AppPilotIdentity, signal?: AbortSignal): Promise<AppPilotResult<string>> {
    const instance = await this.readInstance(identity.target, signal);
    if (!instance) return failure("unity_editor_unavailable", "No Unity Editor is connected.", true);
    if (!instance.ok) return instance;
    const verified = this.requireIdentity({ unityVersion: instance.value.version }, identity);
    return verified.ok ? { ok: true, value: instance.value.project } : verified;
  }

  async stop(identity: AppPilotIdentity, signal?: AbortSignal, projectPath?: string): Promise<AppPilotResult<void>> {
    const project = projectPath === undefined ? await this.readProject(identity, signal) : { ok: true as const, value: projectPath };
    if (!project.ok) return project;
    const path = project.value;
    const current = await this.readEditorState(path, signal);
    if (!current.ok) return current;
    const identityResult = this.requireIdentity(current.value, identity);
    if (!identityResult.ok) return identityResult;
    const availability = this.requireAvailableState(current.value);
    if (!availability.ok) return availability;
    if (current.value.compiling) {
      return failure("unity_editor_compiling", "The Unity Editor is compiling; execution must stop until it is stable.");
    }
    if (current.value.domainReloadInProgress) {
      return failure("unity_editor_domain_reload", "The Unity Editor domain reload is in progress; execution must stop until it is stable.");
    }
    if (current.value.playMode === "stopped") return success();

    const stop = await this.invoke("editor_stop", signal, path);
    if (!stop.success || stop.status !== "completed") {
      const reason = stop.errors?.length ? JSON.stringify(stop.errors) : stop.error;
      return failure("unity_play_mode_stop_failed", reason ?? "The Unity Editor did not accept the Play Mode stop request.");
    }
    return this.waitForEditorPlayMode(identity, "stopped", path, signal);
  }

  private async waitForEditorPlayMode(
    identity: AppPilotIdentity,
    expected: "playing" | "stopped",
    projectPath: string,
    signal?: AbortSignal,
  ): Promise<AppPilotResult<void>> {
    const deadline = Date.now() + this.readinessTimeoutMs;
    while (true) {
      signal?.throwIfAborted();
      const observed = await this.readEditorState(projectPath, signal);
      if (observed.ok) {
        const identityResult = this.requireIdentity(observed.value, identity);
        if (!identityResult.ok) return identityResult;
        if ((observed.value.status === "ready" || observed.value.status === "playing")
          && !observed.value.compiling
          && !observed.value.domainReloadInProgress
          && observed.value.playMode === expected) {
          return success();
        }
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return expected === "playing"
          ? failure("unity_play_mode_start_timeout", "The Unity Editor did not become ready in Play Mode before the platform timeout.")
          : failure("unity_play_mode_stop_timeout", "The Unity Editor did not leave Play Mode before the platform timeout.");
      }
      await delay(Math.min(this.pollIntervalMs, remainingMs), undefined, { signal });
    }
  }

  private async readEditorState(projectPath: string, signal?: AbortSignal): Promise<UnityEditorStateResult> {
    const status = await this.invoke("editor_status", signal, projectPath);
    const state = isRecord(status.result) ? status.result : undefined;
    if (!status.success
      || status.status !== "completed"
      || !state
      || typeof state.status !== "string"
      || typeof state.compiling !== "boolean"
      || typeof state.domainReloadInProgress !== "boolean"
      || typeof state.playMode !== "string"
      || typeof state.unityVersion !== "string") {
      return failure(
        "unity_play_mode_status_failed",
        status.error ?? "The Unity Editor Play Mode status could not be read.",
        true,
      );
    }
    return {
      ok: true,
      value: {
        status: state.status,
        compiling: state.compiling,
        domainReloadInProgress: state.domainReloadInProgress,
        playMode: state.playMode,
        unityVersion: state.unityVersion,
      },
    };
  }

  private requireIdentity(state: Pick<UnityEditorState, "unityVersion">, identity: AppPilotIdentity): AppPilotResult<void> {
    if (identity.transport !== "unity-pipeline"
      || identity.platform.type !== this.platformType
      || state.unityVersion !== identity.platform.version) {
      return failure(
        "execution_platform_changed",
        "The identified execution platform changed during its lifecycle operation.",
        true,
      );
    }
    return success();
  }

  private requireAvailableState(state: UnityEditorState): AppPilotResult<void> {
    return state.status === "ready" || state.status === "playing"
      ? success()
      : failure(
        "unity_editor_unavailable",
        "The connected Unity Editor is not ready for execution.",
        true,
      );
  }

  private invoke(
    operation: "status" | "editor_status" | "editor_play" | "editor_stop",
    signal?: AbortSignal,
    projectPath?: string,
  ): Promise<UnityPipelineTransportResponse> {
    return this.unityPipeline.execute({
      operation, signal, projectPath,
      timeoutSeconds: this.commandTimeoutSeconds,
    });
  }
}

function normalizeProjectPath(path: string): string {
  const resolved = resolve(path);
  try { return realpathSync.native(resolved); }
  catch { return resolved; }
}

function success(): AppPilotResult<void> {
  return { ok: true, value: undefined };
}

function failure<T = never>(code: string, message: string, requiresIdentify = false): AppPilotFailure {
  return {
    ok: false,
    code,
    message,
    ...(requiresIdentify ? { requiresIdentify: true } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
