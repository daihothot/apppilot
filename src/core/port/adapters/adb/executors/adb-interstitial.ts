import { setTimeout as delay } from "node:timers/promises";
import type { ActionContext } from "../../../../action/action.ts";
import type { AdInterstitialStep } from "../../../../action/app-pilot-executor.ts";
import type { AppPilotResult } from "../../../app-pilot-operation-port.ts";
import type { AdbTransport } from "../adb-transport.ts";

export async function interactWithInterstitial(
  adb: AdbTransport, target: string, appId: string, step: AdInterstitialStep, ctx: ActionContext,
): Promise<AppPilotResult<void>> {
  const labels: Record<AdInterstitialStep, string> = { click: "Simulate Click", close: "Close" };
  const text = labels[step];
  const start = performance.now();
  let polls = 0;
  let transientErrors = 0;
  const stats = () => ({ polls, transientErrors, waitMs: Math.round(performance.now() - start) });
  const connectionLost = /device\s+(?:'[^']+'\s+)?(?:not found|offline|unauthorized)|no devices\/emulators found|(?:error:\s*)transport (?:error|is closing)|^error: closed/m;
  ctx.emit("phase", "Waiting for the interstitial control", { step, text });
  try {
    while (true) {
      ctx.signal.throwIfAborted();
      const dump = await adb.execute(["-s", target, "exec-out", "uiautomator", "dump", "/dev/stdout"], { signal: ctx.signal });
      ctx.signal.throwIfAborted();
      polls++;
      const diagnostic = dump.stderr + "\n" + dump.stdout;
      const xml = /<hierarchy\b[^>]*>[\s\S]*?<\/hierarchy>/.exec(dump.stdout)?.[0];
      if (connectionLost.test(diagnostic)) {
        ctx.emit("error", "Android disconnected while observing the interstitial", stats());
        return { ok: false, code: "execution_selection_unavailable", message: "The Android target disconnected. Call identify again.", requiresIdentify: true };
      }
      if (dump.exitCode !== 0 || !xml) {
        transientErrors++;
      } else {
        // UIAutomator emits quoted attributes and escapes XML delimiters in their values.
        const nodes = [...xml.matchAll(/<node\b([^>]*)>/g)].map(match =>
          Object.fromEntries([...match[1]!.matchAll(/([\w-]+)="([^"]*)"/g)].map(attribute => [attribute[1]!, attribute[2]!])));
        const interstitial = nodes.some(node => node.package === appId && node.class === "android.widget.TextView" && node.text === "Mock Interstitial");
        const matches = interstitial ? nodes.flatMap(node => {
          if (node.package !== appId || node.text !== text || node.class !== "android.widget.Button" ||
              node.enabled !== "true" || node.clickable !== "true") return [];
          const bounds = /^(\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\])$/.exec(node.bounds ?? "");
          if (!bounds) return [];
          const left = Number(bounds[2]), top = Number(bounds[3]), right = Number(bounds[4]), bottom = Number(bounds[5]);
          if (right <= left || bottom <= top) return [];
          return [{ text, identifier: node["resource-id"], bounds: bounds[1], x: Math.floor((left + right) / 2), y: Math.floor((top + bottom) / 2) }];
        }) : [];
        if (matches.length > 1) {
          ctx.emit("error", "More than one eligible interstitial control", { ...stats(), candidates: matches });
          return { ok: false, code: "action_target_ambiguous", message: "Found more than one clickable " + text + " control." };
        }
        const match = matches[0];
        if (match) {
          ctx.emit("match", "Found the interstitial control", { ...stats(), ...match });
          const tap = await adb.execute(["-s", target, "shell", "input", "tap", String(match.x), String(match.y)], { signal: ctx.signal });
          if (tap.exitCode !== 0) {
            if (connectionLost.test(tap.stderr + "\n" + tap.stdout)) {
              return { ok: false, code: "execution_selection_unavailable", message: "The Android target disconnected. Call identify again.", requiresIdentify: true };
            }
            return { ok: false, code: "android_tap_failed", message: tap.stderr.trim() || "Android input tap failed." };
          }
          ctx.emit("input", "Sent interstitial input", { step, x: match.x, y: match.y });
          return { ok: true, value: undefined };
        }
      }
      await delay(250, undefined, { signal: ctx.signal });
    }
  } catch (error) {
    if (ctx.signal.aborted) ctx.emit("observe", "Interstitial observation was cancelled", stats());
    throw error;
  }
}
