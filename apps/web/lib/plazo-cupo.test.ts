import { describe, expect, it } from 'vitest';
import { leerHoras } from './plazo-cupo';

describe('plazo de la Memoria', () => {
  it('acepta las horas elegidas en la consola', () => {
    expect(leerHoras({ horasMemoria: 48 })).toBe(48);
  });
  it('rechaza valores ausentes o absurdos', () => {
    for (const v of [null, {}, { horasMemoria: 0 }, { horasMemoria: 'x' }, { horasMemoria: 9999 }]) expect(leerHoras(v)).toBeNull();
  });
});
