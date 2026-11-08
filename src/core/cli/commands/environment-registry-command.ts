import type { AppPilotOperationPort } from "../../port/app-pilot-operation-port.ts";
import { readOption } from "../args.ts";
import type { AppPilotCommand } from "./app-pilot-command.ts";
import { invokeOperation } from "./operation-command.ts";

export class EnvironmentRegistryCommand implements AppPilotCommand {
  constructor(private readonly port: AppPilotOperationPort) {}
  invoke(args: string[]): Promise<object> {
    return invokeOperation(args, () => {
      const projectPath = readOption(args, "--project-path");
      if (!projectPath?.trim()) throw new Error("--project-path is required.");
      return this.port.environmentRegistry({ projectPath });
    });
  }
}
