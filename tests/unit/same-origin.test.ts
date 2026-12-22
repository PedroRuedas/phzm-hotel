import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { assertSameOrigin, CrossOriginError } from '@/server/http/same-origin';

const APP = 'https://app.phzm.com.br';

function req(headers: Record<string, string>): Request {
  return new Request(`${APP}/api/x`, { method: 'POST', headers });
}

describe('assertSameOrigin', () => {
  let previous: string | undefined;
  beforeEach(() => {
    previous = process.env.APP_URL;
    process.env.APP_URL = `${APP}/`;
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = previous;
  });

  it('Origin igual ao do APP_URL passa', () => {
    expect(() => assertSameOrigin(req({ origin: APP }))).not.toThrow();
  });

  it('Origin de outro site lança CrossOriginError', () => {
    expect(() => assertSameOrigin(req({ origin: 'https://evil.example' }))).toThrow(
      CrossOriginError,
    );
  });

  it('sem Origin e com Sec-Fetch-Site: same-origin passa', () => {
    expect(() => assertSameOrigin(req({ 'sec-fetch-site': 'same-origin' }))).not.toThrow();
  });

  it('Sec-Fetch-Site: cross-site lança mesmo com Origin igual', () => {
    expect(() => assertSameOrigin(req({ origin: APP, 'sec-fetch-site': 'cross-site' }))).toThrow(
      CrossOriginError,
    );
  });

  it('sem Origin e sem Sec-Fetch-Site lança', () => {
    expect(() => assertSameOrigin(req({}))).toThrow(CrossOriginError);
  });

  it('sem Origin e com Sec-Fetch-Site: same-site (subdomínio) lança', () => {
    expect(() => assertSameOrigin(req({ 'sec-fetch-site': 'same-site' }))).toThrow(
      CrossOriginError,
    );
  });

  it('Origin "null" lança', () => {
    expect(() => assertSameOrigin(req({ origin: 'null' }))).toThrow(CrossOriginError);
  });
});
