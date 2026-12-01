// A short write must not be reported as a complete append (the audit would advance its cursor
// past records that were never written).
import { assertEquals, assertRejects } from "@std/assert";
import { writeAll } from "../src/log/write_all.ts";

Deno.test("writeAll loops over short writes until every byte is written", async () => {
  const got: number[] = [];
  const w = {
    write: (p: Uint8Array) => {
      const n = Math.min(3, p.length); // accepts at most 3 bytes per call
      got.push(...p.subarray(0, n));
      return Promise.resolve(n);
    },
  };
  const data = new TextEncoder().encode("0123456789abc");
  await writeAll(w, data);
  assertEquals(new Uint8Array(got), data);
});

Deno.test("writeAll fails when the writer makes no progress", async () => {
  const w = { write: () => Promise.resolve(0) };
  await assertRejects(() => writeAll(w, new Uint8Array([1, 2, 3])), Error, "short write");
});
