import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  askClaude,
  type ClaudeRequest,
  claudeAnswer,
  parseSignIn,
  readClaudeSettings,
  removeClaudeSettings,
  saveClaudeSettings,
  sessionVariables,
} from "../src/claude";
import { Companion, reviewWithClaude } from "../src/coach";
import { readConversation } from "../src/conversation";
import type { Lesson } from "../src/domain";
import { learnerWhisper, teacherWhisper } from "../src/groq";
import { command } from "../src/process";
import { Store } from "../src/store";
import {
  transcriptFeedbackSchema,
  transcriptReviewPrompt,
  transcriptSpeakers,
} from "../src/transcript-review";
import { noSavedLogin, wave } from "./fakes";

const roots: string[] = [];
const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "dmm-claude-"));
  roots.push(dir);
  return dir;
}

function withGroq(dir: string): void {
  writeFileSync(
    join(dir, "groq.json"),
    JSON.stringify({ version: 1, apiKey: "gsk_test", savedAt: "2026-12-11T00:00:00.000Z" }),
  );
}

const origin = "2026-12-11T00:00:00Z";

function lesson(store: Store, seconds = 600): Lesson {
  return store.merge({
    id: "claude",
    date: "2026-12-11",
    teacher: "Tutor",
    topic: "",
    attended: true,
    phase: "idle",
    reviewed: [],
    audio: { file: "audio/claude.mp3", origin, seconds },
    tracks: (["Teacher", "Student"] as const).map((role) => ({
      id: role,
      role,
      start: origin,
      mime: "audio/webm",
      chunks: [],
    })),
  });
}

/** Teacher and learner transcripts as Groq leaves them. */
function saveTranscripts(store: Store): void {
  writeFileSync(
    store.path("analyses", "claude.teacher.json"),
    JSON.stringify({
      model: teacherWhisper,
      transcribedAt: origin,
      lines: [
        { at: 1, text: "Hello! How are you?" },
        { at: 8, text: "What brings you here?" },
      ],
    }),
  );
  writeFileSync(
    store.path("analyses", "claude.learner.json"),
    JSON.stringify({
      model: learnerWhisper,
      transcribedAt: origin,
      transcript: "Um, I I think so.\nYeah.",
      segments: [
        { id: "student-line-0", start: 4, end: 5.5, text: "Um, I I think so." },
        { id: "student-line-1", start: 9, end: 9.4, text: "Yeah." },
      ],
      origin,
      seconds: 600,
    }),
  );
}

/** A review as Claude answers it, with a comprehension note that is too sure and lies past the recording. */
const answer = {
  title: "週末の予定",
  summary: "[0:04]で考えながら答えました。",
  strengths: ["質問に自分の言葉で答えた"],
  focus: ["言い直しを減らす"],
  expressions: [
    {
      kind: "correction",
      at: 4,
      original: "Um, I I think so.",
      improved: "I think so.",
      meaning: "そう思います",
      explanation: "受講者の発話。Iの繰り返しを省きます。",
      practice: "I think so.",
      confidence: "high",
    },
    {
      kind: "comprehension",
      at: 9999,
      original: "What brings you here?",
      improved: "Sorry, could you say that again?",
      meaning: "ここに来た理由は？",
      explanation: "講師の質問に[0:09]でYeahとだけ返しています。",
      practice: "What brings you here?",
      confidence: "high",
    },
  ],
  nextLesson: ["最初の一言を言い切る"],
  uncertainties: [],
};

test("Claudeは先生と自分の書き起こしを時刻順に読んで振り返り、発音は評価せず、時刻は録音の中に収める", async () => {
  const store = new Store(root());
  const target = lesson(store);
  saveTranscripts(store);
  const asked: ClaudeRequest[] = [];
  await reviewWithClaude(store, target, "claude-test", async (request) => {
    asked.push(request);
    return answer;
  });
  expect(asked).toHaveLength(1);
  const [request] = asked;
  expect(request?.model).toBe("claude-test");
  expect(request?.schema).toBe(transcriptFeedbackSchema);
  expect(request?.system).toContain("発音・声色・イントネーションは評価しない");
  expect(request?.prompt).toContain(
    "[0:01] 講師: Hello! How are you?\n[0:04] 受講者: Um, I I think so.\n[0:08] 講師: What brings you here?\n[0:09] 受講者: Yeah.",
  );
  expect(request?.prompt).toContain("言い淀みや言い直しも言ったとおりに書いています");
  expect(JSON.stringify(z.toJSONSchema(transcriptFeedbackSchema))).not.toContain("pronunciation");
  expect(target.feedback?.source).toBe("audio_transcript");
  expect(target.feedback?.speakerIdentification).toBe(transcriptSpeakers);
  expect(target.feedback?.expressions.map((e) => [e.kind, e.at, e.confidence])).toEqual([
    ["correction", 4, "high"],
    ["comprehension", null, "medium"],
  ]);
  expect(target.model).toBe("claude-test");
  expect(JSON.parse(readFileSync(store.path("analyses", "claude.json"), "utf8")).model).toBe("claude-test");
});

