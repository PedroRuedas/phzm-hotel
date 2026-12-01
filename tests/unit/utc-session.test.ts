import { describe, expect, it } from 'vitest';

import { withUtcSession } from '@/server/db/utc-session';

// O `pg` (pg-connection-string) lê os parâmetros da URL via URL.searchParams,
// e um `options` na URL substitui o da configuração do Pool.
const options = (url: string) => new URL(url).searchParams.get('options');

describe('withUtcSession', () => {
  it('fixa TimeZone=UTC no parâmetro options da URL', () => {
    expect(options(withUtcSession('postgres://u:p@localhost:5432/db'))).toBe('-c TimeZone=UTC');
  });

  it('mantém options já presentes e põe UTC por último (o último -c vence)', () => {
    const url = withUtcSession(
      'postgres://u:p@localhost:5432/db?options=-c%20statement_timeout%3D5000&sslmode=require',
    );
    expect(options(url)).toBe('-c statement_timeout=5000 -c TimeZone=UTC');
    expect(new URL(url).searchParams.get('sslmode')).toBe('require');
  });

  it('preserva credenciais, host e banco', () => {
    const url = new URL(withUtcSession('postgres://user:p%40ss%2Fw@db.example.com:6543/app'));
    expect(decodeURIComponent(url.password)).toBe('p@ss/w');
    expect(url.host).toBe('db.example.com:6543');
    expect(url.pathname).toBe('/app');
  });
});
