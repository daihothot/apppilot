import type { AppPilotOperationPort } from "../../port/app-pilot-operation-port.ts";
import { readIdentityOption, readOption } from "../args.ts";
import type { AppPilotCommand } from "./app-pilot-command.ts";
import { invokeOperation } from "./operation-command.ts";

export class EnvironmentActionCommand implements AppPilotCommand {
  constructor(private readonly port: AppPilotOperationPort) {}
  invoke(args: string[]): Promise<object> {
    return invokeOperation(args, () => {
      const action = readOption(args, "--action");
      if (!action?.trim()) throw new Error("--action is required.");
      const raw = readOption(args, "--params");
      const params: unknown = raw === undefined ? {} : JSON.parse(raw);
      if (typeof params !== "object" || params === null || Array.isArray(params)) throw new Error("--params must be a JSON object.");
      return this.port.environmentAction({ identity: readIdentityOption(args), appId: readOption(args, "--app-id"), action, params: params as Record<string, unknown> });
    });
  }
}
