import {
  WaError,
  type SendTemplateInput,
  type SendTextInput,
  type TemplateComponent,
  type WaErrorCode,
  type WhatsAppClient,
} from './client';

/** `phone_number_id` do fake (`whatsappSenderId()` com o fake ligado). */
export const FAKE_SENDER_ID = 'FAKE';

export type FakeWhatsAppSent = {
  to: string;
  template?: string;
  body?: string;
  components?: TemplateComponent[];
  messageId: string;
};

export type MetaStatus = {
  id: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  timestamp: string;
  recipient_id: string;
  pricing?: { billable: boolean; pricing_model: string; category: string };
  errors?: Array<{ code: number; title: string }>;
};

export type MetaInboundMessage = {
  from: string;
  id: string;
  timestamp: string;
  type: 'text';
  text: { body: string };
};

type MetaChangeEvents = {
  statuses?: MetaStatus[];
  contacts?: Array<{ wa_id: string; profile: { name: string } }>;
  messages?: MetaInboundMessage[];
};

/** Corpo do webhook da Meta (só os campos que o app usa e os que o fake preenche). */
export type MetaWebhookBody = {
  object: 'whatsapp_business_account';
  entry: Array<{
    id: string;
    changes: Array<{
      field: 'messages';
      value: {
        messaging_product: 'whatsapp';
        metadata: { display_phone_number: string; phone_number_id: string };
      } & MetaChangeEvents;
    }>;
  }>;
};

const STATUS_FOR: Record<WaErrorCode, number> = {
  UNAUTHORIZED: 401,
  RATE_LIMITED: 429,
  BAD_REQUEST: 400,
  TEMPLATE: 400,
  RECIPIENT: 400,
  UNAVAILABLE: 503,
};

/**
 * WhatsApp em memória: usado pelos testes e, com `WHATSAPP_FAKE=1` (mesma trava do
 * `MP_FAKE`), pelo app em desenvolvimento e no E2E. Guarda os envios em `sent`, devolve ids
 * `wamid.FAKE-<n>` e monta os corpos de webhook que a Meta mandaria (`deliver`, `read`,
 * `fail`, `receive`), para o teste assinar e postar na rota.
 */
export class FakeWhatsApp implements WhatsAppClient {
  readonly sent: FakeWhatsAppSent[] = [];
  private readonly failures: Array<{ code: WaErrorCode; metaCode: number | null }> = [];
  private seq: number;
  private inboundSeq: number;

  /**
   * `idBase`: primeiro id menos um (`provider_message_id` é único no banco inteiro, então o
   * fake do processo começa numa faixa própria). `now`: relógio dos `timestamp` do webhook.
   */
  constructor(
    idBase = 0,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.seq = idBase;
    this.inboundSeq = idBase;
  }

  /** O próximo envio lança este `WaError` (um por chamada, em ordem) e não é registrado. */
  failNext(code: WaErrorCode, metaCode?: number): void {
    this.failures.push({ code, metaCode: metaCode ?? null });
  }

  private take(): string {
    const failure = this.failures.shift();
    if (failure) throw new WaError(failure.code, failure.metaCode, STATUS_FOR[failure.code]);
    this.seq += 1;
    return `wamid.FAKE-${this.seq}`;
  }

  sendTemplate(input: SendTemplateInput): Promise<{ messageId: string }> {
    try {
      const messageId = this.take();
      this.sent.push({
        to: input.to,
        template: input.template,
        components: input.components,
        messageId,
      });
      return Promise.resolve({ messageId });
    } catch (err) {
      return Promise.reject(err);
    }
  }

  sendText(input: SendTextInput): Promise<{ messageId: string }> {
    try {
      const messageId = this.take();
      this.sent.push({ to: input.to, body: input.body, messageId });
      return Promise.resolve({ messageId });
    } catch (err) {
      return Promise.reject(err);
    }
  }

  private timestamp(): string {
    return String(Math.floor(this.now().getTime() / 1000));
  }

  private envelope(value: MetaChangeEvents): MetaWebhookBody {
    return {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'FAKE-WABA',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: {
                  display_phone_number: '5500000000000',
                  phone_number_id: FAKE_SENDER_ID,
                },
                ...value,
              },
            },
          ],
        },
      ],
    };
  }

  private status(
    messageId: string,
    status: MetaStatus['status'],
    extra: Partial<MetaStatus> = {},
  ): MetaWebhookBody {
    const to = this.sent.find((s) => s.messageId === messageId)?.to ?? '';
    return this.envelope({
      statuses: [
        { id: messageId, status, timestamp: this.timestamp(), recipient_id: to, ...extra },
      ],
    });
  }

  /** Corpo do webhook "entregue" (com a categoria de cobrança `utility`). */
  deliver(messageId: string): MetaWebhookBody {
    return this.status(messageId, 'delivered', {
      pricing: { billable: true, pricing_model: 'PMP', category: 'utility' },
    });
  }

  /** Corpo do webhook "lida". */
  read(messageId: string): MetaWebhookBody {
    return this.status(messageId, 'read');
  }

  /** Corpo do webhook "falhou" com o código numérico da Meta. */
  fail(messageId: string, metaCode: number): MetaWebhookBody {
    return this.status(messageId, 'failed', {
      errors: [{ code: metaCode, title: 'Falha simulada' }],
    });
  }

  /** Corpo do webhook de uma mensagem de texto recebida de `from` (o `wa_id` da Meta). */
  receive(from: string, text: string): MetaWebhookBody {
    this.inboundSeq += 1;
    return this.envelope({
      contacts: [{ wa_id: from, profile: { name: 'Hóspede' } }],
      messages: [
        {
          from,
          id: `wamid.FAKE-IN-${this.inboundSeq}`,
          timestamp: this.timestamp(),
          type: 'text',
          text: { body: text },
        },
      ],
    });
  }
}
