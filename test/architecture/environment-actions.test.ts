import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AdbAndroidExecutor } from "../../src/core/port/adapters/adb/executors/adb-android-executor.ts";
import { AdbTransport } from "../../src/core/port/adapters/adb/adb-transport.ts";
import { UnityPipelineEditorExecutor } from "../../src/core/port/adapters/unity-pipeline/unity-pipeline-editor-executor.ts";
import { UnityPipelineTool, type UnityPipelineRequest, type UnityPipelineTransportResponse } from "../../src/core/port/adapters/unity-pipeline/unity-pipeline-tool.ts";
import { actionTestPort } from "./action-test-port.ts";
import { AdbExecutionAdapter } from "../../src/core/port/adapters/adb/adb-adapter.ts";
import { UnityPipelineExecutionAdapter } from "../../src/core/port/adapters/unity-pipeline/unity-pipeline-execution-adapter.ts";
import type { HostCommandResult } from "../../src/host/host-command-executor.ts";
import { ActionCommand } from "../../src/core/cli/commands/environment-action-command.ts";
import type { AppPilotOperationPort } from "../../src/core/port/app-pilot-operation-port.ts";

const editor = { transport: "unity-pipeline", platform: { type: "unity_editor", version: "6000.0.80f1" } };
const android = { transport: "adb", platform: { type: "android", version: "17" } };

test("prelink parser ignores SDK lane, rejects malformed input and keeps device order", async () => {
  const transport = new AndroidTransport();
  const executor = actionTestPort(new AdbExecutionAdapter(new AdbAndroidExecutor(transport)));
  const write = (guru_rbt_startup: string) => executor.writeRbtConfig({ identity: android, appId: "test.app", entries: { guru_rbt_startup } });
  expect(await write("{bad")).toMatchObject({ ok: false, code: "rbt_startup_invalid" });
  const clear = { action: "app.clear_data", executor: "apppilot" };
  expect(await write(JSON.stringify({ actions: [clear, { executor: "sdk", action: "unused" }, { ...clear, params: {} }] })))
    .toMatchObject({ ok: true, value: { actions: [{ action: "app.clear_data" }, { action: "app.clear_data" }] } });
});

test("prelink parameter rejection prevents every effect, while individual execution failure continues", async () => {
  const transport = new AndroidTransport();
  const executor = actionTestPort(new AdbExecutionAdapter(new AdbAndroidExecutor(transport)));
  const write = (connected: unknown) => executor.writeRbtConfig({
    identity: android, appId: "test.app", entries: { guru_rbt_startup: JSON.stringify({ actions: [
      { action: "app.clear_data", executor: "apppilot" },
      { action: "network.device", executor: "apppilot", params: { connected } },
    ] }) },
  });
  expect(await write("invalid")).toMatchObject({ ok: false, code: "environment_action_invalid_params" });
  expect(transport.calls.some(args => args.includes("clear") || args.includes("push"))).toBe(false);
  transport.failClear = true;
  expect(await write(false)).toMatchObject({ ok: true, value: { actions: [
    { action: "app.clear_data", status: "failed", code: "environment_action_failed" },
    { action: "network.device", status: "completed" },
  ] } });
  expect(transport.pushed).toBe(true);
});

