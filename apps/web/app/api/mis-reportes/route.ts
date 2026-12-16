import { NextResponse } from 'next/server';
import { createAdminClient, isAdminConfigured } from '@/lib/supabase/admin';
import { createClient } from '@/lib/supabase/server';
import { sinRepetidos, unaPorConsulta } from '@/lib/historial-lista';
import { horasSinDescuento } from '@/lib/plazo-cupo';

export const dynamic = 'force-dynamic';

/**
 * Historial del usuario en sesión: sus reportes CONGELADOS (tabla `reportes_usuario`, migración 0011)
 * de los últimos 30 días, una fila por consulta. Solo metadatos (placa, nivel, fechas); el reporte se abre por id.
 */
export async function GET() {
  if (!isAdminConfigured) return NextResponse.json({ items: [] });
  const { data: auth } = await (await createClient()).auth.getUser();
  if (!auth.user) return NextResponse.json({ error: 'auth_required' }, { status: 401 });
  const sb = createAdminClient();
  const { data, error } = await sb
    .from('reportes_usuario')
    .select('id, placa, tier, created_at, expires_at, gen:report->>generatedAt')
    .eq('user_id', auth.user.id)
    .gt('expires_at', new Date().toISOString())
    .order('created_at', { ascending: false })
    .limit(200);
  if (error) {
    console.error('[historial] no se pudo leer:', error.message);
    return NextResponse.json({ items: [] });
  }
  const [{ data: hits }, plazo] = await Promise.all([
    sb.from('consulta_hits').select('placa, created_at').eq('user_id', auth.user.id)
      .gte('created_at', new Date(Date.now() - 31 * 86_400_000).toISOString()),
    horasSinDescuento(),
  ]);
  const copias = sinRepetidos((data ?? []) as unknown as Array<{ id: string; placa: string; tier: string; created_at: string; expires_at: string; gen: string | null }>);
  const filas = unaPorConsulta(copias, (hits ?? []) as Array<{ placa: string; created_at: string }>, plazo);
  return NextResponse.json({
    items: filas.map((r) => ({ id: r.id, plate: r.placa, tier: r.tier, createdAt: r.created_at, expiresAt: r.expires_at })),
  });
}
