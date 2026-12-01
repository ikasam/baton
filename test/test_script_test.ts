import { assert, assertEquals } from "./deps.ts";
import { testArgs } from "../scripts/test.ts";

Deno.test("test task: no empty --allow-write entry when BATON_TEST_BEADS_ROOT is unset", () => {
  for (const unset of [undefined, ""]) {
    const w = testArgs(unset).find((a) => a.startsWith("--allow-write="))!;
    assertEquals(w, "--allow-write=.scratch");
  }
  const set = testArgs("/some/root").find((a) => a.startsWith("--allow-write="))!;
  assertEquals(set, "--allow-write=.scratch,/some/root");
  assert(!testArgs(undefined).some((a) => a.endsWith(",")));
});
