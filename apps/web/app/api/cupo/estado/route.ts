import { NextResponse } from 'next/server';
import { isAdminConfigured } from '@/lib/supabase/admin';
import { getSessionCupo, getCupoStatus, contarCompletos } from '@/lib/cupo';
import { horasSinDescuento } from '@/lib/plazo-cupo';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Estado del cupo del usuario en sesión (para /consultas y Mi cuenta): si está autenticado, tiene
 * cupo, su nivel y cuánto le queda por ventana. NO consume cupo.
 */
export async function GET() {
  if (!isAdminConfigured) return NextResponse.json({ authed: false, enabled: false });
  const cupo = await getSessionCupo();
  if (!cupo) return NextResponse.json({ authed: false, enabled: false });
  const completos = await contarCompletos(cupo.userId);
  if (!cupo.access.enabled) return NextResponse.json({ authed: true, enabled: false, packExpired: !!cupo.access.packExpired, pack: cupo.access.pack, completos });
  const status = await getCupoStatus(cupo.userId, cupo.access);
  return NextResponse.json({ authed: true, ...status, completos, horasRepetir: await horasSinDescuento() });
}
