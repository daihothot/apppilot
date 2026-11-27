import { AppPilotAction, type ActionInvocationInput, type ActionSpec } from "../action/action.ts";
import { ActionRecordStore } from "../action/action-record-store.ts";
import { createActionRegistry } from "../action/registered-actions.ts";
import { invalidArgument, operationUnsupported } from "./app-pilot-errors.ts";
import { createAdbAdapter } from "./adapters/adb/adb-adapter.ts";
import { AppPilotAdapterRegistry } from "./adapters/app-pilot-adapter-registry.ts";
import { createUnityPipelineAdapter } from "./adapters/unity-pipeline/unity-pipeline-execution-adapter.ts";
import type {
  AppPilotIdentity, AppPilotOperationPort, AppPilotResult, IdentifyRequest,
  ReadAssetRequest, ReadAssetResult,
} from "./app-pilot-operation-port.ts";

export class AppPilotPort implements AppPilotOperationPort {
  private readonly actionRegistry = createActionRegistry();

  constructor(
    private readonly registry: AppPilotAdapterRegistry,
    private readonly records = new ActionRecordStore(),
  ) {}

  async identify(request: IdentifyRequest): Promise<AppPilotResult<AppPilotIdentity>> {
    if (request.projectPath !== undefined && !request.projectPath.trim()) return invalidArgument("projectPath");
    const selected = await this.registry.handshake(request.transport, { projectPath: request.projectPath });
    return selected.ok ? { ok: true, value: selected.identity } : selected;
  }

  executeAction(input: ActionInvocationInput): Promise<AppPilotResult<unknown>> {
    const action = this.actionRegistry.find(input.action)?.create(input) ?? new UnknownAction(input);
    return action.run(signal => this.resolveExecutor(action.input.identity, signal), this.records);
  }

  async actions({ identity, category, exportedOnly }: { identity?: AppPilotIdentity; category?: string; exportedOnly?: boolean }): Promise<AppPilotResult<Omit<ActionSpec, "exportToExternalRegistry">[]>> {
    const registrations = this.actionRegistry.list().filter(({ spec }) =>
      (!exportedOnly || spec.exportToExternalRegistry) && (category === undefined || spec.category === category));
    if (identity) {
      const executor = await this.resolveExecutor(identity);
      if (!executor.ok) return executor;
      const supported = registrations.filter(entry =>
        entry.create({ id: "discovery", action: entry.spec.id, identity }).supports(executor.value));
      return { ok: true, value: supported.map(({ spec: { exportToExternalRegistry: _, ...spec } }) => structuredClone(spec)) };
    }
    return { ok: true, value: registrations.map(({ spec: { exportToExternalRegistry: _, ...spec } }) => structuredClone(spec)) };
  }

  async readAsset({ identity, appId, path }: ReadAssetRequest): Promise<AppPilotResult<ReadAssetResult>> {
    if (!path || /[\\\p{Cc}]/u.test(path) || /^[a-z]:/i.test(path) ||
        path.split("/").some(segment => segment === "" || segment === "." || segment === "..")) {
      return { ok: false, code: "invalid_asset_path", message: "Asset path must be a non-empty POSIX relative file path." };
    }
    const selected = await this.resolveExecutor(identity);
    if (!selected.ok) return selected;
    const executor = selected.value;
    if (!executor.readAsset) return operationUnsupported("read-asset", identity);
    const asset = await executor.readAsset(path, appId);
    if (!asset.ok) return asset;
    try {
      const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(asset.value);
      return { ok: true, value: { path, content } };
    } catch {
      return { ok: false, code: "asset_unreadable", message: "Asset is not valid UTF-8: " + path };
    }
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
    new AppPilotAdapterRegistry([createUnityPipelineAdapter(), createAdbAdapter()]), records,
  );
}
