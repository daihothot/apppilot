import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AppPilotPort } from "../../src/core/port/app-pilot-port.ts";
import { AppPilotAdapterRegistry } from "../../src/core/port/adapters/app-pilot-adapter-registry.ts";
import { AdbAndroidExecutor } from "../../src/core/port/adapters/adb/executors/adb-android-executor.ts";
import { AdbTransport } from "../../src/core/port/adapters/adb/adb-transport.ts";
import { UnityPipelineEditorExecutor } from "../../src/core/port/adapters/unity-pipeline/unity-pipeline-editor-executor.ts";
import { UnityPipelineTool, type UnityPipelineRequest, type UnityPipelineTransportResponse } from "../../src/core/port/adapters/unity-pipeline/unity-pipeline-tool.ts";
import { readPrelinkDeviceActions, runPrelinkDeviceActions } from "../../src/core/environment/device-environment-actions.ts";
import type { HostCommandResult } from "../../src/host/host-command-executor.ts";
import { EnvironmentActionCommand } from "../../src/core/cli/commands/environment-action-command.ts";
import { EnvironmentRegistryCommand } from "../../src/core/cli/commands/environment-registry-command.ts";
import type { AppPilotOperationPort } from "../../src/core/port/app-pilot-operation-port.ts";

const editor = { transport: "unity-pipeline", platform: { type: "unity_editor", version: "6000.0.80f1" } };
const android = { transport: "adb", platform: { type: "android", version: "17" } };
const sources = ["core.environment.app_data", "core.environment.device_network", "test.source"];
const sdkAction = { id: "test.sdk", description: "SDK test", category: "general", params: { kind: "object", properties: {} }, evidenceSource: "test.source" };

class ManifestTransport extends UnityPipelineTool {
  requests: UnityPipelineRequest[] = [];
  constructor(public manifest: unknown, public success = true) { super(); }
  override async execute(request: UnityPipelineRequest): Promise<UnityPipelineTransportResponse> {
    this.requests.push(request);
    return { operation: request.operation, success: this.success, status: this.success ? "completed" : "failed", result: this.manifest as UnityPipelineTransportResponse["result"], ...(!this.success ? { error: "provider disabled" } : {}) };
  }
}

test("environment registry merges SDK and device semantics, sorted and with static platform support", async () => {
  const transport = new ManifestTransport({ actions: [sdkAction], evidenceSources: sources, nativeEntries: [] });
  const result = await new AppPilotPort(new AppPilotAdapterRegistry([]), transport).environmentRegistry({ projectPath: "/project" });
  expect(result.ok).toBe(true);
  if (!result.ok) throw Error(result.message);
  expect(Object.keys(result.value.environmentActions)).toEqual(["app.clear_data", "network.device", "test.sdk"]);
  expect(result.value.environmentActions["app.clear_data"]?.platforms).toEqual(["unity_editor", "android"]);
  expect(result.value.environmentActions["network.device"]?.platforms).toEqual(["android"]);
  expect(result.value.environmentActions["test.sdk"]).toEqual({ executor: "sdk", description: "SDK test", category: "general", params: sdkAction.params, evidenceSource: "test.source" });
  expect(transport.requests).toEqual([{ operation: "guru_rbt_environment_manifest", projectPath: "/project", timeoutSeconds: 60 }]);
});
for (const [name, manifest, success, code] of [
  ["unavailable", {}, false, "environment_manifest_unavailable"],
  ["missing actions", { evidenceSources: sources, nativeEntries: [] }, true, "environment_manifest_invalid"],
  ["malformed action", { actions: [{ ...sdkAction, params: [] }], evidenceSources: sources, nativeEntries: [] }, true, "environment_manifest_invalid"],
  ["conflicting device ID", { actions: [{ ...sdkAction, id: "network.device" }], evidenceSources: sources, nativeEntries: [] }, true, "environment_action_conflict"],
  ["missing device source", { actions: [sdkAction], evidenceSources: ["test.source"], nativeEntries: [] }, true, "environment_evidence_source_unknown"],
] as const) test(`environment registry rejects ${name}`, async () => {
  expect(await new AppPilotPort(new AppPilotAdapterRegistry([]), new ManifestTransport(manifest, success)).environmentRegistry({ projectPath: "/project" }))
    .toMatchObject({ ok: false, code });
});

