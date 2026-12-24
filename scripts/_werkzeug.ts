// Gemeinsames für die Skripte. Zugang nur aus der Umgebung, der Schlüssel wird nie ausgegeben.
import { createClient } from "@supabase/supabase-js";

export function adminFromEnv() {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SECRET_KEY");
  if (!url || !key) fail("SUPABASE_URL und SUPABASE_SECRET_KEY müssen in der Umgebung stehen.");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

export function print(line: string): void {
  Deno.stdout.writeSync(new TextEncoder().encode(line + "\n"));
}

export function fail(line: string): never {
  Deno.stderr.writeSync(new TextEncoder().encode(line + "\n"));
  Deno.exit(1);
}
