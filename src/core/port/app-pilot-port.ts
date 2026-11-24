import { AppPilotAction, type ActionInvocationInput, type ActionSpec } from "../action/action.ts";
import { ActionRecordStore } from "../action/action-record-store.ts";
import { createActionRegistry } from "../action/registered-actions.ts";
import { UnityPipelineTool } from "./adapters/unity-pipeline/unity-pipeline-tool.ts";
import { createAdbAdapter } from "./adapters/adb/adb-adapter.ts";
import { AppPilotAdapterRegistry } from "./adapters/app-pilot-adapter-registry.ts";
import { createUnityPipelineAdapter } from "./adapters/unity-pipeline/unity-pipeline-execution-adapter.ts";
import type {
  AppPilotIdentity, AppPilotOperationPort, AppPilotResult, IdentifyRequest,
  EnvironmentActionDefinition, EnvironmentRegistryResult, EnvironmentEvidenceSourceDefinition,
} from "./app-pilot-operation-port.ts";

export class AppPilotPort implements AppPilotOperationPort {
  private readonly actionRegistry = createActionRegistry();

  constructor(
    private readonly registry: AppPilotAdapterRegistry,
    private readonly unityPipeline = new UnityPipelineTool(),
    private readonly records = new ActionRecordStore(),
  ) {}

  async environmentRegistry(request: { projectPath: string }): Promise<AppPilotResult<EnvironmentRegistryResult>> {
    const response = await this.unityPipeline.execute({ operation: "guru_rbt_environment_manifest", projectPath: request.projectPath, timeoutSeconds: 60 });
    if (!response.success) return { ok: false, code: "environment_manifest_unavailable", message: response.error ?? JSON.stringify(response.errors) };
    const manifest: unknown = response.result;
    const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
    const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
    if (!record(manifest) || !Array.isArray(manifest.actions) || !Array.isArray(manifest.nativeEntries) || !Array.isArray(manifest.evidenceSources))
      return { ok: false, code: "environment_manifest_invalid", message: "SDK manifest requires actions and evidenceSources arrays." };
    const actions: Record<string, EnvironmentActionDefinition> = Object.create(null);
    for (const item of manifest.actions) {
      if (!record(item) || !text(item.id) || !text(item.description) || !text(item.category) || !record(item.params))
        return { ok: false, code: "environment_manifest_invalid", message: "SDK manifest action requires id, description, category, params." };
      if (Object.hasOwn(actions, item.id)) return { ok: false, code: "environment_manifest_invalid", message: `Duplicate SDK action: ${item.id}` };
      actions[item.id] = { executor: "sdk", description: item.description, category: item.category, params: structuredClone(item.params) };
    }
    const exportedActions = this.actionRegistry.list().map(entry => entry.spec).filter(spec => spec.exportToExternalRegistry);
    const conflicts = exportedActions.filter(item => Object.hasOwn(actions, item.id)).map(item => item.id);
    if (conflicts.length) return { ok: false, code: "environment_action_conflict", message: `Conflicting environment actions: ${conflicts.join(", ")}` };
    const evidenceSources: Record<string, EnvironmentEvidenceSourceDefinition> = Object.create(null);
    for (const source of manifest.evidenceSources) {
      if (!record(source) || !text(source.sourceId) || (source.purpose !== "business" && source.purpose !== "environment") || !text(source.kind)
        || typeof source.description !== "string" || !record(source.queryCapabilities))
        return { ok: false, code: "environment_manifest_invalid", message: "Evidence sources require sourceId, purpose, kind, description and queryCapabilities." };
      if (Object.hasOwn(evidenceSources, source.sourceId))
        return { ok: false, code: "environment_manifest_invalid", message: `Duplicate evidence source: ${source.sourceId}` };
      const query = source.queryCapabilities;
      if (!Array.isArray(query.operators) || !query.operators.every(text) || typeof query.supportsFieldSelection !== "boolean" || !Array.isArray(query.fields))
        return { ok: false, code: "environment_manifest_invalid", message: `Invalid query capabilities: ${source.sourceId}` };
      for (const field of query.fields) {
        if (!record(field) || !text(field.name) || !text(field.kind) || typeof field.description !== "string" || typeof field.nullable !== "boolean"
          || typeof field.filterable !== "boolean" || typeof field.selectable !== "boolean" || !Array.isArray(field.operators) || !field.operators.every(text))
          return { ok: false, code: "environment_manifest_invalid", message: `Invalid source field: ${source.sourceId}` };
      }
      // This boundary decodes the external SDK snapshot. Retain its complete field metadata.
      evidenceSources[source.sourceId] = { purpose: source.purpose, kind: source.kind,
        description: source.description, queryCapabilities: structuredClone(query) as EnvironmentEvidenceSourceDefinition["queryCapabilities"] };
    }
    for (const item of exportedActions)
      actions[item.id] = { executor: "apppilot", description: item.description, category: item.category, params: structuredClone(item.params) };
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
    return { ok: true, value: { environmentActions: Object.fromEntries(Object.entries(actions).sort(([a], [b]) => a.localeCompare(b))),
      evidenceSources: Object.fromEntries(Object.entries(evidenceSources).sort(([a], [b]) => a.localeCompare(b))) } };
  }

  async identify(request: IdentifyRequest): Promise<AppPilotResult<AppPilotIdentity>> {
    const selected = await this.registry.handshake(request.transport);
    return selected.ok ? { ok: true, value: selected.identity } : selected;
  }

  executeAction(input: ActionInvocationInput): Promise<AppPilotResult<unknown>> {
    const action = this.actionRegistry.find(input.action)?.create(input) ?? new UnknownAction(input);
    return action.run(signal => this.resolveExecutor(action.input.identity, signal), this.records);
  }

  async actions({ identity, category }: { identity?: AppPilotIdentity; category?: string }): Promise<AppPilotResult<Omit<ActionSpec, "exportToExternalRegistry">[]>> {
    const registrations = this.actionRegistry.list().filter(entry => category === undefined || entry.spec.category === category);
    if (identity) {
      const executor = await this.resolveExecutor(identity);
      if (!executor.ok) return executor;
      const supported = registrations.filter(entry =>
        entry.create({ id: "discovery", action: entry.spec.id, identity }).supports(executor.value));
      return { ok: true, value: supported.map(({ spec: { exportToExternalRegistry: _, ...spec } }) => structuredClone(spec)) };
    }
    return { ok: true, value: registrations.map(({ spec: { exportToExternalRegistry: _, ...spec } }) => structuredClone(spec)) };
  }

  record(id: string) { return this.records.read(id); }
  clearRecords(): void { this.records.clear(); }

  private async resolveExecutor(identity: AppPilotIdentity, signal?: AbortSignal) {
    const selected = this.registry.resolve(identity);
    return selected.ok ? selected.value.resolveExecutor(identity, signal) : selected;
  }
}

class UnknownAction extends AppPilotAction<never> {
  supports() { return false; }
  protected async execute(): Promise<never> { throw new Error("An unregistered action cannot execute."); }
}

/** Default discovery order is stable: Unity Pipeline, then ADB. */
export function createAppPilotPort(records?: ActionRecordStore): AppPilotPort {
  return new AppPilotPort(
    new AppPilotAdapterRegistry([createUnityPipelineAdapter(), createAdbAdapter()]), undefined, records,
  );
}
