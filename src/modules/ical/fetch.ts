/**
 * Download de um calendário externo com proteção contra SSRF: a URL vem do hotel e o
 * servidor é quem baixa, então nada de rede interna (metadados da nuvem, banco, admin).
 *
 * - só `https:` (com `ICAL_ALLOW_INSECURE`, também `http:` e loopback; dev e E2E);
 * - o host é resolvido antes e QUALQUER endereço privado, de loopback, link-local, CGNAT,
 *   multicast ou não especificado recusa o pedido; a conexão usa o IP já conferido (sem
 *   uma segunda resolução, o que evita DNS rebinding);
 * - até 3 redirecionamentos, cada um conferido de novo;
 * - 10 s no total e corpo de até 2 MB.
 */
import { createHash } from 'node:crypto';
import { promises as dns } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';

import { icalInsecureAllowed } from '@/env';

export type IcalFetchErrorCode =
  | 'INVALID_URL'
  | 'BLOCKED_HOST'
  | 'TIMEOUT'
  | 'TOO_LARGE'
  | 'TOO_MANY_REDIRECTS'
  | `HTTP_${number}`
  | 'NETWORK';

export class IcalFetchError extends Error {
  constructor(readonly code: IcalFetchErrorCode) {
    super(`Falha ao baixar o calendário (${code}).`);
    this.name = 'IcalFetchError';
  }
}

const MAX_URL_LENGTH = 2048;
const MAX_REDIRECTS = 3;

/** URL do calendário normalizada (esquema e host em minúsculas), o host e o SHA-256 dela. */
export function normalizeIcalUrl(raw: string): { url: string; host: string; hash: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_URL_LENGTH) {
    throw new IcalFetchError('INVALID_URL');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new IcalFetchError('INVALID_URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new IcalFetchError('INVALID_URL');
  }
  if (parsed.username || parsed.password || !parsed.hostname) {
    throw new IcalFetchError('INVALID_URL');
  }
  parsed.hash = '';
  const url = parsed.toString();
  return { url, host: parsed.hostname, hash: createHash('sha256').update(url).digest('hex') };
}

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, part) => acc * 256 + Number(part), 0);
}

const BLOCKED_V4: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

function inV4Range(ip: string, [base, bits]: [string, number]): boolean {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) >>> 0 === (ipv4ToInt(base) & mask) >>> 0;
}

