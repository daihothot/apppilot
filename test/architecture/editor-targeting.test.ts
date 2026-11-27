import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionRecordStore } from "../../src/core/action/action-record-store.ts";
import { createAppPilotCli } from "../../src/core/cli/create-app-pilot-cli.ts";
import { AdbExecutionAdapter } from "../../src/core/port/adapters/adb/adb-adapter.ts";
import { AdbTransport } from "../../src/core/port/adapters/adb/adb-transport.ts";
import { AdbAndroidExecutor } from "../../src/core/port/adapters/adb/executors/adb-android-executor.ts";
import { AppPilotAdapterRegistry } from "../../src/core/port/adapters/app-pilot-adapter-registry.ts";
import { UnityPipelineEditorExecutor } from "../../src/core/port/adapters/unity-pipeline/unity-pipeline-editor-executor.ts";
import { UnityPipelineExecutionAdapter } from "../../src/core/port/adapters/unity-pipeline/unity-pipeline-execution-adapter.ts";
import { UnityPipelineTool, type UnityPipelineRequest, type UnityPipelineTransportResponse } from "../../src/core/port/adapters/unity-pipeline/unity-pipeline-tool.ts";
import { AppPilotPort } from "../../src/core/port/app-pilot-port.ts";
import { LogStore } from "../../src/telemetry/log-store.ts";

const version = "6000.0.80f1";
const editor = (target?: string) => ({ transport: "unity-pipeline", platform: { type: "unity_editor", version }, ...(target !== undefined ? { target } : {}) });

class OpenEditors extends UnityPipelineTool {
  readonly commands: UnityPipelineRequest[] = [];
  readonly modes = new Map<string, string>();
  statusError?: string;
  constructor(public projects: string[]) { super(); }

  override async execute(request: UnityPipelineRequest): Promise<UnityPipelineTransportResponse> {
    const { operation, projectPath } = request;
    this.commands.push(request);
    if (operation === "status") {
      if (this.statusError) return { operation, success: false, status: "failed", error: this.statusError };
      return { operation, success: true, status: "completed", result: {
        count: this.projects.length, instances: this.projects.map(project => ({ project, version, state: "ready" })),
      } };
    }
    if (!projectPath || !this.projects.includes(projectPath)) {
      return { operation, success: false, status: "failed", error: "Command must address an open project." };
    }
    let result: UnityPipelineTransportResponse["result"];
    switch (operation) {
      case "editor_status":
        result = { status: "ready", compiling: false, domainReloadInProgress: false,
          playMode: this.modes.get(projectPath) ?? "stopped", unityVersion: version };
        break;
      case "editor_play": this.modes.set(projectPath, "playing"); break;
      case "editor_stop": this.modes.set(projectPath, "stopped"); break;
      case "run_script": result = { success: true, result: { cleared: true } }; break;
      default: throw new Error("Unexpected fixture operation: " + operation);
    }
    return { operation, success: true, status: "completed", result };
  }
}

class OnlineAndroid extends AdbTransport {
  readonly calls: string[][] = [];
  override async execute(args: string[]) {
    this.calls.push(args);
    const stdout = args[0] === "devices" ? "List of devices attached\nfixture device\n" : args.includes("getprop") ? "17\n" : "";
    return { executable: "adb", args, stdout, stderr: "", exitCode: 0 };
  }
}

