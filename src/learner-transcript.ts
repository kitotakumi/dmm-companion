import { speakerAudio, timeline } from "./audio";
import type { Lesson } from "./domain";
import { learnerWhisper, transcribeWithGroq } from "./groq";
import { speechRuns } from "./metrics";
import { atomicJson, type Store } from "./store";
import { silence, speechLines } from "./teacher-transcript";
import type { SpeechTranscript } from "./transcription";

// Whisper writes in the style of its prompt, and leaves out hesitations and repeated words unless the
// prompt has them. With these it writes the uh and um the speaking figures count, as they were said.
const style =
  "Um, I I think, uh, it's very, um, interesting. Uh, yeah. So, uh, I went to, um, Kyoto last week.";

/**
 * Transcribes the learner's track word for word with Groq's Whisper, hesitations and repetitions kept,
 * into the shared transcript the speaking figures and the conversation read (transcription.ts). Each line
 * is a sentence timed by Whisper on the track, which lies on the lesson recording's timeline.
 */
export async function transcribeLearner(
  store: Store,
  lesson: Lesson,
  apiKey: string,
): Promise<SpeechTranscript> {
  const audio = await speakerAudio(store, lesson, "Student");
  const [answer, heard] = await Promise.all([
    transcribeWithGroq(apiKey, audio, style, learnerWhisper),
    speechRuns(audio, silence),
  ]);
  // Groq's answer is kept, as the analyses' raw output is, so a surprising transcript can be inspected.
  atomicJson(store.path("work", lesson.id, "learner.groq.json"), answer);
  const lines = speechLines(answer, heard);
  if (!lines.length) throw new Error("受講者の発話を書き起こせませんでした。");
  const transcript: SpeechTranscript = {
    model: learnerWhisper,
    transcribedAt: new Date().toISOString(),
    transcript: lines.map((line) => line.text).join("\n"),
    segments: lines.map((line, i) => ({ id: `student-line-${i}`, ...line })),
    // The recording's alignment, so the transcript is made again if the recording is restored differently.
    origin: lesson.audio?.origin ?? timeline(lesson).origin,
    seconds: lesson.audio?.seconds,
  };
  atomicJson(store.path("analyses", `${lesson.id}.learner.json`), transcript);
  return transcript;
}