class EditorTransport extends UnityPipelineTool {
  playing = false; clears = 0;
  constructor(readonly project: string, readonly clear: () => void) { super(); }
  override async execute(request: UnityPipelineRequest): Promise<UnityPipelineTransportResponse> {
    let result: UnityPipelineTransportResponse["result"];
    if (request.operation === "status") result = { count: 1, instances: [{ project: this.project, version: editor.platform.version, state: "ready" }] };
    else if (request.operation === "editor_status") result = { status: "ready", playMode: this.playing ? "playing" : "stopped", compiling: false, domainReloadInProgress: false, unityVersion: editor.platform.version };
    else {
      expect(request.operation).toBe("run_script");
      expect(request.projectPath).toBe(this.project);
      expect(readFileSync(request.file!, "utf8")).toContain("PlayerPrefs.DeleteAll()");
      expect(existsSync(join(this.project, "Library/GuruRbt/rbt-config.json"))).toBe(false);
      this.clear(); this.clears++;
      result = { success: true, result: { cleared: true } };
    }
    return { operation: request.operation, success: true, status: "completed", result };
  }
}
test("Editor clears before publishing, preserves unrelated app data and repeats idempotently", async () => {
  const project = mkdtempSync(join(tmpdir(), "apppilot-clear-test-"));
  try {
    const app = join(project, "app"); const other = join(project, "other");
    mkdirSync(app); mkdirSync(other); writeFileSync(join(app, "data"), "owned"); writeFileSync(join(other, "data"), "other");
    const transport = new EditorTransport(project, () => rmSync(app, { recursive: true, force: true }));
    const executor = actionTestPort(new UnityPipelineExecutionAdapter([new UnityPipelineEditorExecutor(transport)]));
    const entries = { guru_rbt_startup: JSON.stringify({ actions: [{ executor: "apppilot", action: "app.clear_data" }] }) };
    expect(readFileSync(join(app, "data"), "utf8")).toBe("owned");
    expect(await executor.writeRbtConfig({ identity: editor, entries })).toMatchObject({ ok: true, value: { actions: [{ action: "app.clear_data", status: "completed" }] } });
    expect(existsSync(app)).toBe(false);
    expect(readFileSync(join(other, "data"), "utf8")).toBe("other");
    expect(JSON.parse(readFileSync(join(project, "Library/GuruRbt/rbt-config.json"), "utf8"))).toEqual(entries);
    await executor.clearRbtConfig(editor);
    expect(await executor.writeRbtConfig({ identity: editor, entries })).toMatchObject({ ok: true }); expect(transport.clears).toBe(2);
    expect(existsSync(join(project, "Library/AppPilot/AppPilotEditorClearData.cs"))).toBe(false);
  } finally { rmSync(project, { recursive: true, force: true }); }
});
test("Editor running, invalid startup and unsupported action never clear or publish", async () => {
  const project = mkdtempSync(join(tmpdir(), "apppilot-reject-test-"));
  try {
    const transport = new EditorTransport(project, () => { throw Error("must not clear"); });
    const executor = actionTestPort(new UnityPipelineExecutionAdapter([new UnityPipelineEditorExecutor(transport)]));
    expect(await executor.writeRbtConfig({ identity: editor, entries: { guru_rbt_startup: "bad" } })).toMatchObject({ ok: false, code: "rbt_startup_invalid" });
    transport.playing = true;
    expect(await executor.writeRbtConfig({ identity: editor, entries: { guru_rbt_startup: "{}" } })).toMatchObject({ ok: false, code: "rbt_config_target_running" });
    transport.playing = false;
    expect(await executor.writeRbtConfig({ identity: editor, entries: { guru_rbt_startup: JSON.stringify({ actions: [{ executor: "apppilot", action: "app.clear_data" }, { executor: "apppilot", action: "network.device", params: { connected: false } }] }) } }))
      .toMatchObject({ ok: false, code: "environment_action_unsupported" });
    expect(transport.clears).toBe(0); expect(existsSync(join(project, "Library/GuruRbt/rbt-config.json"))).toBe(false);
  } finally { rmSync(project, { recursive: true, force: true }); }
});
class AndroidTransport extends AdbTransport {
  calls: string[][] = []; failClear = false; pushed = false;
  override async execute(args: string[]): Promise<HostCommandResult> {
    this.calls.push(args);
    let stdout = ""; let exitCode = 0;
    if (args[0] === "devices") stdout = "List of devices attached\nserial device\n";
    if (args.includes("getprop")) stdout = "17\n";
    if (args.includes("pidof")) exitCode = 1;
    if (args.includes("clear")) { stdout = this.failClear ? "Failed" : "Success"; exitCode = this.failClear ? 1 : 0; }
    if (args.includes("push")) this.pushed = true;
    return { executable: "adb", args, stdout, stderr: "", exitCode };
  }
}
test("Android executes clear then both network services before writing, records failed clear and continues", async () => {
  const transport = new AndroidTransport(); transport.failClear = true;
  const executor = actionTestPort(new AdbExecutionAdapter(new AdbAndroidExecutor(transport)));
  const result = await executor.writeRbtConfig({ identity: android, appId: "test.app", entries: { guru_rbt_startup: JSON.stringify({ actions: [
    { action: "app.clear_data", executor: "apppilot" }, { action: "network.device", executor: "apppilot", params: { connected: false } }] }) } });
  expect(result).toMatchObject({ ok: true, value: { actions: [{ status: "failed" }, { status: "completed" }] } });
  expect(transport.calls.filter(a => a.includes("clear") || a.includes("svc") || a.includes("push")).map(a => a.includes("clear") ? "clear" : a.includes("push") ? "push" : a.slice(-2).join(" ")))
    .toEqual(["clear", "wifi disable", "data disable", "push"]);
  expect(transport.pushed).toBe(true);
});
test("Android action validates params, supports reconnect and repeated clear, rejects unknown", async () => {
  const transport = new AndroidTransport(); const executor = actionTestPort(new AdbExecutionAdapter(new AdbAndroidExecutor(transport)));
  expect(await executor.environmentAction({ identity: android, action: "network.device", params: { connected: "false" } })).toMatchObject({ ok: false, code: "action_invalid_params" });
  expect(transport.calls.some(a => a.includes("svc"))).toBe(false);
  for (let i = 0; i < 2; i++) expect(await executor.environmentAction({ identity: android, appId: "test.app", action: "app.clear_data" })).toMatchObject({ ok: true });
  expect(await executor.environmentAction({ identity: android, action: "network.device", params: { connected: true } })).toMatchObject({ ok: true });
  expect(transport.calls.filter(a => a.includes("svc")).map(a => a.slice(-2))).toEqual([["wifi", "enable"], ["data", "enable"]]);
  expect(await executor.environmentAction({ identity: android, action: "unknown" })).toMatchObject({ ok: false, code: "operation_unsupported" });
});
test("environment CLI requires JSON object params and forwards semantic inputs", async () => {
  const calls: unknown[] = [];
  const port = { executeAction: async (r: unknown) => { calls.push(r); return { ok: true, value: {} }; } } as unknown as AppPilotOperationPort;
  const action = new ActionCommand(port, true);
  expect(await action.invoke(["--identity", JSON.stringify(android), "--action", "network.device", "--params", "[]"])).toMatchObject({ ok: false });
  expect(calls).toEqual([]);
  expect(await action.invoke(["--id", "environment-1", "--identity", JSON.stringify(android), "--app-id", "test.app", "--action", "network.device", "--params", '{"connected":false}'])).toMatchObject({ ok: true });
  expect(calls).toEqual([{ id: "environment-1", identity: android, appId: "test.app", action: "network.device", params: { connected: false } }]);
});

