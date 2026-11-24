import { AppPilotAction, type ActionContext, type ActionInvocationInput } from "./action.ts";
import type { AdInterstitialStep, AppPilotExecutor } from "./app-pilot-executor.ts";
import { ActionRegistry, type ActionRegistration } from "./action-registry.ts";
import { WriteRbtConfigAction } from "../environment/device-environment-actions.ts";
import { RunOnceAction } from "../environment/run-app-once.ts";
import type { AppPilotResult } from "../port/app-pilot-operation-port.ts";
import { invalidArgument, operationUnsupported } from "../port/app-pilot-errors.ts";

const success = <T>(value: T): AppPilotResult<T> => ({ ok: true, value });
const badParams = (message: string) => ({ ok: false as const, code: "action_invalid_params", message });

class SimpleAction<TInput, TOperation, TResult> extends AppPilotAction<TResult> {
  private readonly decoded: AppPilotResult<TInput>;

  constructor(input: ActionInvocationInput, decode: (input: ActionInvocationInput) => AppPilotResult<TInput>,
    private readonly select: (executor: AppPilotExecutor) => TOperation | undefined,
    private readonly invoke: (operation: TOperation, input: TInput, ctx: ActionContext) => Promise<AppPilotResult<TResult>>) {
    super(input);
    this.decoded = decode(this.input);
  }

  override validate() { return this.decoded.ok ? undefined : this.decoded; }
  supports(executor: AppPilotExecutor) { return this.select(executor) !== undefined; }

  protected execute(executor: AppPilotExecutor, ctx: ActionContext) {
    if (!this.decoded.ok) return Promise.resolve(this.decoded);
    const operation = this.select(executor);
    return operation === undefined
      ? Promise.resolve(operationUnsupported(this.input.action, this.input.identity))
      : this.invoke(operation, this.decoded.value, ctx);
  }
}

const objectParams = (properties: Readonly<Record<string, unknown>> = {}) => ({ kind: "object", properties });
const spec = (id: string, category: string, description: string, params = objectParams(),
  targetState: ActionRegistration["spec"]["targetState"] = "any", exportToExternalRegistry = false): ActionRegistration["spec"] =>
  ({ id, category, description, params, targetState, exportToExternalRegistry });

function single<TInput, TOperation, TResult>(
  spec: ActionRegistration["spec"],
  select: (executor: AppPilotExecutor) => TOperation | undefined,
  decode: (input: ActionInvocationInput) => AppPilotResult<TInput>,
  invoke: (operation: TOperation, input: TInput, ctx: ActionContext) => Promise<AppPilotResult<TResult>>,
): ActionRegistration {
  return { spec, create: input => new SimpleAction(input, decode, select, invoke) };
}

const target = ({ identity, appId }: ActionInvocationInput) => success({ identity, appId });
const launch = (input: ActionInvocationInput) => {
  const parameters = input.params?.parameters;
  if (parameters !== undefined && !isStringMap(parameters)) return invalidArgument("parameters", "must be an object of strings");
  return success({ identity: input.identity, appId: input.appId, parameters });
};
const isStringMap = (value: unknown): value is Readonly<Record<string, string>> =>
  typeof value === "object" && value !== null && !Array.isArray(value) &&
  Object.entries(value).every(([key, item]) => key.trim() && typeof item === "string");
const stringOption = (value: unknown) => typeof value === "string" ? value : undefined;
const numberOption = (value: unknown) => typeof value === "number" ? value : undefined;
const done = async (result: Promise<AppPilotResult<void>>, action: string) => {
  const completed = await result;
  return completed.ok ? success({ action }) : completed;
};

class AdInterstitialWatchAction extends AppPilotAction<{ action: string }> {
  override validate() {
    const { steps } = this.params;
    if (!Array.isArray(steps) || !steps.length || steps.some(step => step !== "click" && step !== "close") ||
        Object.keys(this.params).length !== 1) return badParams("steps must be a non-empty array of click or close.");
  }

  supports(executor: AppPilotExecutor) { return executor.interactWithInterstitial !== undefined; }

  protected async execute(executor: AppPilotExecutor, ctx: ActionContext) {
    for (const step of this.params.steps as AdInterstitialStep[]) {
      const child = new SimpleAction(this.childInput(this.input.action + "#" + step, { step }),
        ({ appId }) => success({ appId, step }),
        platform => platform.interactWithInterstitial,
        (interact, input, childCtx) => interact(input.appId, input.step, childCtx));
      const { result } = await this.runChild(child, executor, ctx);
      if (!result.ok) return result;
    }
    return success({ action: this.input.action });
  }
}

