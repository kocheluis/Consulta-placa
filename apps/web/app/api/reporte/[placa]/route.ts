import { after, NextResponse } from 'next/server';
import { createAdminClient, isAdminConfigured } from '@/lib/supabase/admin';
import { getPaidTier } from '@/lib/payments';
import { copiaPrevia, getSessionCupo, nivelPorCupo, refundCupoHits } from '@/lib/cupo';
import { verifyPreviewToken } from '@/lib/preview-token';
import { guardarEnHistorial } from '@/lib/historial';
import { stripByTier, maskOwnerForAnon } from '@/lib/report-tier';
import { createClient as createServerClient } from '@/lib/supabase/server';
import {
  TIER_RANK, ReportTier, ReportStatus, DISCLAIMER_TEXT,
  type Report,
} from '@app/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const norm = (p: string): string => p.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Reporte vacío (sin datos): la web muestra el dashboard con la invitación a comprar. */
function stub(placa: string): Report {
  return {
    id: '', placa, status: ReportStatus.PARTIAL, generatedAt: new Date().toISOString(),
    disclaimer: DISCLAIMER_TEXT, vehicle: null, sections: [],
  };
}

/**
 * Devuelve el reporte de una placa para el cliente. Lee de Supabase (service_role) y
 * recorta por el nivel pagado del usuario. Estados: `generating` (hay un pedido en curso)
 * o `report` (listo o stub-vacío para invitar a comprar).
 */
export async function GET(req: Request, { params }: { params: Promise<{ placa: string }> }) {
  const { placa: raw } = await params;
  const placa = norm(raw);
  if (!placa) return NextResponse.json({ generating: false, report: null });
  if (!isAdminConfigured) return NextResponse.json({ generating: false, report: stub(placa), tier: 'BASIC', cupo: null });

  // Modo operador: ?preview=TOKEN devuelve el reporte COMPLETO sin recortar por tier, para
  // previsualizarlo en la consola. Preferido: token FIRMADO con expiración (verifyPreviewToken,
  // ligado a la placa → un enlace filtrado muere al expirar). Sin fallback al secreto crudo: era un
  // bearer eterno para cualquier placa; la consola ya firma todos sus enlaces.
  const preview = new URL(req.url).searchParams.get('preview');
  const opToken = process.env.OPERATOR_PREVIEW_TOKEN;
  const operatorPreview = !!opToken && !!preview &&
    verifyPreviewToken(placa, preview, opToken);

  let tier: 'BASIC' | 'PRO' | 'ULTRA' = 'BASIC';
  try { tier = await getPaidTier(placa); } catch { /* anónimo → BASIC */ }
  // Usuarios con CUPO: ven su nivel (PRO/ULTRA) solo en las placas que consultaron con su cupo. Si el
  // reporte lo generó otra persona ven el Básico y la web les ofrece abrirlo por 1 consulta.
  let cupo: Awaited<ReturnType<typeof getSessionCupo>> = null;
  try { cupo = await getSessionCupo(); } catch { /* sin cupo → sin cambio */ }
  if (cupo?.access.enabled) {
    const porCupo = await nivelPorCupo(cupo.userId, cupo.access, placa).catch(() => 'BASIC' as const);
    if (TIER_RANK[porCupo as ReportTier] > TIER_RANK[tier as ReportTier]) tier = porCupo;
  }
  // Se expone al cliente para que, si el reporte aún no cubre su nivel, la UI ofrezca GENERAR con su
  // cupo (POST /api/cupo/consultar) en vez del pago/Yape — sin esto un usuario con cupo veía el paywall.
  // `previa`: si ya la consultó antes, su copia guardada se ofrece gratis junto al botón de actualizar.
  const previa = cupo?.access.enabled && tier === 'BASIC' ? await copiaPrevia(cupo.userId, placa).catch(() => null) : null;
  const cupoOut = cupo?.access.enabled ? { enabled: true as const, tier: cupo.access.tier, previa } : null;

  const admin = createAdminClient();
  const { data: rep } = await admin.from('reportes').select('report,status').eq('placa', placa).maybeSingle();

  // ¿Hay un pedido activo para esta placa? Se informa SIEMPRE (aunque ya exista un reporte):
  // al activar PRO/ULTRA se encola una regeneración con todas las fuentes, y la web usa este
  // flag para mostrar la pantalla de carga ("procesado por especialistas") hasta que termine.
  const { data: ped } = await admin
    .from('pedidos').select('id, origin, user_id').eq('placa', placa).in('estado', ['pendiente', 'procesando']).limit(1);
  const generating = !!(ped && ped.length);
  // Se ve el reporte anterior mientras llega el nuevo; el aviso es solo para quien pidió la actualización.
  const updating = ped?.[0]?.origin === 'actualizacion' && !!cupo && ped[0].user_id === cupo.userId;

  if (rep?.report) {
    const full = rep.report as Report;
    // Placa INEXISTENTE + usuario con CUPO → reembolsa la consulta: una placa que no existe NO debe
    // consumir cupo (el consumo ocurrió en el submit, antes de saberlo). Idempotente y fail-safe.
    if (full.plateNotFound && cupo?.access.enabled) { await refundCupoHits(cupo.userId, placa); }
    // El titular ACTUAL se sirve COMPLETO a usuarios con sesión (decisión de producto 30-jul-2026: dato
    // registral público de SUNARP y valor central del reporte); a anónimos, enmascarado. La minimización de PII aplica a los TERCEROS del
    // HISTORIAL (dueños anteriores, enmascarados en origen por el transform) y al titular de ATU.
    // Sin sesión → titular enmascarado (anti-cosecha de nombres recorriendo placas).
    let userId: string | null = null;
    if (!operatorPreview) {
      try { userId = (await (await createServerClient()).auth.getUser()).data.user?.id ?? null; } catch { /* anónimo */ }
    }
    const tiered = operatorPreview ? full : stripByTier(full, tier);
    const report = operatorPreview || userId ? tiered : maskOwnerForAnon(tiered);
    // Historial: si la placa ya tenía reporte no se crea pedido y el motor no guarda la copia → la guarda la
    // web, después de responder. Con un pedido en curso no: esa entrega la guarda el motor.
    if (userId && !generating) { const uid = userId; after(() => guardarEnHistorial(uid, placa, full, tier)); }
    // Devolvemos el `tier` efectivo (pago + CUPO) para que el candado de la UI use la MISMA fuente de
    // verdad con que recortamos los datos — si no, el cliente re-resolvía con solo `purchases` y a un
    // usuario con cupo le mostraba el candado + Yape aunque el reporte ya viniera con datos PRO/ULTRA.
    return NextResponse.json({ generating, updating, report, tier: operatorPreview ? 'ULTRA' : tier, cupo: cupoOut });
  }

  return NextResponse.json({ generating, report: generating ? null : stub(placa), tier, cupo: cupoOut });
}
