import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createConversation } from "../src/conversation";
import { measureSpeaking } from "../src/metrics";
import { Store } from "../src/store";
import { transcribeTeacher } from "../src/teacher-transcript";
import { ensureSpeech, readSpeech } from "../src/transcription";
import { wave } from "./fakes";

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "音声を各AI処理の作業フォルダ内に置き、短い話者録音を超えて空の区間を作らない",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "dmm-conversation-audio-"));
    try {
      const store = new Store(root);
      const lesson = store.merge({
        id: "test",
        date: "2026-11-02",
        teacher: "Tutor",
        topic: "",
        attended: true,
        phase: "done",
        reviewed: [],
        audio: { file: "audio/test.mp3", origin: "2026-11-02T00:00:00Z", seconds: 200 },
        tracks: ["Teacher", "Student"].map((role) => ({
          id: role,
          role: role as "Teacher" | "Student",
          start: "2026-11-02T00:00:00Z",
          mime: "audio/webm",
          chunks: [],
        })),
      });
      mkdirSync(store.path("work", lesson.id), { recursive: true });
      writeFileSync(store.path("work", lesson.id, "teacher.mp3"), wave(3.5));
      writeFileSync(store.path("work", lesson.id, "student.mp3"), wave(2.5));
      let calls = 0;
      const saved = await createConversation(store, lesson, "gemini-test", async (request) => {
        calls++;
        const inputs = JSON.parse(request.prompt.split("\n").at(-1) ?? "[]") as { file: string }[];
        const file = inputs[0]?.file;
        if (!file) throw new Error("Missing audio path");
        expect(dirname(file)).toBe(request.workDir);
        expect(await Bun.file(file).size).toBeGreaterThan(100);
        return JSON.stringify({
          status: "SUCCESS",
          response: { segments: [{ start: 0.2, end: 1.5, text: "Hello." }] },
        });
      });
      expect(calls).toBe(2);
      expect(saved.segments).toHaveLength(2);
      await measureSpeaking(store, lesson, "gemini-test", async () => {
        throw new Error("Unexpected duplicate transcription");
      });
      expect(lesson.metrics?.words).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))("無音だけの録音はAIに送らない", async () => {
  const root = mkdtempSync(join(tmpdir(), "dmm-silent-audio-"));
  try {
    const store = new Store(root);
    const lesson = store.merge({
      id: "silent",
      date: "2026-11-02",
      teacher: "Tutor",
      topic: "",
      attended: true,
      phase: "done",
      reviewed: [],
      audio: { file: "audio/silent.mp3", origin: "2026-11-02T00:00:00Z", seconds: 2 },
      tracks: [
        { id: "student", role: "Student", start: "2026-11-02T00:00:00Z", mime: "audio/webm", chunks: [] },
      ],
    });
    mkdirSync(store.path("work", lesson.id), { recursive: true });
    writeFileSync(store.path("work", lesson.id, "student.mp3"), wave(2, 0));
    const saved = await ensureSpeech(store, lesson, "Student", "gemini-test", async () => {
      throw new Error("Unexpected AI call for silence");
    });
    expect(saved.transcript).toBe("");
    expect(saved.segments).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A store with a Groq API key and a lesson whose learner track is `student` and teacher track 3 s of sound. */
function groqLesson(root: string, student: Buffer) {
  const store = new Store(root);
  writeFileSync(
    join(root, "groq.json"),
    JSON.stringify({ version: 1, apiKey: "gsk_test", savedAt: "2026-12-10T00:00:00.000Z" }),
  );
  const lesson = store.merge({
    id: "groq",
    date: "2026-12-10",
    teacher: "Tutor",
    topic: "",
    attended: true,
    phase: "done",
    reviewed: [],
    audio: { file: "audio/groq.mp3", origin: "2026-12-10T00:00:00Z", seconds: 3 },
    tracks: ["Teacher", "Student"].map((role) => ({
      id: role,
      role: role as "Teacher" | "Student",
      start: "2026-12-10T00:00:00Z",
      mime: "audio/webm",
      chunks: [],
    })),
  });
  mkdirSync(store.path("work", lesson.id), { recursive: true });
  writeFileSync(store.path("work", lesson.id, "teacher.mp3"), wave(3));
  writeFileSync(store.path("work", lesson.id, "student.mp3"), student);
  return { store, lesson };
}

/** Answers every request to Groq with `words`, keeping the forms sent. */
function groqAnswers(words: { word: string; start: number; end: number }[]): FormData[] {
  const sent: FormData[] = [];
  globalThis.fetch = (async (_input: string | URL, init?: RequestInit) => {
    if (init?.body instanceof FormData) sent.push(init.body);
    return Response.json({ words });
  }) as unknown as typeof fetch;
  return sent;
}

const noGemini = async (): Promise<string> => {
  throw new Error("Unexpected Gemini call for the learner");
};

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "GroqのAPIキーがあれば、受講者の発言はGroqが言い淀みも残して書き起こし、計測と会話で同じものを使う",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "dmm-groq-learner-"));
    const original = globalThis.fetch;
    try {
      const { store, lesson } = groqLesson(root, wave(2.5));
      const sent = groqAnswers([
        { word: "Um,", start: 0.1, end: 0.3 },
        { word: "I", start: 0.4, end: 0.5 },
        { word: "I", start: 0.5, end: 0.6 },
        { word: "think", start: 0.6, end: 0.9 },
        { word: "so.", start: 0.9, end: 1.2 },
        { word: "Uh,", start: 1.4, end: 1.6 },
        { word: "yes.", start: 1.6, end: 2 },
      ]);
      await measureSpeaking(store, lesson, "gemini-test", noGemini);
      expect(sent).toHaveLength(1);
      expect((sent[0]?.get("file") as File).name).toEndWith("student.mp3");
      expect(String(sent[0]?.get("prompt"))).toMatch(/\buh\b.*\bum\b/i);
      expect(lesson.metrics?.words).toBe(5);
      expect(lesson.metrics?.model).toBe("whisper-large-v3-turbo");
      expect(lesson.metrics?.fillersPerMinute).toBeCloseTo(2 / ((lesson.metrics?.learnerSeconds ?? 0) / 60));
      const saved = await ensureSpeech(store, lesson, "Student", "gemini-test", noGemini);
      expect(saved.model).toBe("whisper-large-v3-turbo");
      const conversation = await createConversation(store, lesson, "gemini-test", noGemini, undefined, [
        "Student",
      ]);
      expect(sent).toHaveLength(1);
      expect(conversation.segments.map((s) => [s.role, s.start, s.end, s.text])).toEqual([
        ["Student", 0.1, 1.2, "Um, I I think so."],
        ["Student", 1.4, 2, "Uh, yes."],
      ]);
    } finally {
      globalThis.fetch = original;
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "先生の発言はwhisper-large-v3、自分の発言はwhisper-large-v3-turboと、Groqの利用上限が別々のモデルで書き起こす",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "dmm-groq-models-"));
    const original = globalThis.fetch;
    try {
      const { store, lesson } = groqLesson(root, wave(2.5));
      const sent = groqAnswers([{ word: "Hello.", start: 0.1, end: 0.5 }]);
      await transcribeTeacher(store, lesson);
      await ensureSpeech(store, lesson, "Student", "gemini-test", noGemini);
      expect(sent.map((form) => [basename((form.get("file") as File).name), form.get("model")])).toEqual([
        ["teacher.mp3", "whisper-large-v3"],
        ["student.mp3", "whisper-large-v3-turbo"],
      ]);
      expect(lesson.teacherTranscript?.model).toBe("whisper-large-v3");
      expect(readSpeech(store, lesson, "Teacher")?.model).toBe("whisper-large-v3");
      expect(readSpeech(store, lesson, "Student")?.model).toBe("whisper-large-v3-turbo");
    } finally {
      globalThis.fetch = original;
      rmSync(root, { recursive: true, force: true });
    }
  },
);
