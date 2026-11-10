import { DEVICE_ENVIRONMENT_ACTIONS } from "../environment/device-environment-actions.ts";
import { UnityPipelineTool } from "./adapters/unity-pipeline/unity-pipeline-tool.ts";
import { UnityPipelineEditorExecutor } from "./adapters/unity-pipeline/unity-pipeline-editor-executor.ts";
import { AdbAndroidExecutor } from "./adapters/adb/executors/adb-android-executor.ts";
import { createAdbAdapter } from "./adapters/adb/adb-adapter.ts";
import { AppPilotAdapterRegistry } from "./adapters/app-pilot-adapter-registry.ts";
import type { AppPilotAdapter } from "./adapters/app-pilot-adapter.ts";
import { createUnityPipelineAdapter } from "./adapters/unity-pipeline/unity-pipeline-execution-adapter.ts";
import type {
  AppPilotIdentity,
  AppPilotOperationPort,
  AppPilotResult,
  AppTargetRequest,
  IdentifyRequest,
  InstallRequest,
  LaunchRequest,
  LogsRequest,
  LogsResult,
  PointRequest,
  RbtConfigRequest,
  RbtConfigResult,
  EnvironmentActionRequest,
  EnvironmentActionDefinition,
  EnvironmentRegistryResult,
  SwipeRequest,
} from "./app-pilot-operation-port.ts";

/** Routes physical operations directly from the CLI to the selected Adapter. */
export class AppPilotPort implements AppPilotOperationPort {
  constructor(
    private readonly registry: AppPilotAdapterRegistry,
    private readonly unityPipeline = new UnityPipelineTool(),
  ) {}

  async environmentRegistry(request: { projectPath: string }): Promise<AppPilotResult<EnvironmentRegistryResult>> {
    const response = await this.unityPipeline.execute({ operation: "guru_rbt_environment_manifest", projectPath: request.projectPath, timeoutSeconds: 60 });
    if (!response.success) return { ok: false, code: "environment_manifest_unavailable", message: response.error ?? JSON.stringify(response.errors) };
    const manifest: unknown = response.result;
    const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
    const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
    if (!record(manifest) || !Array.isArray(manifest.actions) || !Array.isArray(manifest.nativeEntries) || !Array.isArray(manifest.evidenceSources) || !manifest.evidenceSources.every(text))
      return { ok: false, code: "environment_manifest_invalid", message: "SDK manifest requires actions and evidenceSources arrays." };
    const actions: Record<string, EnvironmentActionDefinition> = Object.create(null);
    for (const item of manifest.actions) {
      if (!record(item) || !text(item.id) || !text(item.description) || !text(item.category) || !text(item.evidenceSource) || !record(item.params))
        return { ok: false, code: "environment_manifest_invalid", message: "SDK manifest action requires id, description, category, params and evidenceSource." };
      if (Object.hasOwn(actions, item.id)) return { ok: false, code: "environment_manifest_invalid", message: `Duplicate SDK action: ${item.id}` };
      actions[item.id] = { executor: "sdk", description: item.description, category: item.category, params: item.params, evidenceSource: item.evidenceSource };
    }
    const conflicts = DEVICE_ENVIRONMENT_ACTIONS.filter(item => Object.hasOwn(actions, item.id)).map(item => item.id);
    if (conflicts.length) return { ok: false, code: "environment_action_conflict", message: `Conflicting environment actions: ${conflicts.join(", ")}` };
    const sources = manifest.evidenceSources;
    const missing = DEVICE_ENVIRONMENT_ACTIONS.filter(item => !sources.includes(item.evidenceSource));
    if (missing.length) return { ok: false, code: "environment_evidence_source_unknown", message: missing.map(item => `${item.id}: ${item.evidenceSource}`).join(", ") };
    for (const item of DEVICE_ENVIRONMENT_ACTIONS) {
      const platforms: string[] = [];
      if ((UnityPipelineEditorExecutor.environmentActionIds as readonly string[]).includes(item.id)) platforms.push("unity_editor");
      if ((AdbAndroidExecutor.environmentActionIds as readonly string[]).includes(item.id)) platforms.push("android");
      actions[item.id] = { executor: "apppilot", description: item.description, category: item.category, params: item.params, evidenceSource: item.evidenceSource, platforms };
    }
    const entryIds = new Set<string>();
    for (const entry of manifest.nativeEntries) {
      if (!record(entry) || !text(entry.id) || !text(entry.description) || !text(entry.feedbackKey)
        || !Array.isArray(entry.actions) || !entry.actions.length || !entry.actions.every(text) || entryIds.has(entry.id))
        return { ok: false, code: "environment_manifest_invalid", message: "Native entries require unique IDs, description, feedbackKey and non-empty actions." };
      entryIds.add(entry.id);
      for (const id of entry.actions) {
        const action = actions[id];
        if (!action) return { ok: false, code: "environment_native_action_unknown", message: `${entry.id}: ${id}` };
        if (action.nativeEntry) return { ok: false, code: "environment_native_action_conflict", message: `${id}: ${action.nativeEntry}, ${entry.id}` };
        action.nativeEntry = entry.id;
      }
    }
    return { ok: true, value: { environmentActions: Object.fromEntries(Object.entries(actions).sort(([a], [b]) => a.localeCompare(b))) } };
  }

