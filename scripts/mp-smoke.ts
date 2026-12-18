import 'dotenv/config';

import { randomUUID } from 'node:crypto';

import { MpError } from '../src/modules/payments/mp/client';
import { HttpMpClient } from '../src/modules/payments/mp/http-client';

/**
 * Uso: `pnpm mp:smoke`. Cria um Pix de R$ 1,00 na conta de teste do MP (MP_TEST_ACCESS_TOKEN do
 * .env), confere que o QR veio, e cancela. Imprime só id, status e se há QR; nunca o token.
 */
async function main(): Promise<void> {
  const token = process.env.MP_TEST_ACCESS_TOKEN;
  if (!token) throw new Error('MP_TEST_ACCESS_TOKEN não definida no .env.');
  const mp = new HttpMpClient({ clientId: 'smoke', clientSecret: 'smoke' });

  const me = await mp.me(token);
  console.log(`conta MP: ${me.userId} (${me.nickname ?? 'sem apelido'})`);

  const id = randomUUID();
  const created = await mp.createPix(token, {
    idempotencyKey: id,
    amountCents: 100,
    description: 'Smoke test Phzm Hotel',
    expiresAt: new Date(Date.now() + 35 * 60_000),
    externalReference: id,
    notificationUrl: null,
    payer: {
      email: 'comprador.smoke@example.com',
      firstName: 'Teste',
      lastName: 'Smoke',
      documentType: 'CPF',
      document: '52998224725',
    },
  });
  console.log(
    `criado: id=${created.id} status=${created.status} qr=${created.qrCode ? 'sim' : 'nao'}`,
  );

  const cancelled = await mp.cancelPayment(token, created.id);
  console.log(`cancelado: id=${cancelled.id} status=${cancelled.status}`);
}

main().catch((err: unknown) => {
  // MpError só traz o código HTTP, nunca o token.
  console.error(
    err instanceof MpError ? `MpError ${err.code} (${err.status}): ${err.message}` : err,
  );
  process.exitCode = 1;
});
