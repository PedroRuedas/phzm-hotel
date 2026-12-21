import Image from 'next/image';

import { CopyButton } from '@/app/(public-booking)/reservar/[tenantSlug]/r/[token]/status-poller';

/**
 * QR do Pix do Mercado Pago (PNG que o MP devolve) e o copia e cola, com "Copiar". Usado na
 * página da reserva do hóspede (sinal) e na página "Assinatura" do painel.
 */
export function PixQr({
  qrCode,
  qrCodeBase64,
  alt,
}: {
  qrCode: string;
  qrCodeBase64: string | null;
  alt: string;
}) {
  return (
    <div className="flex flex-col items-center gap-4 border-t border-border pt-5">
      {qrCodeBase64 ? (
        <Image
          src={`data:image/png;base64,${qrCodeBase64}`}
          alt={alt}
          width={224}
          height={224}
          unoptimized
          data-testid="pix-qr"
          className="size-56 rounded-xl border border-border bg-white p-2"
        />
      ) : null}
      <div className="flex w-full flex-col gap-3">
        <p className="text-sm text-muted-foreground">Pix copia e cola</p>
        <p
          data-testid="pix-copy-paste"
          className="max-h-28 overflow-y-auto rounded-lg bg-muted px-4 py-3 font-mono text-sm break-all"
        >
          {qrCode}
        </p>
        <CopyButton value={qrCode} label="Copiar código Pix" />
      </div>
    </div>
  );
}
