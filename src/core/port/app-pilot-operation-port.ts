import type { ActionInvocationInput, ActionRecord, ActionSpec } from "../action/action.ts";
export interface AppPilotIdentity {
  transport: string;
  platform: {
    type: string;
    version: string;
  };
  target?: string;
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
  projectPath?: string;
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

export interface RbtConfigResult {
  actions: Array<{
    action: string;
    status: "completed" | "failed";
    code?: string;
    message?: string;
    startedAt: string;
    completedAt: string;
  }>;
}
export interface ReadAssetRequest extends AppTargetRequest {
  path?: string;
}

export interface ReadAssetResult {
  path: string;
  content: string;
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

/** The standalone CLI and callers use the same registered action lifecycle. */
export interface AppPilotOperationPort {
  identify(request: IdentifyRequest): Promise<AppPilotResult<AppPilotIdentity>>;
  executeAction(input: ActionInvocationInput): Promise<AppPilotResult<unknown>>;
  actions(request: { identity?: AppPilotIdentity; category?: string; exportedOnly?: boolean }): Promise<AppPilotResult<Omit<ActionSpec, "exportToExternalRegistry">[]>>;
  record(id: string): AppPilotResult<ActionRecord>;
  clearRecords(): void;
  readAsset(request: ReadAssetRequest): Promise<AppPilotResult<ReadAssetResult>>;
}
