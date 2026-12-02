import { expect, test } from "bun:test";
import { command } from "../src/process";

test("inputは標準入力に渡し、Windowsのコマンドラインに収まらない長さの日本語も届く", async () => {
  const input = `会話と質問 ${"あ".repeat(40_000)}`;
  const echoed = await command([process.execPath, "-e", "process.stdout.write(await Bun.stdin.text())"], {
    input,
  });
  expect(echoed).toBe(input);
});
