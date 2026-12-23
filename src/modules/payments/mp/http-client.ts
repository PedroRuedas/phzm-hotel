import { z } from 'zod';

import {
  MpError,
  type AuthorizedPayment,
  type CreatePixInput,
  type CreatePreapprovalInput,
  type MpClient,
  type MpErrorCode,
  type MpPayment,
  type MpPaymentStatus,
  type MpRefund,
  type MpRefundStatus,
  type MpTokens,
  type Preapproval,
  type PreapprovalPatch,
} from './client';

const BASE_URL = 'https://api.mercadopago.com';
const TIMEOUT_MS = 8_000;
const REFUND_HEADERS = { 'X-Render-In-Process-Refunds': 'true' };
/** O Brasil não tem horário de verão desde 2019; o MP aceita `date_of_expiration` com offset. */
const BRT_OFFSET_MS = -3 * 3_600_000;

type Json = Record<string, unknown>;

function reais(cents: number): number {
  return cents / 100;
}

function toCents(value: unknown): number {
  return Math.round(Number(value) * 100);
}

function str(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/** `2026-12-09T12:30:00.000-03:00` (formato pedido pelo MP) a partir de um instante. */
function formatExpiration(date: Date): string {
  return `${new Date(date.getTime() + BRT_OFFSET_MS).toISOString().slice(0, -1)}-03:00`;
}

function codeFor(status: number): MpErrorCode {
  if (status === 401 || status === 403) return 'UNAUTHORIZED';
  if (status === 404) return 'NOT_FOUND';
  if (status >= 500 || status === 429) return 'UNAVAILABLE';
  return 'BAD_REQUEST';
}

function mapPayment(raw: Json): MpPayment {
  const poi = raw.point_of_interaction as { transaction_data?: Json } | undefined;
  const qr = poi?.transaction_data;
  const expires =
    typeof raw.date_of_expiration === 'string' ? new Date(raw.date_of_expiration) : null;
  return {
    id: String(raw.id),
    status: raw.status as MpPaymentStatus,
    amountCents: toCents(raw.transaction_amount),
    externalReference: str(raw.external_reference) || null,
    collectorId: str(raw.collector_id),
    qrCode: str(qr?.qr_code),
    qrCodeBase64: str(qr?.qr_code_base64),
    dateOfExpiration: expires && !Number.isNaN(expires.getTime()) ? expires : null,
  };
}

function mapTokens(raw: Json): MpTokens {
  return {
    accessToken: String(raw.access_token),
    refreshToken: str(raw.refresh_token),
    expiresInSeconds: Number(raw.expires_in),
    userId: String(raw.user_id),
    publicKey: str(raw.public_key),
    liveMode: raw.live_mode === true,
  };
}

function mapRefund(raw: Json): MpRefund {
  return {
    id: str(raw.id) ?? '',
    status: raw.status as MpRefundStatus,
    amountCents: toCents(raw.amount),
  };
}

/** Id do MP: às vezes número, às vezes texto. Vazio é recusado. */
const mpId = z.union([z.string().min(1), z.number().int().nonnegative()]).transform(String);

/** Data opcional do MP; texto ilegível vira `null`. */
const mpDate = z
  .string()
  .nullish()
  .transform((v) => {
    if (!v) return null;
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  });

/**
 * Só os campos usados. `z.object` descarta o resto: nada do cartão (`card_id`, `last_four_digits`,
 * `card_token_id`...) passa daqui. Resposta sem `id` ou com status desconhecido lança `ZodError`.
 */
const preapprovalSchema = z
  .object({
    id: mpId,
    status: z.enum(['pending', 'authorized', 'paused', 'cancelled']),
    external_reference: z.string().nullish(),
    init_point: z.string().nullish(),
    next_payment_date: mpDate,
    auto_recurring: z.object({
      frequency: z.number().int().positive(),
      frequency_type: z.enum(['months', 'days']),
      transaction_amount: z.number().nonnegative(),
    }),
  })
  .transform((raw): Preapproval => ({
    id: raw.id,
    status: raw.status,
    externalReference: raw.external_reference || null,
    initPoint: raw.init_point || null,
    nextPaymentDate: raw.next_payment_date,
    amountCents: toCents(raw.auto_recurring.transaction_amount),
    frequency: raw.auto_recurring.frequency,
    frequencyType: raw.auto_recurring.frequency_type,
  }));

const authorizedPaymentSchema = z
  .object({
    id: mpId,
    preapproval_id: mpId,
    status: z.enum(['scheduled', 'processed', 'recycling', 'cancelled']),
    transaction_amount: z.number().nonnegative(),
    debit_date: mpDate,
    payment: z.object({ id: mpId.nullish() }).nullish(),
  })
  .transform((raw): AuthorizedPayment => ({
    id: raw.id,
    preapprovalId: raw.preapproval_id,
    status: raw.status,
    paymentId: raw.payment?.id ?? null,
    amountCents: toCents(raw.transaction_amount),
    debitDate: raw.debit_date,
  }));

const authorizedPaymentSearchSchema = z.object({
  paging: z.object({ total: z.number().int().nonnegative() }).nullish(),
  results: z.array(authorizedPaymentSchema),
});

/** Cobranças pedidas por página na busca do preapproval (o MP pode devolver menos). */
const SEARCH_PAGE_LIMIT = 50;
/** Teto de páginas da busca: um `paging.total` errado do MP não prende a varredura. */
const SEARCH_MAX_PAGES = 20;

/**
 * Cliente `fetch` fino do Mercado Pago. Nunca registra token nem corpo de resposta: a mensagem
 * de erro leva só o código HTTP.
 */
export class HttpMpClient implements MpClient {
  /**
   * `oauth` só é preciso para `exchangeCode` e `refresh` (contas dos hotéis). O cliente da
   * conta da plataforma (assinatura) chama a API com o próprio token e passa sem ele (D2).
   */
  constructor(private readonly oauth?: { clientId: string; clientSecret: string }) {}

  private async call(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    opts: { token?: string; body?: Json; headers?: Record<string, string> } = {},
  ): Promise<Json> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      ...opts.headers,
    };
    let res: Response;
    try {
      res = await fetch(`${BASE_URL}${path}`, {
        method,
        headers,
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new MpError('UNAVAILABLE', 0, 'Mercado Pago indisponível (rede ou tempo esgotado).');
    }
    if (!res.ok) {
      throw new MpError(codeFor(res.status), res.status, `Mercado Pago respondeu ${res.status}.`);
    }
    try {
      return (await res.json()) as Json;
    } catch {
      throw new MpError('UNAVAILABLE', res.status, 'Resposta ilegível do Mercado Pago.');
    }
  }

  private oauthToken(body: Json): Promise<MpTokens> {
    if (!this.oauth) {
      return Promise.reject(new Error('Cliente do Mercado Pago sem credenciais OAuth.'));
    }
    return this.call('POST', '/oauth/token', {
      body: { client_id: this.oauth.clientId, client_secret: this.oauth.clientSecret, ...body },
    }).then(mapTokens);
  }

  exchangeCode(i: { code: string; codeVerifier: string; redirectUri: string }): Promise<MpTokens> {
    return this.oauthToken({
      grant_type: 'authorization_code',
      code: i.code,
      code_verifier: i.codeVerifier,
      redirect_uri: i.redirectUri,
    });
  }

  refresh(refreshToken: string): Promise<MpTokens> {
    return this.oauthToken({ grant_type: 'refresh_token', refresh_token: refreshToken });
  }

  async me(accessToken: string): Promise<{ userId: string; nickname: string | null }> {
    const raw = await this.call('GET', '/users/me', { token: accessToken });
    return { userId: String(raw.id), nickname: str(raw.nickname) };
  }

  async createPix(accessToken: string, i: CreatePixInput): Promise<MpPayment> {
    const raw = await this.call('POST', '/v1/payments', {
      token: accessToken,
      headers: { 'X-Idempotency-Key': i.idempotencyKey },
      body: {
        transaction_amount: reais(i.amountCents),
        description: i.description,
        payment_method_id: 'pix',
        date_of_expiration: formatExpiration(i.expiresAt),
        external_reference: i.externalReference,
        ...(i.notificationUrl ? { notification_url: i.notificationUrl } : {}),
        payer: {
          email: i.payer.email,
          first_name: i.payer.firstName,
          last_name: i.payer.lastName,
          identification: { type: i.payer.documentType, number: i.payer.document },
        },
      },
    });
    return mapPayment(raw);
  }

  async getPayment(accessToken: string, id: string): Promise<MpPayment> {
    return mapPayment(
      await this.call('GET', `/v1/payments/${encodeURIComponent(id)}`, { token: accessToken }),
    );
  }

  async cancelPayment(accessToken: string, id: string): Promise<MpPayment> {
    return mapPayment(
      await this.call('PUT', `/v1/payments/${encodeURIComponent(id)}`, {
        token: accessToken,
        body: { status: 'cancelled' },
      }),
    );
  }

  async refund(
    accessToken: string,
    paymentId: string,
    i: { idempotencyKey: string; amountCents: number },
  ): Promise<MpRefund> {
    const raw = await this.call('POST', `/v1/payments/${encodeURIComponent(paymentId)}/refunds`, {
      token: accessToken,
      headers: { ...REFUND_HEADERS, 'X-Idempotency-Key': i.idempotencyKey },
      body: { amount: reais(i.amountCents) },
    });
    return mapRefund(raw);
  }

  async getRefund(accessToken: string, paymentId: string, refundId: string): Promise<MpRefund> {
    const path = `/v1/payments/${encodeURIComponent(paymentId)}/refunds/${encodeURIComponent(refundId)}`;
    return mapRefund(await this.call('GET', path, { token: accessToken, headers: REFUND_HEADERS }));
  }

  async createPreapproval(accessToken: string, i: CreatePreapprovalInput): Promise<Preapproval> {
    const raw = await this.call('POST', '/preapproval', {
      token: accessToken,
      body: {
        reason: i.reason,
        external_reference: i.externalReference,
        payer_email: i.payerEmail,
        back_url: i.backUrl,
        status: 'pending',
        ...(i.notificationUrl ? { notification_url: i.notificationUrl } : {}),
        auto_recurring: {
          frequency: i.frequency,
          frequency_type: 'months',
          transaction_amount: reais(i.amountCents),
          currency_id: 'BRL',
          start_date: i.startDate.toISOString(),
        },
      },
    });
    return preapprovalSchema.parse(raw);
  }

  async getPreapproval(accessToken: string, id: string): Promise<Preapproval> {
    const raw = await this.call('GET', `/preapproval/${encodeURIComponent(id)}`, {
      token: accessToken,
    });
    return preapprovalSchema.parse(raw);
  }

  async updatePreapproval(
    accessToken: string,
    id: string,
    patch: PreapprovalPatch,
  ): Promise<Preapproval> {
    const raw = await this.call('PUT', `/preapproval/${encodeURIComponent(id)}`, {
      token: accessToken,
      body: {
        ...(patch.status ? { status: patch.status } : {}),
        ...(patch.amountCents !== undefined
          ? {
              auto_recurring: {
                transaction_amount: reais(patch.amountCents),
                currency_id: 'BRL',
              },
            }
          : {}),
      },
    });
    return preapprovalSchema.parse(raw);
  }

  async getAuthorizedPayment(accessToken: string, id: string): Promise<AuthorizedPayment> {
    const raw = await this.call('GET', `/authorized_payments/${encodeURIComponent(id)}`, {
      token: accessToken,
    });
    return authorizedPaymentSchema.parse(raw);
  }

  async searchAuthorizedPayments(
    accessToken: string,
    preapprovalId: string,
  ): Promise<AuthorizedPayment[]> {
    // Paginada: a primeira página sozinha deixa de fora as cobranças mais novas de um
    // preapproval com anos de uso. O offset avança pelo que veio (o MP pode limitar a página).
    const all: AuthorizedPayment[] = [];
    for (let page = 0; page < SEARCH_MAX_PAGES; page += 1) {
      const query = new URLSearchParams({
        preapproval_id: preapprovalId,
        offset: String(all.length),
        limit: String(SEARCH_PAGE_LIMIT),
      });
      const raw = await this.call('GET', `/authorized_payments/search?${query.toString()}`, {
        token: accessToken,
      });
      const { paging, results } = authorizedPaymentSearchSchema.parse(raw);
      all.push(...results);
      if (results.length === 0 || !paging || all.length >= paging.total) break;
    }
    return all;
  }
}
