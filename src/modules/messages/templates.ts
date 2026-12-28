/**
 * Registro único dos avisos ao hóspede (spec 5B §5.5.3): os templates aprovados na Meta (nome e
 * variáveis nomeadas valem como contrato), as três mensagens de sessão enviadas pelo webhook e o
 * texto de cada um, que serve à prévia em Configurações e ao e-mail (`emails.ts`).
 *
 * Parâmetros: as variáveis do template pelo nome (`nome`, `codigo`, `hotel`...) e `botao`, o
 * sufixo da URL dinâmica do botão. A base do botão fica aprovada na Meta junto com o template:
 * - `wa_me`: `https://wa.me/` + o número do hotel (`botao` aceita o E.164; vão só os dígitos);
 * - `precheckin`: `<APP_URL>/pre-checkin/` + o token;
 * - `payment`: `<APP_URL>/reservar/` + `<slug>/r/<token>`;
 * - `review`: `<APP_URL>/avaliar/` + o slug do hotel.
 *
 * Tudo aqui é puro: nada lê banco nem chama a Meta. Os erros levam só um código, nunca valores.
 */
import { publicUrl } from '@/config/public-url';
import type { TemplateComponent } from '@/modules/whatsapp/api/client';

export type TemplateName =
  | 'reserva_confirmada'
  | 'reserva_confirmada_sem_contato'
  | 'lembrete_checkin'
  | 'lembrete_checkin_sem_contato'
  | 'pre_checkin'
  | 'link_pagamento'
  | 'pos_estadia_avaliacao';

export type SessionMessage = 'resposta_automatica' | 'opt_out_confirmacao' | 'opt_in_confirmacao';

export type TemplateButton = 'wa_me' | 'precheckin' | 'payment' | 'review';

export type TemplateDefinition = {
  kind: 'template' | 'session';
  variables: readonly string[];
  button?: TemplateButton;
  /** Nome do aviso em palavras (cartão "Mensagens" da ficha). */
  label: string;
};

/** Chave do parâmetro com o sufixo da URL dinâmica do botão. */
export const BUTTON_PARAM = 'botao';

/** O que vai em `instrucoes` quando o hotel não escreveu instruções de chegada (§5.5.3). */
export const DEFAULT_ARRIVAL_INSTRUCTIONS = 'Até breve!';

const CONFIRMATION_VARIABLES = ['nome', 'codigo', 'hotel', 'entrada', 'saida'] as const;
const REMINDER_VARIABLES = ['nome', 'hotel', 'entrada', 'hora', 'instrucoes'] as const;

export const TEMPLATES: Record<TemplateName | SessionMessage, TemplateDefinition> = {
  reserva_confirmada: {
    kind: 'template',
    variables: CONFIRMATION_VARIABLES,
    button: 'wa_me',
    label: 'Confirmação',
  },
  reserva_confirmada_sem_contato: {
    kind: 'template',
    variables: CONFIRMATION_VARIABLES,
    label: 'Confirmação',
  },
  lembrete_checkin: {
    kind: 'template',
    variables: REMINDER_VARIABLES,
    button: 'wa_me',
    label: 'Lembrete de chegada',
  },
  lembrete_checkin_sem_contato: {
    kind: 'template',
    variables: REMINDER_VARIABLES,
    label: 'Lembrete de chegada',
  },
  pre_checkin: {
    kind: 'template',
    variables: ['nome', 'hotel', 'entrada'],
    button: 'precheckin',
    label: 'Link da ficha',
  },
  link_pagamento: {
    kind: 'template',
    variables: ['nome', 'codigo', 'hotel'],
    button: 'payment',
    label: 'Link de pagamento',
  },
  pos_estadia_avaliacao: {
    kind: 'template',
    variables: ['nome', 'hotel'],
    button: 'review',
    label: 'Avaliação da estadia',
  },
  resposta_automatica: {
    kind: 'session',
    variables: ['hotel'],
    label: 'Resposta automática',
  },
  opt_out_confirmacao: {
    kind: 'session',
    variables: [],
    label: 'Confirmação de saída',
  },
  opt_in_confirmacao: {
    kind: 'session',
    variables: [],
    label: 'Confirmação de volta',
  },
};

/** Erro de template sem valor nenhum na mensagem (vai para `last_error` como código). */
export class TemplateParamError extends Error {
  constructor() {
    super('TEMPLATE_PARAM_MISSING');
    this.name = 'TemplateParamError';
  }
}

/**
 * A Meta recusa quebra de linha, tabulação e mais de quatro espaços seguidos numa variável:
 * tudo vira um espaço só.
 */
