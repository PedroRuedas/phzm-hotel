import { addDays } from '@/lib/dates';

import { computeKpis, type KpiDataset } from './kpis';

/** Escapa texto antes de abrir em planilhas. Números gerados pelo relatório são valores numéricos. */
export function csvCell(value: string | number): string {
  if (typeof value === 'number') return String(value);
  const safe = /^[\s\uFEFF]*[=+\-@]|^[\t\r\n]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

/** CSV com linhas de resumo e os lançamentos que compõem o caixa líquido. */
export function indicatorsCsv(dataset: KpiDataset): string {
  const k = computeKpis(dataset);
  const rows: (string | number)[][] = [
    [
      'Tipo',
      'Indicador / Meio',
      'Data inicial',
      'Data final',
      'Reserva',
      'Quantidade',
      'Valor (centavos)',
    ],
    [
      'Resumo',
      'Caixa líquido',
      dataset.from,
      addDays(dataset.to, -1),
      '',
      k.cashByMethod.reduce((sum, row) => sum + row.count, 0),
      k.cashIn,
    ],
    ['Resumo', 'Diárias', dataset.from, addDays(dataset.to, -1), '', '', k.roomsRevenue],
    ['Resumo', 'Consumos', dataset.from, addDays(dataset.to, -1), '', '', k.extrasRevenue],
    ...k.cashByMethod.map((row) => [
      'Por meio',
      row.method,
      dataset.from,
      addDays(dataset.to, -1),
      '',
      row.count,
      row.total,
    ]),
    ...dataset.cash.map((payment) => [
      payment.isRefund ? 'Estorno' : 'Recebimento',
      payment.method,
      payment.date,
      payment.date,
      payment.code,
      1,
      payment.isRefund ? -payment.amount : payment.amount,
    ]),
  ];
  return '\uFEFF' + rows.map((row) => row.map(csvCell).join(';')).join('\r\n') + '\r\n';
}
