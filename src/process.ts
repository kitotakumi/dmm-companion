import { closeSync, openSync } from "node:fs";

export class CommandError extends Error {
  constructor(
    executable: string,
    readonly exitCode: number,
    readonly stdout: string,
    readonly stderr: string,
  ) {
    super(`${executable} が失敗しました (${exitCode}): ${stderr.slice(-700)}`);
  }
}

/** Runs a command and returns its stdout; `input` is written to its stdin, which is otherwise closed. */
export async function command(
  args: string[],
  options: {
    cwd?: string;
    timeout?: number;
    log?: string;
    env?: Record<string, string>;
    /** Variables of the app's own environment that the command does not get. */
    dropEnv?: RegExp;
    input?: string;
  } = {},
): Promise<string> {
  const executable = args[0];
  if (!executable || !Bun.which(executable))
    throw new Error(`${executable} が見つかりません。インストールしてPATHを確認してください。`);
  const fd = options.log ? openSync(options.log, "w", 0o600) : undefined;
  let timedOut = false;
  const inherited = options.dropEnv
    ? Object.fromEntries(Object.entries(process.env).filter(([name]) => !options.dropEnv?.test(name)))
    : process.env;
  const spawn = () =>
    Bun.spawn(args, {
      cwd: options.cwd,
      // Variables given are added to the app's own environment, not put in its place.
      env: options.env || options.dropEnv ? { ...inherited, ...options.env } : undefined,
      stdin: options.input === undefined ? "ignore" : new Blob([options.input]),
      stdout: fd ?? "pipe",
      stderr: "pipe",
    });
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn();
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    throw error;
  }
  const terminate = () => {
    kill(child);
  };
  process.once("exit", terminate);
  const timer = setTimeout(() => {
    timedOut = true;
    kill(child);
  }, options.timeout ?? 180_000);
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      typeof child.stdout !== "number" ? new Response(child.stdout).text() : Promise.resolve(""),
      new Response(child.stderr).text(),
    ]);
    if (timedOut) throw new Error(`${executable} が制限時間を超えました。保存済みデータから再実行できます。`);
    if (exitCode !== 0) throw new CommandError(executable, exitCode, stdout, stderr);
    return options.log ? Bun.file(options.log).text() : stdout;
  } finally {
    process.removeListener("exit", terminate);
    clearTimeout(timer);
    if (fd !== undefined) closeSync(fd);
  }
}

/** Ends the child. A process killed on Windows leaves the ones it started running, so there the whole tree is ended. */
function kill(child: { pid: number; kill(): void }): void {
  if (process.platform !== "win32") child.kill();
  else
    Bun.spawnSync(["taskkill", "/PID", String(child.pid), "/T", "/F"], {
      stdout: "ignore",
      stderr: "ignore",
    });
}
