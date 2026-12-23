'use client';

import { Download, Eye, FileText, ImageIcon, Paperclip, Trash2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { toast } from 'sonner';

import { prepareUpload } from '@/components/documents/prepare-upload';
import { CheckboxField } from '@/components/form/checkbox-field';
import { FormAlert } from '@/components/form/form-alert';
import { SelectField } from '@/components/form/select-field';
import { SubmitButton } from '@/components/form/submit-button';
import { useActionForm } from '@/components/form/use-action-form';
import { Button } from '@/components/ui/button';
import type { GuestFichaView } from '@/modules/guests/ficha';

import { Overlay, type Surface, surfaceForViewport } from '../../mapa/overlay';
import { deleteDocumentAction } from './actions';
import type { FichaContext } from './guest-ficha-form';

export type DocumentKind = 'FRONT' | 'BACK' | 'PASSPORT' | 'OTHER';

/** Um documento ativo na tela: só metadados (a imagem carrega em "Ver"). */
export interface DeskDocument {
  id: string;
  kind: DocumentKind;
  mime: string;
  /** "10/06/2031 14:05", no fuso do hotel. */
  createdLabel: string;
  /** Nome de quem enviou, ou `'guest'` quando foi o próprio hóspede. */
  uploadedBy: string;
}

export interface DocumentsContext extends FichaContext {
  code: string;
  /** O servidor tem storage: senão a seção só avisa que documentos não estão disponíveis. */
  configured: boolean;
}

const KIND_LABEL: Record<DocumentKind, string> = {
  FRONT: 'Frente do documento',
  BACK: 'Verso do documento',
  PASSPORT: 'Passaporte',
  OTHER: 'Outro documento',
};

const ACCEPT = 'image/jpeg,image/png,image/webp,application/pdf';
const MAX_ACTIVE = 6;
const UPLOAD_FAILED = 'Não deu para enviar o arquivo. Confira a conexão e tente de novo.';

function documentsUrl(context: DocumentsContext, suffix = ''): string {
  return `/${encodeURIComponent(context.tenantSlug)}/reservas/${encodeURIComponent(context.code)}/documentos${suffix}`;
}

function UploadForm({
  context,
  guest,
  onDone,
}: {
  context: DocumentsContext;
  guest: GuestFichaView;
  onDone: () => void;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const file = fileInput.current?.files?.[0];
    if (!file) {
      setError('Escolha a foto ou o PDF do documento.');
      return;
    }
    if (form.get('consent') !== 'on') {
      setError('Confirme que o hóspede autorizou guardar a foto do documento.');
      return;
    }
    setError(null);
    setPending(true);
    try {
      const body = await prepareUpload(file);
      const params = new URLSearchParams({
        guest: guest.guestId,
        kind: String(form.get('kind') ?? 'FRONT'),
        consent: '1',
      });
      const response = await fetch(documentsUrl(context, `?${params}`), {
        method: 'POST',
        headers: { 'Content-Type': body.type || file.type },
        body,
      });
      const result = (await response.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
      } | null;
      if (!response.ok || !result?.ok) {
        setError(result?.error ?? UPLOAD_FAILED);
        return;
      }
      toast.success('Documento anexado.');
      onDone();
      router.refresh();
    } catch {
      setError(UPLOAD_FAILED);
    } finally {
      setPending(false);
    }
  }

  return (
    <form
      onSubmit={onSubmit}
      noValidate
      aria-label="Anexar documento"
      className="flex flex-col gap-4"
    >
      {error ? <FormAlert>{error}</FormAlert> : null}
      <SelectField
        label="Tipo"
        name="kind"
        defaultValue="FRONT"
        options={(Object.keys(KIND_LABEL) as DocumentKind[]).map((kind) => ({
          value: kind,
          label: KIND_LABEL[kind],
        }))}
      />
      <label className="flex flex-col gap-1.5 text-[0.9375rem] font-medium">
        Foto ou PDF
        <input
          ref={fileInput}
          type="file"
          name="file"
          accept={ACCEPT}
          capture="environment"
          className="min-h-11 text-sm font-normal file:mr-3 file:min-h-11 file:rounded-md file:border file:border-border file:bg-background file:px-3"
        />
        <span className="text-sm font-normal text-muted-foreground">
          JPG, PNG, WebP ou PDF, até 10 MB. Fotos grandes são reduzidas antes do envio.
        </span>
      </label>
      <CheckboxField name="consent" label="O hóspede autorizou guardar a foto do documento" />
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" className="min-h-11" onClick={onDone}>
          Voltar
        </Button>
        <SubmitButton pending={pending} pendingLabel="Enviando...">
          Anexar documento
        </SubmitButton>
      </div>
    </form>
  );
}

function DeleteForm({
  context,
  document,
  onDone,
}: {
  context: DocumentsContext;
  document: DeskDocument;
  onDone: () => void;
}) {
  const { pending, formAlert, formProps } = useActionForm(
    deleteDocumentAction.bind(null, context.tenantSlug),
    { onSuccess: onDone },
  );
  return (
    <form {...formProps} aria-label="Apagar documento" className="flex flex-col gap-3">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="reservationId" value={context.reservationId} />
      <input type="hidden" name="documentId" value={document.id} />
      <SubmitButton pending={pending} pendingLabel="Apagando..." variant="destructive">
        <Trash2 aria-hidden="true" />
        Apagar documento
      </SubmitButton>
    </form>
  );
}

function ViewDocument({
  context,
  document,
  onDone,
}: {
  context: DocumentsContext;
  document: DeskDocument;
  onDone: () => void;
}) {
  const url = documentsUrl(context, `/${document.id}`);
  const isPdf = document.mime === 'application/pdf';
  return (
    <div className="flex flex-col gap-4">
      {isPdf ? (
        <Button asChild variant="outline" className="min-h-11 w-fit">
          <a href={url} download="documento.pdf">
            <Download aria-hidden="true" />
            Baixar
          </a>
        </Button>
      ) : (
        // A imagem só carrega aqui, ao tocar em "Ver": cada acesso fica registrado.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={url}
          alt={KIND_LABEL[document.kind]}
          className="max-h-[60vh] w-full rounded-md border border-border object-contain"
        />
      )}
      <DeleteForm context={context} document={document} onDone={onDone} />
    </div>
  );
}

type Open = { kind: 'upload' } | { kind: 'view'; document: DeskDocument };

/**
 * Fotos de documento de um hóspede, na ficha. Só para quem tem `guests.view_documents` (quem
 * renderiza decide). A lista mostra tipo, data e quem enviou; a imagem só carrega em "Ver".
 */
export function GuestDocuments({
  context,
  guest,
  documents,
}: {
  context: DocumentsContext;
  guest: GuestFichaView;
  documents: readonly DeskDocument[];
}) {
  const [open, setOpen] = useState<Open | null>(null);
  const [surface, setSurface] = useState<Surface | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const close = () => {
    setOpen(null);
    setSurface(null);
  };
  const show = (next: Open, button: HTMLButtonElement) => {
    opener.current = button;
    setOpen(next);
    setSurface(surfaceForViewport());
  };
  const canUpload = context.configured && !guest.anonymized && documents.length < MAX_ACTIVE;

  return (
    <details data-field="guest-documents" className="group rounded-lg border border-border">
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 px-3.5 py-2 text-sm font-medium">
        <span>Fotos de documento</span>
        <span className="font-normal text-muted-foreground tabular-nums">
          {documents.length === 0
            ? 'Nenhuma'
            : documents.length === 1
              ? '1 arquivo'
              : `${documents.length} arquivos`}
        </span>
      </summary>
      <div className="flex flex-col gap-3 border-t border-border px-3.5 py-3">
        {!context.configured ? (
          <p className="text-sm text-muted-foreground">
            Documentos não disponíveis neste servidor.
          </p>
        ) : null}
        {documents.length > 0 ? (
          <ul className="flex flex-col divide-y divide-border">
            {documents.map((doc) => (
              <li key={doc.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span className="flex min-w-0 items-start gap-2 text-sm">
                  {doc.mime === 'application/pdf' ? (
                    <FileText aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                  ) : (
                    <ImageIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                  )}
                  <span className="flex flex-col">
                    <span className="font-medium">{KIND_LABEL[doc.kind]}</span>
                    <span className="text-muted-foreground">
                      {doc.createdLabel} ·{' '}
                      {doc.uploadedBy === 'guest'
                        ? 'enviado pelo hóspede'
                        : `por ${doc.uploadedBy}`}
                    </span>
                  </span>
                </span>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  disabled={!context.configured}
                  onClick={(e) => show({ kind: 'view', document: doc }, e.currentTarget)}
                >
                  <Eye aria-hidden="true" />
                  Ver
                  <span className="sr-only">
                    {' '}
                    {KIND_LABEL[doc.kind]} de {guest.values.name}
                  </span>
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
        <p className="text-sm text-muted-foreground">
          Guardadas cifradas. Cada vez que alguém vê uma foto fica registrado.
        </p>
        {canUpload ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11 w-fit"
            onClick={(e) => show({ kind: 'upload' }, e.currentTarget)}
          >
            <Paperclip aria-hidden="true" />
            Anexar foto<span className="sr-only"> do documento de {guest.values.name}</span>
          </Button>
        ) : context.configured && !guest.anonymized ? (
          <p className="text-sm text-muted-foreground">
            Este hóspede já tem {MAX_ACTIVE} documentos. Apague um para enviar outro.
          </p>
        ) : null}
      </div>
      {open && surface ? (
        <Overlay
          surface={surface}
          title={open.kind === 'upload' ? 'Anexar documento' : KIND_LABEL[open.document.kind]}
          description={
            open.kind === 'upload'
              ? `Foto do documento de ${guest.values.name}.`
              : `${open.document.createdLabel}. Este acesso fica registrado.`
          }
          onClose={close}
          returnFocus={() => {
            if (opener.current?.isConnected) opener.current.focus();
          }}
        >
          {open.kind === 'upload' ? (
            <UploadForm context={context} guest={guest} onDone={close} />
          ) : (
            <ViewDocument context={context} document={open.document} onDone={close} />
          )}
        </Overlay>
      ) : null}
    </details>
  );
}
