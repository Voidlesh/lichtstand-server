// Zugriff mit dem Secret Key. Nur für unsere Functions, nie mit dem Token des Nutzers.
import { createAdminClient } from "@supabase/server/core";
import { ApiError } from "./http.ts";
import type { AccountState, RequestKind, Usage } from "./quota.ts";

/** Nur was unsere Functions wirklich ansprechen. Jede Migration ergänzt hier ihre Tabellen. */
type Database = {
  public: {
    Tables: {
      accounts: {
        Row: {
          user_id: string;
          last_seen: string;
          anthropic_profile: string | null;
          anthropic_pseudonym: string;
        };
        Insert: { user_id: string };
        Update: { last_seen?: string; anthropic_profile?: string | null };
        Relationships: [];
      };
    };
    Views: Record<never, never>;
    Functions: {
      account_state: { Args: { p_user: string }; Returns: AccountState | null };
      begin_request: {
        Args: { p_user: string; p_kind: RequestKind; p_model: string; p_images: number };
        Returns: { ok: true; id: string } | { ok: false; code: string; resets_at?: string };
      };
      finish_request: { Args: { p_id: string; p_usage: Usage }; Returns: undefined };
    };
  };
};

export const adminClient = () => createAdminClient<Database>();
export type Admin = ReturnType<typeof adminClient>;

/** Datenbankfehler werden zu `internal`, ihr Text geht nirgends hin. */
export function unwrap<T>(result: { data: T; error: null } | { data: unknown; error: object }): T {
  if (result.error) throw new ApiError("internal");
  return result.data as T;
}
