import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient, isAdminConfigured } from '@/lib/supabase/admin';
import { isSupabaseConfigured } from '@/lib/supabase/config';
import { isAdminEmail } from '@/lib/admin';
import { unirConsultas, type CopiaFila, type PedidoFila } from '@/lib/admin-historial-lista';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const TOPE = 200;

/**
 * GET ?userId=… → consultas de una cuenta (solo admin): placa, nivel, fecha, origen y hasta cuándo la tiene
 * en "Mis reportes". Solo metadatos: el contenido de los reportes no sale por aquí.
 */
export async function GET(req: Request) {
  if (!isSupabaseConfigured || !isAdminConfigured) return NextResponse.json({ error: 'No disponible.' }, { status: 503 });
  const { data: { user } } = await (await createClient()).auth.getUser();
  if (!isAdminEmail(user?.email)) return NextResponse.json({ error: 'No autorizado.' }, { status: 403 });
  const userId = new URL(req.url).searchParams.get('userId') ?? '';
  if (!/^[0-9a-f-]{36}$/i.test(userId)) return NextResponse.json({ error: 'Cuenta inválida.' }, { status: 400 });

  const sb = createAdminClient();
  const [ped, cop] = await Promise.all([
    sb.from('pedidos').select('id, placa, tier, origin, estado, created_at')
      .eq('user_id', userId).order('created_at', { ascending: false }).limit(TOPE),
    sb.from('reportes_usuario').select('id, pedido_id, placa, tier, created_at, expires_at, gen:report->>generatedAt')
      .eq('user_id', userId).gt('expires_at', new Date().toISOString()).order('created_at', { ascending: false }).limit(TOPE),
  ]);
  const error = ped.error ?? cop.error;
  if (error) {
    console.error('[admin/historial]', error.message);
    return NextResponse.json({ error: 'No se pudo leer el historial.' }, { status: 500 });
  }
  const items = unirConsultas((ped.data ?? []) as unknown as PedidoFila[], (cop.data ?? []) as unknown as CopiaFila[]);
  return NextResponse.json({ items: items.slice(0, TOPE), recortado: items.length > TOPE || ped.data?.length === TOPE });
}
