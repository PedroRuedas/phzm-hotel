import { describe, it, expect } from 'vitest';
import { APP_NAME } from '@/config/app';

describe('smoke', () => {
  it('exposes app name', () => {
    expect(APP_NAME).toBe('Phzm Hotel');
  });
});
