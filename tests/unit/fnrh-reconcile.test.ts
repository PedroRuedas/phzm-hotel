import { describe, expect, it } from 'vitest';

import {
  fnrhBlockReason,
  planFnrh,
  type ReconcileRow,
  type ReconcileState,
} from '@/modules/fnrh/enqueue';

const PRIMARY = 'g-principal';
const COMPANION = 'g-acompanhante';

function state(over: Partial<ReconcileState> = {}): ReconcileState {
  return {
    connection: 'CONNECTED',
    autoSubmit: true,
    manual: false,
    reservationStatus: 'CHECKED_IN',
    rows: [],
    guests: [
      { guestId: PRIMARY, excluded: false, ready: true, hospedeId: null, checkedOutAt: null },
    ],
    ...over,
  };
}

function row(over: Partial<ReconcileRow> & Pick<ReconcileRow, 'operation' | 'status'>) {
  const guestId = over.guestId ?? null;
  return { key: `r:${over.operation}:${guestId ?? '-'}`, guestId, ...over };
}

const EMPTY = { upserts: [], blockPending: null, cancelUnsent: false };

describe('planFnrh: as seis regras de §5.3.3', () => {
  it('1. sem conexão e uma linha PENDING: para tudo com SEM_CONEXAO e não cria nada', () => {
    const plan = planFnrh(
      state({ connection: 'NONE', rows: [row({ operation: 'REGISTER', status: 'PENDING' })] }),
    );
    expect(plan).toEqual({ ...EMPTY, blockPending: 'SEM_CONEXAO' });
  });

  it('1. conexão recusada: CONEXAO_RECUSADA', () => {
    const plan = planFnrh(
      state({
        connection: 'NEEDS_RECONNECT',
        rows: [row({ operation: 'REGISTER', status: 'PENDING' })],
      }),
    );
    expect(plan).toEqual({ ...EMPTY, blockPending: 'CONEXAO_RECUSADA' });
  });

  it('1. sem conexão e sem linhas: plano vazio', () => {
    expect(planFnrh(state({ connection: 'NONE' }))).toEqual(EMPTY);
  });

  it('2. envio automático desligado, sem manual e sem linhas: plano vazio', () => {
    expect(planFnrh(state({ autoSubmit: false }))).toEqual(EMPTY);
  });

  it('2. envio automático desligado com manual: cria o REGISTER', () => {
    const plan = planFnrh(state({ autoSubmit: false, manual: true }));
    expect(plan.upserts).toEqual([
      {
        operation: 'REGISTER',
        guestId: null,
        status: 'PENDING',
        lastError: null,
        resetAttempts: false,
      },
    ]);
  });

  it('3. reserva CONFIRMED: plano vazio', () => {
    expect(planFnrh(state({ reservationStatus: 'CONFIRMED' }))).toEqual(EMPTY);
    expect(planFnrh(state({ reservationStatus: 'CONFIRMED', manual: true }))).toEqual(EMPTY);
  });

  it('4. CHECKED_IN com todos prontos: REGISTER PENDING', () => {
    expect(planFnrh(state())).toEqual({
      ...EMPTY,
      upserts: [
        {
          operation: 'REGISTER',
          guestId: null,
          status: 'PENDING',
          lastError: null,
          resetAttempts: false,
        },
      ],
    });
  });

  it('4. um hóspede sem ficha pronta: REGISTER BLOCKED FICHA_INCOMPLETA', () => {
    const plan = planFnrh(
      state({
        guests: [
          { guestId: PRIMARY, excluded: false, ready: true, hospedeId: null, checkedOutAt: null },
          {
            guestId: COMPANION,
            excluded: false,
            ready: false,
            hospedeId: null,
            checkedOutAt: null,
          },
        ],
      }),
    );
    expect(plan.upserts).toEqual([
      {
        operation: 'REGISTER',
        guestId: null,
        status: 'BLOCKED',
        lastError: 'FICHA_INCOMPLETA',
        resetAttempts: false,
      },
    ]);
  });

  it('4. hóspede excluído do envio sem ficha pronta não trava: PENDING', () => {
    const plan = planFnrh(
      state({
        guests: [
          { guestId: PRIMARY, excluded: false, ready: true, hospedeId: null, checkedOutAt: null },
          { guestId: COMPANION, excluded: true, ready: false, hospedeId: null, checkedOutAt: null },
        ],
      }),
    );
    expect(plan.upserts.map((u) => [u.operation, u.status])).toEqual([['REGISTER', 'PENDING']]);
  });

  it('4. manual sobre um REGISTER FAILED: volta a PENDING zerando as tentativas', () => {
    const plan = planFnrh(
      state({ manual: true, rows: [row({ operation: 'REGISTER', status: 'FAILED' })] }),
    );
    expect(plan.upserts).toEqual([
      {
        operation: 'REGISTER',
        guestId: null,
        status: 'PENDING',
        lastError: null,
        resetAttempts: true,
      },
    ]);
  });

  it('4. REGISTER FAILED sem manual fica como está', () => {
    const plan = planFnrh(state({ rows: [row({ operation: 'REGISTER', status: 'FAILED' })] }));
    expect(plan).toEqual(EMPTY);
  });

  it('4. REGISTER PROCESSING não é tocado', () => {
    const plan = planFnrh(
      state({
        reservationStatus: 'CHECKED_OUT',
        rows: [row({ operation: 'REGISTER', status: 'PROCESSING' })],
      }),
    );
    expect(plan).toEqual(EMPTY);
  });

  it('4. CHECKED_OUT sem REGISTER: só o REGISTER (sai com CHECKOUT_REALIZADO), nenhum CHECKOUT', () => {
    const plan = planFnrh(state({ reservationStatus: 'CHECKED_OUT' }));
    expect(plan.upserts.map((u) => [u.operation, u.status])).toEqual([['REGISTER', 'PENDING']]);
  });

  it('5. REGISTER SENT e um acompanhante novo pronto: ADD_GUEST PENDING', () => {
    const plan = planFnrh(
      state({
        rows: [row({ operation: 'REGISTER', status: 'SENT' })],
        guests: [
          { guestId: PRIMARY, excluded: false, ready: true, hospedeId: 'h-1', checkedOutAt: null },
          { guestId: COMPANION, excluded: false, ready: true, hospedeId: null, checkedOutAt: null },
        ],
      }),
    );
    expect(plan).toEqual({
      ...EMPTY,
      upserts: [
        {
          operation: 'ADD_GUEST',
          guestId: COMPANION,
          status: 'PENDING',
          lastError: null,
          resetAttempts: false,
        },
      ],
    });
  });

  it('5. REGISTER SENT e um acompanhante novo sem ficha: ADD_GUEST BLOCKED', () => {
    const plan = planFnrh(
      state({
        rows: [row({ operation: 'REGISTER', status: 'SENT' })],
        guests: [
          { guestId: PRIMARY, excluded: false, ready: true, hospedeId: 'h-1', checkedOutAt: null },
          {
            guestId: COMPANION,
            excluded: false,
            ready: false,
            hospedeId: null,
            checkedOutAt: null,
          },
        ],
      }),
    );
    expect(plan.upserts).toEqual([
      {
        operation: 'ADD_GUEST',
        guestId: COMPANION,
        status: 'BLOCKED',
        lastError: 'FICHA_INCOMPLETA',
        resetAttempts: false,
      },
    ]);
  });

  it('5. REGISTER SENT e tudo já no governo: ficha editada não cria linha', () => {
    const plan = planFnrh(
      state({
        rows: [row({ operation: 'REGISTER', status: 'SENT' })],
        guests: [
          { guestId: PRIMARY, excluded: false, ready: true, hospedeId: 'h-1', checkedOutAt: null },
        ],
      }),
    );
    expect(plan).toEqual(EMPTY);
  });

  it('5. CHECKED_OUT com REGISTER SENT: CHECKOUT para quem tem hospedeId e ainda não saiu', () => {
    const plan = planFnrh(
      state({
        reservationStatus: 'CHECKED_OUT',
        rows: [row({ operation: 'REGISTER', status: 'SENT' })],
        guests: [
          { guestId: PRIMARY, excluded: false, ready: true, hospedeId: 'h-1', checkedOutAt: null },
          {
            guestId: COMPANION,
            excluded: false,
            ready: true,
            hospedeId: 'h-2',
            checkedOutAt: new Date('2027-01-12T15:00:00Z'),
          },
        ],
      }),
    );
    expect(plan.upserts).toEqual([
      {
        operation: 'CHECKOUT',
        guestId: PRIMARY,
        status: 'PENDING',
        lastError: null,
        resetAttempts: false,
      },
    ]);
  });

  it('5. CHECKOUT já SENT ou FAILED (sem manual) não é recriado', () => {
    const plan = planFnrh(
      state({
        reservationStatus: 'CHECKED_OUT',
        rows: [
          row({ operation: 'REGISTER', status: 'SENT' }),
          row({ operation: 'CHECKOUT', guestId: PRIMARY, status: 'FAILED' }),
        ],
        guests: [
          { guestId: PRIMARY, excluded: false, ready: true, hospedeId: 'h-1', checkedOutAt: null },
        ],
      }),
    );
    expect(plan).toEqual(EMPTY);
  });

  it('5. manual reativa o CHECKOUT FAILED', () => {
    const plan = planFnrh(
      state({
        manual: true,
        reservationStatus: 'CHECKED_OUT',
        rows: [
          row({ operation: 'REGISTER', status: 'SENT' }),
          row({ operation: 'CHECKOUT', guestId: PRIMARY, status: 'FAILED' }),
        ],
        guests: [
          { guestId: PRIMARY, excluded: false, ready: true, hospedeId: 'h-1', checkedOutAt: null },
        ],
      }),
    );
    expect(plan.upserts).toEqual([
      {
        operation: 'CHECKOUT',
        guestId: PRIMARY,
        status: 'PENDING',
        lastError: null,
        resetAttempts: true,
      },
    ]);
  });

  it('6. REGISTER CANCELLED: cancela o que não foi enviado', () => {
    const plan = planFnrh(state({ rows: [row({ operation: 'REGISTER', status: 'CANCELLED' })] }));
    expect(plan).toEqual({ ...EMPTY, cancelUnsent: true });
  });

  it('6. REGISTER CANCELLED com manual: reativa o REGISTER', () => {
    const plan = planFnrh(
      state({ manual: true, rows: [row({ operation: 'REGISTER', status: 'CANCELLED' })] }),
    );
    expect(plan).toEqual({
      ...EMPTY,
      upserts: [
        {
          operation: 'REGISTER',
          guestId: null,
          status: 'PENDING',
          lastError: null,
          resetAttempts: true,
        },
      ],
    });
  });
});

describe('fnrhBlockReason', () => {
  it('diz de quem falta a ficha, pelo primeiro nome; excluídos não contam', () => {
    expect(
      fnrhBlockReason([
        { name: 'Carlos Pereira', excluded: false, ready: true },
        { name: 'Bruno Lima', excluded: true, ready: false },
        { name: '  Ana   Souza ', excluded: false, ready: false },
      ]),
    ).toBe('Parada: falta a ficha de Ana');
  });

  it('todos prontos: null', () => {
    expect(fnrhBlockReason([{ name: 'Carlos Pereira', excluded: false, ready: true }])).toBeNull();
  });
});
