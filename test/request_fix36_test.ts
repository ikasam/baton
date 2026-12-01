// fix36: the lifecycle record holds several independent stop reasons; `away` and `return` never
// touch the others.

import { assertEquals } from "./deps.ts";
import { readLifecycleStop, readLifecycleStops } from "../src/log/lifecycle.ts";
import { releaseAway, writeLifecycleStop } from "../src/request/lifecycle_write.ts";
import { tempDir } from "./scratch_db.ts";

const seed = (dir: string, json: string) => Deno.writeTextFile(`${dir}/lifecycle.json`, json);

Deno.test("quota + away + return leaves quota active", async () => {
  const dir = await tempDir();
  try {
    await seed(dir, '{"kind":"quota"}');
    assertEquals(await writeLifecycleStop(dir, "away"), "quota");
    assertEquals(await readLifecycleStops(dir), ["quota", "away"]);
    assertEquals(await releaseAway(dir), { kept: "quota" });
    assertEquals(await readLifecycleStops(dir), ["quota"]);
    assertEquals(await readLifecycleStop(dir), "quota");
    // a second return has no away to release and keeps quota
    assertEquals(await releaseAway(dir), { kept: "quota" });
    assertEquals(await readLifecycleStop(dir), "quota");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("day_end + away is still refused; away then day_end keeps both, return keeps day_end", async () => {
  const dir = await tempDir();
  try {
    await writeLifecycleStop(dir, "day_end");
    assertEquals(await writeLifecycleStop(dir, "away"), "day_end");
    assertEquals(await readLifecycleStops(dir), ["day_end"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
  const dir2 = await tempDir();
  try {
    await writeLifecycleStop(dir2, "away");
    await writeLifecycleStop(dir2, "day_end");
    assertEquals(await readLifecycleStops(dir2), ["day_end", "away"]);
    assertEquals(await releaseAway(dir2), { kept: "day_end" });
    assertEquals(await readLifecycleStop(dir2), "day_end");
  } finally {
    await Deno.remove(dir2, { recursive: true });
  }
});

Deno.test("away alone is released and the record is removed; none when absent", async () => {
  const dir = await tempDir();
  try {
    assertEquals(await releaseAway(dir), "none");
    await writeLifecycleStop(dir, "away");
    assertEquals(await releaseAway(dir), "released");
    assertEquals(await readLifecycleStops(dir), []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("old single-kind files still read; the new file keeps a top-priority `kind`", async () => {
  const dir = await tempDir();
  try {
    await seed(dir, '{"kind":"day_end"}');
    assertEquals(await readLifecycleStop(dir), "day_end");
    await seed(dir, '{"kind":"away"}');
    assertEquals(await readLifecycleStops(dir), ["away"]);
    await seed(dir, '{"kind":"quota"}');
    await writeLifecycleStop(dir, "away");
    const rec = JSON.parse(await Deno.readTextFile(`${dir}/lifecycle.json`));
    assertEquals(rec.kind, "quota");
    assertEquals(rec.kinds, ["quota", "away"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
