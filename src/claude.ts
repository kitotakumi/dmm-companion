import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { jsonIn } from "./gemini";
import { readGroqSettings } from "./groq";
import { CommandError, command } from "./process";
import { atomicJson } from "./store";

/** The model that writes reviews unless `dmm claude MODEL` names another. */
export const defaultClaudeModel = "claude-opus-5-5";

const claudeSettingsSchema = z.object({
  version: z.literal(1),
  model: z.string().startsWith("claude-"),
  savedAt: z.string(),
});
export type ClaudeSettings = z.infer<typeof claudeSettingsSchema>;

const settingsPath = (root: string) => join(root, "claude.json");

/**
 * Reads the settings on every use, so `dmm claude` takes effect in a running app. Without them, Gemini
 * writes reviews from the recording.
 */
export function readClaudeSettings(root: string): ClaudeSettings | undefined {
  const path = settingsPath(root);
  return existsSync(path) ? claudeSettingsSchema.parse(JSON.parse(readFileSync(path, "utf8"))) : undefined;
}

/**
 * Variables of a Claude Code session or of the Claude API, which the CLI runs without, so that it always
 * uses the user's own sign-in to their Claude plan: an API key would be billed to a Console account, and a
 * Claude Code session's variables point the CLI at that session's sign-in or at Anthropic's staging or
 * local sign-in servers. CLAUDE_CONFIG_DIR and CLAUDE_CODE_OAUTH_TOKEN stay, as they are how a user points
 * the CLI at their own configuration and at a token from `claude setup-token`. Names match in any case,
 * as Windows reads them.
 */
export const sessionVariables =
  /^(?:ANTHROPIC_|CLAUDE(?!_CONFIG_DIR$|_CODE_OAUTH_TOKEN$)|USE_(?:STAGING|LOCAL)_OAUTH$)/i;

/**
 * The claude CLI on PATH. On Windows, npm installs it as a .cmd script, and Bun passes a .cmd script no
 * argument with quotes or line breaks, which the review's schema and instructions have.
 */
function claudeExecutable(): string {
  const path = Bun.which("claude");
  if (!path)
    throw new Error(
      "claudeコマンドが見つかりません。Claude Codeを入れて、claude auth loginでClaudeのプランにサインインしてください。",
    );
  if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(path))
    throw new Error(
      `npm版のclaude (${path}) では振り返りを作れません。Claude Codeのネイティブ版 (PowerShellで irm https://claude.ai/install.ps1 | iex) を入れ、PATHでnpm版より先に見つかるようにしてください。`,
    );
  return path;
}

const signInSchema = z.object({
  loggedIn: z.boolean(),
  authMethod: z.string().optional(),
  subscriptionType: z.string().nullish(),
});
export type ClaudeSignIn = z.infer<typeof signInSchema>;

/** How the claude CLI is signed in, as `claude auth status` reports it. */
export async function claudeSignIn(): Promise<ClaudeSignIn> {
  let stdout: string;
  try {
    stdout = await command([claudeExecutable(), "auth", "status"], {
      dropEnv: sessionVariables,
      timeout: 60_000,
    });
  } catch (error) {
    // Signed out, it may still print its report while exiting with an error.
    if (!(error instanceof CommandError) || !error.stdout.trim()) throw error;
    stdout = error.stdout;
  }
  return parseSignIn(stdout);
}

export function parseSignIn(stdout: string): ClaudeSignIn {
  try {
    return signInSchema.parse(JSON.parse(stdout));
  } catch {
    throw new Error(`claude auth statusの出力を読めませんでした: ${stdout.trim().slice(0, 200)}`);
  }
}

/** Why reviews cannot run on a sign-in, or undefined when it is to a Claude plan. */
export function signInProblem(status: ClaudeSignIn): string | undefined {
  if (!status.loggedIn)
    return "claudeコマンドがサインインしていません。claude auth login でClaudeのプランにサインインしてから、やり直してください。";
  if (status.authMethod !== "claude.ai" && !status.subscriptionType)
    return "claudeコマンドがClaudeのプラン以外 (APIキーなど) でサインインしています。claude auth login でClaudeのプランにサインインし直してから、やり直してください。";
}

/**
 * Turns on reviews by Claude after checking what they need: Groq, for the transcripts they are written
 * from, and a claude CLI signed in to a Claude plan, whose usage limits they count against.
 */
export async function saveClaudeSettings(root: string, model: string, signIn = claudeSignIn): Promise<void> {
  if (!model.startsWith("claude-"))
    throw new Error("Claudeのモデル名 (claude-で始まる名前) を指定してください。");
  if (!readGroqSettings(root))
    throw new Error(
      "Claudeは先生と自分の発言の書き起こしから振り返ります。先にdmm groqでGroqのAPIキーを保存してください。",
    );
  const problem = signInProblem(await signIn());
  if (problem) throw new Error(problem);
  atomicJson(settingsPath(root), { version: 1, model, savedAt: new Date().toISOString() });
}

