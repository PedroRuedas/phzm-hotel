'use client';

import { Check, Copy, Hourglass } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

import { clockSkew, formatRemaining, remainingMs } from '../../_lib/clock';

const POLL_MS = 15_000;
/** Evento com a hora do servidor de cada consulta, para a contagem regressiva ressincronizar. */
const SERVER_NOW_EVENT = 'phzm:server-now';
const HOLD_EXPIRED_EVENT = 'phzm:hold-expired';

/**
 * Consulta o status da reserva a cada 15 s (rota GET leve, com o limite da busca) enquanto
 * ela estiver aguardando o sinal; quando muda (confirmada, expirada, cancelada), recarrega
 * os dados da página no servidor sem trocar de URL. Ao voltar para a aba, consulta na hora.
 * Não trava depois de pedir o refresh: se ele falhar, a próxima consulta pede de novo; quando
 * o novo status chega pela prop, o efeito é refeito (ou para, fora de `PENDING`).
 */
export function StatusPoller({ statusUrl, status }: { statusUrl: string; status: string }) {
  const router = useRouter();

  useEffect(() => {
    if (status !== 'PENDING') return;
    let active = true;

    async function check() {
      if (!active || document.visibilityState === 'hidden') return;
      try {
        const res = await fetch(statusUrl, { cache: 'no-store' });
        if (!res.ok) return;
        const body = (await res.json()) as { status?: string; serverNow?: string };
        if (!active) return;
        if (body.serverNow) {
          window.dispatchEvent(new CustomEvent(SERVER_NOW_EVENT, { detail: body.serverNow }));
        }
        if (body.status && body.status !== status) router.refresh();
      } catch {
        // Sem rede: tenta de novo no próximo ciclo.
      }
    }

    const timer = window.setInterval(check, POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void check();
    };
    const onExpire = () => void check();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener(HOLD_EXPIRED_EVENT, onExpire);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener(HOLD_EXPIRED_EVENT, onExpire);
    };
  }, [statusUrl, status, router]);

  return null;
}

/**
 * Contagem regressiva até o fim do prazo, pelo relógio do servidor: `serverNow` (hora da
 * renderização) dá o skew inicial, e cada consulta do polling o corrige. A hora do prazo
 * (`deadlineLabel`) já vem formatada no fuso do hotel pelo servidor. O texto do leitor de
 * tela não muda a cada segundo (o `timer` não é "live"); ao zerar, avisa o polling.
 */
export function Countdown({
  holdExpiresAt,
  serverNow,
  deadlineLabel,
}: {
  holdExpiresAt: string;
  serverNow: string;
  deadlineLabel: string;
}) {
  const [left, setLeft] = useState<number | null>(null);
  const skew = useRef(0);

  useEffect(() => {
    skew.current = clockSkew(serverNow, Date.now());
    let fired = false;
    const tick = () => {
      const ms = remainingMs(holdExpiresAt, Date.now(), skew.current);
      setLeft(ms);
      if (ms === 0 && !fired) {
        fired = true;
        window.dispatchEvent(new Event(HOLD_EXPIRED_EVENT));
      }
    };
    const onServerNow = (event: Event) => {
      const detail = (event as CustomEvent<string>).detail;
      skew.current = clockSkew(detail, Date.now());
      tick();
    };
    window.addEventListener(SERVER_NOW_EVENT, onServerNow);
    const first = window.setTimeout(tick, 0);
    const timer = window.setInterval(tick, 1000);
    return () => {
      window.removeEventListener(SERVER_NOW_EVENT, onServerNow);
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [holdExpiresAt, serverNow]);

  const over = left === 0;

  return (
    <div
      className={cn(
        'flex items-center gap-3 rounded-xl px-4 py-3',
        over ? 'bg-warning-soft text-foreground' : 'bg-muted',
      )}
    >
      <Hourglass aria-hidden="true" className="size-5 shrink-0 text-primary" />
      {over ? (
        <p className="text-sm leading-snug">
          <span className="font-medium">O prazo terminou às {deadlineLabel}.</span> Se você já
          pagou, envie o comprovante: a recepção confere.
        </p>
      ) : (
        <p className="flex flex-1 items-baseline justify-between gap-3 text-sm">
          <span>
            Quartos separados até <span className="font-medium tabular-nums">{deadlineLabel}</span>
          </span>
          <span
            role="timer"
            aria-label={`Tempo para pagar, até ${deadlineLabel}`}
            className="text-xl font-semibold tabular-nums"
          >
            {left === null ? '--:--' : formatRemaining(left)}
          </span>
        </p>
      )}
    </div>
  );
}

/** Copia um texto (a chave Pix, o código) e confirma com ícone e texto, nunca só a cor. */
export function CopyButton({
  value,
  label,
  className,
}: {
  value: string;
  label: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 2500);
    return () => window.clearTimeout(t);
  }, [copied]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      // Sem permissão de área de transferência: seleciona o texto para copiar à mão.
      window.prompt('Copie a chave:', value);
    }
  }

  return (
    <Button
      type="button"
      size="lg"
      onClick={copy}
      aria-label={label}
      className={cn('w-full sm:w-auto', className)}
    >
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      <span aria-live="polite">{copied ? 'Copiada' : 'Copiar'}</span>
    </Button>
  );
}
