import type { LocalDate } from '@/lib/dates';
import { FNRH_DOMAIN_NAMES, LOCAL_LABELS } from '@/modules/guests/fnrh-domains';

import {
  FnrhError,
  type AddGuestBody,
  type FnrhClient,
  type FnrhCredential,
  type FnrhDomainName,
  type FnrhErrorCode,
  type FnrhPrecheckin,
  type FnrhRegisteredGuest,
  type FnrhReservationGuest,
  type RegisterBody,
} from './client';

export type FakeFnrhMethod = keyof FnrhClient;

/**
 * Uma chamada recebida (inclusive as que falharam). `target` é o id ou nome do caminho
 * (domínio, `reservaId`, `hospedeId`, `numero_reserva`); `body` é o corpo ou a consulta.
 */
export type FakeFnrhCall = {
  method: FakeFnrhMethod;
  user: string;
  requesterCpf: string;
  target?: string;
  body?: unknown;
  at?: Date;
};

export type FakeFnrhRegistration = {
  reservaId: string;
  body: RegisterBody;
  hospedes: FnrhRegisteredGuest[];
};

const STATUS_FOR: Record<FnrhErrorCode, number> = {
  UNAUTHORIZED: 401,
  BAD_REQUEST: 400,
  NOT_FOUND: 404,
  CONFLICT: 409,
  UNAVAILABLE: 503,
};

/** Os domínios do manual v2.1 (§5.4.1), com os rótulos do mapa local. */
function seededDomains(): Record<FnrhDomainName, { id: string; label: string }[]> {
  return Object.fromEntries(
    FNRH_DOMAIN_NAMES.map((name) => [
      name,
      Object.entries(LOCAL_LABELS[name]).map(([id, label]) => ({ id, label })),
    ]),
  ) as Record<FnrhDomainName, { id: string; label: string }[]>;
}

/**
 * FNRH em memória: usada pelos testes e, com `FNRH_FAKE=1` (mesma trava do `MP_FAKE`), pelo app
 * em desenvolvimento e no E2E. Guarda as chamadas em `calls`, devolve ids sequenciais
 * (`FAKE-R-<n>`, `FAKE-H-<n>`, a partir de `idBase`) e se comporta como o governo no que o app
 * depende: o segundo `registerStay` com o mesmo `numero_reserva` dá `CONFLICT`, e
 * `findReservation` / `listReservationGuests` devolvem o que foi registrado.
 */
export class FakeFnrh implements FnrhClient {
  readonly calls: FakeFnrhCall[] = [];
  /** Registros por `numero_reserva`. */
  readonly registered = new Map<string, FakeFnrhRegistration>();
  /** Domínios servidos por `listDomain` (os testes podem trocar uma lista). */
  readonly domains = seededDomains();
  private readonly unregistered = new Map<string, FnrhRegisteredGuest[]>();
  private readonly precheckins: FnrhPrecheckin[] = [];
  private readonly failures: Array<{ code: FnrhErrorCode; detail: string | undefined }> = [];
  private seq: number;

  constructor(idBase = 0) {
    this.seq = idBase;
  }

  /** A próxima chamada (qualquer método) lança este `FnrhError` (uma por chamada, em ordem). */
  failNext(code: FnrhErrorCode, detail?: string): void {
    this.failures.push({ code, detail });
  }

  /** Pré-check-in que o próximo `listPrecheckins` devolve. */
  addPrecheckin(p: FnrhPrecheckin): void {
    this.precheckins.push(p);
  }

  callsTo(method: FakeFnrhMethod): FakeFnrhCall[] {
    return this.calls.filter((c) => c.method === method);
  }

  private record(cred: FnrhCredential, call: Omit<FakeFnrhCall, 'user' | 'requesterCpf'>): void {
    this.calls.push({ ...call, user: cred.user, requesterCpf: cred.requesterCpf });
    const failure = this.failures.shift();
    if (failure) {
      const status = STATUS_FOR[failure.code];
      const detail =
        failure.detail ?? (failure.code === 'BAD_REQUEST' ? 'FNRH_400' : `FNRH_${status}`);
      throw new FnrhError(failure.code, status, detail);
    }
  }

