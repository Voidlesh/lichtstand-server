// Prüft ein Foto am Inhalt statt an der Angabe der App.

const MAX_BYTES = 1_500_000;
const MAX_SIDE = 1568;

/** Ein JPEG in erlaubter Größe? Die Maße bestimmen die Kosten, deshalb kommen sie aus dem Kopf der Datei. */
export function isPhoto(base64: string): boolean {
  if (base64.length > Math.ceil(MAX_BYTES / 3) * 4) return false;
  let raw: string;
  try {
    raw = atob(base64);
  } catch {
    return false;
  }
  const size = jpegSize(Uint8Array.from(raw, (char) => char.charCodeAt(0)));
  return size !== null && Math.min(...size) > 0 && Math.max(...size) <= MAX_SIDE;
}

/** Höhe und Breite aus dem ersten SOF-Abschnitt. Null, wenn es kein lesbares JPEG ist. */
function jpegSize(bytes: Uint8Array): [number, number] | null {
  const view = new DataView(bytes.buffer);
  if (bytes.length < 4 || view.getUint16(0) !== 0xffd8) return null;
  let at = 2;
  while (at + 9 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1]!;
    if (marker === 0xff) { // Füllbyte
      at += 1;
      continue;
    }
    // SOF0 bis SOF15 ohne DHT (C4), JPG (C8) und DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return [view.getUint16(at + 5), view.getUint16(at + 7)];
    }
    at += 2 + view.getUint16(at + 2);
  }
  return null;
}
