/**
 * Calendário público de um quarto (`/ical/<token>.ics`), um por canal de destino (spec da
 * Fase 4, objetivo 5). Traz as ocupações ativas (estadias, manutenção e bloqueios importados
 * de OUTROS canais) de hoje − 30 dias até + 2 anos, sem dado pessoal nenhum. Os bloqueios
 * importados do mesmo canal do link ficam de fora, para não criar eco.
 */
import type { IcalChannel } from '@/generated/prisma/enums';
import { addDays, fromDbDate, toDbDate, todayIn, type LocalDate } from '@/lib/dates';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';
import { consumeRateLimit } from '@/server/security/rate-limit';

import { exportTokenHash } from './feeds';

const LOOKBACK_DAYS = 30;
const LOOKAHEAD_DAYS = 2 * 366;
const RATE_LIMIT = 60;
const RATE_WINDOW_SECONDS = 60;
const FILE = /^([A-Za-z0-9_-]{43})\.ics$/;
const MAX_LINE_BYTES = 75;

export interface ExportEvent {
  uid: string;
  startDate: LocalDate;
  endDate: LocalDate;
}

function icsDate(d: LocalDate): string {
  return d.replaceAll('-', '');
}

function icsStamp(d: Date): string {
  return d
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
}

/** Dobra a linha em pedaços de até 75 bytes (RFC 5545 §3.1), sem partir um caractere. */
function fold(line: string): string {
  const out: string[] = [];
  let current = '';
  let bytes = 0;
  for (const ch of line) {
    const size = Buffer.byteLength(ch, 'utf8');
    // Linhas de continuação começam com um espaço, que conta no limite.
    const limit = out.length === 0 ? MAX_LINE_BYTES : MAX_LINE_BYTES - 1;
    if (bytes + size > limit) {
      out.push(current);
      current = '';
      bytes = 0;
    }
    current += ch;
    bytes += size;
  }
  out.push(current);
  return out.join('\r\n ');
}

export function renderIcs(events: readonly ExportEvent[], stamp: Date): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Phzm Hotel//iCal//PT-BR',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
  ];
  for (const event of events) {
    lines.push(
      'BEGIN:VEVENT',
      `UID:${event.uid}`,
      `DTSTAMP:${icsStamp(stamp)}`,
      `DTSTART;VALUE=DATE:${icsDate(event.startDate)}`,
      `DTEND;VALUE=DATE:${icsDate(event.endDate)}`,
      'SUMMARY:Indisponível',
      'END:VEVENT',
    );
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}

export async function buildRoomCalendar(
  tenantId: string,
  roomId: string,
  channel: IcalChannel,
  deps: { now?: () => Date } = {},
): Promise<string> {
  const now = (deps.now ?? (() => new Date()))();
  const rows = await withTenant(tenantId, async (tx) => {
    const tenant = await tx.tenant.findFirst({
      where: { id: tenantId },
      select: { timezone: true },
    });
    const today = todayIn(tenant?.timezone ?? 'America/Sao_Paulo', now);
    return tx.roomOccupancy.findMany({
      where: {
        tenantId,
        roomId,
        active: true,
        endDate: { gt: toDbDate(addDays(today, -LOOKBACK_DAYS)) },
        startDate: { lt: toDbDate(addDays(today, LOOKAHEAD_DAYS)) },
        // Sem eco: o que veio deste canal não volta para ele.
        NOT: { block: { kind: 'EXTERNAL', icalFeed: { channel } } },
      },
      orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
      select: { id: true, startDate: true, endDate: true },
    });
  });
  return renderIcs(
    rows.map((r) => ({
      uid: `${r.id}@phzm`,
      startDate: fromDbDate(r.startDate),
      endDate: fromDbDate(r.endDate),
    })),
    now,
  );
}

export type ExportResponse =
  { status: 200; body: string } | { status: 404 } | { status: 429; retryAfterSeconds: number };

/**
 * Atende `/ical/<file>`: limite por IP, token pelo hash (função SECURITY DEFINER que devolve
 * só hotel, quarto e canal) e o calendário. Token inválido, girado ou alheio: 404 igual.
 */
export async function serveIcalExport(
  file: string,
  ip: string,
  deps: { now?: () => Date } = {},
): Promise<ExportResponse> {
  const limit = await consumeRateLimit(`ical:export:ip:${ip}`, RATE_LIMIT, RATE_WINDOW_SECONDS);
  if (!limit.allowed) return { status: 429, retryAfterSeconds: limit.retryAfterSeconds };
  const match = FILE.exec(file);
  if (!match) return { status: 404 };
  const rows = await db.$queryRaw<{ tenant_id: string; room_id: string; channel: IcalChannel }[]>`
    select tenant_id, room_id, channel from public.ical_export_lookup(${exportTokenHash(match[1]!)})`;
  const found = rows[0];
  if (!found) return { status: 404 };
  return {
    status: 200,
    body: await buildRoomCalendar(found.tenant_id, found.room_id, found.channel, deps),
  };
}
