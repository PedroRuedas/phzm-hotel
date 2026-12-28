/**
 * Contrato da WhatsApp Cloud API (Meta) que o resto do app enxerga (§5.5.1). Um número só, o
 * do Phzm (D4); o `HttpWhatsAppClient` fala com a Graph API e o `FakeWhatsApp` substitui nos
 * testes e no E2E.
 */

/** Parâmetro nomeado do corpo do template (`{{nome}}` no template aprovado). */
export type TemplateBodyParameter = { type: 'text'; parameter_name: string; text: string };

/**
 * Componentes aceitos no envio de template: o corpo com parâmetros nomeados, ou o sufixo do
 * botão de URL dinâmico (o primeiro botão, `index: '0'`).
 */
export type TemplateComponent =
  | { type: 'body'; parameters: TemplateBodyParameter[] }
  | {
      type: 'button';
      sub_type: 'url';
      index: '0';
      parameters: [{ type: 'text'; text: string }];
    };

export type SendTemplateInput = {
  /** Número no formato `wa_id` (só dígitos, `normalizeWaId`). */
  to: string;
  template: string;
  language: 'pt_BR';
  components: TemplateComponent[];
};

export type SendTextInput = { to: string; body: string };

export interface WhatsAppClient {
  sendTemplate(input: SendTemplateInput): Promise<{ messageId: string }>;
  /** Mensagem de sessão (texto livre), só dentro da janela de 24 h aberta pelo hóspede. */
  sendText(input: SendTextInput): Promise<{ messageId: string }>;
}

export type WaErrorCode =
  'UNAUTHORIZED' | 'RATE_LIMITED' | 'BAD_REQUEST' | 'TEMPLATE' | 'RECIPIENT' | 'UNAVAILABLE';

/**
 * Falha da Meta. A mensagem é só `WA_<code>`: nunca o texto da Meta (que pode trazer o número),
 * o token ou o corpo enviado. `metaCode` é o `error.code` numérico da resposta, quando houve.
 * `status` é o HTTP (0 para rede ou tempo esgotado).
 */
export class WaError extends Error {
  readonly code: WaErrorCode;
  readonly metaCode: number | null;
  readonly status: number;

  constructor(code: WaErrorCode, metaCode: number | null, status: number) {
    super(`WA_${code}`);
    this.name = 'WaError';
    this.code = code;
    this.metaCode = metaCode;
    this.status = status;
  }
}

const META_CODES: ReadonlyArray<readonly [WaErrorCode, readonly number[]]> = [
  ['UNAUTHORIZED', [0, 190, 3, 10, 131005]],
  ['RATE_LIMITED', [4, 80007, 130429, 131056]],
  ['TEMPLATE', [132000, 132001, 132012, 132015, 132016]],
  ['RECIPIENT', [131026, 131047, 131050, 131051]],
];

/**
 * Mapa do §5.5.1. O código da Meta vence o status HTTP; sem código conhecido, 5xx e rede
 * (status 0) → `UNAVAILABLE` e o resto → `BAD_REQUEST`.
 */
export function waCodeFor(metaCode: number | null, status: number): WaErrorCode {
  if (metaCode !== null) {
    for (const [code, list] of META_CODES) {
      if (list.includes(metaCode)) return code;
    }
  }
  if (status === 0 || status >= 500) return 'UNAVAILABLE';
  return 'BAD_REQUEST';
}
