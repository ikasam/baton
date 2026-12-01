// A write that cannot be short: `FsFile.write` may accept fewer bytes than given (a full disk,
// a signal), and a caller that ignores the count would report a whole batch as written.

export interface Writer {
  write(p: Uint8Array): Promise<number>;
}

/** Write every byte of `buf`, looping over short writes; throws if the writer makes no progress. */
export async function writeAll(w: Writer, buf: Uint8Array): Promise<void> {
  let at = 0;
  while (at < buf.length) {
    const n = await w.write(buf.subarray(at));
    if (!(n > 0)) {
      throw new Error(`short write: wrote ${at} of ${buf.length} bytes, then no progress`);
    }
    at += n;
  }
}
