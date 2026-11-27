# AppPilot

AppPilot is a physical execution plugin for install, launch, shutdown, input, and log operations. Project-level behavior belongs to the application behavior system and is outside AppPilot.

## Architecture

The Port owns Action registration, discovery, and dispatch. Each Adapter resolves a platform target for its transport. A per-call Executor supplies the supported physical operations for that target. Actions own validation, execution and cancellation, and the root settles its whole operation tree as a single record.

Runtime discovery first selects an available Adapter, then that Adapter selects an available Executor. Default discovery follows registration order. Explicit transport discovery never falls back.

## Commands

```bash
apppilot identify
apppilot identify --transport unity-pipeline --project-path /path/to/UnityProject
apppilot identify --transport adb
apppilot actions [--exported-only] [--identity '<IDENTITY_JSON>'] [--category ad]
apppilot read-asset --identity '<IDENTITY_JSON>' --path GuruRbt/environment-registry.json
apppilot action --id mock-001 --identity '<IDENTITY_JSON>' --app-id com.example.app --action ad.interstitial.watch --params '{"steps":["click","close"]}'
apppilot record --id mock-001

apppilot install --identity '{"transport":"adb","platform":{"type":"android","version":"16"}}' --app-id com.example.app --artifact-path /output/app.apk
apppilot launch --identity '{"transport":"adb","platform":{"type":"android","version":"16"}}' --app-id com.example.app
apppilot shutdown --identity '{"transport":"adb","platform":{"type":"android","version":"16"}}' --app-id com.example.app
apppilot logs --identity '{"transport":"adb","platform":{"type":"android","version":"16"}}' --app-id com.example.app --output-path /output/logs
```

The caller persists the identity returned by `identify` and passes it to every runtime operation. Unity Editor identities include the project path as `target`. Pass `--project-path` to `identify` when multiple Editors are open and keep the returned `target` on every command. AppPilot resolves the target again for each invocation. Keep the receipt ID to read the settled record. Records live in ~/.apppilot/records by default and can be isolated with APPPILOT_RECORDS_DIR.

The two discovery commands, `actions` and `read-asset`, return JSON and leave no operation record. Android asset reads require `--app-id`.

## Package

```bash
bun run check
bun run build:plugin
./dist/apppilot setup --plugin
```

The installed plugin contains the `apppilot` CLI and Skill. It does not register an MCP server.

The macOS build replaces the linker signature with an ad-hoc signature and requires strict verification before packaging the bundle.
