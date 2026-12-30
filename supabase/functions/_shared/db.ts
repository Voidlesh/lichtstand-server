// Zugriff mit dem Secret Key. Nur für unsere Functions, nie mit dem Token des Nutzers.
import { createAdminClient } from "@supabase/server/core";
import { ApiError } from "./http.ts";
import type { AccountState, RequestKind, Usage } from "./quota.ts";

export interface ConnectionState {
  id: string;
  areas: string[];
  write_areas: string[];
  /** Steigt mit jeder Änderung der Rechte. */
  rights_number: number;
  /** Eigene Änderungen, die noch nicht übernommen sind. */
  pending: number;
  /** Schalter `mcp` aus oder Konto gesperrt. */
  paused: boolean;
}

/** Angenommen, schon vorhanden (`repeated`) oder der Grund, warum nicht. */
export type AddedChange =
  | { id: string; state: string; reason: string | null; repeated: boolean }
  | { code: "too_many"; wait: number }
  | { code: string; wait?: undefined };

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
      areas: {
        Row: {
          user_id: string;
          area: string;
          as_of: string;
          schema: number;
          payload: string;
          updated_at: string;
          journal_ended: boolean;
        };
        Insert: never;
        Update: never;
        Relationships: [];
      };
      connections: {
        Row: {
          id: string;
          user_id: string;
          client_id: string;
          name: string;
          redirect_uri: string;
          areas: string[];
          write_areas: string[];
          created_at: string;
          last_used: string | null;
          revoked_at: string | null;
        };
        Insert: never;
        /** Nur über `change_connection`. */
        Update: never;
        Relationships: [];
      };
      pairings: {
        Row: {
          user_id: string;
          id: string;
          state: "open" | "claimed" | "confirmed" | "approved" | "denied";
          expires_at: string;
          client_name: string | null;
          redirect_uri: string | null;
          reason: string | null;
        };
        Insert: never;
        Update: { state: "denied"; reason: "denied" };
        Relationships: [];
      };
      deleted_profiles: {
        Row: { profile: string; tried_at: string | null };
        Insert: { profile: string };
        Update: never;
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
      oauth_request: {
        Args: { p_authorization: string };
        Returns: { redirect_uri: string } | null;
      };
      start_pairing: { Args: { p_user: string; p_code_hash: string }; Returns: string };
      claim_pairing: {
        Args: {
          p_code_hash: string;
          p_authorization: string;
          p_address_allowed: boolean;
          p_number: number;
          p_poll_hash: string;
        };
        /** `claimed` oder ein Fehlercode. */
        Returns: string;
      };
      confirm_pairing: {
        Args: { p_user: string; p_number: number };
        Returns: { authorization_id: string } | { code: string };
      };
      approve_pairing: {
        Args: { p_pairing: string; p_areas: string[]; p_write_areas: string[]; p_redirect: string };
        Returns: boolean;
      };
      poll_pairing: {
        Args: { p_poll_hash: string };
        Returns:
          | { state: "approved"; user: string; id: string; redirect: string }
          | { state: string; reason?: string | null };
      };
      sharing_numbers: {
        Args: { p_user: string; p_areas: string[] };
        Returns: Record<string, number> | null;
      };
      save_area: {
        Args: {
          p_user: string;
          p_area: string;
          p_sharing: number;
          p_schema: number;
          p_as_of: string;
          p_payload: string;
        };
        Returns: boolean;
      };
      apple_ids: { Args: { p_user: string }; Returns: string[] };
      redeem_invite: {
        Args: { p_user: string; p_code_hash: string };
        Returns: { ok: true } | { ok: false; code: string; resets_at?: string };
      };
      profiles_to_delete: { Args: Record<never, never>; Returns: string[] };
      stop_sharing: { Args: { p_user: string; p_area?: string }; Returns: undefined };
      connection_state: {
        Args: { p_user: string; p_client: string; p_issued: string };
        Returns: ConnectionState | null;
      };
      /** Wartezeit in Sekunden, 0 heißt erlaubt, null getrennt. */
      count_call: { Args: { p_connection: string }; Returns: number | null };
      /** Ohne Bereiche: trennen. Falsch: Diese Verbindung gibt es nicht (mehr). */
      change_connection: {
        Args: { p_user: string; p_id: string; p_areas: string[] | null; p_write_areas: string[] | null };
        Returns: boolean;
      };
      note_read: { Args: { p_connection: string; p_area: string; p_as_of: string }; Returns: undefined };
      add_change: {
        Args: {
          p_connection: string;
          p_rights: number;
          p_id: string;
          p_action: string;
          p_area: string | null;
          p_args: string | null;
          p_fingerprint: string | null;
          p_undo: string | null;
          p_replaces: boolean;
        };
        Returns: AddedChange;
      };
      own_changes: {
        Args: { p_connection: string };
        Returns: {
          id: string;
          action: string;
          target: string | null;
          state: string;
          reason: string | null;
          created_at: string;
        }[];
      };
      waiting_changes: {
        Args: { p_user: string };
        Returns: {
          id: string;
          connection_id: string;
          action: string;
          /** Fehlt nur bei einer Rücknahme, dann steht `target` da. */
          args: string | null;
          target: string | null;
          base: string | null;
          created_at: string;
        }[];
      };
      report_change: {
        Args: { p_user: string; p_id: string; p_state: string; p_reason: string | null };
        Returns: "ok" | "not_found" | "closed";
      };
      unused_clients: { Args: Record<never, never>; Returns: string[] };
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
