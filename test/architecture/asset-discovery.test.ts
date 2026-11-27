import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { ActionRecordStore } from "../../src/core/action/action-record-store.ts";
import { createAppPilotCli } from "../../src/core/cli/create-app-pilot-cli.ts";
import { AdbExecutionAdapter } from "../../src/core/port/adapters/adb/adb-adapter.ts";
import { AdbTransport } from "../../src/core/port/adapters/adb/adb-transport.ts";
import { AdbAndroidExecutor } from "../../src/core/port/adapters/adb/executors/adb-android-executor.ts";
import { AppPilotAdapterRegistry } from "../../src/core/port/adapters/app-pilot-adapter-registry.ts";
import { UnityPipelineExecutionAdapter } from "../../src/core/port/adapters/unity-pipeline/unity-pipeline-execution-adapter.ts";
import { UnityPipelineEditorExecutor } from "../../src/core/port/adapters/unity-pipeline/unity-pipeline-editor-executor.ts";
import { UnityPipelineTool, type UnityPipelineRequest, type UnityPipelineTransportResponse } from "../../src/core/port/adapters/unity-pipeline/unity-pipeline-tool.ts";
import { AppPilotPort } from "../../src/core/port/app-pilot-port.ts";
import type { HostCommandResult } from "../../src/host/host-command-executor.ts";
import { LogStore } from "../../src/telemetry/log-store.ts";

const editor = { transport: "unity-pipeline", platform: { type: "unity_editor", version: "6000.0.80f1" } };
const android = { transport: "adb", platform: { type: "android", version: "17" } };
const appId = "test.app";
const assetPath = "GuruRbt/environment-registry.json";
const content = "\uFEFFSDK owns JSON interpretation: á界\n";
const basePath = "/data/app/test/base.apk";
const splitPath = "/data/app/test/split_config.en.apk";

class EditorDiscovery extends UnityPipelineTool {
  readonly calls: string[] = [];
  constructor(private readonly project: string) { super(); }
  override async execute({ operation }: UnityPipelineRequest): Promise<UnityPipelineTransportResponse> {
    this.calls.push(operation);
    if (operation !== "status") throw new Error("Expected only the read-only Editor probe");
    return {
      operation, success: true, status: "completed",
      result: { count: 1, instances: [{ project: this.project, version: editor.platform.version, state: "ready" }] },
    };
  }
}

class InstalledApk extends AdbTransport {
  readonly textCalls: string[] = [];
  readonly ranges: { apk: string; offset: number; length: number }[] = [];
  online = true;
  disconnectOnRead = false;
  readFault?: Buffer;
  packageError = "";
  constructor(private readonly apks: Record<string, Buffer>) { super(); }

  override async execute(args: string[]): Promise<HostCommandResult> {
    this.textCalls.push(args.join(" "));
    const result = (stdout = "", exitCode = 0, stderr = "") => ({ executable: "adb", args, stdout, stderr, exitCode });
    if (args[0] === "devices") return result(this.online ? "List of devices attached\nserial device\n" : "List of devices attached\n");
    if (args.includes("getprop")) return result("17\n");
    expect(args.slice(0, 3)).toEqual(["-s", "serial", "shell"]);
    if (args[3] === "pm path 'test.app'") {
      if (this.packageError) return result("", 1, this.packageError);
      const paths = Object.keys(this.apks);
      return paths.length ? result(paths.map(path => "package:" + path + "\n").join("")) : result("", 1);
    }
    const stat = /^stat -c %s '([^']+)'$/.exec(args[3] ?? "");
    if (!stat) throw new Error("Unexpected device command: " + args.join(" "));
    return result(String(this.apks[stat[1]!]!.length));
  }

  override async readBytes(args: string[]): Promise<HostCommandResult<Buffer>> {
    expect(args.slice(0, 3)).toEqual(["-s", "serial", "exec-out"]);
    const parsed = /^tail -c (\d+) '([^']+)'(?: \| head -c (\d+))?$/.exec(args[3] ?? "");
    if (!parsed) throw new Error("Expected bounded APK access");
    const [, suffix, apk, count] = parsed;
    const archive = this.apks[apk!]!;
    const offset = archive.length - Number(suffix);
    const length = Number(count ?? suffix);
    expect(offset).toBeGreaterThanOrEqual(0);
    expect(length).toBeLessThan(archive.length);
    this.ranges.push({ apk: apk!, offset, length });
    return {
      executable: "adb", args, exitCode: this.disconnectOnRead ? 1 : 0,
      stdout: this.disconnectOnRead ? Buffer.alloc(0) : this.readFault ?? archive.subarray(offset, offset + length),
      stderr: this.disconnectOnRead ? "adb: device offline" : "",
    };
  }
}

