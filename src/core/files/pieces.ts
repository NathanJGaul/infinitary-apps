import { constants } from "node:fs";
import { open } from "node:fs/promises";

/** One base64 piece of a file sent in pieces, and where it sits in the whole. */
export type FilePiece = { data: string; offset: number; size: number };

/**
 * Writes one piece of a file sent in pieces at its offset in `file`, made
 * with `mode` when absent and never through a link. A task's evidence,
 * source and handed files, a card's recording, and a working copy's seed,
 * artifact and bundle are received with it, on the home and on a computer
 * that runs work alike (docs/helper.md, "A new feature"). Refused before any
 * byte is written: a piece that runs past the whole's size, or one that
 * starts past what the file holds (a gap, as after a restart lost the
 * earlier pieces). A short
 * write is written on until the piece is whole. The piece that completes the
 * file is flushed to disk before it answers complete; the caller checks the
 * whole's digest and moves it to its name.
 */
export async function writePiece(
  file: string,
  piece: FilePiece,
  what: string,
  mode = 0o600,
): Promise<{ held: number; complete: boolean }> {
  const bytes = Buffer.from(piece.data, "base64");
  const handle = await open(
    file,
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
    mode,
  );
  try {
    const before = (await handle.stat()).size;
    if (piece.offset + bytes.length > piece.size)
      throw new Error(`That piece runs past the ${what}'s end.`);
    if (piece.offset > before)
      throw new Error(`The ${what}'s pieces are incomplete: an earlier piece is missing.`);
    let written = 0;
    while (written < bytes.length) {
      const result = await handle.write(
        bytes,
        written,
        bytes.length - written,
        piece.offset + written,
      );
      if (!result.bytesWritten) throw new Error(`The ${what} could not be written.`);
      written += result.bytesWritten;
    }
    const held = (await handle.stat()).size;
    const complete = held === piece.size;
    if (complete) await handle.sync();
    return { held, complete };
  } finally {
    await handle.close();
  }
}
