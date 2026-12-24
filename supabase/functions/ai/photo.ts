// Prüft ein Foto am Inhalt statt an der Angabe der App.

const MAX_BYTES = 1_500_000;
const MAX_SIDE = 1568;
/** So viele Abschnitte darf der Kopf haben. Fotos vom iPhone haben unter 20. */
const MAX_SEGMENTS = 200;

/** Ein JPEG in erlaubter Größe? Die Maße bestimmen die Kosten, deshalb kommen sie aus dem Kopf der Datei. */
export function isPhoto(base64: string): boolean {
  if (base64.length > Math.ceil(MAX_BYTES / 3) * 4 || base64.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return false;
  const size = jpegSize(base64);
  return size !== null && Math.min(...size) > 0 && Math.max(...size) <= MAX_SIDE;
}

/** Dekodiert nur diese Stelle: Das ganze Foto kostet zu viel der 2 s Rechenzeit, die ein Worker hat. */
function bytesAt(base64: string, at: number, count: number): Uint8Array {
  const raw = atob(base64.slice(Math.floor(at / 3) * 4, Math.ceil((at + count) / 3) * 4));
  return Uint8Array.from(raw, (char) => char.charCodeAt(0)).subarray(at % 3, at % 3 + count);
}

/** Höhe und Breite aus dem ersten SOF-Abschnitt. Null, wenn es kein lesbares JPEG ist. */
function jpegSize(base64: string): [number, number] | null {
  const start = bytesAt(base64, 0, 2);
  if (start[0] !== 0xff || start[1] !== 0xd8) return null;
  let at = 2;
  for (let segment = 0; segment < MAX_SEGMENTS; segment++) {
    const head = bytesAt(base64, at, 9);
    if (head.length < 9 || head[0] !== 0xff) return null;
    const view = new DataView(head.buffer, head.byteOffset);
    const marker = head[1]!;
    if (marker === 0xff) { // Füllbyte
      at += 1;
      continue;
    }
    // SOF0 bis SOF15 ohne DHT (C4), JPG (C8) und DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return [view.getUint16(5), view.getUint16(7)];
    }
    at += 2 + view.getUint16(2);
  }
  return null;
}
