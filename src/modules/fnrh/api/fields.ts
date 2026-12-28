/**
 * Detalhe curto do erro de validação do governo (400), sem dado pessoal (spec Fase 5B §5.3.2).
 *
 * O corpo do erro pode trazer valores (um CPF, um nome) na mensagem. Por isso só sai daqui
 * `FNRH_400_<campo>` quando o campo é um nome desta lista fechada (as propriedades dos corpos de
 * envio do swagger copiado); qualquer outra coisa vira `FNRH_400`. O código vai para
 * `last_error`, audit e Sentry.
 *
 * 🟡 O formato do erro 400 não está no swagger (a validar em homologação): a busca aceita uma
 * chave de campo (`campo`, `field`, `propriedade`...), um objeto de erros indexado pelo nome do
 * campo e, por fim, um nome com `_` citado no texto.
 */
export const FNRH_FIELDS = [
  // A_ReservaCreate_DTO / HospedagemCompleta_ValidRequest
  'reserva',
  'dados_hospede',
  'numero_reserva',
  'numero_reserva_ota',
  'data_entrada',
  'data_saida',
  'quantidade_hospede_adulto',
  'quantidade_hospede_menor',
  'origem_reserva_id',
  // DadosHospede
  'is_principal',
  'situacao_hospede',
  'check_in_em',
  'check_out_em',
  'dados_pessoais',
  'responsavel',
  'dados_ficha',
  // A_PessoaBase_DTO / A_PessoaCreate_DTO
  'pessoa',
  'nome',
  'nome_social',
  'PaisNacionalidade_id',
  'genero_id',
  'GeneroDescricao',
  'data_nascimento',
  'raca_id',
  'deficiencia_id',
  'tipo_deficiencia_id',
  'documento_id',
  'contato',
  // A_Documento_DTO
  'numero_documento',
  'tipo_documento_id',
  // A_Contato_DTO
  'email',
  'telefone',
  'cep',
  'logradouro',
  'numero',
  'complemento',
  'bairro',
  'PaisResidencia_id',
  'cidade_id',
  'estado_id',
  // A_Ficha_DTO
  'motivo_viagem_id',
  'meio_transporte_id',
  // RegistrarHospedeNaReserva_ValidRequest
  'pessoa_id',
  'situacao_hospede_id',
  'checkin_em',
  'checkout_em',
  'fnrh',
  'responsavel_id',
  // PATCH /hospedes/{id}/checkin|checkout
  'data_hora',
] as const;

export type FnrhField = (typeof FNRH_FIELDS)[number];

/** `numero_documento`, `NumeroDocumento` e `numeroDocumento` são o mesmo campo. */
function normalize(name: string): string {
  return name.replace(/_/g, '').toLowerCase();
}

const BY_NORMALIZED = new Map<string, FnrhField>(FNRH_FIELDS.map((f) => [normalize(f), f]));

/** Chaves que, no corpo do erro, costumam trazer o nome do campo recusado. */
const FIELD_KEYS = new Set(
  ['campo', 'campos', 'field', 'fields', 'propriedade', 'property', 'parametro', 'atributo'].map(
    normalize,
  ),
);

const MAX_DEPTH = 5;

/** O campo da lista num nome ou caminho (`dados_hospede[0].documento_id.numero_documento`). */
function fieldIn(text: string): FnrhField | null {
  const parts = text.split(/[^A-Za-z0-9_]+/).filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const found = BY_NORMALIZED.get(normalize(parts[i]!));
    if (found) return found;
  }
  return null;
}

/** 1º: valor de uma chave de campo; 2º: chave de objeto que é um campo da lista. */
function structuredField(value: unknown, depth: number): FnrhField | null {
  if (depth > MAX_DEPTH || value === null || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = structuredField(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  for (const [key, inner] of entries) {
    if (!FIELD_KEYS.has(normalize(key))) continue;
    const candidates = Array.isArray(inner) ? inner : [inner];
    for (const c of candidates) {
      if (typeof c !== 'string') continue;
      const found = fieldIn(c);
      if (found) return found;
    }
  }
  for (const [key] of entries) {
    const found = BY_NORMALIZED.get(normalize(key));
    if (found) return found;
  }
  for (const [, inner] of entries) {
    const found = structuredField(inner, depth + 1);
    if (found) return found;
  }
  return null;
}

/** 3º: um nome com `_` (inconfundível com palavra comum) citado num texto do corpo. */
function mentionedField(value: unknown, depth: number): FnrhField | null {
  if (depth > MAX_DEPTH || value === null) return null;
  if (typeof value === 'string') {
    for (const token of value.split(/[^A-Za-z0-9_]+/)) {
      const found = FNRH_FIELDS.find((f) => f.includes('_') && f === token);
      if (found) return found;
    }
    return null;
  }
  if (typeof value !== 'object') return null;
  const inner = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
  for (const item of inner) {
    const found = mentionedField(item, depth + 1);
    if (found) return found;
  }
  return null;
}

/** `FNRH_400_<campo>` só para um campo de `FNRH_FIELDS`; senão `FNRH_400`. */
export function fnrhDetailFor(body: unknown): string {
  const field = structuredField(body, 0) ?? mentionedField(body, 0);
  return field ? `FNRH_400_${field}` : 'FNRH_400';
}
