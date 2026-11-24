import { AppPilotAction, type ActionContext, type ActionInvocationInput } from "../action/action.ts";
import type { ActionRegistry } from "../action/action-registry.ts";
import type { AppPilotExecutor } from "../action/app-pilot-executor.ts";
import type { AppPilotResult, RbtConfigResult } from "../port/app-pilot-operation-port.ts";
import { invalidArgument } from "../port/app-pilot-errors.ts";

/** Decodes RBT's external preparation declaration and runs it as part of startup config publication. */
export class WriteRbtConfigAction extends AppPilotAction<RbtConfigResult> {
  private readonly config: AppPilotResult<{
    entries: Readonly<Record<string, string>>;
    actions: { action: string; params: Readonly<Record<string, unknown>> }[];
  }>;

  constructor(input: ActionInvocationInput, private readonly registry: ActionRegistry) {
    super(input);
    this.config = this.decode();
  }

  override validate() { return this.config.ok ? undefined : this.config; }
  supports(executor: AppPilotExecutor) { return !!(executor.isRunning && executor.writeRbtConfig); }

  protected async execute(executor: AppPilotExecutor, ctx: ActionContext): Promise<AppPilotResult<RbtConfigResult>> {
    if (!this.config.ok) return this.config;
    const { entries, actions } = this.config.value;
    const children: AppPilotAction<unknown>[] = [];
    for (const [index, declaration] of actions.entries()) {
      const registration = this.registry.find(declaration.action);
      if (!registration || !registration.spec.exportToExternalRegistry || registration.spec.targetState === "running") {
        return { ok: false, code: "environment_action_unsupported", message: "Unsupported startup action: " + declaration.action };
      }
      const child = registration.create({ ...this.childInput(declaration.action, declaration.params), id: this.input.id + "/" + index });
      const invalid = child.validate();
      if (invalid) return invalid.code === "action_invalid_params" ? { ...invalid, code: "environment_action_invalid_params" } : invalid;
      if (!child.supports(executor)) {
        return { ok: false, code: "environment_action_unsupported", message: "Unsupported startup action: " + declaration.action };
      }
      children.push(child);
    }
    const running = await executor.isRunning!(this.input, ctx.signal);
    if (!running.ok) return running;
    if (running.value) return { ok: false, code: "rbt_config_target_running", message: "Stop the app before writing RBT startup configuration." };

    const receipts: RbtConfigResult["actions"] = [];
    for (const child of children) {
      ctx.signal.throwIfAborted();
      const { result, record } = await this.runChild(child, executor, ctx);
      if (!result.ok && child.input.action === "app.run_once") return result;
      receipts.push({
        action: record.action, startedAt: record.startedAt, completedAt: record.completedAt,
        ...(result.ok ? { status: "completed" } : { status: "failed", code: result.code, message: result.message }),
      });
    }
    ctx.signal.throwIfAborted();
    const published = await executor.writeRbtConfig!({ ...this.input, entries }, ctx.signal);
    return published.ok ? { ok: true, value: { actions: receipts } } : published;
  }

  private decode(): typeof this.config {
    const object = (value: unknown): value is Record<string, unknown> =>
      typeof value === "object" && value !== null && !Array.isArray(value);
    const { entries } = this.params;
    if (!object(entries) || !Object.keys(entries).length ||
        !Object.entries(entries).every(([key, value]) => key.trim() && typeof value === "string")) {
      return invalidArgument("entries", "must be a non-empty object of string entries");
    }
    const values = entries as Readonly<Record<string, string>>;
    const actions: { action: string; params: Readonly<Record<string, unknown>> }[] = [];
    try {
      if (values.guru_rbt_startup !== undefined) {
        const input: unknown = JSON.parse(values.guru_rbt_startup);
        if (!object(input)) throw new Error("Startup declaration must be an object.");
        if (input.actions !== undefined) {
          if (!Array.isArray(input.actions)) throw new Error("Startup actions must be an array.");
          for (const item of input.actions) {
            if (!object(item)) throw new Error("Startup action must be an object.");
            if (item.executor !== "apppilot") continue;
            if (typeof item.action !== "string" || !item.action.trim() || (item.params !== undefined && !object(item.params))) {
              throw new Error("Device startup action requires an action ID and object params.");
            }
            actions.push({ action: item.action, params: item.params ?? {} });
          }
        }
      }
      return { ok: true, value: { entries: values, actions } };
    } catch (error) {
      return { ok: false, code: "rbt_startup_invalid", message: error instanceof Error ? error.message : String(error) };
    }
  }
}