  async identify(request: IdentifyRequest): Promise<AppPilotResult<AppPilotIdentity>> {
    const selected = await this.registry.handshake(request.transport);
    return selected.ok ? { ok: true, value: selected.identity } : selected;
  }

  install(request: InstallRequest): Promise<AppPilotResult<void>> {
    return this.withAdapter(request.identity, (adapter) => adapter.install(request));
  }
  uninstall(request: AppTargetRequest): Promise<AppPilotResult<void>> {
    return this.withAdapter(request.identity, (adapter) => adapter.uninstall(request));
  }
  launch(request: LaunchRequest): Promise<AppPilotResult<void>> {
    return this.withAdapter(request.identity, (adapter) => adapter.launch(request));
  }
  restart(request: LaunchRequest): Promise<AppPilotResult<void>> {
    return this.withAdapter(request.identity, (adapter) => adapter.restart(request));
  }
  shutdown(request: AppTargetRequest): Promise<AppPilotResult<void>> {
    return this.withAdapter(request.identity, (adapter) => adapter.shutdown(request));
  }
  writeRbtConfig(request: RbtConfigRequest): Promise<AppPilotResult<RbtConfigResult>> {
    return this.withAdapter(request.identity, (adapter) => adapter.writeRbtConfig(request));
  }
  environmentAction(request: EnvironmentActionRequest): Promise<AppPilotResult<{ action: string }>> {
    return this.withAdapter(request.identity, (adapter) => adapter.environmentAction(request));
  }
  clearRbtConfig(request: AppTargetRequest): Promise<AppPilotResult<void>> {
    return this.withAdapter(request.identity, (adapter) => adapter.clearRbtConfig(request));
  }
  tap(request: PointRequest): Promise<AppPilotResult<void>> {
    return this.withAdapter(request.identity, (adapter) => adapter.tap(request));
  }
  swipe(request: SwipeRequest): Promise<AppPilotResult<void>> {
    return this.withAdapter(request.identity, (adapter) => adapter.swipe(request));
  }
  logs(request: LogsRequest): Promise<AppPilotResult<LogsResult>> {
    return this.withAdapter(request.identity, (adapter) => adapter.logs(request));
  }

  private async withAdapter<T>(
    identity: AppPilotIdentity,
    operation: (adapter: AppPilotAdapter) => Promise<AppPilotResult<T>>,
  ): Promise<AppPilotResult<T>> {
    const selected = this.registry.resolve(identity);
    if (!selected.ok) return selected;
    return operation(selected.value);
  }
}

/** Default discovery order is stable: Unity Pipeline, then ADB. */
export function createAppPilotPort(): AppPilotPort {
  return new AppPilotPort(
    new AppPilotAdapterRegistry([createUnityPipelineAdapter(), createAdbAdapter()]),
  );
}