function flatten(value: string | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

function digitsOnly(value: string): string {
  return value.replace(/\D/g, '');
}

/** Valor da variável já pronto para a Meta e para o texto; `instrucoes` vazio vira "Até breve!". */
function variableValue(name: string, params: Record<string, string>): string {
  const value = flatten(params[name]);
  if (name === 'instrucoes' && !value) return DEFAULT_ARRIVAL_INSTRUCTIONS;
  return value;
}

function requiredVariable(name: string, params: Record<string, string>): string {
  const value = variableValue(name, params);
  if (!value) throw new TemplateParamError();
  return value;
}

/** Sufixo do botão (o `{{1}}` da URL): dígitos no `wa.me`, o valor como veio nos outros. */
function buttonSuffix(button: TemplateButton, params: Record<string, string>): string | null {
  const raw = flatten(params[BUTTON_PARAM]);
  const suffix = button === 'wa_me' ? digitsOnly(raw) : raw;
  return suffix || null;
}

const BUTTON_BASE: Record<TemplateButton, () => string> = {
  wa_me: () => 'https://wa.me/',
  precheckin: () => publicUrl('/pre-checkin/'),
  payment: () => publicUrl('/reservar/'),
  review: () => publicUrl('/avaliar/'),
};

/** Componentes do envio do template: o corpo com as variáveis nomeadas e o sufixo do botão. */
export function buildComponents(
  name: TemplateName,
  params: Record<string, string>,
): TemplateComponent[] {
  const definition = TEMPLATES[name];
  const components: TemplateComponent[] = [
    {
      type: 'body',
      parameters: definition.variables.map((variable) => ({
        type: 'text' as const,
        parameter_name: variable,
        text: requiredVariable(variable, params),
      })),
    },
  ];
  if (definition.button) {
    const suffix = buttonSuffix(definition.button, params);
    if (!suffix) throw new TemplateParamError();
    components.push({
      type: 'button',
      sub_type: 'url',
      index: '0',
      parameters: [{ type: 'text', text: suffix }],
    });
  }
  return components;
}

/** Link completo do botão (o e-mail usa o mesmo); `null` no template sem botão ou sem sufixo. */
export function buttonUrl(name: TemplateName, params: Record<string, string>): string | null {
  const button = TEMPLATES[name].button;
  if (!button) return null;
  const suffix = buttonSuffix(button, params);
  return suffix ? `${BUTTON_BASE[button]()}${suffix}` : null;
}

const BODY: Record<TemplateName, (v: (name: string) => string) => string> = {
  reserva_confirmada: (v) =>
    `Olá, ${v('nome')}! Sua reserva ${v('codigo')} em ${v('hotel')} está confirmada: entrada ${v('entrada')}, saída ${v('saida')}.`,
  reserva_confirmada_sem_contato: (v) => BODY.reserva_confirmada(v),
  lembrete_checkin: (v) =>
    `Olá, ${v('nome')}! Sua chegada em ${v('hotel')} é ${v('entrada')}, a partir das ${v('hora')}. ${v('instrucoes')}`,
  lembrete_checkin_sem_contato: (v) => BODY.lembrete_checkin(v),
  pre_checkin: (v) =>
    `Olá, ${v('nome')}! Para agilizar sua chegada em ${v('hotel')} (${v('entrada')}), preencha a ficha de hóspede.`,
  link_pagamento: (v) =>
    `Olá, ${v('nome')}! Você pode pagar o sinal da reserva ${v('codigo')} em ${v('hotel')} pelo link.`,
  pos_estadia_avaliacao: (v) =>
    `Obrigado pela estadia em ${v('hotel')}, ${v('nome')}! Se puder, conte como foi.`,
};

/**
 * Texto do corpo com as variáveis preenchidas (prévia em Configurações e corpo do e-mail). Não
 * exige as variáveis: a prévia mostra o texto mesmo com alguma vazia.
 */
export function previewText(name: TemplateName, params: Record<string, string>): string {
  return BODY[name]((variable) => variableValue(variable, params));
}

/**
 * Texto das mensagens de sessão (§5.5.2 e §5.5.6), enviadas pelo webhook com `sendText`.
 * `resposta_automatica` usa `hotel` e, quando há, `contato` (o `whatsappContact` do hotel).
 */
export function sessionText(name: SessionMessage, params: Record<string, string>): string {
  switch (name) {
    case 'opt_out_confirmacao':
      return 'Pronto, você não vai mais receber avisos por este número. Para voltar, responda VOLTAR.';
    case 'opt_in_confirmacao':
      return 'Pronto, você voltou a receber avisos por este número. Para parar, responda PARAR.';
    case 'resposta_automatica': {
      const hotel = flatten(params.hotel);
      const contact = digitsOnly(params.contato ?? '');
      return contact
        ? `Este número só envia avisos de ${hotel}. Para falar com a pousada: https://wa.me/${contact}`
        : `Este número só envia avisos automáticos de ${hotel}.`;
    }
  }
}
