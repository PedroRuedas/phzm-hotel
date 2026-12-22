import { describe, expect, it } from 'vitest';

import { scrubEvent } from '@/server/observability/scrub';

describe('scrubEvent', () => {
  it('remove cabeçalhos, cookies, corpo, query string, usuário e breadcrumbs', () => {
    const event = scrubEvent({
      request: {
        url: 'https://phzm.com.br/pre-checkin/token-secreto',
        headers: { cookie: 'better-auth.session=abc', 'x-forwarded-for': '200.1.2.3' },
        cookies: { session: 'abc' },
        data: { cpf: '123.456.789-00' },
        query_string: 'email=hospede@exemplo.com',
        env: { REMOTE_ADDR: '200.1.2.3' },
      },
      user: { email: 'dono@hotel.com', ip_address: '200.1.2.3' },
      breadcrumbs: [{ message: 'GET /pre-checkin/token-secreto' }],
      contexts: {
        nextjs: { request_path: '/pre-checkin/token-secreto', router_path: '/pre-checkin/[token]' },
      },
    });

    expect(event.request).toEqual({ url: '/pre-checkin/[token]' });
    expect(event.user).toBeUndefined();
    expect(event.breadcrumbs).toBeUndefined();
    expect(event.contexts?.nextjs).toEqual({
      request_path: '/pre-checkin/[token]',
      router_path: '/pre-checkin/[token]',
    });
  });

  it('sem padrão de rota, o caminho real não sai', () => {
    const event = scrubEvent({
      request: { url: 'https://phzm.com.br/pagar/token' },
      contexts: { nextjs: { request_path: '/pagar/token' } },
    });

    expect(event.request?.url).toBe('[removido]');
    expect(event.contexts?.nextjs?.request_path).toBe('[removido]');
  });

  it('evento sem requisição (worker) passa sem mudar o resto', () => {
    const event = scrubEvent({ tags: { queue: 'billing.tick' }, user: { id: 'u1' } } as {
      tags: Record<string, string>;
      user?: unknown;
    });

    expect(event).toEqual({ tags: { queue: 'billing.tick' } });
  });

  it('mensagem de exceção do Prisma vira [removido] (copia argumentos como telefone)', () => {
    const event = scrubEvent({
      exception: {
        values: [
          {
            type: 'PrismaClientValidationError',
            value: 'Invalid `prisma.guest.create()` invocation: phone: "+5511999990000"',
          },
        ],
      },
    });

    expect(event.exception?.values?.[0]?.value).toBe('[removido]');
    expect(event.exception?.values?.[0]?.type).toBe('PrismaClientValidationError');
  });

  it('mensagem acima de 300 caracteres vira [removido]; curta passa', () => {
    const event = scrubEvent({
      exception: {
        values: [
          { type: 'Error', value: 'a'.repeat(301) },
          { type: 'Error', value: 'FNRH_400_cpf' },
          { type: 'Error', value: 'b'.repeat(300) },
        ],
      },
    });

    expect(event.exception?.values?.map((v) => v.value)).toEqual([
      '[removido]',
      'FNRH_400_cpf',
      'b'.repeat(300),
    ]);
  });
});
