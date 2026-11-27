# Discovery

Default discovery:

```bash
~/.apppilot/apppilot identify
```

Specified transport discovery:

```bash
~/.apppilot/apppilot identify --transport adb
~/.apppilot/apppilot identify --transport unity-pipeline --project-path /path/to/UnityProject
```

Default discovery checks adapters in registration order, and each adapter checks platform executors in registration order. The first available executor wins. Specified discovery checks only the requested transport and never falls back.

Discovery returns the transport and platform. For Unity Editor it also returns the chosen project's original path as `target`, including when a single Editor is discovered without a project path. Persist the complete identity and pass it unchanged to each runtime command with `--identity`.

Use `--project-path` to select an open Editor when several are available. The path is matched after normalization. With a project path, implicit discovery searches Unity Pipeline exclusively. ADB accepts neither the project path option nor a `target` in its identity.

AppPilot does not cache discovery. If a runtime command reports `requiresIdentify`, call `identify` again and replace the caller-owned identity.
