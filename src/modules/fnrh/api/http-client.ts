import type { z } from 'zod';

import type { LocalDate } from '@/lib/dates';

import {
  FnrhError,
  fnrhCodeFor,
  type AddGuestBody,
  type FnrhClient,
  type FnrhCredential,
  type FnrhDocumento,
  type FnrhDomainName,
  type FnrhPrecheckin,
  type FnrhRegisteredGuest,
  type FnrhReservationGuest,
  type RegisterBody,
} from './client';
import { fnrhDetailFor } from './fields';
import {
  domainListResponse,
  guestDetailResponse,
  guestIdResponse,
  personByDocumentResponse,
  personIdResponse,
  precheckinListResponse,
  registerResponse,
  reservationGuestsResponse,
  reservationsPageResponse,
} from './schemas';

const TIMEOUT_MS = 15_000;

type Request = {
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  query?: Record<string, string>;
  json?: unknown;
  /** Corpo `text/plain` (check-in e check-out). */
  text?: string;
  /** Manda o header `cpf_solicitante` (onde o swagger exige). */
  requester?: boolean;
};

/** String vazia do governo vira `null`. */
function str(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/**
 * Cliente `fetch` fino da API v2 da FNRH (spec Fase 5B §5.3.2): Basic com usuário e chave do
 * hotel, `cpf_solicitante` no registro e nos endpoints de pessoa, 15 s de limite. Nunca registra
 * credencial, corpo enviado nem o texto de erro do governo: o `FnrhError` leva só o código, o HTTP
 * e um detalhe curto (`fnrhDetailFor`).
 */
export class HttpFnrhClient implements FnrhClient {
  readonly baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  private async call(cred: FnrhCredential, req: Request): Promise<unknown> {
    const url = new URL(`${this.baseUrl}${req.path}`);
    for (const [name, value] of Object.entries(req.query ?? {})) url.searchParams.set(name, value);
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Basic ${Buffer.from(`${cred.user}:${cred.key}`, 'utf8').toString('base64')}`,
    };
    if (req.requester) headers.cpf_solicitante = cred.requesterCpf.replace(/\D/g, '');
    let body: string | undefined;
    if (req.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(req.json);
    } else if (req.text !== undefined) {
      headers['Content-Type'] = 'text/plain';
      body = req.text;
    }

    let res: Response;
    try {
      res = await fetch(url, {
        method: req.method,
        headers,
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new FnrhError('UNAVAILABLE', 0, 'FNRH_NETWORK');
    }

    let raw: unknown = null;
    try {
      const content = await res.text();
      raw = content ? (JSON.parse(content) as unknown) : null;
    } catch {
      raw = null;
    }

    if (!res.ok) {
      const code = fnrhCodeFor(res.status);
      const validation = res.status === 400 || res.status === 422;
      throw new FnrhError(code, res.status, validation ? fnrhDetailFor(raw) : `FNRH_${res.status}`);
    }
    return raw;
  }

  private async parsed<S extends z.ZodType>(
    cred: FnrhCredential,
    req: Request,
    schema: S,
  ): Promise<z.output<S>> {
    const raw = await this.call(cred, req);
    const out = schema.safeParse(raw);
    if (!out.success) throw new FnrhError('UNAVAILABLE', 200, 'FNRH_INVALID_RESPONSE');
    return out.data;
  }

  async listDomain(
    cred: FnrhCredential,
    name: FnrhDomainName,
  ): Promise<{ id: string; label: string }[]> {
    const out = await this.parsed(
      cred,
      { method: 'GET', path: `/dominios/${name}` },
      domainListResponse,
    );
    return out.dados.map((o) => ({ id: o.id, label: o.label }));
  }

  /**
   * `GET /reservas?page_number=1`: só leitura, autenticada e do estabelecimento. Se a rota não
   * existir (404/405), `GET /dominios/pessoas/generos` como fallback (§5.3.1).
   */
  async testAccess(cred: FnrhCredential): Promise<void> {
    try {
      await this.call(cred, { method: 'GET', path: '/reservas', query: { page_number: '1' } });
    } catch (err) {
      if (!(err instanceof FnrhError) || (err.status !== 404 && err.status !== 405)) throw err;
      await this.call(cred, { method: 'GET', path: '/dominios/pessoas/generos' });
    }
  }

  async registerStay(
    cred: FnrhCredential,
    body: RegisterBody,
  ): Promise<{ reservaId: string; hospedes: FnrhRegisteredGuest[] }> {
    const out = await this.parsed(
      cred,
      { method: 'POST', path: '/hospedagem/registrar', json: body, requester: true },
      registerResponse,
    );
    const reservaId = out.dados.reserva.reserva_id;
    // A resposta não traz o documento de cada hóspede: lê a lista da reserva para casar os ids
    // com os hóspedes do Phzm. Se a leitura falhar, o registro já valeu; vai sem os números.
    let documents = new Map<string, string | null>();
    try {
      const guests = await this.listReservationGuests(cred, reservaId);
      documents = new Map(guests.map((g) => [g.hospedeId, g.numeroDocumento]));
    } catch {
      documents = new Map();
    }
    return {
      reservaId,
      hospedes: (out.dados.dados_hospedes ?? []).map((h) => ({
        hospedeId: h.hospede_id,
        numeroDocumento: documents.get(h.hospede_id) ?? null,
        isPrincipal: h.hospede?.is_principal === true,
      })),
    };
  }

  async findReservation(
    cred: FnrhCredential,
    numeroReserva: string,
  ): Promise<{ reservaId: string } | null> {
    const out = await this.parsed(
      cred,
      {
        method: 'GET',
        path: '/reservas',
        query: { page_number: '1', codigo_reserva: numeroReserva },
      },
      reservationsPageResponse,
    );
    const found = (out.dados ?? []).find((r) => r.numero_reserva === numeroReserva);
    return found ? { reservaId: found.reserva_id } : null;
  }

  /** Id da pessoa no governo pelo documento (`null` se não existe). */
  private async personIdByDocument(
    cred: FnrhCredential,
    doc: FnrhDocumento,
  ): Promise<string | null> {
    try {
      const out = await this.parsed(
        cred,
        {
          method: 'GET',
          path: `/pessoas/documento/${encodeURIComponent(doc.tipo_documento_id)}/${encodeURIComponent(doc.numero_documento)}`,
          requester: true,
        },
        personByDocumentResponse,
      );
      return out.dados?.id ?? null;
    } catch (err) {
      if (err instanceof FnrhError && err.code === 'NOT_FOUND') return null;
      throw err;
    }
  }

  /**
   * 🟡 O swagger pede `pessoa_id` para incluir o hóspede: cria a pessoa (`POST /pessoas`; se já
   * existe, `CONFLICT`, lê pelo documento), resolve o responsável do menor pelo documento e então
   * `POST /reservas/{id}/hospedes`.
   */
  async addGuest(
    cred: FnrhCredential,
    reservaId: string,
    body: AddGuestBody,
  ): Promise<{ hospedeId: string }> {
    let pessoaId: string;
    try {
      const created = await this.parsed(
        cred,
        {
          method: 'POST',
          path: '/pessoas',
          json: { pessoa: body.dados_pessoais },
          requester: true,
        },
        personIdResponse,
      );
      pessoaId = created.pessoa_id;
    } catch (err) {
      const doc = body.dados_pessoais.documento_id;
      if (!(err instanceof FnrhError) || err.code !== 'CONFLICT' || !doc) throw err;
      const existing = await this.personIdByDocument(cred, doc);
      if (!existing) throw err;
      pessoaId = existing;
    }
    const responsavelId = body.responsavel
      ? await this.personIdByDocument(cred, body.responsavel)
      : null;
    const out = await this.parsed(
      cred,
      {
        method: 'POST',
        path: `/reservas/${encodeURIComponent(reservaId)}/hospedes`,
        json: {
          pessoa_id: pessoaId,
          is_principal: false,
          situacao_hospede_id: body.situacao_hospede,
          checkin_em: body.check_in_em,
          ...(body.check_out_em ? { checkout_em: body.check_out_em } : {}),
          fnrh: body.dados_ficha,
          ...(responsavelId ? { responsavel_id: responsavelId } : {}),
        },
      },
      guestIdResponse,
    );
    return { hospedeId: out.hospede_id };
  }

  async listReservationGuests(
    cred: FnrhCredential,
    reservaId: string,
  ): Promise<FnrhReservationGuest[]> {
    const out = await this.parsed(
      cred,
      { method: 'GET', path: `/reservas/${encodeURIComponent(reservaId)}/hospedes` },
      reservationGuestsResponse,
    );
    return (out.dados ?? []).map((g) => ({
      hospedeId: g.hospede.hospede_id,
      numeroDocumento: str(g.pessoa?.numero),
    }));
  }

  private async patchEvent(
    cred: FnrhCredential,
    hospedeId: string,
    event: 'checkin' | 'checkout',
    at: Date,
  ): Promise<void> {
    await this.call(cred, {
      method: 'PATCH',
      path: `/hospedes/${encodeURIComponent(hospedeId)}/${event}`,
      text: at.toISOString(),
    });
  }

  checkinGuest(cred: FnrhCredential, hospedeId: string, at: Date): Promise<void> {
    return this.patchEvent(cred, hospedeId, 'checkin', at);
  }

  checkoutGuest(cred: FnrhCredential, hospedeId: string, at: Date): Promise<void> {
    return this.patchEvent(cred, hospedeId, 'checkout', at);
  }

  /**
   * Pré-check-ins sem reserva na janela, com os dados da pessoa (`GET /hospedes/{id}` por item:
   * a lista não traz o contato). 🟡 Só a primeira página (o endpoint não tem `page_number`).
   */
  async listPrecheckins(
    cred: FnrhCredential,
    q: { from: LocalDate; to: LocalDate; linked: false },
  ): Promise<FnrhPrecheckin[]> {
    const list = await this.parsed(
      cred,
      {
        method: 'GET',
        path: '/hospedes/pre-checkins',
        query: { exibir_vinculado: String(q.linked), data_inicio: q.from, data_fim: q.to },
      },
      precheckinListResponse,
    );
    const out: FnrhPrecheckin[] = [];
    for (const item of list.dados ?? []) {
      const detail = await this.parsed(
        cred,
        { method: 'GET', path: `/hospedes/${encodeURIComponent(item.hospede_id)}` },
        guestDetailResponse,
      );
      const pessoa = detail.dados.Pessoa;
      const dp = pessoa?.dado_pessoal;
      const end = pessoa?.contato?.endereco;
      const docNumber = str(pessoa?.documento?.numero_documento) ?? str(item.numero_documento);
      const docType = str(pessoa?.documento?.tipo_documento?.id) ?? str(item.tipo_documento);
      out.push({
        hospedeId: item.hospede_id,
        nome: str(dp?.nome) ?? str(item.nome) ?? '',
        nomeSocial: str(dp?.nome_social) ?? str(item.nome_social),
        nacionalidade: str(dp?.PaisNacionalidade_id) ?? str(item.PaisNacionalidade_id),
        genero: str(dp?.genero?.id) ?? str(item.genero),
        dataNascimento: str(dp?.data_nascimento) ?? str(item.data_nascimento),
        documento: docNumber && docType ? { tipo: docType, numero: docNumber } : null,
        contato: {
          email: str(pessoa?.contato?.email),
          telefone: str(pessoa?.contato?.telefone),
          cep: str(end?.cep),
          logradouro: str(end?.logradouro),
          numero: str(end?.numero),
          complemento: str(end?.complemento),
          bairro: str(end?.bairro),
          paisResidencia: str(end?.PaisResidencia_id),
          cidadeId: end?.cidade?.id ?? null,
          uf: str(end?.cidade?.estado?.uf),
        },
        raca: str(dp?.raca_id?.id),
        deficiencia: str(dp?.deficiencia?.possui_deficiencia?.id),
        tipoDeficiencia: str(dp?.deficiencia?.tipo_deficiencia?.id),
      });
    }
    return out;
  }
}