class RunOnceAndroidTransport extends AndroidTransport {
  running = false; failProcessState = false; failShutdown = false;
  override async execute(args: string[]): Promise<HostCommandResult> {
    if (args.includes("pidof")) {
      this.calls.push(args);
      return { executable: "adb", args, stdout: this.running ? "42" : "", stderr: this.failProcessState ? "device offline" : "",
        exitCode: this.failProcessState ? 127 : this.running ? 0 : 1 };
    }
    if (args.includes("monkey")) this.running = true;
    if (args.includes("force-stop") && !this.failShutdown) this.running = false;
    return super.execute(args);
  }
}

test("Android run_once launches and closes before publishing configuration, without clearing data", async () => {
  const transport = new RunOnceAndroidTransport(); const executor = actionTestPort(new AdbExecutionAdapter(new AdbAndroidExecutor(transport)));
  const result = await executor.writeRbtConfig({ identity: android, appId: "test.app", entries: { guru_rbt_startup: JSON.stringify({
    actions: [{ executor: "apppilot", action: "app.run_once", params: { durationMs: 0 } }] }) } });
  expect(result).toMatchObject({ ok: true, value: { actions: [{ action: "app.run_once", status: "completed" }] } });
  expect(transport.calls.filter(a => a.includes("monkey") || a.includes("force-stop") || a.includes("push")).map(a =>
    a.includes("monkey") ? "launch" : a.includes("force-stop") ? "shutdown" : "publish")).toEqual(["launch", "shutdown", "publish"]);
  expect(transport.running).toBe(false); expect(transport.calls.some(a => a.includes("clear"))).toBe(false);
});

test("Android run_once rejects running/unobservable targets and blocks config publication if closure fails", async () => {
  const transport = new RunOnceAndroidTransport(); const executor = actionTestPort(new AdbExecutionAdapter(new AdbAndroidExecutor(transport)));
  const request = { identity: android, appId: "test.app", action: "app.run_once", params: { durationMs: 0 } };
  transport.running = true; expect(await executor.environmentAction(request)).toMatchObject({ ok: false, code: "rbt_config_target_running" });
  transport.running = false; transport.failProcessState = true;
  expect(await executor.environmentAction(request)).toMatchObject({ ok: false, code: "environment_action_failed" });
  expect(transport.calls.some(a => a.includes("monkey"))).toBe(false);
  transport.failProcessState = false; transport.failShutdown = true;
  expect(await executor.writeRbtConfig({ identity: android, appId: "test.app", entries: { guru_rbt_startup: JSON.stringify({
    actions: [{ executor: "apppilot", action: "app.run_once", params: { durationMs: 0 } }] }) } })).toMatchObject({ ok: false, code: "environment_action_shutdown_failed" });
  expect(transport.calls.some(a => a.includes("monkey"))).toBe(true); expect(transport.pushed).toBe(false);
});

