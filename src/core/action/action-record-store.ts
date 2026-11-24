import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AppPilotResult } from "../port/app-pilot-operation-port.ts";
import { LogStore } from "../../telemetry/log-store.ts";
import type { ActionRecord } from "./action.ts";

export function isOperationId(id: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(id) && id !== "." && id !== "..";
}

export class ActionRecordStore {
  constructor(
    private readonly directory = process.env.APPPILOT_RECORDS_DIR ?? join(homedir(), ".apppilot", "records"),
    private readonly log = new LogStore(),
  ) {}

  write(record: ActionRecord): void {
    const file = this.path(record.id);
    const staged = file + "." + randomUUID() + ".tmp";
    try {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      writeFileSync(staged, JSON.stringify(record) + "\n", { mode: 0o600, flag: "wx" });
      renameSync(staged, file);
      const records = readdirSync(this.directory, { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.endsWith(".json"))
        .flatMap(entry => {
          const path = join(this.directory, entry.name);
          const stat = statSync(path, { throwIfNoEntry: false });
          return stat ? [{ path, modified: stat.mtimeMs }] : [];
        })
        .sort((a, b) => b.modified - a.modified || Number(b.path === file) - Number(a.path === file));
      for (const old of records.slice(200)) rmSync(old.path, { force: true });
    } catch (error) {
      try { this.log.warning("Action record settlement failed", { id: record.id, error: String(error) }); }
      catch { /* Diagnostic I/O cannot change the result of the physical action. */ }
    } finally {
      try { rmSync(staged, { force: true }); } catch { /* Preserve the physical result. */ }
    }
  }

  read(id: string): AppPilotResult<ActionRecord> {
    const file = this.path(id);
    try {
      return { ok: true, value: JSON.parse(readFileSync(file, "utf8")) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { ok: false, code: "record_not_found", message: "No action record for " + id + "." };
      }
      return { ok: false, code: "record_unreadable", message: "Could not read action record " + id + "." };
    }
  }

  clear(): void {
    try {
      for (const entry of readdirSync(this.directory, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith(".json")) rmSync(join(this.directory, entry.name), { force: true });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private path(id: string): string {
    if (!isOperationId(id)) throw new Error("Invalid operation ID.");
    return join(this.directory, id + ".json");
  }
}
