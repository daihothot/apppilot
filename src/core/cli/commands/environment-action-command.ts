import type { AppPilotOperationPort } from "../../port/app-pilot-operation-port.ts";
import { readIdentityOption, readOption } from "../args.ts";
import type { AppPilotCommand } from "./app-pilot-command.ts";
import { invokeOperation } from "./operation-command.ts";

export class ActionCommand implements AppPilotCommand {
  constructor(private readonly port: AppPilotOperationPort, private readonly legacy = false) {}

  invoke(args: string[]): Promise<object> {
    return invokeOperation(args, async id => {
      if (!this.legacy && !args.includes("--id")) throw new Error("--id is required.");
      const action = readOption(args, "--action");
      if (!action?.trim()) throw new Error("--action is required.");
      const raw = readOption(args, "--params");
      if (args.includes("--params") && raw === undefined) throw new Error("--params requires a JSON object.");
      const params: unknown = raw === undefined ? {} : JSON.parse(raw);
      if (typeof params !== "object" || params === null || Array.isArray(params)) throw new Error("--params must be a JSON object.");
      const result = await this.port.executeAction({
        id, action, identity: readIdentityOption(args), appId: readOption(args, "--app-id"),
        params: params as Record<string, unknown>,
      });
      if (!this.legacy || result.ok) return result;
      const legacyCodes: Record<string, string> = {
        operation_unsupported: "environment_action_unsupported",
        action_invalid_params: "environment_action_invalid_params",
        action_cancelled: "environment_action_cancelled",
      };
      const code = legacyCodes[result.code];
      return code ? { ...result, code } : result;
    });
  }
}