test("Claudeが発音を評価した回答は保存せず、自分の発言の書き起こしがなければClaudeに頼まない", async () => {
  const store = new Store(root());
  const target = lesson(store);
  saveTranscripts(store);
  const pronunciation = { ...answer, expressions: [{ ...answer.expressions[0], kind: "pronunciation" }] };
  await expect(reviewWithClaude(store, target, "claude-test", async () => pronunciation)).rejects.toThrow();
  expect(target.feedback).toBeUndefined();
  rmSync(store.path("analyses", "claude.learner.json"));
  let asked = 0;
  await expect(
    reviewWithClaude(store, target, "claude-test", async () => {
      asked++;
      return answer;
    }),
  ).rejects.toThrow("受講者の発言の書き起こしがない");
  expect(asked).toBe(0);
});

test("claudeコマンドの結果から回答を取り出し、サインイン切れと利用上限はそれと分かるように伝える", () => {
  expect(
    claudeAnswer(JSON.stringify({ is_error: false, result: "", structured_output: { ok: true } })),
  ).toEqual({
    ok: true,
  });
  expect(claudeAnswer(JSON.stringify({ is_error: false, result: '```json\n{"ok":true}\n```' }))).toEqual({
    ok: true,
  });
  expect(() =>
    claudeAnswer(
      JSON.stringify({
        is_error: true,
        result: "Failed to authenticate: OAuth session expired and could not be refreshed",
      }),
    ),
  ).toThrow("claude auth login");
  expect(() =>
    claudeAnswer(
      JSON.stringify({ is_error: true, result: "You've hit your limit · resets 5pm (Asia/Tokyo)" }),
    ),
  ).toThrow("利用上限");
  expect(() => claudeAnswer("not json")).toThrow("読めませんでした");
  expect(() => claudeAnswer("null")).toThrow("結果がありません");
  // A status from the API decides, whatever words the failure's text has.
  expect(() =>
    claudeAnswer(
      JSON.stringify({ is_error: true, api_error_status: 429, result: "Please log in later; rate limited" }),
    ),
  ).toThrow("利用上限");
  // A failed run without text says why in its errors.
  expect(() =>
    claudeAnswer(
      JSON.stringify({
        is_error: true,
        subtype: "error_max_structured_output_retries",
        errors: ["Failed to provide valid structured output"],
      }),
    ),
  ).toThrow("error_max_structured_output_retries): Failed to provide valid structured output");
  // Verbose output lists every message, the result last.
  expect(
    claudeAnswer(
      JSON.stringify([
        { type: "system", subtype: "init" },
        { type: "result", subtype: "success", is_error: false, result: "", structured_output: { ok: true } },
      ]),
    ),
  ).toEqual({ ok: true });
  expect(() => parseSignIn("Not logged in")).toThrow("claude auth statusの出力を読めませんでした");
});

test("Claudeのプランにサインインしていなければ、振り返りのたびにclaudeを起動する前に止める", async () => {
  const dir = root();
  const request: ClaudeRequest = {
    system: "s",
    prompt: "p",
    model: "claude-test",
    schema: z.object({}),
    workDir: join(dir, "work"),
    log: join(dir, "log.json"),
  };
  await expect(askClaude(request, async () => ({ loggedIn: true, authMethod: "api_key" }))).rejects.toThrow(
    "プラン以外",
  );
  await expect(askClaude(request, async () => ({ loggedIn: false }))).rejects.toThrow("claude auth login");
});

