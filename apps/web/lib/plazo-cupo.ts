import { createAdminClient } from './supabase/admin';

/** Plazo si la Memoria está apagada o no se puede leer el ajuste. */
export const HORAS_POR_DEFECTO = 24;
const CACHE_MS = 30_000;
let cache: { at: number; horas: number } | null = null;

/** Valida el contenido de `ajustes/motor.json` (1 h a 30 días, lo que dura "Mis reportes"). */
export function leerHoras(json: unknown): number | null {
  const h = Number((json as { horasMemoria?: unknown } | null)?.horasMemoria);
  return Number.isFinite(h) && h >= 1 && h <= 720 ? h : null;
}

/**
 * Horas en que repetir la misma placa NO descuenta = el período de "Memoria" elegido en la consola del operador.
 * El motor lo publica en Supabase Storage (packages/scrapers/src/operator/ajustes-web.ts). Pasado el plazo, pedirla
 * es una ACTUALIZACIÓN: descuenta 1 y trae datos nuevos. Si la lectura falla se usa el último valor conocido.
 */
export async function horasSinDescuento(): Promise<number> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.horas;
  let horas = cache?.horas ?? HORAS_POR_DEFECTO;
  try {
    const { data } = await createAdminClient().storage.from('ajustes').download('motor.json');
    if (data) horas = leerHoras(JSON.parse(await data.text())) ?? horas;
  } catch { /* se queda con el último valor conocido */ }
  cache = { at: Date.now(), horas };
  return horas;
}
