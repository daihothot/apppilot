import type { AppPilotExecutor } from "../../../action/app-pilot-executor.ts";
import type { AppPilotIdentity, AppPilotResult, IdentifyRequest } from "../../app-pilot-operation-port.ts";
import type {
  AdapterHandshakeResult,
  AppPilotAdapter,
} from "../app-pilot-adapter.ts";
import { UnityPipelineEditorExecutor } from "./unity-pipeline-editor-executor.ts";
import type { UnityPipelinePlatformExecutor } from "./unity-pipeline-platform-executor.ts";

/** Identifies and dispatches platform work backed by Unity Pipeline. */
export class UnityPipelineExecutionAdapter implements AppPilotAdapter {
  readonly transport = "unity-pipeline";

  constructor(
    private readonly executors: readonly UnityPipelinePlatformExecutor[] = [
      new UnityPipelineEditorExecutor(),
    ],
  ) {}

  async handshake(options?: Pick<IdentifyRequest, "projectPath">): Promise<AdapterHandshakeResult> {
    const connected: Array<{
      executor: UnityPipelinePlatformExecutor;
      identity: AppPilotIdentity;
    }> = [];
    for (const executor of this.executors) {
      const result = await executor.identify(options);
      if (!result) continue;
      if (!result.ok) return { status: "failed", code: result.code, message: result.message };
      connected.push({ executor, identity: result.value });
    }
    if (connected.length === 0) return { status: "unavailable" };
    if (connected.length !== 1) {
      return {
        status: "failed",
        code: "execution_platform_ambiguous",
        message: "Exactly one execution platform is required.",
      };
    }
    return { status: "connected", identity: connected[0]!.identity };
  }

  async resolveExecutor(identity: AppPilotIdentity, signal?: AbortSignal): Promise<AppPilotResult<AppPilotExecutor>> {
    const executor = this.executors.find(candidate => candidate.platformType === identity.platform.type);
    if (executor && identity.transport === this.transport) return executor.resolveExecutor(identity, signal);
    return {
      ok: false,
      code: "execution_selection_unavailable",
      message: `Transport ${identity.transport} does not implement platform ${identity.platform.type}. Call identify again.`,
      requiresIdentify: true,
    };
  }
}

export function createUnityPipelineAdapter(): AppPilotAdapter {
  return new UnityPipelineExecutionAdapter();
}