async function withCli(adb: InstalledApk, check: (fixture: {
  cli: ReturnType<typeof createAppPilotCli>; unity: EditorDiscovery; root: string;
}) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "apppilot-assets-"));
  try {
    const unity = new EditorDiscovery(root);
    const log = new LogStore(join(root, "log"));
    const recordDir = join(root, "records");
    const port = new AppPilotPort(new AppPilotAdapterRegistry([
      new UnityPipelineExecutionAdapter([new UnityPipelineEditorExecutor(unity)]),
      new AdbExecutionAdapter(new AdbAndroidExecutor(adb)),
    ]), new ActionRecordStore(recordDir, log));
    await check({ cli: createAppPilotCli(port, log), unity, root });
    expect(existsSync(recordDir)).toBe(false);
    expect(existsSync(join(root, "log"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const list = (cli: ReturnType<typeof createAppPilotCli>, ...options: string[]) =>
  cli.invoke(["actions", "--id", "discover", ...options]);
const read = (cli: ReturnType<typeof createAppPilotCli>, identity: typeof android, path: string) =>
  cli.invoke(["read-asset", "--identity", JSON.stringify(identity), "--app-id", appId, "--path", path, "--id", "read"]);

test("exported discovery stays offline and Editor filtering retains only supported actions", async () => {
  const adb = new InstalledApk({});
  await withCli(adb, async ({ cli, unity }) => {
    const exported = await list(cli, "--exported-only");
    if (typeof exported === "string" || !("value" in exported) || !Array.isArray(exported.value)) throw new Error("No action list");
    expect(exported.value.map(({ id }) => id)).toEqual(["ad.interstitial.watch", "app.clear_data", "app.run_once", "network.device"]);
    expect(exported.value.map(action => Object.keys(action).sort())).toEqual(
      Array.from({ length: 4 }, () => ["category", "description", "id", "params", "targetState"]));
    expect(await list(cli)).toMatchObject({ ok: true, value: expect.arrayContaining(exported.value) });
    expect(await list(cli)).toHaveProperty("value.length", 14);
    expect(await list(cli, "--exported-only", "--category", "ad")).toMatchObject({ ok: true, value: [{ id: "ad.interstitial.watch" }] });
    expect(unity.calls).toEqual([]);
    expect(adb.textCalls).toEqual([]);
    expect(await list(cli, "--exported-only", "--identity", JSON.stringify(editor))).toMatchObject({
      ok: true, value: [{ id: "app.clear_data" }, { id: "app.run_once" }],
    });
    expect(unity.calls).toEqual(["status"]);
    adb.online = false;
    expect(await list(cli, "--exported-only", "--identity", JSON.stringify(android))).toMatchObject({
      ok: false, code: "execution_selection_unavailable", requiresIdentify: true,
    });
    const unknown = { ...android, transport: "missing" };
    expect(await list(cli, "--exported-only", "--identity", JSON.stringify(unknown))).toMatchObject({ ok: false, code: "transport_unknown" });
    await expect(cli.invoke(["environment-registry", "--project-path", "/example"])).rejects.toThrow("Unknown command");
  });
});

test("Editor reads static UTF-8 under Library, preserves bytes and refuses paths outside it", async () => {
  await withCli(new InstalledApk({}), async ({ cli, root, unity }) => {
    for (const path of ["", "/file", "C:/file", ".", "a/../file", "a/./b", "a//b", "a\\b", "a/\nfile", "a/\u007Ffile"]) {
      expect(await read(cli, editor, path)).toMatchObject({ id: "read", ok: false, code: "invalid_asset_path" });
    }
    expect(unity.calls).toEqual([]);
    mkdirSync(join(root, "Library", "GuruRbt"), { recursive: true });
    writeFileSync(join(root, "Library", assetPath), content);
    const editorArgs = ["read-asset", "--identity", JSON.stringify(editor), "--path", assetPath, "--id", "read-editor"];
    expect(await cli.invoke(editorArgs)).toEqual({
      id: "read-editor", ok: true, value: { path: assetPath, content },
    });
    const absent = await read(cli, editor, "missing");
    expect(absent).toMatchObject({ ok: false, code: "asset_not_found" });
    expect(absent).not.toHaveProperty("requiresIdentify");
    writeFileSync(join(root, "outside"), "outside Library");
    symlinkSync(join(root, "outside"), join(root, "Library", "redirect"));
    expect(await read(cli, editor, "redirect")).toMatchObject({ ok: false, code: "asset_unreadable" });
    writeFileSync(join(root, "Library", "invalid-utf8"), Buffer.from([0xff, 0x00, 0x80]));
    expect(await read(cli, editor, "invalid-utf8")).toMatchObject({ ok: false, code: "asset_unreadable" });
    expect(unity.calls).toEqual(Array(4).fill("status"));
  });
});

for (const method of [0, 8] as const) {
  for (const split of [false, true]) {
    test("Android reads a " + (method ? "DEFLATE" : "STORED") + " asset from " + (split ? "a split APK" : "an ordinary APK") + " without transferring either full APK", async () => {
      const target = zip([["assets/" + assetPath, Buffer.from(content), method]]);
      const adb = new InstalledApk(split ? { [splitPath]: target, [basePath]: zip([]) } : { [basePath]: target });
      await withCli(adb, async ({ cli, unity }) => {
        expect(await read(cli, android, assetPath)).toEqual({ id: "read", ok: true, value: { path: assetPath, content } });
        expect(unity.calls).toEqual([]);
      });
      expect(adb.ranges[0]?.apk).toBe(basePath);
      const targetPath = split ? splitPath : basePath;
      const targetReads = adb.ranges.filter(({ apk }) => apk === targetPath);
      expect(targetReads).toHaveLength(4);
      expect(targetReads[0]?.length).toBe(65_557);
      const dataRead = targetReads.at(-1)!;
      expect(dataRead.length).toBe(method ? deflateRawSync(Buffer.from(content)).length : Buffer.byteLength(content));
      expect(targetReads.reduce((sum, { length }) => sum + length, 0)).toBeLessThan(target.length);
    });
  }
}

test("the EOCD probe on a small split still excludes the start of the APK", async () => {
  const split = zip([["assets/" + assetPath, Buffer.from(content), 8]], false);
  const adb = new InstalledApk({ [splitPath]: split, [basePath]: zip([]) });
  await withCli(adb, async ({ cli }) => {
    expect(await read(cli, android, assetPath)).toMatchObject({ ok: true, value: { content } });
  });
  expect(adb.ranges.find(range => range.apk === splitPath)).toMatchObject({ offset: 30, length: split.length - 30 });
});

test("a base APK entry takes precedence over the same asset in a split", async () => {
  const adb = new InstalledApk({
    [splitPath]: zip([["assets/" + assetPath, Buffer.from("wrong split"), 0]]),
    [basePath]: zip([["assets/" + assetPath, Buffer.from(content), 0]]),
  });
  await withCli(adb, async ({ cli }) => {
    expect(await read(cli, android, assetPath)).toMatchObject({ ok: true, value: { content } });
  });
  expect(new Set(adb.ranges.map(({ apk }) => apk))).toEqual(new Set([basePath]));
});

test("Android distinguishes missing data, malformed ZIP, package manager failure and disconnection", async () => {
  const invalidEnd = zip([]);
  invalidEnd.fill(0, invalidEnd.length - 24);
  const corrupted = zip([["assets/" + assetPath, Buffer.from("actual text"), 0]]);
  const start = corrupted.indexOf("actual text");
  expect(start).toBeGreaterThan(0);
  corrupted[start] = 0xff;

  const cases: [InstalledApk, string][] = [
    [new InstalledApk({}), "app_not_installed"],
    [new InstalledApk({ [basePath]: zip([]) }), "asset_not_found"],
    [new InstalledApk({ [basePath]: invalidEnd }), "asset_unreadable"],
    [new InstalledApk({ [basePath]: corrupted }), "asset_unreadable"],
    [Object.assign(new InstalledApk({}), { packageError: "SecurityException" }), "asset_unreadable"],
    [Object.assign(new InstalledApk({}), { packageError: "adb: device offline" }), "execution_selection_unavailable"],
    [Object.assign(new InstalledApk({ [basePath]: zip([]) }), { disconnectOnRead: true }), "execution_selection_unavailable"],
  ];
  for (const [adb, code] of cases) {
    await withCli(adb, async ({ cli }) => {
      const result = await read(cli, android, assetPath);
      expect(result).toMatchObject({ id: "read", ok: false, code });
      if (code === "execution_selection_unavailable") expect(result).toHaveProperty("requiresIdentify", true);
      else expect(result).not.toHaveProperty("requiresIdentify");
    });
  }
});

test("ADB binary stdout keeps invalid UTF-8 bytes intact", async () => {
  const adb = new AdbTransport(process.execPath);
  const bytes = Buffer.from([0xff, 0x00, 0x0d, 0x0a, 0x80]);
  const result = await adb.readBytes(["-e", "process.stdout.write(Buffer.from([255, 0, 13, 10, 128]))"]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toEqual(bytes);
});

test("ADB spawn failure keeps an empty Buffer in the binary result", async () => {
  const adb = new AdbTransport("/nonexistent/app-pilot-adb-fixture");
  const result = await adb.readBytes(["devices"]);
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toEqual(Buffer.alloc(0));
});

test("short APK reads expose a shell diagnostic prefix without raw asset or credential text", async () => {
  const adb = new InstalledApk({ [basePath]: zip([]) });
  const syntheticCredential = "test-value-that-must-not-appear-in-the-receipt";
  await withCli(adb, async ({ cli }) => {
    adb.readFault = Buffer.from("tail: cannot open file with token=" + syntheticCredential);
    const failure = await read(cli, android, assetPath);
    expect(failure).toMatchObject({ ok: false, code: "asset_unreadable",
      message: expect.stringContaining("tail: cannot open") });
    expect(JSON.stringify(failure)).not.toContain(syntheticCredential);
    adb.readFault = Buffer.from("Authorization: Bearer " + syntheticCredential);
    const plain = await read(cli, android, assetPath);
    expect(plain).toMatchObject({ ok: false, code: "asset_unreadable" });
    expect(JSON.stringify(plain)).not.toContain(syntheticCredential);
    adb.readFault = Buffer.from([0, 0x50, 0x4b, 0xff, 0x80]);
    const binary = await read(cli, android, assetPath);
    expect(binary).toMatchObject({ ok: false, code: "asset_unreadable" });
    expect(binary).toHaveProperty("message", "Could not read the requested APK byte range. Expected 65557 bytes, received 5.");
  });
});

function zip(entries: readonly [string, Buffer, 0 | 8][], padded = true): Buffer {
  const padding: [string, Buffer, 0] = ["assets/large-unrelated-file", Buffer.alloc(160_000, 1), 0];
  const files = padded ? [padding, ...entries] : entries;
  const localFiles: Buffer[] = [];
  const centralDirectory: Buffer[] = [];
  let offset = 0;
  for (const [filename, content, method] of files) {
    const name = Buffer.from(filename);
    const data = method ? deflateRawSync(content) : content;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(content), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(content), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    localFiles.push(local, name, data);
    centralDirectory.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const central = Buffer.concat(centralDirectory);
  const comment = Buffer.from("zip comment");
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...localFiles, central, end, comment]);
}
