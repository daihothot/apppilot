import { afterAll } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionRecordStore } from "../../src/core/action/action-record-store.ts";
import { AppPilotAdapterRegistry } from "../../src/core/port/adapters/app-pilot-adapter-registry.ts";
import type { AppPilotAdapter } from "../../src/core/port/adapters/app-pilot-adapter.ts";
import type { AppPilotIdentity, AppTargetRequest, InstallRequest, LaunchRequest, RbtConfigRequest } from "../../src/core/port/app-pilot-operation-port.ts";
import { AppPilotPort } from "../../src/core/port/app-pilot-port.ts";

const directory = mkdtempSync(join(tmpdir(), "apppilot-test-records-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

export function actionTestPort(adapter: AppPilotAdapter) {
  const port = new AppPilotPort(new AppPilotAdapterRegistry([adapter]), undefined, new ActionRecordStore(directory));
  return {
    install: ({ identity, appId, artifactPath }: InstallRequest) =>
      port.executeAction({ id: randomUUID(), action: "app.install", identity, appId, params: { artifactPath } }),
    writeRbtConfig: ({ identity, appId, entries }: RbtConfigRequest) =>
      port.executeAction({ id: randomUUID(), action: "write-rbt-config", identity, appId, params: { entries } }),
    clearRbtConfig: (identity: AppPilotIdentity, appId?: string) =>
      port.executeAction({ id: randomUUID(), action: "app.clear_rbt_config", identity, appId }),
    launch: ({ identity, appId, parameters }: LaunchRequest) =>
      port.executeAction({ id: randomUUID(), action: "app.launch", identity, appId, params: { parameters } }),
    restart: ({ identity, appId, parameters }: LaunchRequest) =>
      port.executeAction({ id: randomUUID(), action: "app.restart", identity, appId, params: { parameters } }),
    environmentAction: (request: AppTargetRequest & { action: string; params?: Record<string, unknown> }) =>
      port.executeAction({ id: randomUUID(), ...request }),
  };
}
