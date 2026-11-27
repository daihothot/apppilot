import type { AppPilotExecutor } from "../../../action/app-pilot-executor.ts";
import type { AppPilotIdentity, AppPilotResult, IdentifyRequest } from "../../app-pilot-operation-port.ts";

/** Resolves a concrete Unity platform and its operations through Pipeline. */
export interface UnityPipelinePlatformExecutor {
  readonly platformType: string;
  identify(options?: Pick<IdentifyRequest, "projectPath">): Promise<AppPilotResult<AppPilotIdentity> | undefined>;
  resolveExecutor(identity: AppPilotIdentity, signal?: AbortSignal): Promise<AppPilotResult<AppPilotExecutor>>;
}
