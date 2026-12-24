// Ändernde Werkzeuge der eigenen KI. Hier entsteht nur ein Auftrag für das iPhone: Keine Antwort behauptet, etwas sei
// geschehen, bevor das iPhone es gemeldet hat.
import type { ConnectionCaller } from "../_shared/auth.ts";
import type { Json } from "../_shared/body.ts";
import { addChange, addUndo, wholeSeconds } from "../_shared/changes.ts";
import type { ContractAction } from "../_shared/catalog.ts";
import { type AddedChange, unwrap } from "../_shared/db.ts";
import { Refusal } from "./filter.ts";
import { inWords } from "./words.ts";

const NOTES: Record<string, string> = {
  needs_confirmation: "Noch ist nichts geändert. Die Person muss es in Lichtstand bestätigen.",
  applied: "Auf dem iPhone übernommen.",
  rejected: "Nicht übernommen.",
  expired: "Verfallen: Das iPhone hat es 7 Tage lang nicht übernommen.",
  undone: "Wurde wieder zurückgenommen.",
};
/** Solange es wartet, je nach `confirmation` im Vertrag. */
const WAITING: Record<string, string> = {
  none: "Noch ist nichts geändert. Wird übernommen, sobald Lichtstand auf dem iPhone läuft.",
  always: "Noch ist nichts geändert. Sobald Lichtstand auf dem iPhone läuft, fragt es die Person.",
};
const MAY_ASK =
  "Noch ist nichts geändert. Es geht weiter, sobald Lichtstand auf dem iPhone läuft. Wenn nötig, fragt es dort die Person.";

/** Zu jeder Kennung, die das iPhone melden darf (`REPORTS`). */
export const REASONS: Record<string, string> = {
  overlap: "Zur selben Zeit gab es schon ein Training, jetzt zählen beide. Frag nach, ob es dasselbe war.",
  conflict: "Die Person hat das inzwischen selbst geändert. Lies die Werte neu.",
  unknown: "Diese Fassung von Lichtstand kennt die Aktion nicht. Die App muss aktualisiert werden.",
  invalid: "Die Angaben passen nicht zu dem, was auf dem iPhone steht.",
  not_shared: "Der Bereich ist nicht freigegeben.",
  not_found: "Eine der Kennungen gibt es nicht. Lies die Werte neu.",
  too_old: "Das ist zu lange her.",
  internal: "Auf dem iPhone ist etwas schiefgegangen.",
  not_allowed: "Das Recht, hier zu ändern, wurde entzogen.",
  expired: "Es hat zu lange gewartet.",
  declined: "Die Person hat es abgelehnt.",
};

const REFUSALS: Record<string, string> = {
  disconnected: "Diese Verbindung wurde getrennt.",
  rights_changed: "Die Rechte dieser Verbindung haben sich gerade geändert. Bitte nochmal.",
  not_allowed: "In diesem Bereich darfst du nichts ändern.",
  not_found: "Eine eigene Änderung mit dieser Kennung gibt es nicht.",
  ambiguous: "Die Kennung passt zu mehreren Änderungen. Bitte die ganze angeben.",
  is_undo: "Eine Rücknahme lässt sich nicht zurücknehmen.",
  cannot_undo_needs_confirmation:
    "Diese Änderung ist noch nicht übernommen. Ablehnen kann sie die Person in Lichtstand.",
  cannot_undo_undone: "Diese Änderung ist schon zurückgenommen.",
  cannot_undo_rejected: "Diese Änderung wurde nicht übernommen, es gibt nichts zurückzunehmen.",
  cannot_undo_expired: "Diese Änderung ist verfallen, es gibt nichts zurückzunehmen.",
  cannot_undo_discarded: "Diese Änderung wurde verworfen, es gibt nichts zurückzunehmen.",
  too_many_open: "Es warten schon 50 Änderungen. Bitte zuerst Lichtstand auf dem iPhone öffnen.",
};

/** Stand, wie ihn die KI sieht. */
function shown(state: string, reason: string | null, confirmation: string): Json {
  if (state === "discarded") return shown("rejected", "not_allowed", confirmation);
  const note = state === "waiting" ? WAITING[confirmation] ?? MAY_ASK : NOTES[state]!;
  return {
    state: state === "waiting" ? "waiting_for_iphone" : state,
    ...reason && { reason },
    note: [note, reason && REASONS[reason]].filter(Boolean).join(" "),
  };
}

export async function change(caller: ConnectionCaller, action: ContractAction, args: Json): Promise<string> {
  const isUndo = action.access === "original_change";
  if (!isUndo) requireCleanTexts(args);
  const added: AddedChange = isUndo
    ? await addUndo(caller, action.id, args.change_id as string)
    : await addChange(caller, action.id, action.area!, args);
  if ("code" in added) {
    if (added.wait !== undefined) {
      throw new Refusal(`Höchstens 100 Änderungen am Tag. Bitte in ${inWords(added.wait)} nochmal.`);
    }
    throw new Refusal(REFUSALS[added.code]!);
  }
  const { state, note, ...rest } = shown(added.state, added.reason, action.confirmation);
  return JSON.stringify({
    change_id: added.id,
    state,
    ...rest,
    note: added.repeated ? `Diese Änderung gab es eben schon, es ist keine zweite entstanden. ${note}` : note,
  });
}

/** Ohne Inhalte: Was in der Änderung stand, weiß der Server nach der Meldung des iPhones selbst nicht mehr. */
export async function ownChanges(
  { admin, connection }: ConnectionCaller,
  actions: ContractAction[],
): Promise<string> {
  const changes = unwrap(await admin.rpc("own_changes", { p_connection: connection.id }));
  return JSON.stringify({
    changes: changes.map(({ id, action, target, state, reason, created_at }) => {
      const confirmation = actions.find((known) => known.id === action)?.confirmation ?? "always";
      return {
        change_id: id,
        action,
        ...target && { undoes: target },
        created_at: wholeSeconds(created_at),
        ...shown(state, reason, confirmation),
      };
    }),
  });
}

/**
 * Wie `ActionSchema.isControl` in der App: Steuerzeichen, Zeilenumbrüche und alles Unsichtbare, was Text umdreht oder
 * versteckt. Halbe Bildzeichen machten auf dem iPhone die ganze Liste unlesbar. Der Inhalt selbst zählt nicht: Er ist
 * ein Name und wird nie ausgeführt.
 */
function requireCleanTexts(value: unknown): void {
  if (typeof value === "string") {
    if (/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value.replaceAll("\u200d", "")) || value.trim() === "") {
      throw new Refusal(
        "Texte dürfen nicht leer sein und keine Zeilenumbrüche oder Steuerzeichen enthalten.",
      );
    }
  } else if (typeof value === "object" && value !== null) Object.values(value).forEach(requireCleanTexts);
}
