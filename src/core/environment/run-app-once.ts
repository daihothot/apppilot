import { setTimeout as delay } from "node:timers/promises";
import { AppPilotAction, type ActionInvocationInput, type ActionContext } from "../action/action.ts";
import type { ActionRegistration } from "../action/action-registry.ts";
import type { AppPilotExecutor } from "../action/app-pilot-executor.ts";
import type { AppPilotFailure, AppPilotResult } from "../port/app-pilot-operation-port.ts";

export class RunOnceAction extends AppPilotAction<{ action: string }> {
  constructor(input: ActionInvocationInput, private readonly launch: ActionRegistration, private readonly shutdown: ActionRegistration) {
    super(input);
  }

  override validate() {
    const { durationMs } = this.params;
    if (Object.keys(this.params).length !== 1 || typeof durationMs !== "number" ||
        !Number.isInteger(durationMs) || durationMs < 0 || durationMs > 2_147_483_647) {
      return { ok: false as const, code: "action_invalid_params", message: "app.run_once requires integer durationMs between 0 and 2147483647." };
    }
  }

  supports(executor: AppPilotExecutor) {
    return !!(executor.isRunning && executor.launch && executor.shutdown);
  }

  protected async execute(executor: AppPilotExecutor, ctx: ActionContext): Promise<AppPilotResult<{ action: string }>> {
    const running = await executor.isRunning!(this.input, ctx.signal);
    if (!running.ok) return running;
    if (running.value) return { ok: false, code: "rbt_config_target_running", message: "app.run_once requires a stopped target." };
    ctx.signal.throwIfAborted();

    let result: AppPilotResult<unknown>;
    const shutdownFailed = "environment_action_shutdown_failed";
    let cleanupFailure: AppPilotFailure | undefined;
    try {
      ({ result } = await this.runChild(this.launch.create(this.childInput(this.launch.spec.id)), executor, ctx));
      if (result.ok) await delay(this.params.durationMs as number, undefined, { signal: ctx.signal });
    } catch (error) {
      result = { ok: false, code: "environment_action_failed", message: error instanceof Error ? error.message : String(error) };
    } finally {
      // Cleanup must still reach the same target when the root cancellation signal is already aborted.
      const { result: stopped } = await this.runChild(this.shutdown.create(this.childInput(this.shutdown.spec.id)), executor, ctx, true);
      if (!stopped.ok) {
        cleanupFailure = ctx.signal.aborted
          ? { ...stopped, code: shutdownFailed, message: stopped.code + ": " + stopped.message }
          : stopped;
      } else {
        try {
          const remaining = await executor.isRunning!(this.input);
          if (!remaining.ok) {
            cleanupFailure = { ...remaining, code: shutdownFailed, message: remaining.code + ": " + remaining.message };
          } else if (remaining.value) {
            cleanupFailure = { ok: false, code: shutdownFailed, message: "The app is still running after shutdown." };
          }
        } catch (error) {
          cleanupFailure = {
            ok: false, code: shutdownFailed, message: error instanceof Error ? error.message : String(error),
          };
        }
      }
    }
    if (cleanupFailure) return cleanupFailure;
    return result.ok ? { ok: true, value: { action: this.input.action } } : result;
  }
}
