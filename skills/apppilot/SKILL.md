---
name: apppilot
description: Use AppPilot for physical install, launch, shutdown, input, and log operations on explicitly discovered execution targets. Use when the caller owns workflow state and project-level behavior remains outside AppPilot.
---

# AppPilot

AppPilot exposes physical operation semantics through a flat CLI. Project-level behavior belongs to the project's behavior system.

For runtime operations, explicitly call `identify`, persist its returned identity in the caller, and pass that identity unchanged to each later command through `--identity`. Default discovery checks adapters and their platform executors in registration order. Specified transport discovery checks only that transport and never falls back.

AppPilot resolves the target again for each command. If the result reports `requiresIdentify`, discover and persist a new identity before retrying.

Read only the needed reference:

- Discovery: [discovery.md](references/discovery.md)
- Install and lifecycle: [app-lifecycle.md](references/app-lifecycle.md)
- Physical input and logs: [physical-evidence.md](references/physical-evidence.md)

Use `actions [--identity <JSON>] [--category <category>]` to discover action declarations. Use `action --id <ID> --identity <JSON> --action <ID>` for a registered physical action and `record --id <ID>` to read its settled operation details. For environment configuration, preparation, and the Android Mock interstitial action, see [environment.md](references/environment.md).
