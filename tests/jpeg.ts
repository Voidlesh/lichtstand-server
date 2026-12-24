/** Kleinstes JPEG mit den gewünschten Maßen, aufgefüllt auf `bytes`. Nur der Kopf zählt. */
export function jpeg(width: number, height: number, bytes = 200): string {
  const head = [0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8];
  head.push(height >> 8, height & 255, width >> 8, width & 255, 1, 1, 0x11, 0);
  const data = new Uint8Array(bytes);
  data.set(head);
  let raw = "";
  for (let at = 0; at < data.length; at += 8192) raw += String.fromCharCode(...data.subarray(at, at + 8192));
  return btoa(raw);
}
