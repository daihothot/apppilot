import { expect, test } from "bun:test";
import { LaunchCommand } from "../../src/core/cli/commands/launch-command.ts";
import type { ActionInvocationInput } from "../../src/core/action/action.ts";
import type { AppPilotOperationPort } from "../../src/core/port/app-pilot-operation-port.ts";

const identity = { transport: "adb", platform: { type: "android", version: "17" } };

test("runtime command forwards the operation ID and launch arguments", async () => {
  const launchRequests: ActionInvocationInput[] = [];
  const port = {
    executeAction: async (request: ActionInvocationInput) => {
      launchRequests.push(request);
      return { ok: false as const, code: "invalid_argument", message: "appId is required." };
    },
  } as AppPilotOperationPort;
  const response = await new LaunchCommand(port).invoke([
    "--id", "launch-1",
    "--identity", JSON.stringify(identity),
    "--app-id", "app",
    "--parameter", "guru_debug=true",
    "--parameter", "guru_ws_client_ip_port=127.0.0.1:18083",
  ]);
  expect(response).toMatchObject({ id: "launch-1", ok: false, code: "invalid_argument" });
  expect(launchRequests[0]).toEqual({
    id: "launch-1", action: "app.launch", identity, appId: "app",
    params: { parameters: { guru_debug: "true", guru_ws_client_ip_port: "127.0.0.1:18083" } },
  });
});