  private nextId(prefix: 'R' | 'H'): string {
    this.seq += 1;
    return `FAKE-${prefix}-${this.seq}`;
  }

  /**
   * Hóspedes de uma reserva no governo. Reserva que este fake não registrou (o E2E cria um fake
   * por comando) ganha uma lista própria, para `addGuest` funcionar sem o registro anterior.
   */
  private guestsOf(reservaId: string): FnrhRegisteredGuest[] {
    for (const reg of this.registered.values())
      if (reg.reservaId === reservaId) return reg.hospedes;
    let list = this.unregistered.get(reservaId);
    if (!list) {
      list = [];
      this.unregistered.set(reservaId, list);
    }
    return list;
  }

  private run<T>(fn: () => T): Promise<T> {
    try {
      return Promise.resolve(fn());
    } catch (err) {
      return Promise.reject(err);
    }
  }

  listDomain(cred: FnrhCredential, name: FnrhDomainName): Promise<{ id: string; label: string }[]> {
    return this.run(() => {
      this.record(cred, { method: 'listDomain', target: name });
      return this.domains[name].map((o) => ({ ...o }));
    });
  }

  testAccess(cred: FnrhCredential): Promise<void> {
    return this.run(() => {
      this.record(cred, { method: 'testAccess' });
    });
  }

  registerStay(
    cred: FnrhCredential,
    body: RegisterBody,
  ): Promise<{ reservaId: string; hospedes: FnrhRegisteredGuest[] }> {
    return this.run(() => {
      this.record(cred, { method: 'registerStay', target: body.reserva.numero_reserva, body });
      if (this.registered.has(body.reserva.numero_reserva)) {
        throw new FnrhError('CONFLICT', 409, 'FNRH_409');
      }
      const reservaId = this.nextId('R');
      const hospedes = body.dados_hospede.map((h) => ({
        hospedeId: this.nextId('H'),
        numeroDocumento: h.dados_pessoais.documento_id?.numero_documento ?? null,
        isPrincipal: h.is_principal,
      }));
      this.registered.set(body.reserva.numero_reserva, { reservaId, body, hospedes });
      return { reservaId, hospedes: hospedes.map((h) => ({ ...h })) };
    });
  }

  findReservation(
    cred: FnrhCredential,
    numeroReserva: string,
  ): Promise<{ reservaId: string } | null> {
    return this.run(() => {
      this.record(cred, { method: 'findReservation', target: numeroReserva });
      const reg = this.registered.get(numeroReserva);
      return reg ? { reservaId: reg.reservaId } : null;
    });
  }

  addGuest(
    cred: FnrhCredential,
    reservaId: string,
    body: AddGuestBody,
  ): Promise<{ hospedeId: string }> {
    return this.run(() => {
      this.record(cred, { method: 'addGuest', target: reservaId, body });
      const hospedeId = this.nextId('H');
      this.guestsOf(reservaId).push({
        hospedeId,
        numeroDocumento: body.dados_pessoais.documento_id?.numero_documento ?? null,
        isPrincipal: false,
      });
      return { hospedeId };
    });
  }

  listReservationGuests(cred: FnrhCredential, reservaId: string): Promise<FnrhReservationGuest[]> {
    return this.run(() => {
      this.record(cred, { method: 'listReservationGuests', target: reservaId });
      return this.guestsOf(reservaId).map((h) => ({
        hospedeId: h.hospedeId,
        numeroDocumento: h.numeroDocumento,
      }));
    });
  }

  checkinGuest(cred: FnrhCredential, hospedeId: string, at: Date): Promise<void> {
    return this.run(() => {
      this.record(cred, { method: 'checkinGuest', target: hospedeId, at });
    });
  }

  checkoutGuest(cred: FnrhCredential, hospedeId: string, at: Date): Promise<void> {
    return this.run(() => {
      this.record(cred, { method: 'checkoutGuest', target: hospedeId, at });
    });
  }

  listPrecheckins(
    cred: FnrhCredential,
    q: { from: LocalDate; to: LocalDate; linked: false },
  ): Promise<FnrhPrecheckin[]> {
    return this.run(() => {
      this.record(cred, { method: 'listPrecheckins', body: q });
      return this.precheckins.map((p) => structuredClone(p));
    });
  }
}
