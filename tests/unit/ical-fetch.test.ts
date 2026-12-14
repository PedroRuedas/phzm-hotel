import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  IcalFetchError,
  fetchIcal,
  isBlockedAddress,
  normalizeIcalUrl,
} from '@/modules/ical/fetch';

describe('isBlockedAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fe80::1',
    'fc00::1',
    'fd12:3456::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:10.0.0.1',
    'nao-e-ip',
  ])('bloqueia %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each(['8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700::1111', '::ffff:8.8.8.8'])(
    'libera %s',
    (ip) => {
      expect(isBlockedAddress(ip)).toBe(false);
    },
  );
});

describe('normalizeIcalUrl', () => {
  it('normaliza esquema e host e mantém caminho e query', () => {
    const a = normalizeIcalUrl('  HTTPS://Admin.Booking.COM/hotel/ical.html?t=AbC  ');
    expect(a.url).toBe('https://admin.booking.com/hotel/ical.html?t=AbC');
    expect(a.host).toBe('admin.booking.com');
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(normalizeIcalUrl('https://admin.booking.com/hotel/ical.html?t=AbC').hash).toBe(a.hash);
    expect(normalizeIcalUrl('https://admin.booking.com/hotel/ical.html?t=abc').hash).not.toBe(
      a.hash,
    );
  });

  it.each([
    'ftp://example.com/a.ics',
    'javascript:alert(1)',
    'https://user:senha@example.com/a.ics',
    'não é url',
    `https://example.com/${'a'.repeat(2048)}`,
  ])('recusa %s com INVALID_URL', (raw) => {
    expect(() => normalizeIcalUrl(raw)).toThrow(expect.objectContaining({ code: 'INVALID_URL' }));
  });

  it('aceita http (a recusa de http fica no download)', () => {
    expect(normalizeIcalUrl('http://example.com/a.ics').host).toBe('example.com');
  });
});

describe('fetchIcal', () => {
  let server: http.Server;
  let base: string;
  const handlers = new Map<string, http.RequestListener>();

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const handler = handlers.get(req.url ?? '');
      if (handler) return handler(req, res);
      res.statusCode = 404;
      res.end('nada');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    handlers.set('/ok.ics', (req, res) => {
      res.setHeader('x-ua', String(req.headers['user-agent']));
      res.end('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n');
    });
    handlers.set('/grande.ics', (_req, res) => {
      res.end('x'.repeat(2 * 1024 * 1024 + 1));
    });
    handlers.set('/lento.ics', () => {
      // nunca responde
    });
    for (let i = 0; i < 5; i++) {
      handlers.set(`/r${i}`, (_req, res) => {
        res.statusCode = 302;
        res.setHeader('location', `/r${i + 1}`);
        res.end();
      });
    }
    handlers.set('/r5', (_req, res) => res.end('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n'));
    handlers.set('/ate-ok', (_req, res) => {
      res.statusCode = 301;
      res.setHeader('location', '/ok.ics');
      res.end();
    });
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('http sem allowInsecure → INVALID_URL', async () => {
    await expect(fetchIcal(`${base}/ok.ics`, { allowInsecure: false })).rejects.toMatchObject({
      code: 'INVALID_URL',
    });
  });

  it('um host que resolve para qualquer IP bloqueado → BLOCKED_HOST, sem abrir conexão', async () => {
    let connections = 0;
    server.once('connection', () => {
      connections += 1;
    });
    await expect(
      fetchIcal('https://calendario.example.com/a.ics', {
        allowInsecure: false,
        lookup: async () => ['8.8.8.8', '127.0.0.1'],
      }),
    ).rejects.toMatchObject({ code: 'BLOCKED_HOST' });
    await expect(
      fetchIcal('https://169.254.169.254/latest/meta-data', { allowInsecure: false }),
    ).rejects.toMatchObject({ code: 'BLOCKED_HOST' });
    expect(connections).toBe(0);
  });

  it('com allowInsecure, baixa de um servidor local (200)', async () => {
    const body = await fetchIcal(`${base}/ok.ics`, { allowInsecure: true });
    expect(body).toContain('BEGIN:VCALENDAR');
  });

  it('404 → HTTP_404', async () => {
    await expect(fetchIcal(`${base}/nao-existe`, { allowInsecure: true })).rejects.toMatchObject({
      code: 'HTTP_404',
    });
  });

  it('corpo acima de 2 MB → TOO_LARGE', async () => {
    await expect(fetchIcal(`${base}/grande.ics`, { allowInsecure: true })).rejects.toMatchObject({
      code: 'TOO_LARGE',
    });
  });

  it('servidor que não responde → TIMEOUT', async () => {
    await expect(
      fetchIcal(`${base}/lento.ics`, { allowInsecure: true, timeoutMs: 200 }),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
  });

  it('segue até 3 redirecionamentos; o 4º → TOO_MANY_REDIRECTS', async () => {
    expect(await fetchIcal(`${base}/ate-ok`, { allowInsecure: true })).toContain('VCALENDAR');
    expect(await fetchIcal(`${base}/r2`, { allowInsecure: true })).toContain('VCALENDAR');
    await expect(fetchIcal(`${base}/r1`, { allowInsecure: true })).rejects.toMatchObject({
      code: 'TOO_MANY_REDIRECTS',
    });
  });

  it('redirecionamento para 169.254.169.254 → BLOCKED_HOST (checado de novo a cada salto)', async () => {
    const redirector = http.createServer((_req, res) => {
      res.statusCode = 302;
      res.setHeader('location', 'https://metadata.internal/latest');
      res.end();
    });
    await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
    const port = (redirector.address() as AddressInfo).port;
    try {
      await expect(
        fetchIcal(`http://calendario.example.com:${port}/a.ics`, {
          allowInsecure: true,
          lookup: async (host) =>
            host === 'metadata.internal' ? ['169.254.169.254'] : ['127.0.0.1'],
        }),
      ).rejects.toMatchObject({ code: 'BLOCKED_HOST' });
    } finally {
      await new Promise((resolve) => redirector.close(resolve));
    }
  });

  it('IcalFetchError traz o código', () => {
    expect(new IcalFetchError('TIMEOUT').code).toBe('TIMEOUT');
  });
});
