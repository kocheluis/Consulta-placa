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
