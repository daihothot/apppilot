import type { AppPilotIdentity } from "../../app-pilot-operation-port.ts";
import type { AppPilotAdapter } from "../app-pilot-adapter.ts";
import { AdbAndroidExecutor } from "./executors/adb-android-executor.ts";
import { AdbTransport } from "./adb-transport.ts";

export class AdbExecutionAdapter implements AppPilotAdapter {
  readonly transport = "adb";
  constructor(private readonly executor = new AdbAndroidExecutor(new AdbTransport())) {}
  handshake() { return this.executor.handshake(); }
  resolveExecutor(identity: AppPilotIdentity, signal?: AbortSignal) {
    return this.executor.resolveExecutor(identity, signal);
  }
}

export function createAdbAdapter(): AppPilotAdapter {
  return new AdbExecutionAdapter();
}
