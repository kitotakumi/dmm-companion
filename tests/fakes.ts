import type { SavedLogin } from "../src/saved-login";

export const noSavedLogin: SavedLogin = {
  available: false,
  remember: async () => {},
  recall: async () => undefined,
  forget: async () => {},
};

/** A WAV recording of a steady tone, `seconds` long, loud enough to count as speech. */
export function wave(seconds: number, amplitude = 1000) {
  const sampleRate = 8000;
  const size = seconds * sampleRate * 2;
  const buffer = Buffer.alloc(44 + size);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + size, 4);
  buffer.write("WAVEfmt ", 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(size, 40);
  for (let i = 0; i < size / 2; i++)
    buffer.writeInt16LE(Math.round(Math.sin((i * 220 * 2 * Math.PI) / sampleRate) * amplitude), 44 + i * 2);
  return buffer;
}