test("prelink parser ignores SDK lane, rejects malformed input and keeps device order", () => {
  const action = { action: "app.clear_data", executor: "apppilot" };
  expect(readPrelinkDeviceActions({ guru_rbt_startup: "{bad" })).toMatchObject({ ok: false, code: "rbt_startup_invalid" });
  expect(readPrelinkDeviceActions({ guru_rbt_startup: JSON.stringify({ actions: [action, { executor: "sdk", action: "test" }, { ...action, params: {} }] }) }))
    .toEqual({ ok: true, value: [{ action: "app.clear_data", params: {} }, { action: "app.clear_data", params: {} }] });
});
test("prelink unsupported preflight prevents every effect; individual failure continues", async () => {
  const calls: string[] = [];
  const execute = async ({ action }: { action: string }) => { calls.push(action); return action === "fail" ? { ok: false as const, code: "environment_action_failed", message: "denied" } : { ok: true as const, value: { action } }; };
  const declarations = [{ action: "fail", params: {} }, { action: "ok", params: {} }];
  expect(await runPrelinkDeviceActions(declarations, ["ok"], execute)).toMatchObject({ ok: false, code: "environment_action_unsupported" });
  expect(calls).toEqual([]);
  const result = await runPrelinkDeviceActions(declarations, ["fail", "ok"], execute);
  expect(calls).toEqual(["fail", "ok"]);
  expect(result).toMatchObject({ ok: true, value: { actions: [{ action: "fail", status: "failed", code: "environment_action_failed" }, { action: "ok", status: "completed" }] } });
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
    let prefs = "present";
    const transport = new EditorTransport(project, () => { rmSync(app, { recursive: true, force: true }); prefs = ""; });
    const executor = new UnityPipelineEditorExecutor(transport);
    const entries = { guru_rbt_startup: JSON.stringify({ actions: [{ executor: "apppilot", action: "app.clear_data" }] }) };
    expect(readFileSync(join(app, "data"), "utf8")).toBe("owned"); expect(prefs).toBe("present");
    expect(await executor.writeRbtConfig({ identity: editor, entries })).toMatchObject({ ok: true, value: { actions: [{ action: "app.clear_data", status: "completed" }] } });
    expect(existsSync(app)).toBe(false); expect(prefs).toBe(""); expect(readFileSync(join(other, "data"), "utf8")).toBe("other");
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
    const executor = new UnityPipelineEditorExecutor(transport);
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
  const executor = new AdbAndroidExecutor(transport);
  const result = await executor.writeRbtConfig(android, { identity: android, appId: "test.app", entries: { guru_rbt_startup: JSON.stringify({ actions: [
    { action: "app.clear_data", executor: "apppilot" }, { action: "network.device", executor: "apppilot", params: { connected: false } }] }) } });
  expect(result).toMatchObject({ ok: true, value: { actions: [{ status: "failed" }, { status: "completed" }] } });
  expect(transport.calls.filter(a => a.includes("clear") || a.includes("svc") || a.includes("push")).map(a => a.includes("clear") ? "clear" : a.includes("push") ? "push" : a.slice(-2).join(" ")))
    .toEqual(["clear", "wifi disable", "data disable", "push"]);
  expect(transport.pushed).toBe(true);
});
test("Android action validates params, supports reconnect and repeated clear, rejects unknown", async () => {
  const transport = new AndroidTransport(); const executor = new AdbAndroidExecutor(transport);
  expect(await executor.environmentAction(android, { identity: android, action: "network.device", params: { connected: "false" } })).toMatchObject({ ok: false, code: "environment_action_invalid_params" });
  expect(transport.calls.some(a => a.includes("svc"))).toBe(false);
  for (let i = 0; i < 2; i++) expect(await executor.environmentAction(android, { identity: android, appId: "test.app", action: "app.clear_data" })).toMatchObject({ ok: true });
  expect(await executor.environmentAction(android, { identity: android, action: "network.device", params: { connected: true } })).toMatchObject({ ok: true });
  expect(transport.calls.filter(a => a.includes("svc")).map(a => a.slice(-2))).toEqual([["wifi", "enable"], ["data", "enable"]]);
  expect(await executor.environmentAction(android, { identity: android, action: "unknown" })).toMatchObject({ ok: false, code: "environment_action_unsupported" });
});
test("environment CLI requires JSON object params and project path, and forwards semantic inputs", async () => {
  const calls: unknown[] = [];
  const port = { environmentRegistry: async (r: unknown) => { calls.push(r); return { ok: true, value: {} }; }, environmentAction: async (r: unknown) => { calls.push(r); return { ok: true, value: {} }; } } as unknown as AppPilotOperationPort;
  const action = new EnvironmentActionCommand(port); const registry = new EnvironmentRegistryCommand(port);
  expect(await action.invoke(["--identity", JSON.stringify(android), "--action", "network.device", "--params", "[]"])).toMatchObject({ ok: false });
  expect(await registry.invoke([])).toMatchObject({ ok: false }); expect(calls).toEqual([]);
  expect(await registry.invoke(["--project-path", "/project"])).toMatchObject({ ok: true });
  expect(await action.invoke(["--identity", JSON.stringify(android), "--app-id", "test.app", "--action", "network.device", "--params", '{"connected":false}'])).toMatchObject({ ok: true });
  expect(calls).toEqual([{ projectPath: "/project" }, { identity: android, appId: "test.app", action: "network.device", params: { connected: false } }]);
});

test("native entry metadata binds merged device actions and rejects unknown or conflicting references", async () => {
  const entry = { id: "core.network.connectivity", description: "Native network", feedbackKey: "network", actions: ["network.device"] };
  const get = (nativeEntries: unknown[]) => new AppPilotPort(new AppPilotAdapterRegistry([]), new ManifestTransport({ actions: [sdkAction], evidenceSources: sources, nativeEntries })).environmentRegistry({ projectPath: "/project" });
  const accepted = await get([entry]);
  expect(accepted.ok).toBe(true);
  if (!accepted.ok) throw Error(accepted.message);
  expect(accepted.value.environmentActions["network.device"]?.nativeEntry).toBe(entry.id);
  expect(accepted.value.environmentActions["app.clear_data"]?.nativeEntry).toBeUndefined();
  expect(await get([{ ...entry, actions: ["unknown"] }])).toMatchObject({ ok: false, code: "environment_native_action_unknown" });
  expect(await get([entry, { ...entry, id: "second" }])).toMatchObject({ ok: false, code: "environment_native_action_conflict" });
  expect(await get([entry, entry])).toMatchObject({ ok: false, code: "environment_manifest_invalid" });
});
