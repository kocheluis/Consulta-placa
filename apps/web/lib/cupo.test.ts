import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
const db = vi.hoisted(() => ({ horas: 24, t: {} as Record<string, Array<Record<string, unknown>>> }));

// Doble mínimo de supabase-js: filtra tablas en memoria (solo lo que usa lib/cupo).
vi.mock('./plazo-cupo', () => ({ horasSinDescuento: async () => db.horas }));
vi.mock('./supabase/server', () => ({ createClient: async () => ({}) }));
vi.mock('./supabase/admin', () => ({
  createAdminClient: () => ({
    from: (tabla: string) => {
      let rows: Row[] = [...(db.t[tabla] ??= [])];
      const f = (ok: (r: Row) => boolean) => { rows = rows.filter(ok); return q; };
      const q = {
        select: () => q,
        eq: (k: string, v: unknown) => f((r) => r[k] === v),
        neq: (k: string, v: unknown) => f((r) => r[k] !== v),
        gt: (k: string, v: string) => f((r) => String(r[k]) > v),
        gte: (k: string, v: string) => f((r) => String(r[k]) >= v),
        in: (k: string, v: unknown[]) => f((r) => v.includes(r[k])),
        order: (k: string) => { rows.sort((a, b) => String(b[k]).localeCompare(String(a[k]))); return q; },
        limit: (n: number) => { rows = rows.slice(0, n); return q; },
        maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
        insert: async (r: Row) => { db.t[tabla]!.push({ created_at: new Date().toISOString(), ...r }); return { error: null }; },
        then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: rows, count: rows.length, error: null }).then(ok),
      };
      return q;
    },
  }),
}));

import { checkAndRecordCupo, copiaPrevia, enqueueCupoConsulta, nivelPorCupo, type CupoAccess } from './cupo';

const access: CupoAccess = { enabled: true, quotaHour: 5, quotaDay: 2, quotaWeek: 10, tier: 'ULTRA', pack: null };
const hace = (horas: number) => new Date(Date.now() - horas * 3_600_000).toISOString();
const hit = (user_id: string, horas: number) => ({ user_id, placa: 'ABC123', created_at: hace(horas) });
const hits = () => db.t.consulta_hits ?? [];
const pedidos = () => db.t.pedidos ?? [];
const reporte = (horas: number) => {
  const generatedAt = hace(horas);
  db.t.reportes = [{ placa: 'ABC123', report: { generatedAt, sections: [{ kind: 'HISTORIAL' }, { kind: 'IA', status: 'AVAILABLE' }] } }];
  return generatedAt;
};
const consultar = async (user = 'yo') => {
  const q = await checkAndRecordCupo(user, access, 'ABC123');
  return enqueueCupoConsulta(user, null, 'ABC123', 'ULTRA', null, !q.repetida);
};

beforeEach(() => { db.t = {}; db.horas = 24; });

describe('cupo por placa', () => {
  it('sin haber consultado la placa, tener cupo no da el Completo', async () => {
    db.t.consulta_hits = [hit('otro', 1)];
    expect(await nivelPorCupo('yo', access, 'ABC123')).toBe('BASIC');
  });
  it('un usuario distinto descuenta 1 y queda desbloqueado', async () => {
    db.t.consulta_hits = [hit('otro', 1)];
    expect(await checkAndRecordCupo('yo', access, 'ABC123')).toMatchObject({ ok: true, remaining: { day: 1 } });
    expect(hits().filter((h) => h.user_id === 'yo')).toHaveLength(1);
    expect(await nivelPorCupo('yo', access, 'ABC123')).toBe('ULTRA');
  });
  it('la misma placa no se descuenta dos veces el mismo día, ni con el cupo agotado', async () => {
    await checkAndRecordCupo('yo', access, 'ABC123');
    await checkAndRecordCupo('yo', access, 'XYZ999');
    expect(await checkAndRecordCupo('yo', access, 'ABC123')).toMatchObject({ ok: true, repetida: true });
    expect(hits()).toHaveLength(2);
    expect(await checkAndRecordCupo('yo', access, 'DEF456')).toMatchObject({ ok: false, window: 'día' });
  });
  it('un día después vuelve a descontar', async () => {
    db.t.consulta_hits = [hit('yo', 23)];
    expect(await checkAndRecordCupo('yo', access, 'ABC123')).toMatchObject({ repetida: true });
    db.t.consulta_hits = [hit('yo', 25)];
    expect(await nivelPorCupo('yo', access, 'ABC123')).toBe('BASIC');
    await checkAndRecordCupo('yo', access, 'ABC123');
    expect(hits()).toHaveLength(2);
  });
  it('paquete vencido (cupo apagado) → Básico', async () => {
    db.t.consulta_hits = [hit('yo', 1)];
    expect(await nivelPorCupo('yo', { ...access, enabled: false }, 'ABC123')).toBe('BASIC');
  });
});

