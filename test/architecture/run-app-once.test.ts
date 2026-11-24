import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionRecordStore } from "../../src/core/action/action-record-store.ts";
import { createAppPilotCli } from "../../src/core/cli/create-app-pilot-cli.ts";
import { AppPilotAdapterRegistry } from "../../src/core/port/adapters/app-pilot-adapter-registry.ts";
import { AppPilotPort } from "../../src/core/port/app-pilot-port.ts";
import { LogStore } from "../../src/telemetry/log-store.ts";
import type { AppPilotExecutor } from "../../src/core/action/app-pilot-executor.ts";
import { actionTestPort } from "./action-test-port.ts";
import type { AppPilotResult } from "../../src/core/port/app-pilot-operation-port.ts";

const identity = { transport: "fake", platform: { type: "android", version: "17" } };
const ok = (): AppPilotResult<void> => ({ ok: true, value: undefined });

function run(durationMs: number, launch: NonNullable<AppPilotExecutor["launch"]>, shutdown: NonNullable<AppPilotExecutor["shutdown"]>) {
  const port = actionTestPort({
    transport: "fake",
    handshake: async () => ({ status: "connected", identity }),
    resolveExecutor: async () => ({ ok: true, value: { isRunning: async () => ({ ok: true, value: false }), launch, shutdown } }),
  });
  return port.environmentAction({ identity, appId: "example.app", action: "app.run_once", params: { durationMs } });
}

test("bounded run waits for launch and closure and returns after its own shutdown", async () => {
  const calls: string[] = [];
  const before = process.listenerCount("SIGTERM");
  const result = await run(5, async () => { calls.push("launch"); return ok(); }, async () => {
    calls.push("close");
    await Bun.sleep(3);
    calls.push("closed");
    return ok();
  });
  expect(calls).toEqual(["launch", "close", "closed"]);
  expect(result).toMatchObject({ ok: true });
  expect(process.listenerCount("SIGTERM")).toBe(before);
});

test("invalid duration has no effects; launch failure still closes its scoped target", async () => {
  const calls: string[] = [];
  const launch = async () => { calls.push("launch"); return { ok: false as const, code: "launch_failed", message: "failed" }; };
  const close = async () => { calls.push("close"); return ok(); };
  expect(await run(-1, launch, close)).toMatchObject({ ok: false, code: "action_invalid_params" });
  expect(calls).toEqual([]);
  expect(await run(5, launch, close)).toMatchObject({ ok: false, code: "launch_failed" });
  expect(calls).toEqual(["launch", "close"]);
});

test("SIGTERM cancels waiting, awaits shutdown and releases only owned subscriptions", async () => {
  const before = process.listenerCount("SIGTERM");
  const launched = Promise.withResolvers<void>();
  let closed = false;
  const result = run(30_000, async () => { launched.resolve(); return ok(); }, async (_request, signal) => {
    expect(signal).toBeUndefined();
    await Bun.sleep(2);
    closed = true;
    return ok();
  });
  await launched.promise;
  process.emit("SIGTERM");
  expect(await result).toMatchObject({ ok: false, code: "action_cancelled" });
  expect(closed).toBe(true);
  expect(process.listenerCount("SIGTERM")).toBe(before);
});

test("shutdown failure cannot be reported as a successful run", async () => {
  expect(await run(0, async () => ok(), async () => ({ ok: false, code: "close_failed", message: "still running" })))
    .toMatchObject({ ok: false, code: "close_failed" });
});

for (const entry of ["action", "write-rbt-config"] as const) {
  for (const failure of ["confirmed exit", "shutdown rejection", "still running", "exit probe failure", "exit probe rejection"] as const) {
    test(`${entry} settles SIGTERM with ${failure}`, async () => {
      const root = mkdtempSync(join(tmpdir(), "apppilot-run-once-cancel-"));
      const launched = Promise.withResolvers<void>();
      const calls: string[] = [];
      const id = "cancelled-preparation";
      const log = new LogStore(join(root, "log"));
      let running = false;
      let stopAttempted = false;
      const port = new AppPilotPort(new AppPilotAdapterRegistry([{
        transport: identity.transport,
        handshake: async () => ({ status: "connected", identity }),
        resolveExecutor: async () => ({ ok: true, value: {
          isRunning: async () => {
            calls.push("isRunning");
            if (stopAttempted && failure === "exit probe failure") {
              return { ok: false, code: "observation_failed", message: "The exit probe refused the request.", requiresIdentify: true };
            }
            if (stopAttempted && failure === "exit probe rejection") throw new Error("Exit probe transport failed.");
            return { ok: true, value: running };
          },
          launch: async () => {
            calls.push("launch");
            running = true;
            launched.resolve();
            return ok();
          },
          shutdown: async (_request, signal) => {
            calls.push("shutdown");
            expect(signal).toBeUndefined();
            stopAttempted = true;
            if (failure === "shutdown rejection") {
              return { ok: false, code: "close_failed", message: "Platform refused the shutdown." };
            }
            if (failure !== "still running") running = false;
            return ok();
          },
          writeRbtConfig: async () => { calls.push("publish"); return ok(); },
        } }),
      }]), undefined, new ActionRecordStore(join(root, "records"), log));
      const cli = createAppPilotCli(port, log);
      const params = { durationMs: 30_000 };
      try {
        const args = entry === "action"
          ? ["--action", "app.run_once", "--params", JSON.stringify(params)]
          : ["--entry", "guru_rbt_startup=" + JSON.stringify({ actions: [
            { executor: "apppilot", action: "app.run_once", params },
          ] })];
        const run = cli.invoke([entry, "--id", id, "--identity", JSON.stringify(identity), "--app-id", "example.app", ...args]);
        await launched.promise;
        await Bun.sleep(0);
        process.emit("SIGTERM");
        const reply = await run;
        const expectedMessage = {
          "confirmed exit": "Action was cancelled.",
          "shutdown rejection": "close_failed: Platform refused the shutdown.",
          "still running": "The app is still running after shutdown.",
          "exit probe failure": "observation_failed: The exit probe refused the request.",
          "exit probe rejection": "Exit probe transport failed.",
        }[failure];
        const cancelled = failure === "confirmed exit";
        const status = cancelled ? "cancelled" : "failed";
        const code = cancelled ? "action_cancelled" : "environment_action_shutdown_failed";
        const error = { code, message: expectedMessage };
        expect(reply).toMatchObject({ id, ok: false, ...error });
        const settled = await cli.invoke(["record", "--id", id]);
        expect(settled).toMatchObject({
          ok: true, value: { status, error },
        });
        if (entry === "write-rbt-config") {
          expect(settled).toMatchObject({ value: { children: [{ action: "app.run_once", status, error }] } });
        }
        const runOncePath = entry === "action" ? "value" : "value.children.0";
        const shutdownPath = runOncePath + ".children.1";
        if (failure === "shutdown rejection") {
          expect(settled).toHaveProperty(shutdownPath + ".status", "failed");
          expect(settled).toHaveProperty(shutdownPath + ".error.code", "close_failed");
        } else {
          expect(settled).toHaveProperty(shutdownPath + ".status", "completed");
        }
        if (failure === "exit probe failure") {
          expect(reply).toHaveProperty("requiresIdentify", true);
          expect(settled).toHaveProperty(runOncePath + ".error.requiresIdentify", true);
        }
        expect(calls).toEqual([
          ...(entry === "write-rbt-config" ? ["isRunning"] : []),
          "isRunning", "launch", "shutdown", ...(failure === "shutdown rejection" ? [] : ["isRunning"]),
        ]);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  }
}
