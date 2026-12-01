import { describe, expect, it } from 'vitest';

import { isReservedSlug, slugify } from '@/modules/tenants/slug';

describe('slugify', () => {
  it('minúsculas, sem acento e com hífens', () => {
    expect(slugify('Pousada Água Viva!')).toBe('pousada-agua-viva');
  });

  it('colapsa hífens e espaços repetidos', () => {
    expect(slugify('  Hotel --- Sol   &  Mar  ')).toBe('hotel-sol-mar');
  });

  it('corta em 48 caracteres sem deixar hífen na ponta', () => {
    const slug = slugify('a'.repeat(47) + ' bbbb');
    expect(slug.length).toBeLessThanOrEqual(48);
    expect(slug.endsWith('-')).toBe(false);
    expect(slugify('x'.repeat(100))).toHaveLength(48);
  });
});

describe('isReservedSlug', () => {
  it('reconhece slugs reservados', () => {
    expect(isReservedSlug('api')).toBe(true);
    expect(isReservedSlug('_next')).toBe(true);
    expect(isReservedSlug('pousada-agua-viva')).toBe(false);
  });
});
