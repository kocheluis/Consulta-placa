import { createAdminClient } from '@/lib/supabase/admin';
import { rank } from '@/lib/historial-lista';
import type { Report } from '@app/shared';

export type HistTier = 'BASIC' | 'PRO' | 'ULTRA';

/** ¿El reporte trae las fuentes del Completo? Si no, se guarda como Básico aunque la cuenta tenga más nivel. */
const cubreCompleto = (r: Report): boolean =>
  r.sections.some((s) => s.kind === 'CAPTURA' || s.kind === 'HISTORIAL' || s.kind === 'GRAVAMENES');

/**
 * Guarda en el historial del usuario (`reportes_usuario`) un reporte que la web sirvió SIN pasar por el
 * motor. Cuando la consulta genera un pedido, la copia la guarda el motor al entregar; pero si la placa ya
 * tenía reporte no hay pedido, y esa consulta no aparecía en "Mis reportes".
 * Una sola copia por usuario + placa + versión del reporte (`generatedAt`); si luego sube de nivel se guarda
 * otra. Nunca lanza: el historial no debe romper la entrega del reporte.
 */
export async function guardarEnHistorial(userId: string, placa: string, report: Report, tier: HistTier): Promise<void> {
  try {
    if (report.plateNotFound || !report.generatedAt || (!report.sections.length && !report.vehicle)) return;
    const nivel: HistTier = tier !== 'BASIC' && !cubreCompleto(report) ? 'BASIC' : tier;
    const sb = createAdminClient();
    const { data, error } = await sb
      .from('reportes_usuario')
      .select('tier, gen:report->>generatedAt')
      .eq('user_id', userId)
      .eq('placa', placa)
      .gt('expires_at', new Date().toISOString());
    if (error) throw new Error(error.message);
    const filas = (data ?? []) as unknown as Array<{ tier: string; gen: string | null }>;
    if (filas.some((f) => f.gen === report.generatedAt && rank(f.tier) >= rank(nivel))) return;
    const { error: insErr } = await sb.from('reportes_usuario').insert({ user_id: userId, placa, tier: nivel, report });
    if (insErr) throw new Error(insErr.message);
  } catch (e) {
    console.error('[historial] no se pudo guardar la consulta:', (e as Error).message);
  }
}
