import type { AppPilotFailure, AppPilotIdentity, AppPilotResult } from "../port/app-pilot-operation-port.ts";
import { operationUnsupported } from "../port/app-pilot-errors.ts";
import type { AppPilotExecutor } from "./app-pilot-executor.ts";
import type { ActionRecordStore } from "./action-record-store.ts";

export interface ActionSpec {
  readonly id: string;
  readonly category: string;
  readonly description: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly targetState: "stopped" | "running" | "any";
  readonly exportToExternalRegistry: boolean;
}

export interface ActionInvocationInput {
  readonly id: string;
  readonly action: string;
  readonly identity: AppPilotIdentity;
  readonly appId?: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface ActionEvent {
  readonly timestamp: string;
  readonly kind: string;
  readonly message: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface ActionRecord {
  readonly id: string;
  readonly action: string;
  readonly identity?: AppPilotIdentity;
  readonly appId?: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly status: "completed" | "failed" | "cancelled" | "unsupported";
  readonly startedAt: string;
  readonly completedAt: string;
  readonly durationMs: number;
  readonly error?: Omit<AppPilotFailure, "ok">;
  readonly events: readonly ActionEvent[];
  readonly children: readonly ActionRecord[];
}

export interface ActionContext {
  readonly signal: AbortSignal;
  readonly cleanup: boolean;
  emit(kind: string, message: string, data?: ActionEvent["data"]): void;
}

type ResolveExecutor = (signal: AbortSignal) => Promise<AppPilotResult<AppPilotExecutor>>;
export const actionCancelled = (): AppPilotFailure => ({
  ok: false, code: "action_cancelled", message: "Action was cancelled.",
});

export abstract class AppPilotAction<TResult> {
  readonly input: ActionInvocationInput;
  protected readonly params: Readonly<Record<string, unknown>>;
  private readonly events: ActionEvent[] = [];
  private readonly children: ActionRecord[] = [];

  constructor(input: ActionInvocationInput) {
    this.input = structuredClone(input);
    this.params = this.input.params ?? {};
  }

  validate(): AppPilotFailure | undefined { return undefined; }
  abstract supports(executor: AppPilotExecutor): boolean;
  protected abstract execute(executor: AppPilotExecutor, ctx: ActionContext): Promise<AppPilotResult<TResult>>;

  async run(resolve: ResolveExecutor, store: ActionRecordStore): Promise<AppPilotResult<TResult>> {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.on("SIGINT", cancel);
    process.on("SIGTERM", cancel);
    try {
      return (await this.perform(resolve, controller.signal, false, record => store.write(record))).result;
    } finally {
      process.off("SIGINT", cancel);
      process.off("SIGTERM", cancel);
    }
  }

  protected childInput(action: string, params?: ActionInvocationInput["params"]): ActionInvocationInput {
    return { ...this.input, id: this.input.id + "/" + this.children.length, action, params };
  }

  protected runChild<T>(child: AppPilotAction<T>, executor: AppPilotExecutor, ctx: ActionContext, cleanup = false) {
    return child.perform(async () => ({ ok: true, value: executor }), ctx.signal, cleanup,
      record => this.children.push(record));
  }

  private async perform(resolve: ResolveExecutor, signal: AbortSignal, cleanup: boolean, settle: (record: ActionRecord) => void) {
    const startedAt = new Date().toISOString();
    const started = performance.now();
    const ctx: ActionContext = {
      signal, cleanup,
      emit: (kind, message, data) => this.events.push({
        timestamp: new Date().toISOString(), kind, message, ...(data ? { data: structuredClone(data) } : {}),
      }),
    };
    let result: AppPilotResult<TResult> = actionCancelled();
    let record: ActionRecord;
    try {
      const invalid = this.validate();
      if (invalid) result = invalid;
      else if (cleanup || !signal.aborted) {
        const selected = await resolve(signal);
        if (!selected.ok) result = selected;
        else if (!this.supports(selected.value)) result = operationUnsupported(this.input.action, this.input.identity);
        else if (cleanup || !signal.aborted) {
          ctx.emit("phase", "Executing " + this.input.action);
          result = await this.execute(selected.value, ctx);
        }
      }
    } catch (error) {
      result = { ok: false, code: "action_failed", message: error instanceof Error ? error.message : String(error) };
    } finally {
      if (!cleanup && signal.aborted && (result.ok || result.code !== "environment_action_shutdown_failed")) {
        result = actionCancelled();
      }
      const status = result.ok ? "completed"
        : result.code === "action_cancelled" ? "cancelled"
        : result.code === "operation_unsupported" ? "unsupported"
        : "failed";
      let error: ActionRecord["error"];
      if (!result.ok) {
        const { ok: _, ...details } = result;
        error = details;
        ctx.emit("error", details.message, { code: details.code });
      }
      record = {
        id: this.input.id, action: this.input.action, identity: this.input.identity, appId: this.input.appId,
        params: this.params, status, startedAt, completedAt: new Date().toISOString(),
        durationMs: Math.round(performance.now() - started), ...(error ? { error } : {}),
        events: this.events, children: this.children,
      };
      settle(record);
    }
    return { result, record };
  }
}