async function withEditors(check: (fixture: {
  a: string; b: string; alias: string; listedAlias: string; missing: string;
  editorTool: OpenEditors; adb: OnlineAndroid; cli: ReturnType<typeof createAppPilotCli>; port: AppPilotPort; recordDir: string;
}) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "apppilot-targeting-"));
  try {
    const a = join(root, "Editor A");
    const b = join(root, "Editor B");
    const alias = join(root, "requested symlink");
    const listedAlias = join(root, "reported symlink");
    const missing = join(root, "closed editor");
    mkdirSync(a); mkdirSync(b); symlinkSync(b, alias); symlinkSync(b, listedAlias);
    const editorTool = new OpenEditors([a]);
    const adb = new OnlineAndroid();
    const log = new LogStore(join(root, "log"));
    const recordDir = join(root, "records");
    const port = new AppPilotPort(new AppPilotAdapterRegistry([
      new UnityPipelineExecutionAdapter([new UnityPipelineEditorExecutor(editorTool)]),
      new AdbExecutionAdapter(new AdbAndroidExecutor(adb)),
    ]), new ActionRecordStore(recordDir, log));
    await check({ a, b, alias, listedAlias, missing, editorTool, adb, cli: createAppPilotCli(port, log), port, recordDir });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("identify selects an Editor by canonical path and preserves the raw project in the identity", async () =>
  withEditors(async ({ a, alias, listedAlias, cli, editorTool, adb, recordDir }) => {
    expect(await cli.invoke(["identify", "--transport", "unity-pipeline", "--id", "single"])).toEqual({
      id: "single", ok: true, value: editor(a),
    });
    editorTool.projects = [a, listedAlias];
    expect(await cli.invoke(["identify", "--transport", "unity-pipeline"])).toMatchObject({
      ok: false, code: "unity_editor_ambiguous",
    });
    expect(await cli.invoke(["identify", "--project-path", alias, "--id", "selected"])).toEqual({
      id: "selected", ok: true, value: editor(listedAlias),
    });
    editorTool.projects.push(alias);
    expect(await cli.invoke(["identify", "--project-path", listedAlias])).toMatchObject({
      ok: false, code: "unity_editor_ambiguous",
    });
    editorTool.projects = ["/virtual/Editor"];
    expect(await cli.invoke(["identify", "--project-path", "/virtual/another/../Editor"])).toMatchObject({
      ok: true, value: editor("/virtual/Editor"),
    });
    expect(adb.calls).toEqual([]);
    expect(existsSync(recordDir)).toBe(false);
  }));

test("invalid project flags and missing Editors fail in discovery without probing Android", async () =>
  withEditors(async ({ missing, cli, port, editorTool, adb }) => {
    for (const args of [["--project-path"], ["--project-path", " \t "], ["--project-path", "--id", "missing-value"]]) {
      expect(await cli.invoke(["identify", ...args])).toMatchObject({ ok: false, code: "invalid_request" });
    }
    expect(await port.identify({ projectPath: " " })).toMatchObject({ ok: false, code: "invalid_argument" });
    expect(await cli.invoke(["identify", "--transport", "adb", "--project-path", missing])).toMatchObject({
      ok: false, code: "invalid_argument",
    });
    expect(await cli.invoke(["identify", "--transport", "unknown", "--project-path", missing])).toMatchObject({
      ok: false, code: "transport_unknown",
    });
    expect(editorTool.commands).toEqual([]);
    for (const projects of [editorTool.projects, []]) {
      editorTool.projects = projects;
      const result = await cli.invoke(["identify", "--project-path", missing]);
      expect(result).toMatchObject({ ok: false, code: "unity_editor_not_found" });
      expect(result).not.toHaveProperty("requiresIdentify");
    }
    editorTool.statusError = "Pipeline is unavailable.";
    expect(await cli.invoke(["identify", "--project-path", missing])).toMatchObject({
      ok: false, code: "unity_editor_status_failed", message: editorTool.statusError,
    });
    expect(adb.calls).toEqual([]);
  }));

test("every Editor command follows identity.target even when another same-version Editor opens", async () =>
  withEditors(async ({ a, b, alias, listedAlias, cli, editorTool }) => {
    editorTool.projects = [listedAlias];
    const discovery = await cli.invoke(["identify", "--project-path", alias]);
    expect(discovery).toMatchObject({ ok: true, value: editor(listedAlias) });
    if (typeof discovery === "string" || !("value" in discovery)) throw new Error("No identity returned");
    editorTool.projects = [a, listedAlias];
    const withIdentity = ["--identity", JSON.stringify(discovery.value)];
    const assetPath = "GuruRbt/environment-registry.json";
    for (const [project, text] of [[a, "wrong Editor"], [b, "selected Editor"]] as const) {
      mkdirSync(join(project, "Library", "GuruRbt"), { recursive: true });
      writeFileSync(join(project, "Library", assetPath), text);
      writeFileSync(join(project, "Library/GuruRbt/rbt-config.json"), text);
    }
    expect(await cli.invoke(["actions", "--exported-only", ...withIdentity])).toMatchObject({
      ok: true, value: [{ id: "app.clear_data" }, { id: "app.run_once" }],
    });
    expect(await cli.invoke(["read-asset", ...withIdentity, "--path", assetPath])).toMatchObject({
      ok: true, value: { content: "selected Editor" },
    });
    expect(await cli.invoke(["write-rbt-config", ...withIdentity, "--entry", "guru_rbt_startup={}"])).toMatchObject({ ok: true });
    expect(readFileSync(join(b, "Library/GuruRbt/rbt-config.json"), "utf8")).toBe('{"guru_rbt_startup":"{}"}');
    expect(await cli.invoke(["clear-rbt-config", ...withIdentity])).toMatchObject({ ok: true });
    expect(existsSync(join(b, "Library/GuruRbt/rbt-config.json"))).toBe(false);
    expect(readFileSync(join(a, "Library/GuruRbt/rbt-config.json"), "utf8")).toBe("wrong Editor");
    expect(await cli.invoke(["environment-action", ...withIdentity, "--action", "app.clear_data"])).toMatchObject({ ok: true });
    expect(await cli.invoke(["launch", ...withIdentity, "--parameter", "fixture=only-b"])).toMatchObject({ ok: true });
    expect(readFileSync(join(b, "Library/GuruLaunch/launch-args.json"), "utf8")).toBe('{"fixture":"only-b"}');
    expect(existsSync(join(a, "Library/GuruLaunch/launch-args.json"))).toBe(false);
    expect(editorTool.modes.get(listedAlias)).toBe("playing");
    expect(await cli.invoke(["shutdown", ...withIdentity])).toMatchObject({ ok: true });
    expect(editorTool.modes.get(listedAlias)).toBe("stopped");
    expect(editorTool.modes.has(a)).toBe(false);
    const scopedCommands = editorTool.commands.filter(call => call.operation !== "status");
    expect(scopedCommands.map(call => call.operation)).toEqual(expect.arrayContaining(["run_script", "editor_play", "editor_stop", "editor_status"]));
    expect(scopedCommands.map(call => call.projectPath)).toEqual(Array(scopedCommands.length).fill(listedAlias));

    editorTool.projects = [a];
    const unavailable = await cli.invoke(["read-asset", ...withIdentity, "--path", assetPath]);
    expect(unavailable).toMatchObject({ ok: false, code: "execution_selection_unavailable", requiresIdentify: true });
    expect(unavailable).toHaveProperty("message", expect.stringContaining("unity_editor_not_found:"));
    expect(await cli.invoke(["read-asset", "--identity", JSON.stringify(editor()), "--path", assetPath])).toMatchObject({
      ok: true, value: { content: "wrong Editor" },
    });
  }));

test("ADB identity rejects target instead of probing any connected device", async () =>
  withEditors(async ({ adb, cli }) => {
    const identity = { transport: "adb", platform: { type: "android", version: "17" }, target: "unknown" };
    for (const target of [identity.target, ""]) {
      expect(await cli.invoke(["actions", "--exported-only", "--identity", JSON.stringify({ ...identity, target })])).toMatchObject({
        ok: false, code: "execution_selection_unavailable", requiresIdentify: true,
      });
    }
    expect(adb.calls).toEqual([]);
    const rejected = await cli.invoke(["actions", "--identity", JSON.stringify({ ...identity, target: 42 })]);
    expect(rejected).toMatchObject({ ok: false, code: "invalid_request" });
  }));
