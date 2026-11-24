import { expect, test } from "bun:test";
import type { AppPilotAdapter } from "../../src/core/port/adapters/app-pilot-adapter.ts";
import { actionTestPort } from "./action-test-port.ts";
import type { AppPilotIdentity, AppPilotResult } from "../../src/core/port/app-pilot-operation-port.ts";

const identity: AppPilotIdentity = { transport: "fake", platform: { type: "android", version: "16" } };

test("runtime actions route every explicit identity without cached discovery", async () => {
  const calls: string[] = [];
  const ok = (): AppPilotResult<void> => ({ ok: true, value: undefined });
  const adapter: AppPilotAdapter = {
    transport: "fake",
    handshake: async () => { calls.push("handshake"); return { status: "connected", identity }; },
    resolveExecutor: async selected => {
      expect(selected).toEqual(identity);
      calls.push("resolve");
      return { ok: true, value: {
        install: async () => { calls.push("install"); return ok(); },
        launch: async () => { calls.push("launch"); return ok(); },
        shutdown: async () => { calls.push("shutdown"); return ok(); },
        isRunning: async () => ({ ok: true, value: false }),
        writeRbtConfig: async () => { calls.push("writeRbtConfig"); return ok(); },
        clearRbtConfig: async () => { calls.push("clearRbtConfig"); return ok(); },
      } };
    },
  };
  const port = actionTestPort(adapter);
  await port.install({ identity, appId: "app", artifactPath: "/app.apk" });
  await port.restart({ identity, appId: "app" });
  await port.writeRbtConfig({ identity, appId: "app", entries: { guru_rbt_startup: "{}" } });
  await port.clearRbtConfig(identity, "app");
  expect(calls).toEqual(["resolve", "install", "resolve", "shutdown", "launch", "resolve", "writeRbtConfig", "resolve", "clearRbtConfig"]);
  expect(await adapter.handshake()).toEqual({ status: "connected", identity });
});

test("an unavailable identity does not create or invalidate AppPilot state", async () => {
  let attempts = 0;
  const adapter: AppPilotAdapter = {
    transport: "fake",
    handshake: async () => ({ status: "connected", identity }),
    resolveExecutor: async () => {
      attempts++;
      return { ok: false, code: "execution_selection_unavailable", message: "disconnected", requiresIdentify: true };
    },
  };
  const port = actionTestPort(adapter);
  for (let n = 0; n < 2; n++) {
    expect(await port.launch({ identity, appId: "app" })).toMatchObject({ ok: false, code: "execution_selection_unavailable" });
  }
  expect(attempts).toBe(2);
});