export function createActionRegistry(): ActionRegistry {
  const registry = new ActionRegistry();
  const launchParams = objectParams({ parameters: { kind: "map", values: { kind: "string" } } });
  const launchAction = single(spec("app.launch", "lifecycle", "Launch the selected app.", launchParams),
    ex => ex.launch, launch, (operation, req, ctx) => operation(req, ctx.signal));
  const shutdownAction = single(spec("app.shutdown", "lifecycle", "Shut down the selected app."),
    ex => ex.shutdown, target, (operation, req, ctx) => operation(req, ctx.cleanup ? undefined : ctx.signal));
  const registrations: ActionRegistration[] = [
    launchAction, shutdownAction,
    single(spec("app.restart", "lifecycle", "Stop and relaunch the selected app.", launchParams),
      ({ launch, shutdown }) => launch && shutdown ? { launch, shutdown } : undefined,
      launch, async (operations, req, ctx) => {
        const stopped = await operations.shutdown(req, ctx.signal);
        return stopped.ok ? operations.launch(req, ctx.signal) : stopped;
      }),
    single(spec("app.install", "lifecycle", "Install the supplied app artifact.", objectParams({ artifactPath: { kind: "string", required: true } })),
      ex => ex.install, input => success({ identity: input.identity, appId: input.appId, artifactPath: stringOption(input.params?.artifactPath) }),
      (operation, req, ctx) => operation(req, ctx.signal)),
    single(spec("app.uninstall", "lifecycle", "Uninstall the selected app."),
      ex => ex.uninstall, target, (operation, req, ctx) => operation(req, ctx.signal)),
    single(spec("app.clear_rbt_config", "general", "Remove the prepared startup configuration."),
      ex => ex.clearRbtConfig, target, (operation, req, ctx) => operation(req, ctx.signal)),
    single(spec("input.tap", "input", "Tap the specified coordinates.", objectParams({ x: { kind: "number", required: true }, y: { kind: "number", required: true } })),
      ex => ex.tap, input => success({ identity: input.identity, x: numberOption(input.params?.x), y: numberOption(input.params?.y) }),
      (operation, req, ctx) => operation(req, ctx.signal)),
    single(spec("input.swipe", "input", "Swipe between the specified coordinates.", objectParams(Object.fromEntries(
      ["fromX", "fromY", "toX", "toY"].map(key => [key, { kind: "number", required: true }])))),
      ex => ex.swipe, input => success({ identity: input.identity, fromX: numberOption(input.params?.fromX), fromY: numberOption(input.params?.fromY),
        toX: numberOption(input.params?.toX), toY: numberOption(input.params?.toY) }), (operation, req, ctx) => operation(req, ctx.signal)),
    single(spec("app.logs", "evidence", "Collect logs from the selected target.", objectParams({
      outputPath: { kind: "string", required: true }, match: { kind: "string" }, offset: { kind: "number" },
    })), ex => ex.logs, input => success({ identity: input.identity, appId: input.appId, outputPath: stringOption(input.params?.outputPath),
      match: stringOption(input.params?.match), offset: numberOption(input.params?.offset) }), (operation, req, ctx) => operation(req, ctx.signal)),
    single(spec("app.clear_data", "general", "Clears all data owned by this app, making the next launch equivalent to the first launch after installation. Use only without timing.", objectParams(), "stopped", true),
      ex => ex.clearData, input => Object.keys(input.params ?? {}).length ? badParams("app.clear_data takes no parameters.") : target(input),
      (operation, req, ctx) => done(operation(req, ctx.signal), "app.clear_data")),
    single(spec("network.device", "general", "Set target network connectivity. connected=false disconnects and connected=true reconnects. Cleanup does not restore connectivity.",
      objectParams({ connected: { kind: "boolean", required: true } }), "any", true), ex => ex.setNetwork,
      input => typeof input.params?.connected === "boolean" && Object.keys(input.params).length === 1
        ? success(input.params.connected) : badParams("connected must be a boolean."),
      (operation, connected, ctx) => done(operation(connected, ctx.signal), "network.device")),
    {
      spec: spec("app.run_once", "general", "Launch the stopped app, keep it running for durationMs, then close it and retain its data. Completion confirms closure, not SDK initialization. Preparation only; omit timing.",
        objectParams({ durationMs: { kind: "integer", required: true } }), "stopped", true),
      create: input => new RunOnceAction(input, launchAction, shutdownAction),
    },
    {
      spec: spec("write-rbt-config", "general", "Prepare the stopped app and publish its startup configuration.",
        objectParams({ entries: { kind: "map", values: { kind: "string" }, required: true } }), "stopped"),
      create: input => new WriteRbtConfigAction(input, registry),
    },
    {
      spec: spec("ad.interstitial.watch", "ad", "Perform the declared physical interactions on a displayed interstitial ad.",
        objectParams({ steps: { kind: "array", required: true, items: { kind: "enum", enum: ["click", "close"] } } }), "running", true),
      create: input => new AdInterstitialWatchAction(input),
    },
  ];
  for (const registration of registrations) registry.register(registration);
  return registry;
}
