'use server';

import type { ActionResult, ActionState } from '@/lib/action-result';
import {
  CANCELLATION_TEMPLATES,
  addHoliday,
  createPriceRule,
  createRatePlan,
  deletePriceRule,
  removeHoliday,
  updateRatePlan,
  type CancellationPolicy,
} from '@/modules/rates/rates';

import { FormReader, runSettingsAction } from '../_lib/settings-action';

const REVALIDATE = ['tarifas'];
const PAGE = 'tarifas';

const PLAN_FIELDS = {
  name: 'Informe o nome do plano, com até 80 caracteres.',
  discountPct: 'Informe um desconto de 0 a 100%.',
  cancellationPolicy: 'Escolha uma política de cancelamento.',
};

const RULE_FIELDS = {
  kind: 'Escolha o tipo de regra.',
  name: 'Informe o nome da regra, com até 80 caracteres.',
  startDate: 'Informe uma data válida.',
  endDate: 'Informe uma data válida.',
  weekdays: 'Escolha ao menos um dia da semana.',
  amount: 'Informe um valor em reais, como 320,00.',
  pctAdjust: 'Informe um ajuste de -100% a 1000%.',
  minStay: 'Informe um número de noites de 1 a 365.',
};

const HOLIDAY_FIELDS = {
  date: 'Informe uma data válida.',
  name: 'Informe o nome do feriado, com até 80 caracteres.',
};

function isPolicyKind(value: string): value is CancellationPolicy['kind'] {
  return Object.hasOwn(CANCELLATION_TEMPLATES, value);
}

function readPlan(form: FormData) {
  const f = new FormReader(form);
  const kind = f.text('policy');
  if (!isPolicyKind(kind)) f.fail('cancellationPolicy', PLAN_FIELDS.cancellationPolicy);
  const input = {
    name: f.text('name'),
    discountPct: f.optionalInt('discountPct', PLAN_FIELDS.discountPct) ?? 0,
    cancellationPolicy: isPolicyKind(kind)
      ? { ...CANCELLATION_TEMPLATES[kind] }
      : CANCELLATION_TEMPLATES.FLEXIBLE,
    active: f.checked('active'),
    publicVisible: f.checked('publicVisible'),
  };
  f.done();
  return input;
}

export async function createRatePlanAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return runSettingsAction(
    tenantSlug,
    { page: PAGE, revalidate: REVALIDATE, success: 'Plano criado.', fieldMessages: PLAN_FIELDS },
    async (h) => {
      const roomTypeId = new FormReader(form).text('roomTypeId');
      await createRatePlan(h, tenantSlug, { roomTypeId, ...readPlan(form) });
    },
  );
}

export async function updateRatePlanAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return runSettingsAction(
    tenantSlug,
    {
      page: PAGE,
      revalidate: REVALIDATE,
      success: 'Plano atualizado.',
      fieldMessages: PLAN_FIELDS,
    },
    async (h) => {
      const id = new FormReader(form).text('id');
      await updateRatePlan(h, tenantSlug, { id, ...readPlan(form) });
    },
  );
}

export async function createPriceRuleAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return runSettingsAction(
    tenantSlug,
    { page: PAGE, revalidate: REVALIDATE, success: 'Regra criada.', fieldMessages: RULE_FIELDS },
    async (h) => {
      const f = new FormReader(form);
      const kind = f.text('kind');
      const input = {
        roomTypeId: f.text('roomTypeId'),
        kind: kind as 'WEEKEND',
        name: f.text('name'),
        startDate: f.optionalText('startDate'),
        endDate: f.optionalText('endDate'),
        weekdays: kind === 'WEEKEND' ? f.ints('weekdays') : undefined,
        amount: f.money('amount', { required: false }),
        pctAdjust: f.optionalInt('pctAdjust', RULE_FIELDS.pctAdjust),
        minStay: f.optionalInt('minStay', RULE_FIELDS.minStay),
      };
      f.done();
      // `kind` e o resto são validados pelo Zod do serviço.
      await createPriceRule(h, tenantSlug, input);
    },
  );
}

export async function deletePriceRuleAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return runSettingsAction(
    tenantSlug,
    { page: PAGE, revalidate: REVALIDATE, success: 'Regra removida.' },
    async (h) => {
      await deletePriceRule(h, tenantSlug, new FormReader(form).text('id'));
    },
  );
}

export async function addHolidayAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return runSettingsAction(
    tenantSlug,
    {
      page: PAGE,
      revalidate: REVALIDATE,
      success: 'Feriado adicionado.',
      fieldMessages: HOLIDAY_FIELDS,
      duplicateField: 'date',
    },
    async (h) => {
      const f = new FormReader(form);
      await addHoliday(h, tenantSlug, { date: f.text('date'), name: f.text('name') });
    },
  );
}

export async function removeHolidayAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  return runSettingsAction(
    tenantSlug,
    { page: PAGE, revalidate: REVALIDATE, success: 'Feriado removido.' },
    async (h) => {
      await removeHoliday(h, tenantSlug, new FormReader(form).text('id'));
    },
  );
}
