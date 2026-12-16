import { TIER_RANK, type ReportTier } from '@app/shared';

export const rank = (t: string): number => TIER_RANK[t as ReportTier] ?? 0;

/**
 * Deja una fila por placa + versión del reporte (la de mayor nivel). Cubre el caso en que la web y el motor
 * guardan la misma entrega casi a la vez. Conserva el orden recibido.
 */
export function sinRepetidos<T extends { placa: string; tier: string; gen: string | null }>(filas: T[]): T[] {
  const mejor = new Map<string, T>();
  filas.forEach((f, i) => {
    const k = f.gen ? `${f.placa}|${f.gen}` : `#${i}`;
    const prev = mejor.get(k);
    if (!prev || rank(f.tier) > rank(prev.tier)) mejor.set(k, f);
  });
  const quedan = new Set(mejor.values());
  return filas.filter((f) => quedan.has(f));
}

/**
 * Deja una fila por CONSULTA: las copias de la misma placa dentro del plazo sin descuento son la misma consulta
 * en distintos momentos (Básico → Completo → reintento de fuentes con error). Muestra la de mayor nivel y, a igual
 * nivel, la más reciente. Si hubo un descuento nuevo después de recibir un Completo, es otra consulta aunque las
 * copias estén cerca (p. ej. se actualizó justo al cumplirse el plazo): lo pagado nunca se oculta.
 */
export function unaPorConsulta<T extends { placa: string; tier: string; created_at: string }>(
  filas: T[],
  descuentos: Array<{ placa: string; created_at: string }>,
  plazoHoras: number,
): T[] {
  const ms = (f: { created_at: string }): number => Date.parse(f.created_at);
  const grupos = new Map<string, { inicio: number; completo: number | null; mejor: T }>(); // grupo abierto por placa
  const quedan = new Set<T>();
  for (const f of [...filas].sort((a, b) => ms(a) - ms(b))) {
    const t = ms(f);
    const g = grupos.get(f.placa);
    const desde = g?.completo ?? null;
    const otroCobro = desde !== null && descuentos.some((d) => d.placa === f.placa && ms(d) > desde && ms(d) <= t);
    const completo = f.tier === 'BASIC' ? null : t;
    if (!g || t - g.inicio >= plazoHoras * 3_600_000 || otroCobro) {
      grupos.set(f.placa, { inicio: t, completo, mejor: f });
      quedan.add(f);
      continue;
    }
    g.completo ??= completo;
    if (rank(f.tier) >= rank(g.mejor.tier)) {
      quedan.delete(g.mejor);
      quedan.add(f);
      g.mejor = f;
    }
  }
  return filas.filter((f) => quedan.has(f));
}
