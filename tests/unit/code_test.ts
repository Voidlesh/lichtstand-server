import { assertEquals, assertMatch } from "@std/assert";
import { hashCode, newCode } from "../../supabase/functions/_shared/code.ts";

Deno.test("Code: Form, nur erlaubte Zeichen, alle kommen vor", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 1000; i++) {
    const code = newCode();
    assertMatch(code, /^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$/);
    for (const char of code) seen.add(char);
  }
  assertEquals([...seen].sort().join(""), "-23456789ABCDEFGHJKMNPQRSTUVWXYZ");
});

Deno.test("Hash: Strich und Schreibweise sind egal", async () => {
  // printf ABCDEFGHJK | sha256sum
  const expected = "f57cbf1e3e471b25db4b8ad0844df41b2dae9c7d1944944d128e49294d412f66";
  assertEquals(await hashCode("ABCDE-FGHJK"), expected);
  assertEquals(await hashCode("abcdefghjk"), expected);
});
