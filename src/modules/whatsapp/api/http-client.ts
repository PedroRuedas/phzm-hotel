import { z } from 'zod';

import {
  WaError,
  waCodeFor,
  type SendTemplateInput,
  type SendTextInput,
  type WhatsAppClient,
} from './client';

const TIMEOUT_MS = 10_000;

const sendResponse = z.object({
  messages: z.array(z.object({ id: z.string().min(1) })).min(1),
});

const errorResponse = z.object({
  error: z.object({ code: z.number().int() }),
});

export type HttpWhatsAppConfig = {
  phoneNumberId: string;
  accessToken: string;
  /** `v25.0` (`WHATSAPP_GRAPH_VERSION`). */
  graphVersion: string;
};

/**
 * Cliente `fetch` fino da WhatsApp Cloud API. Nunca registra token, número, corpo enviado nem
 * o texto de erro da Meta: o `WaError` leva só o código mapeado, o `error.code` numérico e o
 * HTTP.
 */
export class HttpWhatsAppClient implements WhatsAppClient {
  constructor(private readonly cfg: HttpWhatsAppConfig) {}

  private async post(body: Record<string, unknown>): Promise<{ messageId: string }> {
    const url = `https://graph.facebook.com/${this.cfg.graphVersion}/${encodeURIComponent(
      this.cfg.phoneNumberId,
    )}/messages`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.cfg.accessToken}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new WaError('UNAVAILABLE', null, 0);
    }

    let raw: unknown = null;
    try {
      raw = await res.json();
    } catch {
      raw = null;
    }

    if (!res.ok) {
      const parsed = errorResponse.safeParse(raw);
      const metaCode = parsed.success ? parsed.data.error.code : null;
      throw new WaError(waCodeFor(metaCode, res.status), metaCode, res.status);
    }

    const parsed = sendResponse.safeParse(raw);
    if (!parsed.success) throw new WaError('UNAVAILABLE', null, res.status);
    return { messageId: parsed.data.messages[0]!.id };
  }

  sendTemplate(input: SendTemplateInput): Promise<{ messageId: string }> {
    return this.post({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: input.to,
      type: 'template',
      template: {
        name: input.template,
        language: { code: input.language },
        components: input.components,
      },
    });
  }

  sendText(input: SendTextInput): Promise<{ messageId: string }> {
    return this.post({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: input.to,
      type: 'text',
      text: { preview_url: false, body: input.body },
    });
  }
}
