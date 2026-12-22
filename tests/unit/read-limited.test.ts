import { describe, expect, it } from 'vitest';

import { readLimited } from '@/server/http/read-limited';

function post(body: BodyInit | null, headers: Record<string, string> = {}): Request {
  return new Request('http://localhost/x', { method: 'POST', body, headers });
}

/** Corpo em vários pedaços, sem content-length (como um upload em streaming). */
function streamed(chunks: number[][]): Request {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk));
      controller.close();
    },
  });
  return new Request('http://localhost/x', {
    method: 'POST',
    body: stream,
    // @ts-expect-error: `duplex` é exigido pelo undici para corpo em stream.
    duplex: 'half',
  });
}

describe('readLimited', () => {
  it('devolve os bytes exatos de um corpo binário', async () => {
    const bytes = await readLimited(post(new Uint8Array([0xff, 0xd8, 0xff])), 3);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(Array.from(bytes!)).toEqual([0xff, 0xd8, 0xff]);
  });

  it('acima do limite devolve null', async () => {
    expect(await readLimited(post(new Uint8Array([1, 2, 3, 4])), 3)).toBeNull();
  });

  it('content-length declarado acima do limite devolve null sem ler', async () => {
    const request = post(new Uint8Array([1]), { 'content-length': '10' });
    expect(await readLimited(request, 3)).toBeNull();
  });

  it('corpo em pedaços: junta tudo e para ao passar do limite', async () => {
    const ok = await readLimited(streamed([[1, 2], [3]]), 3);
    expect(Array.from(ok!)).toEqual([1, 2, 3]);
    expect(
      await readLimited(
        streamed([
          [1, 2],
          [3, 4],
        ]),
        3,
      ),
    ).toBeNull();
  });

  it('sem corpo devolve bytes vazios', async () => {
    const bytes = await readLimited(post(null), 3);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes!.byteLength).toBe(0);
  });
});