/** Expande um IPv6 em 8 grupos de 16 bits (aceita o sufixo IPv4 de `::ffff:1.2.3.4`). */
function ipv6Groups(ip: string): number[] {
  let text = ip.toLowerCase();
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4) {
    const n = ipv4ToInt(v4[1]!);
    text = `${text.slice(0, -v4[1]!.length)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head = '', tail] = text.split('::');
  const left = head ? head.split(':') : [];
  const right = tail !== undefined && tail !== '' ? tail.split(':') : [];
  const fill = tail === undefined ? [] : Array(8 - left.length - right.length).fill('0');
  return [...left, ...fill, ...right].map((g) => parseInt(g, 16));
}

/** Endereço que um download de calendário nunca pode alcançar. Texto que não é IP: bloqueado. */
export function isBlockedAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return BLOCKED_V4.some((range) => inV4Range(ip, range));
  if (version !== 6) return true;
  const g = ipv6Groups(ip);
  if (g.length !== 8 || g.some((n) => Number.isNaN(n))) return true;
  const zeroPrefix = g.slice(0, 5).every((n) => n === 0);
  // IPv4 mapeado (::ffff:a.b.c.d): vale a regra do IPv4.
  if (zeroPrefix && g[5] === 0xffff) {
    const v4 = `${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`;
    return isBlockedAddress(v4);
  }
  if (g.every((n) => n === 0)) return true; // ::
  if (g.slice(0, 7).every((n) => n === 0) && g[7] === 1) return true; // ::1
  const first = g[0]!;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 (privado)
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)
  return false;
}

function isLoopback(ip: string): boolean {
  if (isIP(ip) === 4) return inV4Range(ip, ['127.0.0.0', 8]);
  const g = ipv6Groups(ip);
  if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) return g[6]! >> 8 === 127;
  return g.slice(0, 7).every((n) => n === 0) && g[7] === 1;
}

export interface FetchIcalDeps {
  /** Resolve o host em todos os endereços (padrão: DNS do sistema). */
  lookup?: (host: string) => Promise<string[]>;
  timeoutMs?: number;
  maxBytes?: number;
  /** Padrão: `icalInsecureAllowed()`. */
  allowInsecure?: boolean;
}

async function defaultLookup(host: string): Promise<string[]> {
  const records = await dns.lookup(host, { all: true, verbatim: true });
  return records.map((r) => r.address);
}

/** Confere esquema e endereços; devolve o IP com que a conexão vai ser feita. */
async function checkTarget(
  url: URL,
  allowInsecure: boolean,
  lookup: (host: string) => Promise<string[]>,
): Promise<string> {
  if (url.protocol !== 'https:' && !(allowInsecure && url.protocol === 'http:')) {
    throw new IcalFetchError('INVALID_URL');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = await lookup(host);
    } catch {
      throw new IcalFetchError('NETWORK');
    }
  }
  if (addresses.length === 0) throw new IcalFetchError('NETWORK');
  for (const address of addresses) {
    if (allowInsecure && isLoopback(address)) continue;
    if (isBlockedAddress(address)) throw new IcalFetchError('BLOCKED_HOST');
  }
  return addresses[0]!;
}

interface Hop {
  status: number;
  location: string | null;
  body: string;
}

function request(url: URL, address: string, maxBytes: number, signal: AbortSignal): Promise<Hop> {
  const client = url.protocol === 'https:' ? https : http;
  const family = isIP(address);
  return new Promise<Hop>((resolve, reject) => {
    const req = client.request(
      url,
      {
        method: 'GET',
        signal,
        headers: { 'User-Agent': 'PhzmHotel-iCal/1.0', Accept: 'text/calendar, */*' },
        // A conexão vai para o IP conferido; o host continua no SNI e no cabeçalho Host.
        lookup: (_host, options, callback) => {
          if ((options as { all?: boolean }).all) {
            (callback as (e: null, a: Array<{ address: string; family: number }>) => void)(null, [
              { address, family },
            ]);
          } else {
            callback(null, address, family);
          }
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          resolve({ status, location: res.headers.location ?? null, body: '' });
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new IcalFetchError(`HTTP_${status}`));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            req.destroy(new IcalFetchError('TOO_LARGE'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({ status, location: null, body: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/** Baixa o calendário. Erros sempre como `IcalFetchError` (o código vai para `lastError`). */
export async function fetchIcal(rawUrl: string, deps: FetchIcalDeps = {}): Promise<string> {
  const allowInsecure = deps.allowInsecure ?? icalInsecureAllowed();
  const lookup = deps.lookup ?? defaultLookup;
  const maxBytes = deps.maxBytes ?? 2 * 1024 * 1024;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? 10_000);
  try {
    let url = new URL(normalizeIcalUrl(rawUrl).url);
    for (let hop = 0; ; hop++) {
      const address = await checkTarget(url, allowInsecure, lookup);
      let result: Hop;
      try {
        result = await request(url, address, maxBytes, controller.signal);
      } catch (error) {
        if (error instanceof IcalFetchError) throw error;
        if (controller.signal.aborted) throw new IcalFetchError('TIMEOUT');
        throw new IcalFetchError('NETWORK');
      }
      if (result.location === null) return result.body;
      if (hop >= MAX_REDIRECTS) throw new IcalFetchError('TOO_MANY_REDIRECTS');
      try {
        url = new URL(normalizeIcalUrl(new URL(result.location, url).toString()).url);
      } catch {
        throw new IcalFetchError('INVALID_URL');
      }
    }
  } finally {
    clearTimeout(timer);
  }
}
