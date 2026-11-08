import type { AppPilotResult } from "../port/app-pilot-operation-port.ts";

/** Shared immutable device semantics; platform executors own the effects. */
export const DEVICE_ENVIRONMENT_ACTIONS = [
  {
    id: "app.clear_data",
    description: "Clears all data owned by this app, making the next launch equivalent to the first launch after installation. Use only without timing: clearing data terminates a running app.",
    category: "general",
    params: { kind: "object", properties: {} },
    evidenceSource: "core.environment.app_data",
  },
  {
    id: "network.device",
    description: "connected=false disables both device Wi-Fi and mobile data; connected=true enables both. USB ADB and the RBT link remain available. Android only; use network.sdk_simulation in the Editor. Cleanup does not restore connectivity; declare connected=true when internet is needed.",
    category: "general",
    params: { kind: "object", properties: { connected: { kind: "boolean", required: true } } },
    evidenceSource: "core.environment.device_network",
  },
] as const;

export interface DeviceActionDeclaration {
  action: string;
  params: Readonly<Record<string, unknown>>;
}
export interface DeviceActionRecord {
  action: string;
  status: "completed" | "failed";
  code?: string;
  message?: string;
  startedAt: string;
  completedAt: string;
}

/** Decode only the prelink device lane of the external startup declaration. */
export function readPrelinkDeviceActions(entries: Readonly<Record<string, string>>): AppPilotResult<DeviceActionDeclaration[]> {
  if (entries.guru_rbt_startup === undefined) return { ok: true, value: [] };
  try {
    const input: unknown = JSON.parse(entries.guru_rbt_startup);
    const record = (value: unknown): value is Record<string, unknown> =>
      typeof value === "object" && value !== null && !Array.isArray(value);
    if (!record(input)) throw new Error("Startup declaration must be an object.");
    if (input.actions === undefined) return { ok: true, value: [] };
    if (!Array.isArray(input.actions)) throw new Error("Startup actions must be an array.");
    const actions: DeviceActionDeclaration[] = [];
    for (const item of input.actions) {
      if (!record(item)) throw new Error("Startup action must be an object.");
      if (item.executor !== "apppilot") continue;
      if (typeof item.action !== "string" || !item.action.trim() || (item.params !== undefined && !record(item.params)))
        throw new Error("Device startup action requires an action ID and object params.");
      actions.push({ action: item.action, params: item.params ?? {} });
    }
    return { ok: true, value: actions };
  } catch (error) {
    return { ok: false, code: "rbt_startup_invalid", message: error instanceof Error ? error.message : String(error) };
  }
}

/** Both platform writers await this operation before publishing the startup file. */
export async function runPrelinkDeviceActions(
  actions: readonly DeviceActionDeclaration[],
  supported: readonly string[],
  execute: (action: DeviceActionDeclaration) => Promise<AppPilotResult<{ action: string }>>,
): Promise<AppPilotResult<{ actions: DeviceActionRecord[] }>> {
  const unknown = actions.filter(item => !supported.includes(item.action)).map(item => item.action);
  if (unknown.length) return { ok: false, code: "environment_action_unsupported", message: `Unsupported environment actions: ${unknown.join(", ")}` };
  const records: DeviceActionRecord[] = [];
  for (const item of actions) {
    const startedAt = new Date().toISOString();
    let result: AppPilotResult<{ action: string }>;
    try { result = await execute(item); }
    catch (error) { result = { ok: false, code: "environment_action_failed", message: error instanceof Error ? error.message : String(error) }; }
    records.push({ action: item.action, startedAt, completedAt: new Date().toISOString(),
      ...(result.ok ? { status: "completed" as const } : { status: "failed" as const, code: result.code, message: result.message }) });
  }
  return { ok: true, value: { actions: records } };
}
