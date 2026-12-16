import { describe, expect, it } from 'vitest';
import { unirConsultas, type CopiaFila, type PedidoFila } from './admin-historial-lista';

const ped = (o: Partial<PedidoFila>): PedidoFila => ({ id: 'p1', placa: 'ABC123', tier: 'ULTRA', origin: 'servicio', estado: 'entregado', created_at: '2026-12-01T10:00:00Z', ...o });
const cop = (o: Partial<CopiaFila>): CopiaFila => ({ id: 'c1', pedido_id: 'p1', placa: 'ABC123', tier: 'ULTRA', created_at: '2026-12-01T10:05:00Z', expires_at: '2026-12-31T10:05:00Z', gen: 't1', ...o });

describe('unirConsultas', () => {
  it('pedido con copia → una fila con su vencimiento', () => {
    const r = unirConsultas([ped({})], [cop({})]);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ origen: 'web', estado: 'entregado', completo: true, disponibleHasta: '2026-12-31T10:05:00Z' });
  });
  it('pedido sin copia → ya no disponible', () => expect(unirConsultas([ped({})], [])[0]!.disponibleHasta).toBeNull());
  it('copia sin pedido → placa que ya tenía reporte', () => {
    expect(unirConsultas([], [cop({ pedido_id: null })])[0]).toMatchObject({ origen: 'existente', disponibleHasta: '2026-12-31T10:05:00Z' });
  });
  it('la copia de la web no repite la entrega del motor', () => {
    expect(unirConsultas([ped({})], [cop({}), cop({ id: 'c2', pedido_id: null })])).toHaveLength(1);
  });
  it('si subió de nivel sobre el mismo reporte, sí se lista', () => {
    expect(unirConsultas([ped({ tier: 'BASIC' })], [cop({ tier: 'BASIC' }), cop({ id: 'c2', pedido_id: null, tier: 'ULTRA' })])).toHaveLength(2);
  });
  it('estados y orden (más reciente primero)', () => {
    const r = unirConsultas([ped({ id: 'a', estado: 'error' }), ped({ id: 'b', estado: 'procesando', origin: 'cupo', created_at: '2026-12-02T10:00:00Z' })], []);
    expect(r.map((x) => [x.id, x.estado, x.origen])).toEqual([['b', 'en_proceso', 'cupo'], ['a', 'error', 'web']]);
  });
});
