/**
 * Lê o corpo da requisição até `maxBytes` bytes e devolve os bytes crus (nunca texto:
 * decodificar corromperia imagem e PDF; quem espera JSON decodifica com `TextDecoder`).
 * Acima do limite, declarado no `content-length` ou contado na leitura, para de ler e
 * devolve `null` (a rota responde 413). Sem corpo, bytes vazios.
 */
export async function readLimited(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
