---
name: apppilot
description: Use AppPilot for physical install, launch, shutdown, input, and log operations on explicitly discovered execution targets. Use when the caller owns workflow state and project-level behavior remains outside AppPilot.
---

# AppPilot

AppPilot exposes physical operation semantics through a flat CLI. Project-level behavior belongs to the project's behavior system.

For runtime operations, explicitly call `identify`, persist its returned identity in the caller, and pass that identity unchanged to each later command through `--identity`. When more than one Unity Editor is open, select the project with `identify --project-path <PATH>` and keep the returned `target`. Default discovery checks adapters and their platform executors in registration order. Specified transport discovery checks only that transport and never falls back.

AppPilot resolves the target again for each command. If the result reports `requiresIdentify`, discover and persist a new identity before retrying.

Read only the needed reference:

- Discovery: [discovery.md](references/discovery.md)
- Install and lifecycle: [app-lifecycle.md](references/app-lifecycle.md)
- Physical input and logs: [physical-evidence.md](references/physical-evidence.md)

Use `actions [--exported-only] [--identity <JSON>] [--category <category>]` to discover action declarations. Use `read-asset --identity <JSON> --path <REL_PATH>` to read static UTF-8 assets. Use `action --id <ID> --identity <JSON> --action <ID>` for a registered physical action. Retrieve its settled details with `record --id <ID>`. The [environment reference](references/environment.md) covers environment preparation and the Android Mock action `ad.interstitial.watch`.