export function removeClaudeSettings(root: string): void {
  rmSync(settingsPath(root), { force: true });
}

export type ClaudeRequest = {
  /** Takes the place of Claude Code's own instructions. */
  system: string;
  /** Sent on stdin, since a command line on Windows holds at most 32,767 characters. */
  prompt: string;
  model: string;
  schema: z.ZodType;
  workDir: string;
  /** Where the raw result is kept, so a failed or surprising answer can be inspected. */
  log: string;
};
export type ClaudeAI = (request: ClaudeRequest) => Promise<unknown>;

/**
 * Asks Claude through the claude CLI to answer in `schema`. It runs on the user's sign-in to their Claude
 * plan, checked before every request, so it counts against the plan's usage limits; usage beyond them is
 * billed only when extra usage is turned on for the account. No tool, MCP server, setting, skill or saved
 * session is used: the run only reads the prompt and answers.
 */
export async function askClaude(request: ClaudeRequest, signIn = claudeSignIn): Promise<unknown> {
  const problem = signInProblem(await signIn());
  if (problem) throw new Error(problem);
  mkdirSync(request.workDir, { recursive: true, mode: 0o700 });
  // The schema keyword names a draft that a validator may not know; the schema itself is plain.
  const schema = { ...z.toJSONSchema(request.schema), $schema: undefined };
  let stdout: string;
  try {
    stdout = await command(
      [
        claudeExecutable(),
        "-p",
        "--model",
        request.model,
        "--effort",
        "high",
        "--output-format",
        "json",
        "--json-schema",
        JSON.stringify(schema),
        "--system-prompt",
        request.system,
        "--tools",
        "",
        "--strict-mcp-config",
        "--setting-sources",
        "",
        "--disable-slash-commands",
        "--no-session-persistence",
      ],
      { cwd: request.workDir, timeout: 16 * 60_000, input: request.prompt, dropEnv: sessionVariables },
    );
  } catch (error) {
    // A failed run still prints its result, which says why.
    if (!(error instanceof CommandError) || !error.stdout.trim()) throw error;
    stdout = error.stdout;
  }
  writeFileSync(request.log, stdout, { mode: 0o600 });
  return claudeAnswer(stdout);
}

type ClaudeResult = Record<string, unknown>;

const isRecord = (value: unknown): value is ClaudeResult =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The answer in the claude CLI's JSON result, or an error saying why there is none. */
export function claudeAnswer(stdout: string): unknown {
  let output: unknown;
  try {
    output = JSON.parse(stdout);
  } catch {
    throw new Error("claudeコマンドの出力を読めませんでした。analysesの実行ログを確認してください。");
  }
  // With verbose output the CLI prints every message, its result last.
  const result = Array.isArray(output)
    ? output.filter((message) => isRecord(message) && message.type === "result").at(-1)
    : output;
  if (!isRecord(result))
    throw new Error("claudeコマンドの出力に結果がありません。analysesの実行ログを確認してください。");
  const text = typeof result.result === "string" ? result.result : "";
  if (result.is_error === true || (typeof result.subtype === "string" && result.subtype.startsWith("error")))
    throw new Error(claudeFailure(result, text));
  if (isRecord(result.structured_output)) return result.structured_output;
  try {
    return jsonIn(text);
  } catch {
    throw new Error("Claudeの回答にJSONが含まれていません。analysesの実行ログを確認してください。");
  }
}

/** Says why a run failed: the API's status first, as the text of a failure may mention anything. */
function claudeFailure(result: ClaudeResult, text: string): string {
  const errors = Array.isArray(result.errors)
    ? result.errors.map((error) => (typeof error === "string" ? error : JSON.stringify(error)))
    : [];
  const reason = [text, ...errors].filter(Boolean).join(" / ").slice(0, 300);
  const status = typeof result.api_error_status === "number" ? result.api_error_status : undefined;
  if (status === 401 || (status === undefined && /authenticat|oauth|not logged in|\/login\b/i.test(reason)))
    return "claudeコマンドのサインインが切れています。claude auth login でClaudeのプランにサインインしてから、やり直してください。";
  if (
    status === 429 ||
    (status === undefined && /usage limit|rate.?limit|hit your limit|limit reached/i.test(reason))
  )
    return `Claudeのプランの利用上限に達しました。上限がリセットされてから、やり直してください。(${reason})`;
  const subtype =
    typeof result.subtype === "string" && result.subtype !== "success" ? ` (${result.subtype})` : "";
  return `Claudeが回答を返しませんでした${subtype}: ${reason || "原因は不明です。"}`;
}
