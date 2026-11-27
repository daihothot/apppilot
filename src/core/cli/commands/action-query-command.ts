import type { AppPilotOperationPort } from "../../port/app-pilot-operation-port.ts";
import { hasFlag, readIdentityOption, readOption } from "../args.ts";
import type { AppPilotCommand } from "./app-pilot-command.ts";
import { invokeOperation } from "./operation-command.ts";

export class ActionsCommand implements AppPilotCommand {
  constructor(private readonly port: AppPilotOperationPort) {}
  invoke(args: string[]): Promise<object> {
    return invokeOperation(args, () => {
      const category = readOption(args, "--category");
      if (args.includes("--category") && category === undefined) throw new Error("--category requires a value.");
      return this.port.actions({
        ...(args.includes("--identity") ? { identity: readIdentityOption(args) } : {}),
        category,
        exportedOnly: hasFlag(args, "--exported-only"),
      });
    });
  }
}

export class ReadAssetCommand implements AppPilotCommand {
  constructor(private readonly port: AppPilotOperationPort) {}
  invoke(args: string[]): Promise<object> {
    return invokeOperation(args, () => this.port.readAsset({
      identity: readIdentityOption(args),
      appId: readOption(args, "--app-id"),
      path: readOption(args, "--path"),
    }));
  }
}

export class RecordCommand implements AppPilotCommand {
  constructor(private readonly port: AppPilotOperationPort) {}
  invoke(args: string[]): Promise<object> {
    return invokeOperation(args, async id => {
      if (!args.includes("--id")) throw new Error("--id is required.");
      return this.port.record(id);
    });
  }
}
