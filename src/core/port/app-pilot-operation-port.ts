import type { DeviceActionRecord } from "../environment/device-environment-actions.ts";
export interface AppPilotIdentity {
  transport: string;
  platform: {
    type: string;
    version: string;
  };
}

export interface AppPilotFailure {
  ok: false;
  code: string;
  message: string;
  requiresIdentify?: true;
}

export type AppPilotResult<T> = { ok: true; value: T } | AppPilotFailure;

export interface IdentifyRequest {
  transport?: string;
}

export interface AppPilotExecutionRequest {
  identity: AppPilotIdentity;
}

export interface AppTargetRequest extends AppPilotExecutionRequest {
  appId?: string;
}

export interface LaunchRequest extends AppTargetRequest {
  parameters?: Readonly<Record<string, string>>;
}

export interface RbtConfigRequest extends AppTargetRequest {
  entries: Readonly<Record<string, string>>;
}

export interface EnvironmentActionRequest extends AppTargetRequest {
  action: string;
  params?: Readonly<Record<string, unknown>>;
}
export interface RbtConfigResult { actions: DeviceActionRecord[]; }
export interface EnvironmentActionDefinition {
  executor: "sdk" | "apppilot";
  description: string;
  category: string;
  params: Record<string, unknown>;
  evidenceSource: string;
  nativeEntry?: string;
  platforms?: string[];
}
export interface EnvironmentRegistryResult {
  environmentActions: Record<string, EnvironmentActionDefinition>;
}

export interface InstallRequest extends AppTargetRequest {
  artifactPath?: string;
}

export interface PointRequest extends AppPilotExecutionRequest {
  x?: number;
  y?: number;
}

export interface SwipeRequest extends AppPilotExecutionRequest {
  fromX?: number;
  fromY?: number;
  toX?: number;
  toY?: number;
}

export interface LogsRequest extends AppTargetRequest {
  outputPath?: string;
  offset?: number;
  match?: string;
}

export interface LogsResult {
  path: string;
  count?: number;
}

/** Runtime physical semantics implemented by every transport Adapter. */
export interface AppPilotRuntimePort {
  install(request: InstallRequest): Promise<AppPilotResult<void>>;
  uninstall(request: AppTargetRequest): Promise<AppPilotResult<void>>;
  launch(request: LaunchRequest): Promise<AppPilotResult<void>>;
  restart(request: LaunchRequest): Promise<AppPilotResult<void>>;
  shutdown(request: AppTargetRequest): Promise<AppPilotResult<void>>;
  writeRbtConfig(request: RbtConfigRequest): Promise<AppPilotResult<RbtConfigResult>>;
  environmentAction(request: EnvironmentActionRequest): Promise<AppPilotResult<{ action: string }>>;
  clearRbtConfig(request: AppTargetRequest): Promise<AppPilotResult<void>>;
  tap(request: PointRequest): Promise<AppPilotResult<void>>;
  swipe(request: SwipeRequest): Promise<AppPilotResult<void>>;
  logs(request: LogsRequest): Promise<AppPilotResult<LogsResult>>;
}

/** Physical AppPilot semantics. Platform and transport details remain behind the selected identity. */
export interface AppPilotOperationPort extends AppPilotRuntimePort {
  identify(request: IdentifyRequest): Promise<AppPilotResult<AppPilotIdentity>>;
  environmentRegistry(request: { projectPath: string }): Promise<AppPilotResult<EnvironmentRegistryResult>>;
}
