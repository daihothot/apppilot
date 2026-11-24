import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppPilotAction, type ActionInvocationInput } from "../../src/core/action/action.ts";
import { ActionRegistry, type ActionRegistration } from "../../src/core/action/action-registry.ts";
import { ActionRecordStore } from "../../src/core/action/action-record-store.ts";
import type { AppPilotExecutor } from "../../src/core/action/app-pilot-executor.ts";
import { createAppPilotCli } from "../../src/core/cli/create-app-pilot-cli.ts";
import { AppPilotPort } from "../../src/core/port/app-pilot-port.ts";
import { AppPilotAdapterRegistry } from "../../src/core/port/adapters/app-pilot-adapter-registry.ts";
import { LogStore } from "../../src/telemetry/log-store.ts";
import { AdbExecutionAdapter } from "../../src/core/port/adapters/adb/adb-adapter.ts";
import { AdbTransport } from "../../src/core/port/adapters/adb/adb-transport.ts";
import { AdbAndroidExecutor } from "../../src/core/port/adapters/adb/executors/adb-android-executor.ts";
import { UnityPipelineEditorExecutor } from "../../src/core/port/adapters/unity-pipeline/unity-pipeline-editor-executor.ts";
import { UnityPipelineExecutionAdapter } from "../../src/core/port/adapters/unity-pipeline/unity-pipeline-execution-adapter.ts";
import { UnityPipelineTool, type UnityPipelineRequest, type UnityPipelineTransportResponse } from "../../src/core/port/adapters/unity-pipeline/unity-pipeline-tool.ts";

const identity = { transport: "fake", platform: { type: "unity_editor", version: "17" } };
const ok = () => ({ ok: true as const, value: undefined });
const options = ["--identity", JSON.stringify(identity)];
const fixture = (root: string, platform: AppPilotExecutor) => {
  const log = new LogStore(join(root, "log"));
  const directory = join(root, "records");
  const store = new ActionRecordStore(directory, log);
  const port = new AppPilotPort(new AppPilotAdapterRegistry([{
    transport: "fake",
    handshake: async () => ({ status: "connected", identity }),
    resolveExecutor: async selected => selected.platform.type === identity.platform.type
      ? { ok: true, value: platform }
      : { ok: false, code: "execution_selection_unavailable", message: "No platform.", requiresIdentify: true },
  }]), undefined, store);
  return { cli: createAppPilotCli(port, log), port, directory };
};