describe('consulta de actualización', () => {
  it('un día después descuenta y pide datos nuevos', async () => {
    db.t.consulta_hits = [hit('yo', 30)];
    reporte(30);
    expect(await consultar()).toBe('queued');
    expect(pedidos()).toMatchObject([{ origin: 'actualizacion', user_id: 'yo', tier: 'ULTRA' }]);
  });
  it('no cobra por la misma versión que ya recibió, aunque el reporte tenga menos de 24 h', async () => {
    db.t.consulta_hits = [hit('yo', 24.1)];
    const gen = reporte(23.9);
    db.t.reportes_usuario = [{ user_id: 'yo', placa: 'ABC123', tier: 'ULTRA', gen }];
    expect(await consultar()).toBe('queued');
    expect(pedidos()[0]!.origin).toBe('actualizacion');
  });
  it('el plazo es el de la Memoria de la consola', async () => {
    db.horas = 48;
    db.t.consulta_hits = [hit('yo', 47)];
    reporte(47);
    expect(await consultar()).toBe('ready');
    expect(hits()).toHaveLength(1);
    db.t.consulta_hits = [hit('yo', 49)];
    reporte(49);
    expect(await consultar()).toBe('queued');
    expect(hits()).toHaveLength(2);
  });
  it('si otra persona lo acaba de generar, se entrega ese al instante', async () => {
    db.t.consulta_hits = [hit('yo', 72)];
    reporte(2);
    expect(await consultar()).toBe('ready');
    expect(pedidos()).toHaveLength(0);
  });
  it('repetir el mismo día no descuenta ni regenera', async () => {
    db.t.consulta_hits = [hit('yo', 3)];
    reporte(26);
    expect(await consultar()).toBe('ready');
    expect(hits()).toHaveLength(1);
  });
  it('si la actualización falló, pedirla otra vez la reintenta sin descontar', async () => {
    db.t.consulta_hits = [hit('yo', 1)];
    reporte(40);
    db.t.pedidos = [{ user_id: 'yo', placa: 'ABC123', estado: 'error', origin: 'actualizacion', created_at: hace(1) }];
    expect(await consultar()).toBe('queued');
    expect(hits()).toHaveLength(1);
    expect(pedidos()).toHaveLength(2);
  });
  it('ofrece la copia más reciente y vigente del historial', async () => {
    const c = (id: string, horas: number, extra = {}) => ({ id, user_id: 'yo', placa: 'ABC123', tier: 'ULTRA', created_at: hace(horas), expires_at: hace(-100), ...extra });
    db.t.reportes_usuario = [c('vieja', 90), c('buena', 40), c('basica', 1, { tier: 'BASIC' }), c('ajena', 1, { user_id: 'otro' })];
    expect(await copiaPrevia('yo', 'ABC123')).toMatchObject({ id: 'buena' });
    db.t.reportes_usuario = [c('vencida', 40, { expires_at: hace(1) })];
    expect(await copiaPrevia('yo', 'ABC123')).toBeNull();
  });
});
