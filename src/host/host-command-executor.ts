import { spawn } from "node:child_process";
import { appendFileSync, rmSync } from "node:fs";

export interface HostCommandRequest {
  executable: string;
  args?: readonly string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  logPath?: string;
  signal?: AbortSignal;
  binaryOutput?: boolean;
}

export interface HostCommandResult<TOutput = string> {
  executable: string;
  args: string[];
  exitCode: number;
  stdout: TOutput;
  stderr: string;
}

/** Executes one host command without retaining workflow or task state. */
export class HostCommandExecutor {
  run(request: HostCommandRequest & { binaryOutput: true }): Promise<HostCommandResult<Buffer>>;
  run(request: HostCommandRequest & { binaryOutput?: false }): Promise<HostCommandResult>;
  run(request: HostCommandRequest): Promise<HostCommandResult<string | Buffer>> {
    const args = [...(request.args ?? [])];
    const emptyOutput = request.binaryOutput ? Buffer.alloc(0) : "";
    const cancelled = { executable: request.executable, args, exitCode: 130, stdout: emptyOutput, stderr: "Command was cancelled." };
    if (request.signal?.aborted) return Promise.resolve(cancelled);

    return new Promise((resolve) => {
      if (request.logPath) rmSync(request.logPath, { force: true });
      const child = spawn(request.executable, args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: request.env ?? process.env,
      });
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;
      let timedOut = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const terminate = () => {
        if (killTimer) return;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => child.kill("SIGKILL"), 5_000);
        killTimer.unref();
      };
      const finish = (result: HostCommandResult<string | Buffer>): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        request.signal?.removeEventListener("abort", terminate);
        resolve(request.signal?.aborted ? cancelled : result);
      };
      const timer = request.timeoutMs ? setTimeout(() => { timedOut = true; terminate(); }, request.timeoutMs) : undefined;
      timer?.unref();
      request.signal?.addEventListener("abort", terminate, { once: true });
      if (request.signal?.aborted) terminate();

      child.stdout.on("data", (chunk: Buffer) => {
        stdoutChunks.push(chunk);
        if (request.logPath) appendFileSync(request.logPath, chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderrChunks.push(chunk);
        if (request.logPath) appendFileSync(request.logPath, chunk);
      });
      child.on("error", (error) => finish({
        executable: request.executable, args, exitCode: 1, stdout: emptyOutput, stderr: error.message,
      }));
      child.on("close", (code) => {
        const stdout = Buffer.concat(stdoutChunks);
        finish({
          executable: request.executable,
          args,
          exitCode: timedOut ? 124 : code ?? 1,
          stdout: request.binaryOutput ? stdout : stdout.toString("utf8"),
          stderr: timedOut ? "Command timed out after " + request.timeoutMs + "ms." : Buffer.concat(stderrChunks).toString("utf8"),
        });
      });
    });
  }
}
