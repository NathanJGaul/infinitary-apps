import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { expectBytesEqual } from "../../../tests/helpers/expectBytes";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { writePiece } from "./pieces";

// INF-8661 part 10: every computer receives a file sent in pieces through one
// receive that refuses a gap or an overrun and writes each piece whole.
const RECORDING = readFileSync("tests/fixtures/demo/moving-box.mp4");
const HALF = Math.floor(RECORDING.length / 2);

const piece = (from: number, to: number) => ({
  data: RECORDING.subarray(from, to).toString("base64"),
  offset: from,
  size: RECORDING.length,
});

describe("a file received in pieces", () => {
  it("is whole and unchanged once its last piece lands, made readable by its owner only", async () => {
    const file = join(scratchDir("pieces-"), "recording.mp4.partial");
    expect(await writePiece(file, piece(0, HALF), "recording")).toEqual({
      held: HALF,
      complete: false,
    });
    expect(await writePiece(file, piece(HALF, RECORDING.length), "recording")).toEqual({
      held: RECORDING.length,
      complete: true,
    });
    expectBytesEqual(readFileSync(file), RECORDING);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("refuses a piece after a gap, as when the earlier pieces were lost, before writing it", async () => {
    const file = join(scratchDir("pieces-"), "recording.mp4.partial");
    await expect(writePiece(file, piece(HALF, RECORDING.length), "recording")).rejects.toThrow(
      "The recording's pieces are incomplete: an earlier piece is missing.",
    );
    expect(statSync(file).size).toBe(0);
  });

  it("refuses a piece that runs past the whole's size before writing it", async () => {
    const dir = scratchDir("pieces-");
    const file = join(dir, "recording.mp4.partial");
    await writePiece(file, piece(0, HALF), "recording");
    const past = { ...piece(HALF, RECORDING.length), size: RECORDING.length - 1 };
    await expect(writePiece(file, past, "recording")).rejects.toThrow(
      "That piece runs past the recording's end.",
    );
    expect(statSync(file).size).toBe(HALF);
    expect(existsSync(join(dir, "recording.mp4"))).toBe(false);
  });
});
