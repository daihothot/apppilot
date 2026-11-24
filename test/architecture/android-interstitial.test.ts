import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionRecordStore } from "../../src/core/action/action-record-store.ts";
import { AdbExecutionAdapter } from "../../src/core/port/adapters/adb/adb-adapter.ts";
import { AdbTransport } from "../../src/core/port/adapters/adb/adb-transport.ts";
import { AdbAndroidExecutor } from "../../src/core/port/adapters/adb/executors/adb-android-executor.ts";
import { AppPilotAdapterRegistry } from "../../src/core/port/adapters/app-pilot-adapter-registry.ts";
import { AppPilotPort } from "../../src/core/port/app-pilot-port.ts";
import type { HostCommandResult } from "../../src/host/host-command-executor.ts";

const fixture = (name: string) => Bun.file(new URL("../fixtures/android-interstitial/" + name + ".xml", import.meta.url)).text();
const [host, interstitial, rewarded] = await Promise.all(["host", "mock-interstitial", "mock-rewarded"].map(fixture));
const appId = "tile.connect.onet.onnect.pairs.matching.game.free.puzzle";
const identity = { transport: "adb", platform: { type: "android", version: "17" } };

class AndroidPlayback extends AdbTransport {
  readonly taps: string[][] = [];
  readonly observed = Promise.withResolvers<void>();
  polls = 0;

  constructor(private readonly frames: readonly string[]) { super(); }

  override async execute(args: string[]): Promise<HostCommandResult> {
    const output = (stdout = "", stderr = "", exitCode = 0) => ({ executable: "adb", args, stdout, stderr, exitCode });
    if (args[0] === "devices") return output("List of devices attached\nserial device\n");
    if (args.includes("getprop")) return output("17\n");
    if (args.includes("uiautomator")) {
      const frame = this.frames[Math.min(this.polls++, this.frames.length - 1)]!;
      this.observed.resolve();
      if (frame === "transient") return output("", "ERROR: could not get idle state.", 1);
      if (frame === "offline") return output("", "adb: device offline", 1);
      return output(frame);
    }
    if (args.includes("tap")) { this.taps.push(args.slice(-2)); return output(); }
    throw new Error("Unexpected command after physical input: " + args.join(" "));
  }
}

async function withPlayback(frames: readonly string[], check: (port: AppPilotPort, android: AndroidPlayback) => Promise<void>) {
  const records = mkdtempSync(join(tmpdir(), "apppilot-interstitial-"));
  try {
    const android = new AndroidPlayback(frames);
    const port = new AppPilotPort(new AppPilotAdapterRegistry([new AdbExecutionAdapter(new AdbAndroidExecutor(android))]),
      undefined, new ActionRecordStore(records));
    await check(port, android);
  } finally { rmSync(records, { recursive: true, force: true }); }
}

const watch = (port: AppPilotPort, steps: string[]) =>
  port.executeAction({ id: "watch", identity, action: "ad.interstitial.watch", appId, params: { steps } });

test("real host and rewarded frames cannot match the interstitial even with the same Close label", async () =>
  withPlayback([host!, rewarded!, "transient", interstitial!], async (port, android) => {
    expect(await watch(port, ["close"])).toEqual({ ok: true, value: { action: "ad.interstitial.watch" } });
    expect(android.taps).toEqual([["962", "94"]]);
    expect(android.polls).toBe(4);
    const record = port.record("watch");
    expect(record).toMatchObject({ ok: true, value: { status: "completed", children: [{ action: "ad.interstitial.watch#close",
      events: expect.arrayContaining([{ timestamp: expect.any(String), kind: "match", message: expect.any(String),
        data: expect.objectContaining({ polls: 4, transientErrors: 1, text: "Close", x: 962, y: 94 }) }]),
    }] } });
    expect(JSON.stringify(record)).not.toContain("<hierarchy");
  }));

test("real interstitial buttons are clicked once each, in declared order, with no post-click observation", async () =>
  withPlayback([interstitial!], async (port, android) => {
    expect(await watch(port, ["click", "close"])).toMatchObject({ ok: true });
    expect(android.taps).toEqual([["540", "1352"], ["962", "94"]]);
    expect(android.polls).toBe(2);
    const result = port.record("watch");
    expect(result).toMatchObject({ ok: true, value: { children: [
      { id: "watch/0", action: "ad.interstitial.watch#click", status: "completed" },
      { id: "watch/1", action: "ad.interstitial.watch#close", status: "completed" },
    ] } });
  }));

test("ambiguous Close in a derived real frame is reported without sending physical input", async () => {
  const close = interstitial!.split("\n").find(line => line.includes('text="Close"'))!;
  await withPlayback([interstitial!.replace(close, close + "\n" + close)], async (port, android) => {
    expect(await watch(port, ["close"])).toMatchObject({ ok: false, code: "action_target_ambiguous" });
    expect(android.taps).toEqual([]);
    const result = port.record("watch");
    if (!result.ok) throw new Error(result.message);
    expect(result.value.status).toBe("failed");
    expect(result.value.children[0]?.events.find(event => event.data?.candidates)?.data?.candidates).toHaveLength(2);
  });
});

test("SIGINT wakes the interstitial poll while the real host has no matching element", async () =>
  withPlayback([host!], async (port, android) => {
    const running = watch(port, ["close"]);
    await android.observed.promise;
    process.emit("SIGINT");
    expect(await running).toMatchObject({ ok: false, code: "action_cancelled" });
    expect(android.taps).toEqual([]);
    expect(port.record("watch")).toMatchObject({ ok: true, value: { status: "cancelled" } });
  }));

test("an offline device immediately stops polling and asks the caller to identify again", async () =>
  withPlayback(["offline"], async (port, android) => {
    expect(await watch(port, ["close"])).toMatchObject({ ok: false, code: "execution_selection_unavailable", requiresIdentify: true });
    expect(android.polls).toBe(1);
    expect(android.taps).toEqual([]);
    expect(port.record("watch")).toMatchObject({ ok: true, value: { status: "failed" } });
  }));
