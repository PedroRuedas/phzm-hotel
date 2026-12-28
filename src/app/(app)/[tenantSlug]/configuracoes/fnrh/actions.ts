'use server';

import type { ActionResult, ActionState } from '@/lib/action-result';
import {
  connectFnrh,
  disconnectFnrh,
  FnrhConnectError,
  setFnrhAutoSubmit,
  testFnrhConnection,
} from '@/modules/fnrh/connection';

import { FormReader, runSettingsAction } from '../../_lib/settings-action';

const PAGE = 'configuracoes/fnrh';

const FIELDS = {
  user: 'Informe o usuário da chave de acesso.',
  key: 'Informe a chave de acesso.',
  requesterCpf: 'Informe o CPF com 11 números.',
  cnpj: 'Informe o CNPJ com 14 números.',
  cadastur: 'Informe o número do Cadastur.',
};

function knownError(error: unknown): string | null {
  return error instanceof FnrhConnectError ? error.message : null;
}

function run(
  tenantSlug: string,
  success: string,
  work: (h: Headers) => Promise<void>,
): Promise<ActionResult> {
  return runSettingsAction(
    tenantSlug,
    { page: PAGE, revalidate: [PAGE], success, fieldMessages: FIELDS, knownError },
    work,
  );
}

/** Conecta (ou troca a chave): testa no governo e grava cifrado. Dono e gerente. */
export async function connectFnrhAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return run(tenantSlug, 'Ficha do governo conectada.', async (h) => {
    const f = new FormReader(form);
    const input = {
      user: f.text('user'),
      key: f.text('key'),
      requesterCpf: f.text('requesterCpf'),
      cnpj: f.optionalText('cnpj'),
      cadastur: f.optionalText('cadastur'),
    };
    f.done();
    await connectFnrh(h, tenantSlug, input);
  });
}

/** "Testar conexão" com a credencial gravada. */
export async function testFnrhAction(tenantSlug: string): Promise<ActionResult> {
  return run(tenantSlug, 'Conexão funcionando.', (h) => testFnrhConnection(h, tenantSlug));
}

/** Desconecta: apaga a credencial e para os envios na fila. */
export async function disconnectFnrhAction(tenantSlug: string): Promise<ActionResult> {
  return run(tenantSlug, 'Ficha do governo desconectada.', (h) => disconnectFnrh(h, tenantSlug));
}

/** "Enviar sozinho no check-in": o formulário manda `autoSubmit` = `1` (ligar) ou `0`. */
export async function setFnrhAutoSubmitAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return run(tenantSlug, 'Envio automático atualizado.', (h) =>
    setFnrhAutoSubmit(h, tenantSlug, { autoSubmit: form.get('autoSubmit') === '1' }),
  );
}
