import type { AppPilotCommand, AppPilotCommandOutput } from "./commands/app-pilot-command.ts";

export class AppPilotCli {
  constructor(private readonly commands: ReadonlyMap<string, AppPilotCommand>) {}

  async invoke(args: string[]): Promise<AppPilotCommandOutput> {
    const [name, ...commandArgs] = args;
    if (!name || name === "help" || name === "--help" || name === "-h") {
      return helpText();
    }
    const command = this.commands.get(name);
    if (!command) throw new Error(`Unknown command: ${name}.`);
    return command.invoke(commandArgs);
  }
}

function helpText(): string {
  return `AppPilot

  apppilot action --id <ID> --identity <JSON> --action <ACTION_ID> [--app-id <ID>] [--params <JSON>]
  apppilot actions [--identity <JSON>] [--category <CATEGORY>]
  apppilot record --id <ID>
  apppilot environment-registry --project-path <PATH>
  apppilot environment-action --identity <JSON> [--app-id <ID>] --action <ID> [--params <JSON>]
  apppilot identify [--transport unity-pipeline|adb]
  apppilot install --identity <JSON> --app-id <ID> --artifact-path <PATH>
  apppilot uninstall|launch|restart|shutdown --identity <JSON> --app-id <ID>
  apppilot write-rbt-config --identity <JSON> --app-id <ID> --entry KEY=VALUE [...]
  apppilot clear-rbt-config --identity <JSON> --app-id <ID>
  apppilot tap|swipe --identity <JSON> ...
  apppilot logs --identity <JSON> --app-id <ID> --output-path <PATH>
  apppilot setup --ios|--plugin|--all
  apppilot log clear
`;
}
