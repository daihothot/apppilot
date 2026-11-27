# Physical input and logs

```bash
~/.apppilot/apppilot tap --identity '<IDENTITY_JSON>' --x 100 --y 200
~/.apppilot/apppilot swipe --identity '<IDENTITY_JSON>' --from-x 100 --from-y 500 --to-x 100 --to-y 100
~/.apppilot/apppilot record --id <OPERATION_ID>
~/.apppilot/apppilot logs --identity '<IDENTITY_JSON>' --app-id com.example.app --output-path /absolute/evidence/logs
```

Use `--match <TEXT>` for filtered log output. AppPilot does not interpret project behavior.

Pass a unique `--id` to each physical operation and use `apppilot record --id <ID>` to retrieve its execution details. Records include the terminal status, timing, child actions, and observed input events. Keep SDK or business evidence in the caller's verification flow. The record directory is `~/.apppilot/records` by default. `APPPILOT_RECORDS_DIR` selects another directory, and `apppilot log clear` clears the action records and the diagnostic log.
