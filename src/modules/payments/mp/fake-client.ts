import {
  MpError,
  type AuthorizedPayment,
  type CreatePixInput,
  type CreatePreapprovalInput,
  type MpClient,
  type MpErrorCode,
  type MpPayment,
  type MpRefund,
  type MpRefundStatus,
  type MpTokens,
  type Preapproval,
  type PreapprovalPatch,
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
  /** Assinaturas no cartão. O `payerEmail` não é guardado aqui: só aparece em `calls`. */
  readonly preapprovals = new Map<string, Preapproval>();
  readonly authorizedPayments = new Map<string, AuthorizedPayment>();
  private readonly autoAuthorizePreapproval: boolean;
  private readonly pixByKey = new Map<string, MpPayment>();
  private readonly refundByKey = new Map<string, MpRefund>();
  private failures: MpErrorCode[] = [];
  private seq: number;
  /** Id MP do vendedor devolvido por `exchangeCode`, `refresh` e `me`. */
  sellerUserId = '900100';
  sellerNickname: string | null = 'HOTEL_TESTE';
  liveMode = false;
  /** Cobranças por página na busca do preapproval (o MP devolve 20 por padrão). */
  searchPageSize = 20;

  /**
   * `idBase`: primeiro id menos um. Os ids do pagamento da assinatura são únicos no banco
   * inteiro (`subscription_payment.provider_payment_id`), então cada teste usa uma faixa própria.
   */
  /**
   * `autoAuthorizePreapproval`: o primeiro `getPreapproval` de um `pending` devolve `authorized`
   * (simula o checkout concluído). Só o fake do processo (`MP_FAKE=1`, E2E) liga; nos testes de
   * integração o `pending` fica até `fakeAuthorizePreapproval`.
   */
  constructor(opts: { idBase?: number; autoAuthorizePreapproval?: boolean } = {}) {
    this.seq = opts.idBase ?? 0;
    this.autoAuthorizePreapproval = opts.autoAuthorizePreapproval ?? false;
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

  private preapprovalOrThrow(id: string): Preapproval {
    const p = this.preapprovals.get(id);
    if (!p) throw new MpError('NOT_FOUND', 404, `Preapproval falso ${id} não existe.`);
    return p;
  }

  private setPreapproval(id: string, change: Partial<Preapproval>): Preapproval {
    const next = { ...this.preapprovalOrThrow(id), ...change };
    this.preapprovals.set(id, next);
    return next;
  }

  async createPreapproval(accessToken: string, i: CreatePreapprovalInput): Promise<Preapproval> {
    this.record('createPreapproval', accessToken, i);
    const preapproval: Preapproval = {
      id: this.nextId(),
      status: 'pending',
      externalReference: i.externalReference,
      // A "volta" do checkout vai direto à página da assinatura (`?cartao=retorno`).
      initPoint: i.backUrl,
      nextPaymentDate: i.startDate,
      amountCents: i.amountCents,
      frequency: i.frequency,
      frequencyType: 'months',
    };
    this.preapprovals.set(preapproval.id, preapproval);
    return preapproval;
  }

  async getPreapproval(accessToken: string, id: string): Promise<Preapproval> {
    this.record('getPreapproval', accessToken, id);
    const p = this.preapprovalOrThrow(id);
    if (p.status === 'pending' && this.autoAuthorizePreapproval) {
      return this.setPreapproval(id, { status: 'authorized' });
    }
    return p;
  }

  async updatePreapproval(
    accessToken: string,
    id: string,
    patch: PreapprovalPatch,
  ): Promise<Preapproval> {
    this.record('updatePreapproval', accessToken, id, patch);
    const p = this.preapprovalOrThrow(id);
    // Como no MP: depois de cancelado nada muda, e pausado não aceita valor novo.
    if (p.status === 'cancelled') {
      throw new MpError('BAD_REQUEST', 400, 'Preapproval cancelado não muda.');
    }
    if (p.status === 'paused' && patch.amountCents !== undefined) {
      throw new MpError('BAD_REQUEST', 400, 'Preapproval pausado não muda de valor.');
    }
    return this.setPreapproval(id, {
      ...(patch.status ? { status: patch.status } : {}),
      ...(patch.amountCents !== undefined ? { amountCents: patch.amountCents } : {}),
    });
  }

  async getAuthorizedPayment(accessToken: string, id: string): Promise<AuthorizedPayment> {
    this.record('getAuthorizedPayment', accessToken, id);
    const ap = this.authorizedPayments.get(id);
    if (!ap) throw new MpError('NOT_FOUND', 404, `Cobrança falsa ${id} não existe.`);
    return ap;
  }

  async searchAuthorizedPayments(
    accessToken: string,
    preapprovalId: string,
  ): Promise<AuthorizedPayment[]> {
    // Como o cliente HTTP: página a página até o total, uma chamada registrada por página.
    const matching = [...this.authorizedPayments.values()].filter(
      (a) => a.preapprovalId === preapprovalId,
    );
    const all: AuthorizedPayment[] = [];
    do {
      this.record('searchAuthorizedPayments', accessToken, preapprovalId, {
        offset: all.length,
        limit: this.searchPageSize,
      });
      all.push(...matching.slice(all.length, all.length + this.searchPageSize));
    } while (all.length < matching.length);
    return all;
  }

  /**
   * Só teste: o Dono concluiu o checkout do cartão. `nextPaymentDate`: o MP reancora as
   * recorrências na autorização (🟡, a confirmar no sandbox); sem ele, fica o `start_date`.
   */
  fakeAuthorizePreapproval(id: string, opts: { nextPaymentDate?: Date | null } = {}): Preapproval {
    return this.setPreapproval(id, {
      status: 'authorized',
      ...(opts.nextPaymentDate !== undefined ? { nextPaymentDate: opts.nextPaymentDate } : {}),
    });
  }

  /** Só teste: o MP cancelou o preapproval (ou o Dono cancelou pelo app do MP). */
  fakeCancelPreapproval(id: string): Preapproval {
    return this.setPreapproval(id, { status: 'cancelled' });
  }

  /**
   * Só teste: o MP cobra o cartão. `approved` → `processed` com `payment` `approved` do mesmo
   * valor; `rejected` → `processed` com `payment` `rejected`; `recycling` → em nova tentativa,
   * sem `payment`. `nextPaymentDate`: o `next_payment_date` que o preapproval passa a devolver
   * depois desta cobrança; sem ele, não muda (o padrão é o `start_date`, já passado, que o crédito
   * ignora).
   */
  fakeChargePreapproval(
    id: string,
    opts: { outcome: 'approved' | 'rejected' | 'recycling'; nextPaymentDate?: Date | null },
  ): AuthorizedPayment {
    const p = this.preapprovalOrThrow(id);
    if (opts.nextPaymentDate !== undefined) {
      this.setPreapproval(id, { nextPaymentDate: opts.nextPaymentDate });
    }
    let paymentId: string | null = null;
    if (opts.outcome !== 'recycling') {
      paymentId = this.nextId();
      this.payments.set(paymentId, {
        id: paymentId,
        status: opts.outcome,
        amountCents: p.amountCents,
        externalReference: p.externalReference,
        collectorId: this.sellerUserId,
        qrCode: null,
        qrCodeBase64: null,
        dateOfExpiration: null,
      });
    }
    const ap: AuthorizedPayment = {
      id: this.nextId(),
      preapprovalId: id,
      status: opts.outcome === 'recycling' ? 'recycling' : 'processed',
      paymentId,
      amountCents: p.amountCents,
      debitDate: new Date(),
    };
    this.authorizedPayments.set(ap.id, ap);
    return ap;
  }

  /** Só teste: estorno, contestação ou mediação de um pagamento do cartão. */
  fakeRefundCardPayment(
    paymentId: string,
    status: 'refunded' | 'charged_back' | 'in_mediation',
  ): MpPayment {
    return this.mutate(paymentId, status);
  }
}
