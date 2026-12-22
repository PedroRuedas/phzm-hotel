/**
 * Tipos aceitos nas fotos de documento (§5.1.3). O tipo vem dos primeiros bytes, nunca do
 * `Content-Type` nem da extensão que o navegador manda.
 */
export const ACCEPTED_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'] as const;

export type AcceptedMime = (typeof ACCEPTED_MIMES)[number];

/** `null` em `pattern` = qualquer byte naquela posição. */
const SIGNATURES: { mime: AcceptedMime; pattern: (number | null)[] }[] = [
  { mime: 'image/jpeg', pattern: [0xff, 0xd8, 0xff] },
  { mime: 'image/png', pattern: [0x89, 0x50, 0x4e, 0x47] },
  // RIFF????WEBP
  {
    mime: 'image/webp',
    pattern: [0x52, 0x49, 0x46, 0x46, null, null, null, null, 0x57, 0x45, 0x42, 0x50],
  },
  // %PDF-
  { mime: 'application/pdf', pattern: [0x25, 0x50, 0x44, 0x46, 0x2d] },
];

/** O tipo pelos bytes mágicos, ou `null` (HEIC, texto, arquivo curto demais...). */
export function detectFileType(bytes: Uint8Array): AcceptedMime | null {
  for (const { mime, pattern } of SIGNATURES) {
    if (bytes.length < pattern.length) continue;
    if (pattern.every((byte, i) => byte === null || bytes[i] === byte)) return mime;
  }
  return null;
}
