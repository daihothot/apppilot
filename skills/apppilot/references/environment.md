# Environment actions

- `environment-registry --project-path <path>` returns `value.environmentActions`, sorted by action ID. SDK entries come from Unity Pipeline; AppPilot entries include supported platforms.
- `environment-action --identity <JSON> [--app-id <ID>] --action <ID> [--params <JSON>]` returns `{ action }` on success.
- `app.clear_data` accepts no params. Android requires `appId`; Editor clears the current project's persistent data, temporary cache, PlayerPrefs and app-specific Firebase data. Other apps' shared storage is preserved. Stop the target first; use this action only before launch.
- `network.device` accepts `{ "connected": boolean }`, Android only. It disables or enables both Wi-Fi and mobile data. It does not restore the prior state automatically. USB ADB remains connected.

`write-rbt-config` reads AppPilot actions from `guru_rbt_startup`. It checks all action IDs against the current platform before any effects or file writes, runs actions in order, records individual failures and continues, then publishes the startup file. Its success value contains `actions` with completion status and timestamps. Unsupported actions or malformed startup JSON prevent publication.
