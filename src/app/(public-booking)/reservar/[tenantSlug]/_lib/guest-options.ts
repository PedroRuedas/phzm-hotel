export const ADULT_OPTIONS = Array.from({ length: 10 }, (_, i) => ({
  value: String(i + 1),
  label: i === 0 ? '1 adulto' : `${i + 1} adultos`,
}));
export const CHILD_OPTIONS = Array.from({ length: 7 }, (_, i) => ({
  value: String(i),
  label: i === 0 ? 'Nenhuma' : i === 1 ? '1 criança' : `${i} crianças`,
}));

export function normalizeGuestSelection(initial: { adults?: string; children?: string }) {
  return {
    adults: ADULT_OPTIONS.find(({ value }) => value === initial.adults)?.value ?? '2',
    children: CHILD_OPTIONS.find(({ value }) => value === initial.children)?.value ?? '0',
  };
}
