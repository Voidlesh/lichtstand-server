// Macht aus der Antwort von Claude das Ergebnis der Recherche: Absätze und die Quellen, die sie zitieren.
import type Anthropic from "@anthropic-ai/sdk";
import { MessageStream } from "@anthropic-ai/sdk/lib/MessageStream";
import { ApiError } from "../_shared/http.ts";
import type { Schema } from "../_shared/schema.ts";

export interface Research {
  paragraphs: string[];
  sources: { title?: string; url: string }[];
  is_cut: boolean;
  /** Claude hat auf Hilfe verwiesen. Das gilt auch, wenn der Text ohne Quelle wegfällt. */
  needs_help?: true;
}

export const NOTHING_FOUND: Research = { paragraphs: [], sources: [], is_cut: false };

/**
 * „112 g“ ist eine Menge. Nur als ganzes Wort in derselben Zeile, „112 gleich anrufen“ bleibt der Notruf.
 * Prozent und Zeiten fehlen mit Absicht: „112 Stunden am Tag erreichbar“.
 */
const UNITS = "[kmµμ]?g|[md]?l|kcal|kJ|[cmk]?m|bpm|mmHg|Watt|Schritten?|Gramm|Milligramm|Kalorien";
const AMOUNT = String.raw`[ \t\u00a0\u2000-\u200a\u202f]*(?:${UNITS})(?=[^\p{L}\p{M}\p{Cf}\d])`;
/** Steht so ein Wort kurz davor, ist die 112 nie eine Menge. */
const CALL = String.raw`(?:ruf|wähl|nummer|telefon|tel\.|notfall|notarzt)[^\n]{0,40}`;

/** Der Notruf und die TelefonSeelsorge, so wie research.md sie nennt, auch anders gegliedert. */
const HELP = new RegExp(
  String.raw`(?<!\d|\d[.,])112(?!\d|[.,]\d)(?:(?<=${CALL}112)|(?!${AMOUNT}))|telefonseelsorge|` +
    String.raw`0800[\s/\-]*111[\s/\-]*0[\s/\-]*(111|222)`,
  "iu",
);

/**
 * `text` ist alles, was Claude selbst geschrieben hat, auch wenn die Antwort mittendrin endet.
 * Eine Einheit ganz am Ende zählt nicht, dort kann das Wort abgeschnitten sein.
 */
export function pointsToHelp(text: string): boolean {
  return HELP.test(text);
}

/** Setzt die Ereignisse eines vollständigen Stroms mit dem Paket von Anthropic zur Nachricht zusammen. */
export async function messageOf(events: string[]): Promise<Anthropic.Message> {
  const lines = new Response(events.map((data) => data + "\n").join(""));
  return await MessageStream.fromReadableStream(lines.body!).finalMessage();
}

/** `form` ist die Form der Antwort aus dem Vertrag, von dort kommen alle Grenzen. */
export function researchOf(content: Anthropic.ContentBlock[], hasEnd: boolean, form: Schema): Research {
  const limits = form.properties!;
  const source = limits.sources!.items!.properties!;
  let isCut = !hasEnd;
  /** Gezählt in Codepunkten wie im Vertrag. */
  const shortened = (text: string, { maxLength = Infinity }: Schema) => {
    const letters = [...text];
    if (letters.length <= maxLength) return text;
    isCut = true;
    return letters.slice(0, maxLength).join("").trimEnd();
  };
  const first = <Item>(items: Item[], { maxItems = Infinity }: Schema) => {
    if (items.length > maxItems) isCut = true;
    return items.slice(0, maxItems);
  };

  // Davor steht nur, was Claude suchen will.
  const results = content.filter((block) => block.type === "web_search_tool_result");
  const texts = content.slice(content.lastIndexOf(results.at(-1)!) + 1).filter((block) =>
    block.type === "text"
  );

  const titles = new Map<string, string | null>();
  for (const citation of texts.flatMap(({ citations }) => citations ?? [])) {
    if (citation.type !== "web_search_result_location" || !isHttps(citation.url)) continue;
    // Eine gekürzte Adresse führt woanders hin.
    if ([...citation.url].length > (source.url!.maxLength ?? Infinity)) isCut = true;
    else if (!titles.has(citation.url)) titles.set(citation.url, citation.title);
  }
  if (titles.size === 0) {
    if (results.some((block) => !Array.isArray(block.content))) throw new ApiError("unavailable");
    return { ...NOTHING_FOUND, is_cut: isCut };
  }

  const paragraphs = texts.map(({ text }) => text).join("").split(/[\r\n]+/).map((line) => line.trim())
    .filter((line) => line !== "");
  const result = {
    paragraphs: first(paragraphs, limits.paragraphs!)
      .map((line) => shortened(line, limits.paragraphs!.items!)),
    sources: first([...titles], limits.sources!).map(([url, title]) => {
      const name = shortened(plain(title ?? ""), source.title!);
      return name === "" ? { url } : { title: name, url };
    }),
  };
  return { ...result, is_cut: isCut };
}

/** Titel sind fremder Text: ohne Steuer-, Richtungs- und andere versteckte Zeichen. */
function plain(title: string): string {
  // Das weiche Trennzeichen steht mitten im Wort, ein Zeilenumbruch dazwischen.
  return title.replace(/\p{Cf}/gu, "").replace(/[\p{C}\s]+/gu, " ").trim();
}

function isHttps(url: string): boolean {
  return URL.parse(url)?.protocol === "https:";
}
