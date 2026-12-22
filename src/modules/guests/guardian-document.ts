/**
 * Documento do responsável pelo menor, no formato que a FNRH aceita (CPF ou passaporte, §5.4.4).
 * Puro: recebe tudo em claro (quem chama abre os selos).
 *
 * - Responsável que também é hóspede da reserva: o CPF dele; sem CPF, o passaporte.
 * - Senão, o documento digitado: CPF válido vai como CPF (só dígitos); o resto vai como
 *   passaporte, em maiúsculas e só com letras e números.
 * - Nada aproveitável: null.
 */
import { isValidCpf, normalizeCpf } from '@/modules/payments/cpf';

export interface GuardianDocumentInput {
  guardianGuest: {
    cpf: string | null;
    documentType: string | null;
    documentNumber: string | null;
  } | null;
  guardianDocument: string | null;
}

export interface GuardianDocument {
  documentNumber: string;
  documentType: 'CPF' | 'PASSAPORTE';
}

function passportNumber(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function guardianDocumentFor(i: GuardianDocumentInput): GuardianDocument | null {
  const g = i.guardianGuest;
  if (g) {
    if (g.cpf && isValidCpf(g.cpf)) {
      return { documentNumber: normalizeCpf(g.cpf), documentType: 'CPF' };
    }
    if (g.documentType === 'PASSAPORTE' && g.documentNumber) {
      const number = passportNumber(g.documentNumber);
      if (number) return { documentNumber: number, documentType: 'PASSAPORTE' };
    }
  }
  const typed = i.guardianDocument?.trim();
  if (!typed) return null;
  if (isValidCpf(typed)) return { documentNumber: normalizeCpf(typed), documentType: 'CPF' };
  const number = passportNumber(typed);
  return number ? { documentNumber: number, documentType: 'PASSAPORTE' } : null;
}
