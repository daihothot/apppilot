import type {
  AppPilotResult, AppTargetRequest, InstallRequest, LaunchRequest, LogsRequest,
  LogsResult, PointRequest, RbtConfigRequest, SwipeRequest,
} from "../port/app-pilot-operation-port.ts";
import type { ActionContext } from "./action.ts";

export type AdInterstitialStep = "click" | "close";

/** Supplies the operations available on one resolved terminal and platform target. */
export interface AppPilotExecutor {
  readAsset?(relativePath: string, appId?: string): Promise<AppPilotResult<Buffer>>;
  install?(request: InstallRequest, signal?: AbortSignal): Promise<AppPilotResult<void>>;
  uninstall?(request: AppTargetRequest, signal?: AbortSignal): Promise<AppPilotResult<void>>;
  launch?(request: LaunchRequest, signal?: AbortSignal): Promise<AppPilotResult<void>>;
  shutdown?(request: AppTargetRequest, signal?: AbortSignal): Promise<AppPilotResult<void>>;
  isRunning?(request: AppTargetRequest, signal?: AbortSignal): Promise<AppPilotResult<boolean>>;
  writeRbtConfig?(request: RbtConfigRequest, signal?: AbortSignal): Promise<AppPilotResult<void>>;
  clearRbtConfig?(request: AppTargetRequest, signal?: AbortSignal): Promise<AppPilotResult<void>>;
  clearData?(request: AppTargetRequest, signal?: AbortSignal): Promise<AppPilotResult<void>>;
  setNetwork?(connected: boolean, signal?: AbortSignal): Promise<AppPilotResult<void>>;
  tap?(request: PointRequest, signal?: AbortSignal): Promise<AppPilotResult<void>>;
  swipe?(request: SwipeRequest, signal?: AbortSignal): Promise<AppPilotResult<void>>;
  logs?(request: LogsRequest, signal?: AbortSignal): Promise<AppPilotResult<LogsResult>>;
  interactWithInterstitial?(appId: AppTargetRequest["appId"], step: AdInterstitialStep, ctx: ActionContext): Promise<AppPilotResult<void>>;
}