test("claudeには、Claude Codeのセッションの変数とAPIキーを渡さない", async () => {
  const given = {
    ANTHROPIC_API_KEY: "sk-test",
    ANTHROPIC_BASE_URL: "http://localhost:1",
    CLAUDECODE: "1",
    CLAUDE_CODE_SIMPLE: "1",
    Claude_Code_Entrypoint: "desktop",
    USE_STAGING_OAUTH: "1",
    CLAUDE_CONFIG_DIR: "config",
    CLAUDE_CODE_OAUTH_TOKEN: "token",
    DMM_TEST_KEPT: "kept",
  };
  const previous = Object.fromEntries(Object.keys(given).map((name) => [name, process.env[name]]));
  Object.assign(process.env, given);
  try {
    const names: string[] = JSON.parse(
      await command([process.execPath, "-e", "console.log(JSON.stringify(Object.keys(process.env)))"], {
        dropEnv: sessionVariables,
      }),
    );
    const upper = new Set(names.map((name) => name.toUpperCase()));
    for (const dropped of [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_BASE_URL",
      "CLAUDECODE",
      "CLAUDE_CODE_SIMPLE",
      "CLAUDE_CODE_ENTRYPOINT",
      "USE_STAGING_OAUTH",
    ])
      expect(upper.has(dropped)).toBe(false);
    for (const kept of ["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "DMM_TEST_KEPT", "PATH"])
      expect(upper.has(kept)).toBe(true);
  } finally {
    for (const [name, value] of Object.entries(previous))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
});

test("Geminiが書いた自分の発言の書き起こしから振り返るときは、言い淀みを省いていることがあるとClaudeに伝える", () => {
  const store = new Store(root());
  const target = lesson(store);
  saveTranscripts(store);
  const learner = JSON.parse(readFileSync(store.path("analyses", "claude.learner.json"), "utf8"));
  writeFileSync(
    store.path("analyses", "claude.learner.json"),
    JSON.stringify({ ...learner, model: "gemini-test" }),
  );
  const prompt = transcriptReviewPrompt(store, target);
  expect(prompt).toContain("言い淀みや言い直しを省いていることがあります");
  expect(prompt).not.toContain("言ったとおりに書いています");
});

test("dmm claude は、Groqの設定とClaudeのプランへのサインインを確かめてから保存する", async () => {
  const dir = root();
  const plan = async () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" });
  await expect(saveClaudeSettings(dir, "claude-test", plan)).rejects.toThrow("dmm groq");
  withGroq(dir);
  await expect(saveClaudeSettings(dir, "gemini-test", plan)).rejects.toThrow("claude-");
  await expect(saveClaudeSettings(dir, "claude-test", async () => ({ loggedIn: false }))).rejects.toThrow(
    "claude auth login",
  );
  await expect(
    saveClaudeSettings(dir, "claude-test", async () => ({ loggedIn: true, authMethod: "api_key" })),
  ).rejects.toThrow("プラン以外");
  expect(readClaudeSettings(dir)).toBeUndefined();
  await saveClaudeSettings(dir, "claude-test", plan);
  expect(readClaudeSettings(dir)?.model).toBe("claude-test");
  removeClaudeSettings(dir);
  expect(readClaudeSettings(dir)).toBeUndefined();
});

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "dmm claude を設定すると、Groqで先生と自分を書き起こしてからClaudeが振り返り、CEFRはGeminiのまま、計測は同じ書き起こしを使う",
  async () => {
    const dir = root();
    withGroq(dir);
    writeFileSync(
      join(dir, "claude.json"),
      JSON.stringify({ version: 1, model: "claude-test", savedAt: origin }),
    );
    const store = new Store(dir);
    const target = lesson(store, 3);
    writeFileSync(store.path("audio", "claude.mp3"), wave(3));
    mkdirSync(store.path("work", target.id), { recursive: true });
    writeFileSync(store.path("work", target.id, "teacher.mp3"), wave(3));
    writeFileSync(store.path("work", target.id, "student.mp3"), wave(2.5));
    let groqRequests = 0;
    globalThis.fetch = (async () => {
      groqRequests++;
      return Response.json({
        words: [
          { word: "Um,", start: 0.1, end: 0.3 },
          { word: "I", start: 0.4, end: 0.5 },
          { word: "I", start: 0.5, end: 0.6 },
          { word: "think", start: 0.6, end: 0.9 },
          { word: "so.", start: 0.9, end: 1.2 },
        ],
      });
    }) as unknown as typeof fetch;
    let teacherRuns = 0;
    const transcriber = async (s: Store, l: Lesson) => {
      teacherRuns++;
      writeFileSync(
        s.path("analyses", `${l.id}.teacher.json`),
        JSON.stringify({
          model: teacherWhisper,
          transcribedAt: origin,
          lines: [{ at: 0, text: "Hello! How are you?" }],
        }),
      );
      l.teacherTranscript = { model: teacherWhisper, transcribedAt: origin, lines: 1 };
    };
    const prompts: string[] = [];
    let unavailable = true;
    // No Gemini model is named, so a step that asks Gemini fails at once instead of running agy.
    const companion = new Companion(
      store,
      "no-gemini",
      noSavedLogin,
      "no-gemini",
      undefined,
      "no-gemini",
      transcriber,
      async (request) => {
        prompts.push(request.prompt);
        if (unavailable) throw new Error("Claudeのプランの利用上限に達しました。");
        return { ...answer, expressions: answer.expressions.slice(0, 1) };
      },
    );
    companion.enqueue([target.id]);
    await companion.idle();
    expect(target.phase).toBe("error");
    expect(target.error).toContain("利用上限");
    // Trying again asks Claude again from the saved transcripts, without sending Groq anything.
    unavailable = false;
    companion.enqueue([target.id]);
    await companion.idle();
    expect(target.error).toBeUndefined();
    expect(target.phase).toBe("done");
    expect(target.feedback?.source).toBe("audio_transcript");
    expect(teacherRuns).toBe(1);
    expect(groqRequests).toBe(1);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("[0:00] 講師: Hello! How are you?\n[0:00] 受講者: Um, I I think so.");
    expect(target.metrics?.model).toBe(learnerWhisper);
    expect(target.metrics?.words).toBe(4);
    expect(target.assessmentError).toContain("Gemini");
  },
);

test("自分の発言だけの録音トラックがないレッスンは、書き起こしもClaudeへの依頼もせず、Geminiに戻す方法を伝える", async () => {
  const dir = root();
  withGroq(dir);
  writeFileSync(
    join(dir, "claude.json"),
    JSON.stringify({ version: 1, model: "claude-test", savedAt: origin }),
  );
  const store = new Store(dir);
  const target = lesson(store);
  target.tracks = target.tracks.filter((track) => track.role === "Teacher");
  writeFileSync(store.path("audio", "claude.mp3"), "");
  let asked = 0;
  const companion = new Companion(
    store,
    "no-gemini",
    noSavedLogin,
    "no-gemini",
    undefined,
    "no-gemini",
    async () => {
      asked++;
    },
    async () => {
      asked++;
      return answer;
    },
  );
  companion.enqueue([target.id]);
  await companion.idle();
  expect(target.phase).toBe("error");
  expect(target.error).toContain("dmm claude off");
  expect(asked).toBe(0);
});

test("dmm claudeを設定していれば会話への質問にClaudeが答え、設定を外すとGeminiが答える", async () => {
  const dir = root();
  withGroq(dir);
  writeFileSync(
    join(dir, "claude.json"),
    JSON.stringify({ version: 1, model: "claude-test", savedAt: origin }),
  );
  const store = new Store(dir);
  const target = lesson(store);
  saveTranscripts(store);
  const segment = readConversation(store, target.id)?.segments[0];
  if (!segment) throw new Error("Missing test conversation");
  const reply = { text: "調子を聞いています。", examples: [], referenceIds: [segment.id] };
  const asked: string[] = [];
  const companion = new Companion(
    store,
    "no-gemini",
    noSavedLogin,
    "no-gemini",
    {
      ask: async (request) => {
        asked.push(request.model);
        return JSON.stringify({ status: "SUCCESS", response: reply });
      },
      clips: async () => [],
    },
    "gemini-question",
    undefined,
    async (request) => {
      asked.push(request.model);
      return reply;
    },
  );
  companion.startConversation(target.id, { segmentId: segment.id, text: "どういう意味？" });
  await companion.idle();
  expect(companion.conversationTask?.error).toBe("");
  rmSync(join(dir, "claude.json"));
  companion.startConversation(target.id, { segmentId: segment.id, text: "どういう意味？" });
  await companion.idle();
  expect(companion.conversationTask?.error).toBe("");
  expect(asked).toEqual(["claude-test", "gemini-question"]);
  expect(readConversation(store, target.id)?.segments[0]?.questions.map((q) => q.model)).toEqual([
    "claude-test",
    "gemini-question",
  ]);
});

test("Claudeで振り返るとき、先生の発言を書き起こせなければ理由を残してClaudeに頼まず、Groqのキーがなければそれを伝える", async () => {
  const dir = root();
  withGroq(dir);
  writeFileSync(
    join(dir, "claude.json"),
    JSON.stringify({ version: 1, model: "claude-test", savedAt: origin }),
  );
  const store = new Store(dir);
  const target = lesson(store);
  writeFileSync(store.path("audio", "claude.mp3"), "");
  let asked = 0;
  const companion = new Companion(
    store,
    "no-gemini",
    noSavedLogin,
    "no-gemini",
    undefined,
    "no-gemini",
    async () => {
      throw new Error("Groqの利用上限に達しました。");
    },
    async () => {
      asked++;
      return answer;
    },
  );
  companion.enqueue([target.id]);
  await companion.idle();
  expect(target.phase).toBe("error");
  expect(target.error).toBe("先生の発言の書き起こしに失敗しました: Groqの利用上限に達しました。");
  expect(target.teacherTranscriptError).toBe("Groqの利用上限に達しました。");
  rmSync(join(dir, "groq.json"));
  companion.enqueue([target.id]);
  await companion.idle();
  expect(target.error).toContain("dmm groq");
  expect(asked).toBe(0);
});
