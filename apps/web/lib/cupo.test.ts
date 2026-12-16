import { beforeEach, describe, expect, it, vi } from 'vitest';

type Hit = { user_id: string; placa: string; created_at: string };
const db = vi.hoisted(() => ({ hits: [] as Array<{ user_id: string; placa: string; created_at: string }> }));

// Doble mínimo de supabase-js para `consulta_hits` (select/eq/gte/insert).
vi.mock('./supabase/server', () => ({ createClient: async () => ({}) }));
vi.mock('./supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => {
      let rows: Hit[] = db.hits;
      const q = {
        select: () => q,
        eq: (k: keyof Hit, v: string) => { rows = rows.filter((r) => r[k] === v); return q; },
        gte: (k: keyof Hit, v: string) => { rows = rows.filter((r) => r[k] >= v); return q; },
        insert: async (r: Omit<Hit, 'created_at'>) => { db.hits.push({ ...r, created_at: new Date().toISOString() }); return { error: null }; },
        then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: rows, count: rows.length, error: null }).then(ok),
      };
      return q;
    },
  }),
}));

import { checkAndRecordCupo, nivelPorCupo, type CupoAccess } from './cupo';

const access: CupoAccess = { enabled: true, quotaHour: 5, quotaDay: 2, quotaWeek: 10, tier: 'ULTRA', pack: null };
const hace = (dias: number) => new Date(Date.now() - dias * 86_400_000).toISOString();

describe('cupo por placa', () => {
  beforeEach(() => { db.hits = []; });

  it('sin haber consultado la placa, tener cupo no da el Completo', async () => {
    db.hits = [{ user_id: 'otro', placa: 'ABC123', created_at: hace(1) }];
    expect(await nivelPorCupo('yo', access, 'ABC123')).toBe('BASIC');
  });
  it('un usuario distinto descuenta 1 y queda desbloqueado', async () => {
    db.hits = [{ user_id: 'otro', placa: 'ABC123', created_at: hace(1) }];
    const r = await checkAndRecordCupo('yo', access, 'ABC123');
    expect(r).toMatchObject({ ok: true, remaining: { day: 1 } });
    expect(db.hits.filter((h) => h.user_id === 'yo')).toHaveLength(1);
    expect(await nivelPorCupo('yo', access, 'ABC123')).toBe('ULTRA');
  });
  it('la misma placa no se descuenta dos veces, ni con el cupo agotado', async () => {
    await checkAndRecordCupo('yo', access, 'ABC123');
    await checkAndRecordCupo('yo', access, 'XYZ999');
    expect((await checkAndRecordCupo('yo', access, 'ABC123'))).toMatchObject({ ok: true, repetida: true });
    expect(db.hits).toHaveLength(2);
    expect(await checkAndRecordCupo('yo', access, 'DEF456')).toMatchObject({ ok: false, window: 'día' });
  });
  it('pasados 30 días vuelve a descontar', async () => {
    db.hits = [{ user_id: 'yo', placa: 'ABC123', created_at: hace(31) }];
    expect(await nivelPorCupo('yo', access, 'ABC123')).toBe('BASIC');
    await checkAndRecordCupo('yo', access, 'ABC123');
    expect(db.hits).toHaveLength(2);
  });
  it('paquete vencido (cupo apagado) → Básico', async () => {
    db.hits = [{ user_id: 'yo', placa: 'ABC123', created_at: hace(1) }];
    expect(await nivelPorCupo('yo', { ...access, enabled: false }, 'ABC123')).toBe('BASIC');
  });
});
