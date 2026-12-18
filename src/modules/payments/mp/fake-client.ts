import {
  MpError,
  type CreatePixInput,
  type MpClient,
  type MpErrorCode,
  type MpPayment,
  type MpRefund,
  type MpRefundStatus,
  type MpTokens,
} from './client';

export type FakeMpCall = { method: keyof MpClient; accessToken: string | null; args: unknown[] };

/**
 * MP em memória: usado pelos testes e, com `MP_FAKE=1` fora de produção, pelo app em
 * desenvolvimento e nos E2E. Respeita a idempotência (mesma chave devolve o mesmo objeto) e
 * registra as chamadas em `calls`.
 */
export class FakeMp implements MpClient {
  readonly calls: FakeMpCall[] = [];
  readonly payments = new Map<string, MpPayment>();
  readonly refunds = new Map<string, MpRefund & { paymentId: string }>();
  private readonly pixByKey = new Map<string, MpPayment>();
  private readonly refundByKey = new Map<string, MpRefund>();
  private failures: MpErrorCode[] = [];
  private seq: number;
  /** Id MP do vendedor devolvido por `exchangeCode`, `refresh` e `me`. */
  sellerUserId = '900100';
  sellerNickname: string | null = 'HOTEL_TESTE';
  liveMode = false;

  /**
   * `idBase`: primeiro id menos um. Os ids do pagamento da assinatura são únicos no banco
   * inteiro (`subscription_payment.provider_payment_id`), então cada teste usa uma faixa própria.
   */
  constructor(opts: { idBase?: number } = {}) {
    this.seq = opts.idBase ?? 0;
  }

  private record(method: keyof MpClient, accessToken: string | null, ...args: unknown[]): void {
    this.calls.push({ method, accessToken, args });
    const code = this.failures.shift();
    if (code) {
      const status = { UNAUTHORIZED: 401, NOT_FOUND: 404, BAD_REQUEST: 400, UNAVAILABLE: 503 }[
        code
      ];
      throw new MpError(code, status, `Falha simulada: ${code}`);
    }
  }

  private nextId(): string {
    this.seq += 1;
    return String(1_000_000 + this.seq);
  }

  private tokens(): MpTokens {
    const n = this.nextId();
    return {
      accessToken: `FAKE-AT-${n}`,
      refreshToken: `FAKE-RT-${n}`,
      expiresInSeconds: 15_552_000,
      userId: this.sellerUserId,
      publicKey: `FAKE-PK-${n}`,
      liveMode: this.liveMode,
    };
  }

  callsTo(method: keyof MpClient): FakeMpCall[] {
    return this.calls.filter((c) => c.method === method);
  }

  /** A próxima chamada (de qualquer método) falha com este código; chamadas seguidas empilham. */
  failNext(code: MpErrorCode): void {
    this.failures.push(code);
  }

  approve(id: string): MpPayment {
    return this.mutate(id, 'approved');
  }

  reject(id: string): MpPayment {
    return this.mutate(id, 'rejected');
  }

  expire(id: string): MpPayment {
    return this.mutate(id, 'cancelled');
  }

  private mutate(id: string, status: MpPayment['status']): MpPayment {
    const p = this.payments.get(id);
    if (!p) throw new MpError('NOT_FOUND', 404, `Pagamento falso ${id} não existe.`);
    const next = { ...p, status };
    this.payments.set(id, next);
    return next;
  }

  /** Muda o status de um estorno; ao aprovar o total, o pagamento vira `refunded`. */
  setRefundStatus(refundId: string, status: MpRefundStatus): MpRefund {
    const r = this.refunds.get(refundId);
    if (!r) throw new MpError('NOT_FOUND', 404, `Estorno falso ${refundId} não existe.`);
    const next = { ...r, status };
    this.refunds.set(refundId, next);
    const payment = this.payments.get(r.paymentId);
    if (
      payment &&
      status === 'approved' &&
      this.refundedCents(r.paymentId) >= payment.amountCents
    ) {
      this.mutate(r.paymentId, 'refunded');
    }
    return next;
  }