class RunOnceEditorTransport extends UnityPipelineTool {
  playing = false; calls: string[] = []; failStop = false; stopErrors?: string[];
  constructor(readonly project: string) { super(); }
  override async execute(request: UnityPipelineRequest): Promise<UnityPipelineTransportResponse> {
    this.calls.push(request.operation);
    if (request.operation === "editor_play" || request.operation === "editor_stop") {
      expect(existsSync(join(this.project, "Library/GuruRbt/rbt-config.json"))).toBe(false);
      if (request.operation === "editor_play") this.playing = true;
      else if (this.failStop) return {
        operation: request.operation, success: false, status: "failed", error: "stop rejected", errors: this.stopErrors,
      };
      else this.playing = false;
    }
    const result: UnityPipelineTransportResponse["result"] = request.operation === "status" ? { count: 1, instances: [{ project: this.project, version: editor.platform.version, state: "ready" }] }
      : { status: "ready", playMode: this.playing ? "playing" : "stopped", compiling: false, domainReloadInProgress: false, unityVersion: editor.platform.version };
    return { operation: request.operation, success: true, status: "completed", result };
  }
}

test("Editor run_once retains data and publishes config only after Play Mode has stopped", async () => {
  const project = mkdtempSync(join(tmpdir(), "apppilot-run-once-test-"));
  try {
    const data = join(project, "owned-data"); writeFileSync(data, "retain");
    const transport = new RunOnceEditorTransport(project); const executor = actionTestPort(new UnityPipelineExecutionAdapter([new UnityPipelineEditorExecutor(transport)]));
    const entries = { guru_rbt_startup: JSON.stringify({ actions: [{ executor: "apppilot", action: "app.run_once", params: { durationMs: 0 } }] }) };
    expect(await executor.writeRbtConfig({ identity: editor, entries })).toMatchObject({ ok: true, value: { actions: [{ status: "completed" }] } });
    expect(transport.calls.filter(a => a === "editor_play" || a === "editor_stop")).toEqual(["editor_play", "editor_stop"]);
    expect(transport.playing).toBe(false); expect(JSON.parse(readFileSync(join(project, "Library/GuruRbt/rbt-config.json"), "utf8"))).toEqual(entries);
    expect(readFileSync(data, "utf8")).toBe("retain");
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("Editor run_once cannot overwrite a running target or publish config when shutdown fails", async () => {
  const project = mkdtempSync(join(tmpdir(), "apppilot-run-once-failed-"));
  try {
    const transport = new RunOnceEditorTransport(project); const executor = actionTestPort(new UnityPipelineExecutionAdapter([new UnityPipelineEditorExecutor(transport)]));
    transport.playing = true;
    expect(await executor.environmentAction({ identity: editor, action: "app.run_once", params: { durationMs: 0 } })).toMatchObject({ ok: false, code: "rbt_config_target_running" });
    expect(transport.calls).not.toContain("editor_play");
    transport.playing = false; transport.failStop = true;
    const entries = { guru_rbt_startup: JSON.stringify({
      actions: [{ executor: "apppilot", action: "app.run_once", params: { durationMs: 0 } }],
    }) };
    expect(await executor.writeRbtConfig({ identity: editor, entries })).toMatchObject({
      ok: false, code: "unity_play_mode_stop_failed", message: "stop rejected",
    });
    transport.playing = false;
    transport.stopErrors = ["Editor refused to stop while compiling."];
    expect(await executor.writeRbtConfig({ identity: editor, entries })).toMatchObject({
      ok: false, code: "unity_play_mode_stop_failed", message: '["Editor refused to stop while compiling."]',
    });
    expect(transport.calls).toContain("editor_play"); expect(existsSync(join(project, "Library/GuruRbt/rbt-config.json"))).toBe(false);
  } finally { rmSync(project, { recursive: true, force: true }); }
});
