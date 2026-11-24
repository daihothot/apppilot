import { randomUUID } from "node:crypto";
import type { AppPilotResult } from "../../port/app-pilot-operation-port.ts";
import { isOperationId } from "../../action/action-record-store.ts";
import { readOption } from "../args.ts";

export async function invokeOperation<T>(
  args: string[],
  operation: (id: string) => Promise<AppPilotResult<T>>,
): Promise<object> {
  let id = "invalid";
  try {
    const supplied = readOption(args, "--id");
    if (args.includes("--id") && (!supplied || !isOperationId(supplied))) throw new Error("Invalid operation ID.");
    id = supplied ?? randomUUID();
    const result = await operation(id);
    return result.ok ? { id, ok: true, value: result.value } : { id, ...result };
  } catch (error) {
    return {
      id,
      ok: false,
      code: "invalid_request",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
