import { describe, expect, it } from 'vitest';
import { sinRepetidos } from './historial-lista';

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