test("action registry rejects duplicates and CLI discovery distinguishes existence from support", async () => {
  class Registered extends AppPilotAction<void> {
    supports() { return false; }
    protected async execute() { return ok(); }
  }
  const action: ActionRegistration = {
    spec: { id: "test", category: "test", description: "Test registration", params: { kind: "object" }, targetState: "any", exportToExternalRegistry: false },
    create: (input: ActionInvocationInput) => new Registered(input),
  };
  const registry = new ActionRegistry();
  registry.register(action);
  expect(() => registry.register(action)).toThrow("Duplicate action");
  const root = mkdtempSync(join(tmpdir(), "apppilot-discovery-"));
  try {
    const { cli, directory } = fixture(root, { clearData: async () => ok() });
    expect(await cli.invoke(["actions", "--category", "ad"])).toMatchObject({ ok: true, value: [{
      id: "ad.interstitial.watch", targetState: "running",
    }] });
    expect(await cli.invoke(["actions", ...options])).toMatchObject({ ok: true, value: [{ id: "app.clear_data" }] });
    const absent = ["--identity", JSON.stringify({ ...identity, platform: { ...identity.platform, type: "android" } })];
    expect(await cli.invoke(["actions", ...absent])).toMatchObject({ ok: false, code: "execution_selection_unavailable", requiresIdentify: true });
    expect(existsSync(directory)).toBe(false);

    expect(await cli.invoke(["action", "--id", "missing", ...absent, "--action", "network.device", "--params", '{"connected":false}']))
      .toMatchObject({ ok: false, code: "execution_selection_unavailable", requiresIdentify: true });
    expect(await cli.invoke(["record", "--id", "missing"])).toMatchObject({ ok: true, value: { status: "failed" } });
    const unsupported = await cli.invoke(["action", "--id", "unsupported", ...options, "--action", "network.device", "--params", '{"connected":false}']);
    expect(unsupported).toMatchObject({ ok: false, code: "operation_unsupported" });
    expect(unsupported).not.toHaveProperty("requiresIdentify");
    expect(await cli.invoke(["record", "--id", "unsupported"])).toMatchObject({ ok: true, value: { status: "unsupported" } });
    expect(await cli.invoke(["environment-action", "--id", "legacy", ...options, "--action", "network.device", "--params", '{"connected":false}']))
      .toMatchObject({ ok: false, code: "environment_action_unsupported" });
    expect(await cli.invoke(["record", "--id", "../invalid"])).toMatchObject({ ok: false, code: "invalid_request" });
    expect(await cli.invoke(["record", "--id", "absent"])).toMatchObject({ ok: false, code: "record_not_found" });
    expect(readdirSync(directory).sort()).toEqual(["legacy.json", "missing.json", "unsupported.json"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("interstitial without appId distinguishes Editor support, unavailable targets and Android input", async () => {
  const root = mkdtempSync(join(tmpdir(), "apppilot-ad-selection-"));
  const adbCalls: string[][] = [];
  const editorCalls: string[] = [];
  const editor = { transport: "unity-pipeline", platform: { type: "unity_editor", version: "6000.0.80f1" } };
  const android = { transport: "adb", platform: { type: "android", version: "17" } };

  class TestAdb extends AdbTransport {
    override async execute(args: string[]) {
      adbCalls.push(args);
      const stdout = args[0] === "devices" ? "List of devices attached\nserial device\n" : "17\n";
      return { executable: "adb", args, stdout, stderr: "", exitCode: 0 };
    }
  }
  class TestPipeline extends UnityPipelineTool {
    override async execute({ operation }: UnityPipelineRequest): Promise<UnityPipelineTransportResponse> {
      editorCalls.push(operation);
      return {
        operation, success: true, status: "completed",
        result: { count: 1, instances: [{ project: root, version: editor.platform.version, state: "ready" }] },
      };
    }
  }
  const log = new LogStore(join(root, "log"));
  const port = new AppPilotPort(new AppPilotAdapterRegistry([
    new UnityPipelineExecutionAdapter([new UnityPipelineEditorExecutor(new TestPipeline())]),
    new AdbExecutionAdapter(new AdbAndroidExecutor(new TestAdb())),
  ]), undefined, new ActionRecordStore(join(root, "records"), log));
  const cli = createAppPilotCli(port, log);
  const unavailable = { ...editor, platform: { ...editor.platform, type: "android" } };
  const cases = [
    ["editor", "action", editor, "operation_unsupported", "unsupported", false],
    ["editor-legacy", "environment-action", editor, "environment_action_unsupported", "unsupported", false],
    ["unavailable", "action", unavailable, "execution_selection_unavailable", "failed", true],
    ["android", "action", android, "invalid_argument", "failed", false],
  ] as const;
  try {
    const receipts: unknown[] = [];
    for (const [id, command, target] of cases) {
      receipts.push(await cli.invoke([command, "--id", id, "--identity", JSON.stringify(target),
        "--action", "ad.interstitial.watch", "--params", '{"steps":["close"]}']));
    }
    expect(receipts).toMatchObject(cases.map(([id, , , code]) => ({ id, ok: false, code })));
    for (const [index, [id, , , code, status, requiresIdentify]] of cases.entries()) {
      const result = await cli.invoke(["record", "--id", id]);
      expect(result).toMatchObject({ id, ok: true, value: { status, error: {
        code: id === "editor-legacy" ? "operation_unsupported" : code,
      } } });
      if (requiresIdentify) {
        expect(receipts[index]).toHaveProperty("requiresIdentify", true);
        expect(result).toHaveProperty("value.error.requiresIdentify", true);
      } else {
        expect(receipts[index]).not.toHaveProperty("requiresIdentify");
        expect(result).not.toHaveProperty("value.error.requiresIdentify");
      }
    }
    expect(receipts[3]).toHaveProperty("message", "appId is required.");
    expect(port.record("android")).toMatchObject({ ok: true, value: {
      children: [{ action: "ad.interstitial.watch#close", status: "failed", error: { code: "invalid_argument" } }],
    } });
    expect(editorCalls).toEqual(["status", "status"]);
    expect(adbCalls).toEqual([["devices", "-l"], ["-s", "serial", "shell", "getprop", "ro.build.version.release"]]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Editor action discovery preserves the reason that the target could not be resolved", async () => {
  const root = mkdtempSync(join(tmpdir(), "apppilot-editor-resolution-"));
  const editor = { transport: "unity-pipeline", platform: { type: "unity_editor", version: "6000.0.80f1" } };
  const instance = { project: root, version: editor.platform.version, state: "ready" };
  const cases: { response: UnityPipelineTransportResponse; reason: string }[] = [
    {
      response: { operation: "status", success: true, status: "completed", result: { count: 0, instances: [] } },
      reason: "unity_editor_unavailable: No Unity Editor is connected.",
    },
    {
      response: { operation: "status", success: true, status: "completed",
        result: { count: 2, instances: [instance, { ...instance, project: join(root, "other") }] } },
      reason: "unity_editor_ambiguous: Exactly one connected Unity Editor is required.",
    },
    {
      response: { operation: "status", success: false, status: "failed", error: "Pipeline status rejected." },
      reason: "unity_editor_status_failed: Pipeline status rejected.",
    },
  ];
  try {
    for (const { response, reason } of cases) {
      class TestPipeline extends UnityPipelineTool {
        override async execute({ operation }: UnityPipelineRequest): Promise<UnityPipelineTransportResponse> {
          expect(operation).toBe("status");
          return response;
        }
      }
      const log = new LogStore(join(root, "log"));
      const port = new AppPilotPort(new AppPilotAdapterRegistry([
        new UnityPipelineExecutionAdapter([new UnityPipelineEditorExecutor(new TestPipeline())]),
      ]), undefined, new ActionRecordStore(join(root, "records"), log));
      const cli = createAppPilotCli(port, log);
      expect(await cli.invoke(["actions", "--identity", JSON.stringify(editor)])).toMatchObject({
        ok: false, code: "execution_selection_unavailable", message: reason + " Call identify again.", requiresIdentify: true,
      });
    }
    expect(existsSync(join(root, "records"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions reports a missing category value instead of returning the unfiltered list", async () => {
  const root = mkdtempSync(join(tmpdir(), "apppilot-category-"));
  try {
    const { cli, directory } = fixture(root, {});
    expect(await cli.invoke(["actions", "--category"])).toMatchObject({ ok: false, code: "invalid_request", message: "--category requires a value." });
    expect(await cli.invoke(["actions", "--category", "--id", "missing-category"])).toMatchObject({
      id: "missing-category", ok: false, code: "invalid_request",
    });
    expect(existsSync(directory)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("one startup invocation settles the complete nested tree and preserves the legacy receipt", async () => {
  const root = mkdtempSync(join(tmpdir(), "apppilot-nesting-"));
  try {
    const calls: string[] = [];
    let running = false;
    const { cli, port, directory } = fixture(root, {
      isRunning: async () => ({ ok: true, value: running }),
      launch: async () => { calls.push("launch"); running = true; return ok(); },
      shutdown: async () => { calls.push("shutdown"); running = false; return ok(); },
      clearData: async () => { calls.push("clear"); return ok(); },
      writeRbtConfig: async () => { calls.push("write"); return ok(); },
    });
    const entry = JSON.stringify({ actions: [
      { executor: "apppilot", action: "app.clear_data" },
      { executor: "apppilot", action: "app.run_once", params: { durationMs: 0 } },
    ] });
    const result = await cli.invoke(["write-rbt-config", "--id", "startup", ...options, "--entry", "guru_rbt_startup=" + entry]);
    expect(result).toMatchObject({ ok: true, value: { actions: [
      { action: "app.clear_data", status: "completed" },
      { action: "app.run_once", status: "completed" },
    ] } });
    expect(result).not.toHaveProperty("value.children");
    expect(calls).toEqual(["clear", "launch", "shutdown", "write"]);
    const record = port.record("startup");
    expect(record).toMatchObject({ ok: true, value: {
      status: "completed",
      children: [
        { id: "startup/0", action: "app.clear_data", status: "completed", children: [] },
        { id: "startup/1", action: "app.run_once", status: "completed", children: [
          { id: "startup/1/0", action: "app.launch", status: "completed" },
          { id: "startup/1/1", action: "app.shutdown", status: "completed" },
        ] },
      ],
    } });
    if (!record.ok) throw new Error(record.message);
    expect(record.value.durationMs).toBeGreaterThanOrEqual(0);
    expect(await cli.invoke(["record", "--id", "startup"])).toEqual({ id: "startup", ok: true, value: record.value });
    expect(readdirSync(directory)).toEqual(["startup.json"]);
    await cli.invoke(["log", "clear"]);
    expect(readdirSync(directory)).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("SIGTERM cancels a running CLI action and reaps its actual ADB subprocess before settlement", async () => {
  const root = mkdtempSync(join(tmpdir(), "apppilot-cancel-"));
  const marker = join(root, "pid");
  const records = join(root, "records");
  writeFileSync(join(root, "adb"), [
    "#!/bin/sh",
    'if [ "$1" = devices ]; then printf "List of devices attached\\nserial device\\n"; exit 0; fi',
    'if [ "$4" = getprop ]; then echo 17; exit 0; fi',
    'printf "%s" "$$" > "$APPPILOT_TEST_PID_FILE"',
    'exec sleep 60',
  ].join("\n"), { mode: 0o700 });
  const android = { transport: "adb", platform: { type: "android", version: "17" } };
  const child = Bun.spawn([process.execPath, "src/startup/index.ts", "action", "--id", "cancel-open-ad",
    "--identity", JSON.stringify(android), "--action", "ad.interstitial.watch", "--app-id", "test.app", "--params", '{"steps":["close"]}'], {
    env: { ...process.env, PATH: root + ":" + process.env.PATH, APPPILOT_TEST_PID_FILE: marker, APPPILOT_RECORDS_DIR: records },
    stdout: "pipe", stderr: "pipe",
  });
  try {
    const readyDeadline = performance.now() + 3_000;
    let pid = 0;
    while (child.exitCode === null && performance.now() < readyDeadline) {
      if (existsSync(marker)) pid = Number(readFileSync(marker, "utf8"));
      if (pid > 0) break;
      await Bun.sleep(10);
    }
    if (pid <= 0) {
      const diagnostic = child.exitCode === null ? "still starting" : await new Response(child.stdout).text();
      throw new Error("The ADB subprocess did not reach the observation phase: " + diagnostic);
    }
    const started = performance.now();
    child.kill("SIGTERM");
    const out = await new Response(child.stdout).json();
    expect(await child.exited).toBe(0);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(out).toMatchObject({ id: "cancel-open-ad", ok: false, code: "action_cancelled" });
    expect(() => process.kill(pid, 0)).toThrow();
    expect(new ActionRecordStore(records).read("cancel-open-ad")).toMatchObject({ ok: true, value: { status: "cancelled" } });
    expect(readdirSync(records)).toEqual(["cancel-open-ad.json"]);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    if (existsSync(marker)) {
      const pid = Number(await Bun.file(marker).text());
      if (pid > 0) { try { process.kill(pid, "SIGKILL"); } catch { /* Reaped already. */ } }
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 10_000);
