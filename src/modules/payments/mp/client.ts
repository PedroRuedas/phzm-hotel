/**
 * Contrato do Mercado Pago que o resto do app enxerga. Dinheiro sempre em centavos inteiros: a
 * conversão para reais acontece só dentro do `HttpMpClient`.
 */
export type MpTokens = {
  accessToken: string;
  refreshToken: string | null;
  expiresInSeconds: number;
  userId: string;
  publicKey: string | null;
  liveMode: boolean;
};

export type MpPaymentStatus =
  | 'pending'
  | 'approved'
  | 'authorized'
  | 'in_process'
  | 'in_mediation'
  | 'rejected'
  | 'cancelled'
  | 'refunded'
  | 'charged_back';

export type MpPayment = {
  id: string;
  status: MpPaymentStatus;
  amountCents: number;
  externalReference: string | null;
  collectorId: string | null;
  qrCode: string | null;
  qrCodeBase64: string | null;
  dateOfExpiration: Date | null;
};

export type MpRefundStatus = 'approved' | 'pending' | 'in_process' | 'rejected' | 'cancelled';

export type MpRefund = { id: string; status: MpRefundStatus; amountCents: number };

export type MpErrorCode = 'UNAUTHORIZED' | 'NOT_FOUND' | 'BAD_REQUEST' | 'UNAVAILABLE';

export class MpError extends Error {
  readonly status: number;
  readonly code: MpErrorCode;

  constructor(code: MpErrorCode, status: number, message: string) {
    super(message);
    this.name = 'MpError';
    this.code = code;
    this.status = status;
  }
}

export type CreatePixInput = {
  idempotencyKey: string;
  amountCents: number;
  description: string;
  expiresAt: Date;
  externalReference: string;
  notificationUrl: string | null;
  payer: {
    email: string;
    firstName: string;
    lastName: string;
    /** Tipo do documento do pagador: o hóspede paga com CPF; a assinatura, com CPF ou CNPJ. */
    documentType: 'CPF' | 'CNPJ';
    /** Só os dígitos. */
    document: string;
  };
};

export interface MpClient {
  exchangeCode(i: { code: string; codeVerifier: string; redirectUri: string }): Promise<MpTokens>;
  refresh(refreshToken: string): Promise<MpTokens>;
  me(accessToken: string): Promise<{ userId: string; nickname: string | null }>;
  createPix(accessToken: string, i: CreatePixInput): Promise<MpPayment>;
  getPayment(accessToken: string, id: string): Promise<MpPayment>;
  cancelPayment(accessToken: string, id: string): Promise<MpPayment>;
  refund(
    accessToken: string,
    paymentId: string,
    i: { idempotencyKey: string; amountCents: number },
  ): Promise<MpRefund>;
  getRefund(accessToken: string, paymentId: string, refundId: string): Promise<MpRefund>;
}
