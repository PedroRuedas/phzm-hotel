import { describe, expect, it } from 'vitest';

import { MAX_SIDE_PX, targetSize } from '@/components/documents/prepare-upload';

describe('targetSize', () => {
  it('não mexe em imagem dentro do limite', () => {
    expect(targetSize(1600, 1200)).toEqual({ width: 1600, height: 1200 });
  });

  it('reduz o lado maior para 2400 px mantendo a proporção', () => {
    expect(targetSize(4032, 3024)).toEqual({ width: MAX_SIDE_PX, height: 1800 });
    expect(targetSize(3024, 4032)).toEqual({ width: 1800, height: MAX_SIDE_PX });
  });
});
