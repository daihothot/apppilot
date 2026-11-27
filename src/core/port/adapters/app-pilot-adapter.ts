import type { AppPilotIdentity, AppPilotResult, IdentifyRequest } from "../app-pilot-operation-port.ts";
import type { AppPilotExecutor } from "../../action/app-pilot-executor.ts";

export type AdapterHandshakeResult =
  | { status: "connected"; identity: AppPilotIdentity }
  | { status: "unavailable" }
  | { status: "failed"; code: string; message: string };

/** Selects a platform executor for one physical terminal. */
export interface AppPilotAdapter {
  readonly transport: string;
  handshake(options?: Pick<IdentifyRequest, "projectPath">): Promise<AdapterHandshakeResult>;
  resolveExecutor(identity: AppPilotIdentity, signal?: AbortSignal): Promise<AppPilotResult<AppPilotExecutor>>;
}
