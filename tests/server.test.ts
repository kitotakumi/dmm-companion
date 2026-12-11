import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { criteria } from "../src/assessment";
import { Companion } from "../src/coach";
import { type Conversation, type ConversationAI, readConversation } from "../src/conversation";
import type { Lesson } from "../src/domain";
import { serve } from "../src/server";
import { atomicJson, Store } from "../src/store";
import { noSavedLogin } from "./fakes";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

test("会話ログと質問APIは認証・入力・重複実行を検証し、保存した履歴を返す", async () => {
  const root = mkdtempSync(join(tmpdir(), "dmm-conversation-server-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store(root);
  store.merge({
    id: "test",
    date: "2026-11-02",
    teacher: "Teacher",
    topic: "",
    attended: true,
    phase: "done",
    reviewed: [],
    audio: { file: "audio/test.mp3", seconds: 10, origin: "2026-11-02T00:00:00Z" },
    tracks: ["Teacher", "Student"].map((role) => ({
      id: role,
      role: role as "Teacher" | "Student",
      start: "2026-11-02T00:00:00Z",
      mime: "audio/webm",
      chunks: [],
    })),
  });
  store.save();
  mkdirSync(store.path("work", "test"));
  writeFileSync(store.path("audio", "test.mp3"), "cached audio");
  for (const role of ["teacher", "student"])
    writeFileSync(store.path("work", "test", `${role}.mp3`), "cached audio");
  let gate = Promise.withResolvers<void>();
  let fail = false;
  let calls = 0;
  const ask: ConversationAI = async (request) => {
    calls++;
    if (request.schema.name === "conversation-answer") expect(request.model).toBe("gemini-budget");
    await gate.promise;
    if (fail) throw new Error("AI unavailable");
    return JSON.stringify({
      status: "SUCCESS",
      response:
        request.schema.name === "conversation-answer"
          ? { text: "短い返し方です。", examples: [], referenceIds: ["teacher-0-0"] }
          : { segments: [{ start: 1, end: 2, text: "hidden-dialogue" }] },
    });
  };
  const companion = new Companion(store, "gemini-test", noSavedLogin, "gemini-budget", {
    ask,
    clips: async () => [{ file: store.path("work", "test", "student.mp3"), start: 0, seconds: 10 }],
  });
  const { server, url } = serve(companion, 0);
  cleanups.push(() => {
    void server.stop(true);
  });
  const base = new URL(url);
  const path = `${base.origin}/api/lessons/test/conversation`;
  const headers = { "x-companion-token": base.hash.slice(1), "Content-Type": "application/json" };
  const post = (target: string, body: unknown, extra: Record<string, string> = {}) =>
    fetch(target, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  expect((await fetch(path, { method: "POST" })).status).toBe(401);
  expect((await post(path, {}, { Origin: "https://attacker.test" })).status).toBe(403);
  expect((await fetch(path.replace("/test/", "/missing/"), { headers })).status).toBe(404);
  const empty = await fetch(path, { headers });
  expect(empty.headers.get("Cache-Control")).toBe("no-store");
  expect(await empty.json()).toEqual({});
  expect((await post(`${path}/teacher-0-0/questions`, { question: "Meaning?" })).status).toBe(409);
  expect(calls).toBe(0);
  expect((await post(path, {})).status).toBe(202);
  expect((await post(path, {})).status).toBe(409);
  const pending = await (await fetch(path, { headers })).json();
  expect(pending.task.busy).toBe(true);
  gate.resolve();
  await companion.idle();
  const saved = (await (await fetch(path, { headers })).json()) as { conversation: Conversation };
  expect(saved.conversation.segments).toHaveLength(2);
  expect(calls).toBe(2);
  expect(await (await fetch(`${base.origin}/api/library`, { headers })).text()).not.toContain(
    "hidden-dialogue",
  );
  for (const body of [{ question: " " }, { question: "a".repeat(2001) }, { question: 42 }, null])
    expect((await post(`${path}/teacher-0-0/questions`, body)).status).toBe(400);
  expect((await post(`${path}/missing/questions`, { question: "Meaning?" })).status).toBe(404);
  expect(calls).toBe(2);
  gate = Promise.withResolvers<void>();
  expect((await post(`${path}/teacher-0-0/questions`, { question: "Meaning?" })).status).toBe(202);
  expect((await post(`${path}/student-0-0/questions`, { question: "Other?" })).status).toBe(409);
  gate.resolve();
  await companion.idle();
  expect(
    readConversation(new Store(root), "test")?.segments.find((s) => s.id === "teacher-0-0")?.questions[0]
      ?.question,
  ).toBe("Meaning?");
  fail = true;
  expect((await post(`${path}/teacher-0-0/questions`, { question: "More?" })).status).toBe(202);
  await companion.idle();
  const failed = await (await fetch(path, { headers })).json();
  expect(failed.task).toMatchObject({ busy: false, error: "AI unavailable", segmentId: "teacher-0-0" });
  expect(
    failed.conversation.segments.find((s: { id: string }) => s.id === "teacher-0-0").questions,
  ).toHaveLength(1);
  expect(companion.status.busy).toBe(false);
  fail = false;
  expect((await post(`${path}/teacher-0-0/questions`, { question: "More?" })).status).toBe(202);
  await companion.idle();
  expect(
    readConversation(store, "test")?.segments.find((s) => s.id === "teacher-0-0")?.questions,
  ).toHaveLength(2);
  const beforeRepeat = calls;
  const repeated = await post(`${path}/teacher-0-0/questions`, { question: "More?" });
  expect(repeated.status).toBe(202);
  await companion.idle();
  expect(calls).toBe(beforeRepeat + 1);
  expect(
    readConversation(store, "test")?.segments.find((s) => s.id === "teacher-0-0")?.questions,
  ).toHaveLength(3);
});

/**
 * A recorded lesson with Groq set up and, unless `learner` is false, the learner transcribed by Groq, as
 * the measurement after a review leaves it, and a companion whose teacher transcripts come from `transcriber`.
 */
function groqLesson(transcriber: (store: Store, lesson: Lesson) => Promise<void>, learner = true) {
  const root = mkdtempSync(join(tmpdir(), "dmm-conversation-groq-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store(root);
  store.merge({
    id: "test",
    date: "2026-11-02",
    teacher: "Teacher",
    topic: "",
    attended: true,
    phase: "done",
    reviewed: [],
    audio: { file: "audio/test.mp3", seconds: 10, origin: "2026-11-02T00:00:00Z" },
    tracks: ["Teacher", "Student"].map((role) => ({
      id: role,
      role: role as "Teacher" | "Student",
      start: "2026-11-02T00:00:00Z",
      mime: "audio/webm",
      chunks: [],
    })),
  });
  store.save();
  mkdirSync(store.path("work", "test"));
  writeFileSync(store.path("audio", "test.mp3"), "cached audio");
  for (const role of ["teacher", "student"])
    writeFileSync(store.path("work", "test", `${role}.mp3`), "cached audio");
  atomicJson(join(root, "groq.json"), { version: 1, apiKey: "gsk_test", savedAt: "2026-11-02T00:00:00Z" });
  if (learner)
    atomicJson(store.path("analyses", "test.learner.json"), {
      model: "whisper-large-v3-turbo",
      transcribedAt: "2026-11-02T00:00:00Z",
      transcript: "I like tennis.",
      segments: [{ id: "student-line-0", start: 4, end: 6, text: "I like tennis." }],
      origin: "2026-11-02T00:00:00Z",
      seconds: 10,
    });
  const asked: string[] = [];
  const companion = new Companion(
    store,
    "gemini-test",
    noSavedLogin,
    "gemini-test",
    {
      ask: async (request) => {
        asked.push(request.schema.name);
        return JSON.stringify({
          status: "SUCCESS",
          response: { segments: [{ start: 4, end: 6, text: "I like tennis." }] },
        });
      },
      clips: async () => [{ file: store.path("work", "test", "student.mp3"), start: 0, seconds: 10 }],
    },
    undefined,
    transcriber,
  );
  return { store, companion, asked };
}

/** Writes a one-line teacher transcript the way Groq's transcriber does. */
async function groqTranscript(store: Store, lesson: Lesson) {
  atomicJson(store.path("analyses", `${lesson.id}.teacher.json`), {
    model: "whisper-large-v3-turbo",
    transcribedAt: "2026-11-02",
    lines: [{ at: 1, text: "Do you like sports?" }],
  });
  lesson.teacherTranscript = { model: "whisper-large-v3-turbo", transcribedAt: "2026-11-02", lines: 1 };
}

test("Groqを設定済みなら、会話ログは講師のGroqの書き起こしと保存済みの受講者の書き起こしで作り、Geminiに頼まない", async () => {
  const { store, companion, asked } = groqLesson(groqTranscript);
  companion.startConversation("test");
  await companion.idle();
  expect(companion.conversationTask?.error).toBe("");
  expect(asked).toEqual([]);
  expect(readConversation(store, "test")?.segments.map((s) => [s.role, s.text])).toEqual([
    ["Teacher", "Do you like sports?"],
    ["Student", "I like tennis."],
  ]);
});

test("Groqが失敗したら受講者の発言だけで会話ログを作り、講師側は追加待ちにして理由を残す", async () => {
  const { store, companion, asked } = groqLesson(async () => {
    throw new Error("Groqの利用上限に達しました。");
  });
  companion.startConversation("test");
  await companion.idle();
  expect(asked).toEqual([]);
  expect(companion.conversationTask?.error).toContain("Groqの利用上限に達しました。");
  expect(store.lesson("test").teacherTranscriptError).toBe("Groqの利用上限に達しました。");
  const saved = readConversation(store, "test");
  expect(saved?.segments.map((s) => s.role)).toEqual(["Student"]);
  expect(saved?.pendingRoles).toEqual(["Teacher"]);
});

test("受講者の書き起こしがまだなく、Groqで講師も受講者も書き起こせなければ、会話ログを作らずに理由を表示する", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response("invalid key", { status: 401 })) as unknown as typeof fetch;
  cleanups.push(() => {
    globalThis.fetch = original;
  });
  const { store, companion, asked } = groqLesson(async () => {
    throw new Error("Groqの利用上限に達しました。");
  }, false);
  companion.startConversation("test");
  await companion.idle();
  expect(asked).toEqual([]);
  expect(companion.conversationTask?.error).not.toBe("");
  expect(store.lesson("test").teacherTranscriptError).toBe("Groqの利用上限に達しました。");
  expect(readConversation(store, "test")).toBeUndefined();
});

test("ボタンで講師の書き起こし中に会話ログを作っても、Groqには1回だけ送る", async () => {
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const { store, companion } = groqLesson(async (s, lesson) => {
    calls++;
    await gate.promise;
    await groqTranscript(s, lesson);
  });
  expect(companion.transcribe(["test"])).toBe(1);
  companion.startConversation("test");
  await Bun.sleep(300);
  gate.resolve();
  await companion.idle();
  expect(calls).toBe(1);
  expect(companion.conversationTask?.error).toBe("");
  expect(readConversation(store, "test")?.segments.map((s) => s.role)).toEqual(["Teacher", "Student"]);
});

test("ローカルAPIの認証・Origin検証と音声Range配信", async () => {
  const root = mkdtempSync(join(tmpdir(), "dmm-server-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store(root);
  store.saveCredentials({ bearer: "Bearer private-credential" });
  await Bun.write(store.path("audio", "test.mp3"), new Uint8Array([0, 1, 2, 3, 4, 5]));
  store.merge({
    id: "test",
    date: "2026-01-01",
    teacher: "Teacher",
    topic: "",
    attended: true,
    tracks: [],
    phase: "idle",
    reviewed: [],
    audio: { file: "audio/test.mp3", seconds: 1, origin: "2026-01-01" },
  });
  const { server, url } = serve(new Companion(store, "gemini-test", noSavedLogin, "gemini-test"), 0);
  cleanups.push(() => {
    void server.stop(true);
  });
  const base = new URL(url);
  const headers = { "x-companion-token": base.hash.slice(1) };
  expect((await fetch(`${base.origin}/api/library`)).status).toBe(401);
  expect(
    (
      await fetch(`${base.origin}/api/sync`, {
        method: "POST",
        headers: { ...headers, Origin: "https://attacker.test" },
      })
    ).status,
  ).toBe(403);
  const library = await fetch(`${base.origin}/api/library`, { headers });
  expect(library.status).toBe(200);
  expect(await library.text()).not.toContain("private-credential");
  const audio = await fetch(`${base.origin}/api/lessons/test/audio`, {
    headers: { ...headers, Range: "bytes=2-4" },
  });
  expect(audio.status).toBe(206);
  expect(audio.headers.get("Content-Range")).toBe("bytes 2-4/6");
  expect([...new Uint8Array(await audio.arrayBuffer())]).toEqual([2, 3, 4]);
  expect(
    (await fetch(`${base.origin}/api/lessons/test/audio`, { headers: { ...headers, Range: "bytes=20-30" } }))
      .status,
  ).toBe(416);
  expect((await fetch(`${base.origin}/api/setup`, { method: "POST", headers, body: "{}" })).status).toBe(400);
  expect(statSync(store.path("credentials.json")).mode & 0o777).toBe(0o600);
  expect(statSync(root).mode & 0o777).toBe(0o700);
});

test("表現のお気に入りを登録・解除して保存し、不正な番号は拒否する", async () => {
  const root = mkdtempSync(join(tmpdir(), "dmm-server-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store(root);
  const expression = {
    kind: "expression",
    at: null,
    original: "It is good",
    improved: "It sounds great.",
    meaning: "いいね",
    explanation: "相づち",
    practice: "That sounds great.",
    confidence: "high",
  } as const;
  store.merge({
    id: "test",
    date: "2026-01-01",
    teacher: "Teacher",
    topic: "",
    attended: true,
    tracks: [],
    phase: "done",
    reviewed: [],
    feedback: {
      source: "native_audio",
      title: "Practice",
      summary: "Summary",
      speakerIdentification: "Identified",
      strengths: ["Clear"],
      focus: ["Tense"],
      expressions: [expression, expression],
      nextLesson: ["Practice"],
      uncertainties: [],
    },
  });
  const { server, url } = serve(new Companion(store, "gemini-test", noSavedLogin, "gemini-test"), 0);
  cleanups.push(() => {
    void server.stop(true);
  });
  const base = new URL(url);
  const headers = { "x-companion-token": base.hash.slice(1), "Content-Type": "application/json" };
  const favorite = (body: unknown) =>
    fetch(`${base.origin}/api/lessons/test/favorite`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

  expect((await favorite({ index: 1, favorite: true })).status).toBe(200);
  expect((await favorite({ index: 1, favorite: true })).status).toBe(200);
  expect(new Store(root).lesson("test").favorites).toEqual([1]);
  const exported = (await (await fetch(`${base.origin}/api/export`, { headers })).json()) as {
    lessons: { favorites: number[] }[];
  };
  expect(exported.lessons[0]?.favorites).toEqual([1]);

  expect((await favorite({ index: 2, favorite: true })).status).toBe(400);
  expect((await favorite({ index: -1, favorite: true })).status).toBe(400);
  expect((await favorite({ index: 0, favorite: "yes" })).status).toBe(400);
  expect((await favorite({ index: 1, favorite: false })).status).toBe(200);
  expect(new Store(root).lesson("test").favorites).toEqual([]);
});

test("自分で書いた表現をお気に入りとして追加し、編集・削除して保存し、書き出しにも含める", async () => {
  const root = mkdtempSync(join(tmpdir(), "dmm-server-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store(root);
  const { server, url } = serve(new Companion(store, "gemini-test", noSavedLogin, "gemini-test"), 0);
  cleanups.push(() => {
    void server.stop(true);
  });
  const base = new URL(url);
  const headers = { "x-companion-token": base.hash.slice(1), "Content-Type": "application/json" };
  const send = (path: string, method: string, body?: unknown) =>
    fetch(`${base.origin}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const added = await send("/api/expressions", "POST", {
    kind: "sentence",
    text: " It can be. ",
    meaning: "そういうこともある",
    memo: "",
  });
  expect(added.status).toBe(201);
  const { id } = (await added.json()) as { id: string };
  expect(new Store(root).library.ownExpressions).toEqual([
    {
      id,
      kind: "sentence",
      text: "It can be.",
      meaning: "そういうこともある",
      memo: "",
      createdAt: expect.any(String),
      reviewed: false,
      favorite: true,
    },
  ]);
  const blank = { kind: "sentence", text: "  ", meaning: "", memo: "" };
  expect((await send("/api/expressions", "POST", blank)).status).toBe(400);
  expect((await send("/api/expressions", "POST", { ...blank, text: "Hi.", kind: "advice" })).status).toBe(
    400,
  );

  expect(
    (await send(`/api/expressions/${id}`, "POST", { kind: "word", memo: "交通事故の話で", favorite: false }))
      .status,
  ).toBe(200);
  expect((await send(`/api/expressions/${id}`, "POST", { reviewed: true })).status).toBe(200);
  expect(new Store(root).library.ownExpressions?.[0]).toMatchObject({
    kind: "word",
    text: "It can be.",
    memo: "交通事故の話で",
    favorite: false,
    reviewed: true,
  });
  expect((await send(`/api/expressions/${id}`, "POST", { text: "" })).status).toBe(400);
  expect((await send(`/api/expressions/${id}`, "POST", { id: "other" })).status).toBe(400);
  const exported = (await (await send("/api/export", "GET")).json()) as { ownExpressions: { id: string }[] };
  expect(exported.ownExpressions.map((e) => e.id)).toEqual([id]);

  expect((await send(`/api/expressions/${id}`, "DELETE")).status).toBe(200);
  expect(new Store(root).library.ownExpressions).toEqual([]);
  expect((await send(`/api/expressions/${id}`, "POST", { reviewed: false })).status).toBe(404);
});

test("振り返りのアドバイスをお気に入りとしてノートに残し、外して保存し、書き出しにも含める", async () => {
  const root = mkdtempSync(join(tmpdir(), "dmm-server-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store(root);
  store.merge({
    id: "test",
    date: "2026-01-01",
    teacher: "Teacher",
    topic: "",
    attended: true,
    tracks: [],
    phase: "done",
    reviewed: [],
    feedback: {
      source: "native_audio",
      title: "Practice",
      summary: "Summary",
      speakerIdentification: "Identified",
      strengths: ["Clear"],
      focus: ["三単現の -s を意識する"],
      expressions: [],
      nextLesson: ["対比のフレーズを使ってみる"],
      uncertainties: [],
    },
    assessment: {
      source: "native_audio",
      criteria: criteria.map((criterion) => ({
        criterion,
        evidence: "根拠",
        level: "B1" as const,
        nextStep: `${criterion} を伸ばす練習`,
      })),
      overall: { rationale: "全体", level: "B1" },
      caveats: [],
      model: "gemini-test",
      assessedAt: "2026-01-01",
    },
  });
  const { server, url } = serve(new Companion(store, "gemini-test", noSavedLogin, "gemini-test"), 0);
  cleanups.push(() => {
    void server.stop(true);
  });
  const base = new URL(url);
  const headers = { "x-companion-token": base.hash.slice(1), "Content-Type": "application/json" };
  const send = (path: string, method: string, body?: unknown) =>
    fetch(`${base.origin}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const keep = (text: string, lessonId = "test") => send("/api/advice", "POST", { lessonId, text });

  const kept = await keep("三単現の -s を意識する");
  expect(kept.status).toBe(201);
  const { id } = (await kept.json()) as { id: string };
  expect(new Store(root).library.savedAdvice).toEqual([
    {
      id,
      lessonId: "test",
      from: "focus",
      text: "三単現の -s を意識する",
      savedAt: expect.any(String),
      favorite: true,
    },
  ]);
  const again = await keep("三単現の -s を意識する");
  expect(again.status).toBe(200);
  expect(((await again.json()) as { id: string }).id).toBe(id);
  expect((await keep("対比のフレーズを使ってみる")).status).toBe(201);
  expect((await keep("fluency を伸ばす練習")).status).toBe(201);
  expect((await keep("振り返りにない助言")).status).toBe(404);
  expect((await keep("三単現の -s を意識する", "other")).status).toBe(404);
  expect((await send("/api/advice", "POST", { lessonId: "test", text: "x", from: "focus" })).status).toBe(
    400,
  );

  expect((await send(`/api/advice/${id}`, "POST", { favorite: false })).status).toBe(200);
  expect(new Store(root).library.savedAdvice?.[0]?.favorite).toBe(false);
  expect((await send(`/api/advice/${id}`, "POST", { text: "書き換え" })).status).toBe(400);
  const exported = (await (await send("/api/export", "GET")).json()) as { savedAdvice: { from: string }[] };
  expect(exported.savedAdvice.map((a) => a.from)).toEqual(["focus", "nextLesson", "fluency"]);

  expect((await send(`/api/advice/${id}`, "DELETE")).status).toBe(200);
  expect(new Store(root).library.savedAdvice?.map((a) => a.from)).toEqual(["nextLesson", "fluency"]);
  expect((await send(`/api/advice/${id}`, "DELETE")).status).toBe(404);
});

test("先生の発言の書き起こしは振り返りの途中でも受け付け、1件ずつ進めて失敗を残す", async () => {
  const root = mkdtempSync(join(tmpdir(), "dmm-server-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store(root);
  const recorded = (id: string, role: "Teacher" | "Student" = "Teacher") => ({
    id,
    date: "2026-01-01",
    teacher: "Teacher",
    topic: "",
    attended: true,
    tracks: [{ id: `${id}-${role}`, role, start: "2026-01-01T00:00:00Z", mime: "", chunks: [] }],
    phase: "idle" as const,
    reviewed: [],
    audio: { file: `audio/${id}.mp3`, seconds: 60, origin: "2026-01-01T00:00:00Z" },
  });
  store.merge(recorded("a"));
  store.merge(recorded("b"));
  store.merge({ ...recorded("unrestored"), audio: undefined });
  store.merge(recorded("learner", "Student"));
  const finish: (() => void)[] = [];
  const companion = new Companion(
    store,
    "gemini-test",
    noSavedLogin,
    "gemini-test",
    undefined,
    undefined,
    (_, lesson) =>
      new Promise<void>((resolve, reject) => {
        finish.push(() => {
          if (lesson.id === "b") return reject(new Error("GroqのAPIキーが無効です。"));
          lesson.teacherTranscript = {
            model: "whisper-large-v3-turbo",
            transcribedAt: "2026-01-01",
            lines: 1,
          };
          resolve();
        });
      }),
  );
  const { server, url } = serve(companion, 0);
  cleanups.push(() => {
    void server.stop(true);
  });
  const base = new URL(url);
  const headers = { "x-companion-token": base.hash.slice(1), "Content-Type": "application/json" };
  const transcribe = (ids: unknown) =>
    fetch(`${base.origin}/api/transcribe`, { method: "POST", headers, body: JSON.stringify({ ids }) });
  const transcription = async () =>
    ((await (await fetch(`${base.origin}/api/library`, { headers })).json()) as { transcription: unknown })
      .transcription;
  const settled = async (calls: number) => {
    while (finish.length < calls || (calls === 0 && companion.transcription.queue.length)) await Bun.sleep(5);
  };

  companion.status.busy = true; // a review is being written
  const response = await transcribe(["a", "b", "unrestored", "learner"]);
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ queued: 3 });
  expect(await transcription()).toEqual({ queue: ["a", "b", "unrestored"] });
  expect(finish).toHaveLength(1);
  finish[0]?.();
  await settled(2);
  expect(await transcription()).toEqual({ queue: ["b", "unrestored"] });
  finish[1]?.();
  await settled(0);
  expect(store.lesson("a").teacherTranscript?.lines).toBe(1);
  expect(store.lesson("b").teacherTranscriptError).toBe("GroqのAPIキーが無効です。");
  // A recording no review has restored is restored before transcribing; this one cannot be, so Groq is never asked.
  expect(store.lesson("unrestored").teacherTranscriptError).toBeDefined();
  expect(finish).toHaveLength(2);

  expect(await (await transcribe(["a"])).json()).toEqual({ queued: 0 });
  expect(await (await transcribe(["b"])).json()).toEqual({ queued: 1 });
  expect(store.lesson("b").teacherTranscriptError).toBeUndefined();
  await settled(3);
  finish[2]?.();
  await settled(0);
  expect((await transcribe("a")).status).toBe(400);
  expect((await transcribe(["../a"])).status).toBe(400);
});
