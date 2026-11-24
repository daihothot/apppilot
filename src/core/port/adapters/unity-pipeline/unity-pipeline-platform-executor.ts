import type { AppPilotExecutor } from "../../../action/app-pilot-executor.ts";
import type { AppPilotIdentity, AppPilotResult } from "../../app-pilot-operation-port.ts";

/** Resolves a concrete Unity platform and its operations through Pipeline. */
export interface UnityPipelinePlatformExecutor {
  readonly platformType: string;
  identify(): Promise<AppPilotResult<AppPilotIdentity> | undefined>;
  resolveExecutor(identity: AppPilotIdentity, signal?: AbortSignal): Promise<AppPilotResult<AppPilotExecutor>>;
}
