import { describe, expect, it } from 'vitest';
import { sinRepetidos, unaPorConsulta } from './historial-lista';

const f = (id: string, placa: string, tier: string, gen: string | null) => ({ id, placa, tier, gen });

describe('sinRepetidos', () => {
  it('misma placa y versión → una sola fila, la de mayor nivel', () => {
    expect(sinRepetidos([f('a', 'ABC123', 'BASIC', 't1'), f('b', 'ABC123', 'ULTRA', 't1')]).map((x) => x.id)).toEqual(['b']);
  });
  it('misma versión guardada por la web y el motor → queda la primera', () => {
    expect(sinRepetidos([f('a', 'ABC123', 'ULTRA', 't1'), f('b', 'ABC123', 'ULTRA', 't1')]).map((x) => x.id)).toEqual(['a']);
  });
  it('versiones o placas distintas se conservan, en orden', () => {
    expect(sinRepetidos([f('a', 'ABC123', 'ULTRA', 't2'), f('b', 'XYZ999', 'BASIC', 't1'), f('c', 'ABC123', 'ULTRA', 't1')]).map((x) => x.id)).toEqual(['a', 'b', 'c']);
  });
  it('sin versión no se fusionan', () => {
    expect(sinRepetidos([f('a', 'ABC123', 'PRO', null), f('b', 'ABC123', 'PRO', null)])).toHaveLength(2);
  });
});

describe('unaPorConsulta', () => {
  const T0 = Date.parse('2026-12-16T17:42:00Z');
  const en = (horas: number) => new Date(T0 + horas * 3_600_000).toISOString();
  const c = (id: string, tier: string, horas: number, placa = 'CHU444') => ({ id, placa, tier, created_at: en(horas) });
  const ids = (filas: ReturnType<typeof c>[], cobros: number[] = [], plazo = 24) =>
    unaPorConsulta([...filas].reverse(), cobros.map((h) => ({ placa: 'CHU444', created_at: en(h) })), plazo).map((x) => x.id);

  it('Básico, Completo y reintento del mismo día → solo el Completo más reciente', () => {
    expect(ids([c('basico', 'BASIC', 0), c('completo', 'ULTRA', 0.13), c('reintento', 'ULTRA', 0.2)])).toEqual(['reintento']);
  });
  it('un Básico posterior no tapa el Completo', () => {
    expect(ids([c('completo', 'ULTRA', 0), c('basico', 'BASIC', 3)])).toEqual(['completo']);
  });
  it('pasado el plazo es otra consulta', () => {
    expect(ids([c('a', 'ULTRA', 0), c('b', 'ULTRA', 25)])).toEqual(['b', 'a']);
    expect(ids([c('a', 'ULTRA', 0), c('b', 'ULTRA', 25)], [], 48)).toEqual(['b']);
  });
  it('si se volvió a descontar, se muestran las dos aunque las copias estén a menos del plazo', () => {
    expect(ids([c('a', 'ULTRA', 0.2), c('b', 'ULTRA', 24.1)], [0, 24.05])).toEqual(['b', 'a']);
  });
  it('el descuento que pasa de Básico a Completo no parte la consulta', () => {
    expect(ids([c('basico', 'BASIC', 0), c('completo', 'ULTRA', 1)], [0.9])).toEqual(['completo']);
  });
  it('placas distintas no se mezclan', () => {
    expect(ids([c('a', 'ULTRA', 0), c('b', 'BASIC', 1, 'ABC123')])).toEqual(['b', 'a']);
  });
});