  private refundedCents(paymentId: string): number {
    let sum = 0;
    for (const r of this.refunds.values()) {
      if (r.paymentId === paymentId && r.status !== 'rejected' && r.status !== 'cancelled') {
        sum += r.amountCents;
      }
    }
    return sum;
  }

  async exchangeCode(i: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<MpTokens> {
    this.record('exchangeCode', null, i);
    return this.tokens();
  }

  async refresh(refreshToken: string): Promise<MpTokens> {
    this.record('refresh', null, refreshToken);
    return this.tokens();
  }

  async me(accessToken: string): Promise<{ userId: string; nickname: string | null }> {
    this.record('me', accessToken);
    return { userId: this.sellerUserId, nickname: this.sellerNickname };
  }

  async createPix(accessToken: string, i: CreatePixInput): Promise<MpPayment> {
    this.record('createPix', accessToken, i);
    const existing = this.pixByKey.get(i.idempotencyKey);
    if (existing) return existing;
    const id = this.nextId();
    const payment: MpPayment = {
      id,
      status: 'pending',
      amountCents: i.amountCents,
      externalReference: i.externalReference,
      collectorId: this.sellerUserId,
      qrCode: `00020126FAKEPIX${id}`,
      qrCodeBase64: Buffer.from(`fake-qr-${id}`).toString('base64'),
      dateOfExpiration: i.expiresAt,
    };
    this.payments.set(id, payment);
    this.pixByKey.set(i.idempotencyKey, payment);
    return payment;
  }

  async getPayment(accessToken: string, id: string): Promise<MpPayment> {
    this.record('getPayment', accessToken, id);
    const p = this.payments.get(id);
    if (!p) throw new MpError('NOT_FOUND', 404, `Pagamento falso ${id} não existe.`);
    return p;
  }

  async cancelPayment(accessToken: string, id: string): Promise<MpPayment> {
    this.record('cancelPayment', accessToken, id);
    const p = this.payments.get(id);
    if (!p) throw new MpError('NOT_FOUND', 404, `Pagamento falso ${id} não existe.`);
    // Como no MP real, só pagamento ainda pendente pode ser cancelado.
    if (p.status !== 'pending')
      throw new MpError('BAD_REQUEST', 400, 'Só pagamento pendente cancela.');
    return this.mutate(id, 'cancelled');
  }

  async refund(
    accessToken: string,
    paymentId: string,
    i: { idempotencyKey: string; amountCents: number },
  ): Promise<MpRefund> {
    this.record('refund', accessToken, paymentId, i);
    const existing = this.refundByKey.get(i.idempotencyKey);
    if (existing) return existing;
    const p = this.payments.get(paymentId);
    if (!p) throw new MpError('NOT_FOUND', 404, `Pagamento falso ${paymentId} não existe.`);
    if (p.status !== 'approved')
      throw new MpError('BAD_REQUEST', 400, 'Só pagamento aprovado estorna.');
    if (i.amountCents <= 0 || this.refundedCents(paymentId) + i.amountCents > p.amountCents) {
      throw new MpError('BAD_REQUEST', 400, 'Estorno maior que o valor pago.');
    }
    const refund = { id: this.nextId(), status: 'approved' as const, amountCents: i.amountCents };
    this.refunds.set(refund.id, { ...refund, paymentId });
    this.refundByKey.set(i.idempotencyKey, refund);
    if (this.refundedCents(paymentId) >= p.amountCents) this.mutate(paymentId, 'refunded');
    return refund;
  }

  async getRefund(accessToken: string, paymentId: string, refundId: string): Promise<MpRefund> {
    this.record('getRefund', accessToken, paymentId, refundId);
    const refund = this.refunds.get(refundId);
    if (!refund || refund.paymentId !== paymentId)
      throw new MpError('NOT_FOUND', 404, 'Estorno falso não encontrado.');
    return refund;
  }
}
