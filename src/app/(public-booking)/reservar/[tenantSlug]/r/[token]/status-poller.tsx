'use client';

import { Check, Copy, Hourglass } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

const POLL_MS = 15_000;

/**
 * Consulta o status da reserva a cada 15 s (rota GET leve, com o limite da busca) enquanto
 * ela estiver aguardando o sinal; quando muda (confirmada, expirada, cancelada), recarrega
 * os dados da página no servidor sem trocar de URL. Ao voltar para a aba, consulta na hora.
 */
export function StatusPoller({ statusUrl, status }: { statusUrl: string; status: string }) {
  const router = useRouter();
  const current = useRef(status);

  useEffect(() => {
    current.current = status;
    if (status !== 'PENDING') return;
    let stopped = false;

    async function check() {
      if (stopped || document.visibilityState === 'hidden') return;
      try {
        const res = await fetch(statusUrl, { cache: 'no-store' });
        if (!res.ok) return;
        const body = (await res.json()) as { status?: string };
        if (!stopped && body.status && body.status !== current.current) {
          stopped = true;
          router.refresh();
        }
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
    window.addEventListener('phzm:hold-expired', onExpire);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('phzm:hold-expired', onExpire);
    };
  }, [statusUrl, status, router]);

  return null;
}

function remaining(until: number, now: number): string {
  const total = Math.max(0, Math.floor((until - now) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(h > 0 ? 2 : 1, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * Contagem regressiva até o fim do prazo. O texto do leitor de tela não muda a cada
 * segundo (o `timer` não é "live"); ao zerar, avisa o polling para consultar na hora.
 */
export function Countdown({ holdExpiresAt }: { holdExpiresAt: string }) {
  const until = new Date(holdExpiresAt).getTime();
  const [now, setNow] = useState<number | null>(null);

  useEffect(() => {
    // O relógio só existe no navegador: o primeiro tique vem logo depois da hidratação.
    const tick = () => {
      const t = Date.now();
      setNow(t);
      if (t >= until) {
        window.clearInterval(timer);
        window.dispatchEvent(new Event('phzm:hold-expired'));
      }
    };
    const first = window.setTimeout(tick, 0);
    const timer = window.setInterval(tick, 1000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [until]);

  const over = now !== null && now >= until;
  const time = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' }).format(
    until,
  );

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
          <span className="font-medium">O prazo terminou às {time}.</span> Se você já pagou, envie o
          comprovante: a recepção confere.
        </p>
      ) : (
        <p className="flex flex-1 items-baseline justify-between gap-3 text-sm">
          <span>
            Quartos separados até <span className="font-medium tabular-nums">{time}</span>
          </span>
          <span
            role="timer"
            aria-label={`Tempo para pagar, até ${time}`}
            className="text-xl font-semibold tabular-nums"
            suppressHydrationWarning
          >
            {now === null ? '--:--' : remaining(until, now)}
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
