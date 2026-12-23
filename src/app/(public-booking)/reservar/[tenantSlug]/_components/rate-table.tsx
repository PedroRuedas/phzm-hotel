import { formatBRL } from '@/lib/money';

export function RateTable({
  prices,
  guests,
}: {
  prices: readonly (number | null)[];
  guests: number;
}) {
  return (
    <table className="w-full border-collapse text-sm tabular-nums">
      <thead>
        <tr className="text-muted-foreground">
          <th scope="col" className="px-3 pb-2 text-left font-medium">
            Ocupação
          </th>
          <th scope="col" className="px-3 pb-2 text-right font-medium">
            1ª diária
          </th>
        </tr>
      </thead>
      <tbody>
        {prices.map((price, index) => {
          const count = index + 1;
          return (
            <tr
              key={count}
              className={
                count === guests
                  ? 'bg-secondary font-semibold text-secondary-foreground'
                  : 'border-t border-border'
              }
            >
              <th scope="row" className="px-3 py-2 text-left font-[inherit]">
                {count} {count === 1 ? 'adulto' : 'adultos'}
                {count === guests && <span className="sr-only">, ocupação selecionada</span>}
              </th>
              <td className="px-3 py-2 text-right">{price == null ? '—' : formatBRL(price)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
