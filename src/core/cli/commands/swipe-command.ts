import type { AppPilotOperationPort } from "../../port/app-pilot-operation-port.ts";
import { readIdentityOption, readNumberOption } from "../args.ts";
import type { AppPilotCommand } from "./app-pilot-command.ts";
import { invokeOperation } from "./operation-command.ts";

export class SwipeCommand implements AppPilotCommand {
  constructor(private readonly operationPort: AppPilotOperationPort) {}

  invoke(args: string[]): Promise<object> {
    return invokeOperation(args, id => this.operationPort.executeAction({
      id, action: "input.swipe", identity: readIdentityOption(args),
      params: { fromX: readNumberOption(args, "--from-x"), fromY: readNumberOption(args, "--from-y"), toX: readNumberOption(args, "--to-x"), toY: readNumberOption(args, "--to-y") },
    }));
  }
}
