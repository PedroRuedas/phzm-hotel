import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildMessageEmail } from '@/modules/messages/emails';
import {
  buildComponents,
  buttonUrl,
  previewText,
  sessionText,
  TEMPLATES,
  type TemplateName,
} from '@/modules/messages/templates';
import type { TemplateComponent } from '@/modules/whatsapp/api/client';

const CONFIRMED = {
  nome: 'Ana',
  codigo: 'PHZ-123',
  hotel: 'Pousada do Mar',
  entrada: '12/01/2027',
  saida: '15/01/2027',
  botao: '+55 (11) 98765-4321',
};

/** `CONFIRMED` sem o sufixo do botão. */
const withoutButton: Record<string, string> = Object.fromEntries(
  Object.entries(CONFIRMED).filter(([key]) => key !== 'botao'),
);

function bodyOf(components: TemplateComponent[]) {
  const body = components.find((c) => c.type === 'body');
  if (!body || body.type !== 'body') throw new Error('sem corpo');
  return body.parameters;
}

function buttonOf(components: TemplateComponent[]) {
  return components.find((c) => c.type === 'button');
}

beforeEach(() => {
  vi.stubEnv('APP_URL', 'https://app.phzm.com.br');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('TEMPLATES', () => {
  it('registers the seven templates and the three session messages of §5.5.3', () => {
    const templates = Object.entries(TEMPLATES).filter(([, t]) => t.kind === 'template');
    const sessions = Object.entries(TEMPLATES).filter(([, t]) => t.kind === 'session');
    expect(templates.map(([name]) => name).sort()).toEqual(
      [
        'link_pagamento',
        'lembrete_checkin',
        'lembrete_checkin_sem_contato',
        'pos_estadia_avaliacao',
        'pre_checkin',
        'reserva_confirmada',
        'reserva_confirmada_sem_contato',
      ].sort(),
    );
    expect(sessions.map(([name]) => name).sort()).toEqual(
      ['opt_in_confirmacao', 'opt_out_confirmacao', 'resposta_automatica'].sort(),
    );
  });

  it('keeps the variables and buttons of the §5.5.3 table', () => {
    expect(TEMPLATES.reserva_confirmada).toMatchObject({
      variables: ['nome', 'codigo', 'hotel', 'entrada', 'saida'],
      button: 'wa_me',
    });
    expect(TEMPLATES.reserva_confirmada_sem_contato.button).toBeUndefined();
    expect(TEMPLATES.lembrete_checkin).toMatchObject({
      variables: ['nome', 'hotel', 'entrada', 'hora', 'instrucoes'],
      button: 'wa_me',
    });
    expect(TEMPLATES.lembrete_checkin_sem_contato.button).toBeUndefined();
    expect(TEMPLATES.pre_checkin).toMatchObject({
      variables: ['nome', 'hotel', 'entrada'],
      button: 'precheckin',
    });
    expect(TEMPLATES.link_pagamento).toMatchObject({
      variables: ['nome', 'codigo', 'hotel'],
      button: 'payment',
    });
    expect(TEMPLATES.pos_estadia_avaliacao).toMatchObject({
      variables: ['nome', 'hotel'],
      button: 'review',
    });
  });

  it('names every message in pt-BR words for the card', () => {
    expect(TEMPLATES.reserva_confirmada.label).toBe('Confirmação');
    expect(TEMPLATES.lembrete_checkin.label).toBe('Lembrete de chegada');
    expect(TEMPLATES.pre_checkin.label).toBe('Link da ficha');
    expect(TEMPLATES.link_pagamento.label).toBe('Link de pagamento');
  });
});

describe('buildComponents', () => {
  it('reserva_confirmada has 5 named body params and a wa.me button with the hotel digits', () => {
    const components = buildComponents('reserva_confirmada', CONFIRMED);
    expect(bodyOf(components)).toEqual([
      { type: 'text', parameter_name: 'nome', text: 'Ana' },
      { type: 'text', parameter_name: 'codigo', text: 'PHZ-123' },
      { type: 'text', parameter_name: 'hotel', text: 'Pousada do Mar' },
      { type: 'text', parameter_name: 'entrada', text: '12/01/2027' },
      { type: 'text', parameter_name: 'saida', text: '15/01/2027' },
    ]);
    expect(buttonOf(components)).toEqual({
      type: 'button',
      sub_type: 'url',
      index: '0',
      parameters: [{ type: 'text', text: '5511987654321' }],
    });
  });

  it('the _sem_contato variant has the same body and no button', () => {
    const components = buildComponents('reserva_confirmada_sem_contato', withoutButton);
    expect(bodyOf(components)).toHaveLength(5);
    expect(buttonOf(components)).toBeUndefined();
  });

  it('pre_checkin, link_pagamento and review buttons carry the URL suffix as given', () => {
    const pre = buildComponents('pre_checkin', {
      nome: 'Ana',
      hotel: 'Pousada do Mar',
      entrada: '12/01/2027',
      botao: 'tok_abc',
    });
    expect(buttonOf(pre)).toMatchObject({ parameters: [{ type: 'text', text: 'tok_abc' }] });
    const pay = buildComponents('link_pagamento', {
      nome: 'Ana',
      codigo: 'PHZ-123',
      hotel: 'Pousada do Mar',
      botao: 'pousada-do-mar/r/tok_xyz',
    });
    expect(buttonOf(pay)).toMatchObject({
      parameters: [{ type: 'text', text: 'pousada-do-mar/r/tok_xyz' }],
    });
  });

  it('flattens line breaks and runs of spaces (the Meta refuses them in variables)', () => {
    const components = buildComponents('lembrete_checkin_sem_contato', {
      nome: 'Ana',
      hotel: 'Pousada do Mar',
      entrada: '12/01/2027',
      hora: '14:00',
      instrucoes: 'Portão azul.\nChave na recepção.     Até logo.',
    });
    const instrucoes = bodyOf(components).find((p) => p.parameter_name === 'instrucoes');
    expect(instrucoes?.text).toBe('Portão azul. Chave na recepção. Até logo.');
  });

  it('empty arrival instructions become "Até breve!"', () => {
    const components = buildComponents('lembrete_checkin_sem_contato', {
      nome: 'Ana',
      hotel: 'Pousada do Mar',
      entrada: '12/01/2027',
      hora: '14:00',
      instrucoes: '  ',
    });
    const instrucoes = bodyOf(components).find((p) => p.parameter_name === 'instrucoes');
    expect(instrucoes?.text).toBe('Até breve!');
  });

  it('a missing variable or button suffix throws a code without the values', () => {
    expect(() => buildComponents('reserva_confirmada', { ...CONFIRMED, nome: '' })).toThrow(
      'TEMPLATE_PARAM_MISSING',
    );
    expect(() => buildComponents('reserva_confirmada', withoutButton)).toThrow(
      'TEMPLATE_PARAM_MISSING',
    );
    try {
      buildComponents('reserva_confirmada', { ...CONFIRMED, saida: '' });
    } catch (error) {
      expect(String(error)).not.toContain('Ana');
    }
  });
});

describe('buttonUrl', () => {
  it('builds the full link of each button', () => {
    expect(buttonUrl('reserva_confirmada', CONFIRMED)).toBe('https://wa.me/5511987654321');
    expect(buttonUrl('pre_checkin', { botao: 'tok_abc' })).toBe(
      'https://app.phzm.com.br/pre-checkin/tok_abc',
    );
    expect(buttonUrl('link_pagamento', { botao: 'pousada-do-mar/r/tok_xyz' })).toBe(
      'https://app.phzm.com.br/reservar/pousada-do-mar/r/tok_xyz',
    );
    expect(buttonUrl('pos_estadia_avaliacao', { botao: 'pousada-do-mar' })).toBe(
      'https://app.phzm.com.br/avaliar/pousada-do-mar',
    );
    expect(buttonUrl('reserva_confirmada_sem_contato', CONFIRMED)).toBeNull();
  });
});

describe('previewText', () => {
  it('fills the body of each template', () => {
    expect(previewText('reserva_confirmada', CONFIRMED)).toBe(
      'Olá, Ana! Sua reserva PHZ-123 em Pousada do Mar está confirmada: entrada 12/01/2027, saída 15/01/2027.',
    );
    expect(
      previewText('lembrete_checkin', {
        nome: 'Ana',
        hotel: 'Pousada do Mar',
        entrada: '12/01/2027',
        hora: '14:00',
        instrucoes: '',
      }),
    ).toBe('Olá, Ana! Sua chegada em Pousada do Mar é 12/01/2027, a partir das 14:00. Até breve!');
  });
});

describe('sessionText', () => {
  it('has the exact texts of §5.5.2 and §5.5.6', () => {
    expect(sessionText('opt_out_confirmacao', {})).toBe(
      'Pronto, você não vai mais receber avisos por este número. Para voltar, responda VOLTAR.',
    );
    expect(
      sessionText('resposta_automatica', { hotel: 'Pousada do Mar', contato: '+55 11 98765-4321' }),
    ).toBe(
      'Este número só envia avisos de Pousada do Mar. Para falar com a pousada: https://wa.me/5511987654321',
    );
    expect(sessionText('resposta_automatica', { hotel: 'Pousada do Mar' })).toBe(
      'Este número só envia avisos automáticos de Pousada do Mar.',
    );
    expect(sessionText('opt_in_confirmacao', {})).toContain('PARAR');
  });
});

describe('buildMessageEmail', () => {
  const brand = {
    hotelName: 'Pousada do Mar',
    color: '#0f766e',
    whatsappContact: '+5511987654321',
  };

  it('puts the hotel name in the subject and sends HTML and text', () => {
    const email = buildMessageEmail('reserva_confirmada', CONFIRMED, brand);
    expect(email.subject).toContain('Pousada do Mar');
    expect(email.text).toContain('Sua reserva PHZ-123 em Pousada do Mar está confirmada');
    expect(email.html).toContain('PHZ-123');
    expect(email.html).toContain('#0f766e');
  });

  it('has the "Falar com a pousada" link only when the hotel has a WhatsApp contact', () => {
    const withContact = buildMessageEmail('reserva_confirmada', CONFIRMED, brand);
    expect(withContact.html).toContain('Falar com a pousada');
    expect(withContact.html).toContain('https://wa.me/5511987654321');
    expect(withContact.text).toContain('https://wa.me/5511987654321');
    const without = buildMessageEmail('reserva_confirmada_sem_contato', withoutButton, {
      ...brand,
      whatsappContact: null,
    });
    expect(without.html).not.toContain('Falar com a pousada');
    expect(without.text).not.toContain('wa.me');
  });

  it('the pre-check-in and payment e-mails carry the full link', () => {
    const pre = buildMessageEmail(
      'pre_checkin',
      { nome: 'Ana', hotel: 'Pousada do Mar', entrada: '12/01/2027', botao: 'tok_abc' },
      brand,
    );
    expect(pre.html).toContain('https://app.phzm.com.br/pre-checkin/tok_abc');
    expect(pre.text).toContain('https://app.phzm.com.br/pre-checkin/tok_abc');
    const pay = buildMessageEmail(
      'link_pagamento',
      {
        nome: 'Ana',
        codigo: 'PHZ-123',
        hotel: 'Pousada do Mar',
        botao: 'pousada-do-mar/r/tok_xyz',
      },
      brand,
    );
    expect(pay.html).toContain('https://app.phzm.com.br/reservar/pousada-do-mar/r/tok_xyz');
  });

  it('escapes HTML in the guest name and hotel name, and refuses a colour that is not hex', () => {
    const email = buildMessageEmail(
      'reserva_confirmada',
      { ...CONFIRMED, nome: '<script>x</script>' },
      { ...brand, hotelName: 'A & B', color: 'red;background:url(x)' },
    );
    expect(email.html).not.toContain('<script>');
    expect(email.html).toContain('&lt;script&gt;');
    expect(email.html).toContain('A &amp; B');
    expect(email.html).not.toContain('url(x)');
  });

  it('builds an e-mail for every template name', () => {
    const names = Object.entries(TEMPLATES)
      .filter(([, t]) => t.kind === 'template')
      .map(([name]) => name as TemplateName);
    for (const name of names) {
      const email = buildMessageEmail(
        name,
        {
          nome: 'Ana',
          codigo: 'PHZ-123',
          hotel: 'Pousada do Mar',
          entrada: '12/01/2027',
          saida: '15/01/2027',
          hora: '14:00',
          instrucoes: '',
          botao: 'x',
        },
        brand,
      );
      expect(email.subject.length).toBeGreaterThan(0);
      expect(email.text.length).toBeGreaterThan(0);
    }
  });
});
