import { describe, expect, it } from 'vitest';

import { bottomBarFor, navItemsFor } from '@/app/(app)/[tenantSlug]/_shell/nav-items';
import {
  InvalidRoomStatusChangeError,
  checkRoomTransition,
  nextStatus,
  previousStatus,
} from '@/modules/housekeeping/rules';

describe('nextStatus / previousStatus', () => {
  it('avança Sujo → Limpando → Limpo e para no fim', () => {
    expect(nextStatus('DIRTY')).toBe('CLEANING');
    expect(nextStatus('CLEANING')).toBe('CLEAN');
    expect(nextStatus('CLEAN')).toBeNull();
    expect(nextStatus('MAINTENANCE')).toBeNull();
  });

  it('volta um passo (toque errado) e para no começo', () => {
    expect(previousStatus('CLEAN')).toBe('CLEANING');
    expect(previousStatus('CLEANING')).toBe('DIRTY');
    expect(previousStatus('DIRTY')).toBeNull();
    expect(previousStatus('MAINTENANCE')).toBeNull();
  });
});

describe('checkRoomTransition', () => {
  const REASON = 'Torneira vazando';

  it('aceita um passo para frente ou para trás, sem motivo', () => {
    expect(() => checkRoomTransition('DIRTY', 'CLEANING')).not.toThrow();
    expect(() => checkRoomTransition('CLEANING', 'CLEAN')).not.toThrow();
    expect(() => checkRoomTransition('CLEAN', 'CLEANING')).not.toThrow();
    expect(() => checkRoomTransition('CLEANING', 'DIRTY')).not.toThrow();
  });

  it('recusa pular etapa', () => {
    expect(() => checkRoomTransition('DIRTY', 'CLEAN')).toThrow(InvalidRoomStatusChangeError);
    expect(() => checkRoomTransition('CLEAN', 'DIRTY')).toThrow(InvalidRoomStatusChangeError);
  });

  it('Manutenção exige motivo de 3 a 120 caracteres, de qualquer status', () => {
    for (const from of ['DIRTY', 'CLEANING', 'CLEAN'] as const) {
      expect(() => checkRoomTransition(from, 'MAINTENANCE')).toThrow(InvalidRoomStatusChangeError);
      expect(() => checkRoomTransition(from, 'MAINTENANCE', 'ab')).toThrow(
        InvalidRoomStatusChangeError,
      );
      expect(() => checkRoomTransition(from, 'MAINTENANCE', 'x'.repeat(121))).toThrow(
        InvalidRoomStatusChangeError,
      );
      expect(() => checkRoomTransition(from, 'MAINTENANCE', REASON)).not.toThrow();
    }
  });

  it('de Manutenção só volta para Sujo', () => {
    expect(() => checkRoomTransition('MAINTENANCE', 'DIRTY')).not.toThrow();
    expect(() => checkRoomTransition('MAINTENANCE', 'CLEAN')).toThrow(InvalidRoomStatusChangeError);
    expect(() => checkRoomTransition('MAINTENANCE', 'CLEANING')).toThrow(
      InvalidRoomStatusChangeError,
    );
  });
});

describe('navegação da Limpeza', () => {
  it('papel housekeeping vê só a Governança', () => {
    expect(navItemsFor('housekeeping').map((i) => i.key)).toEqual(['governanca']);
    const { bar, more } = bottomBarFor('housekeeping');
    expect(bar.map((i) => i.key)).toEqual(['governanca']);
    expect(more).toEqual([]);
  });

  it('dono e recepção veem a Governança disponível', () => {
    for (const role of ['owner', 'manager', 'front_desk'] as const) {
      const item = navItemsFor(role).find((i) => i.key === 'governanca');
      expect(item?.available, role).toBe(true);
    }
  });
});
