/**
 * Cupo de consultas para USUARIOS normales. Cualquiera se registra normal (Supabase Auth); el admin
 * le asigna a mano un cupo (`profiles.consulta_enabled` + límites) para consultar placas sin pagar por
 * reporte. CONVIVE con el pago por reporte. NO da acceso a la consola del operador (VPS, aparte).
 * Server-only: cupo y conteo con el cliente admin (service_role) para que el usuario NO pueda
 * alterarlos. Fail-safe: si la migración 0009 aún no está aplicada, devuelve null (cupo desactivado).
 */
import { createAdminClient } from './supabase/admin';
import { createClient } from './supabase/server';

export type CupoTier = 'PRO' | 'ULTRA';

/** Paquete MENSUAL (migración 0012): N consultas Completo que vencen a los 30 días, no acumulables. */
export interface CupoPack {
  name: string;
  total: number;
  startsAt: string;
  expiresAt: string;
}

export interface CupoAccess {
  enabled: boolean;
  quotaHour: number;
  quotaDay: number;
  quotaWeek: number;
  tier: CupoTier;
  /** Paquete activo o vencido (null = cupo clásico por hora/día/semana, sin paquete). */
  pack: CupoPack | null;
  /** true si el paquete ya venció (la cuenta queda sin cupo hasta activar otro). */
  packExpired?: boolean;
}
export interface CupoWindows { hour: number; day: number; week: number }
export interface CupoStatus {
  enabled: boolean;
  tier: CupoTier;
  limits: CupoWindows;
  used: CupoWindows;
  remaining: CupoWindows;
  /** Paquete mensual: usadas/restantes y vencimiento. */
  pack?: (CupoPack & { used: number; remaining: number; expired: boolean }) | null;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

/** Cupo del usuario por userId (cliente admin; ignora RLS). null si no hay perfil / sin migración. */
export async function getUserCupo(userId: string): Promise<CupoAccess | null> {
  try {
    const sb = createAdminClient();
    const BASE = 'consulta_enabled, quota_hour, quota_day, quota_week, consulta_tier';
    // Con paquete (0012); si esa migración aún no está, cae al cupo clásico (0009) sin romperse.
    let res = await sb.from('profiles').select(`${BASE}, pack_name, pack_total, pack_starts_at, pack_expires_at`).eq('id', userId).maybeSingle();
    if (res.error) res = await sb.from('profiles').select(BASE).eq('id', userId).maybeSingle();
    const { data, error } = res;
    if (error || !data) return null; // columnas sin migrar (error) o sin perfil → sin cupo
    const d = data as Record<string, unknown>;
    const total = Number(d.pack_total ?? 0);
    const pack: CupoPack | null = total > 0 && d.pack_starts_at && d.pack_expires_at
      ? { name: String(d.pack_name ?? `${total} consultas`), total, startsAt: String(d.pack_starts_at), expiresAt: String(d.pack_expires_at) }
      : null;
    const packExpired = !!pack && Date.parse(pack.expiresAt) <= Date.now();
    return {
      // Un paquete VENCIDO deja la cuenta sin cupo (no se acumula ni se arrastra al mes siguiente).
      enabled: Boolean(d.consulta_enabled) && !packExpired,
      quotaHour: Number(d.quota_hour ?? 5),
      quotaDay: Number(d.quota_day ?? 20),
      quotaWeek: Number(d.quota_week ?? 100),
      tier: d.consulta_tier === 'ULTRA' ? 'ULTRA' : 'PRO',
      pack,
      packExpired,
    };
  } catch {
    return null;
  }
}

/** Cupo del usuario EN SESIÓN (o null si no hay sesión/perfil). */
export async function getSessionCupo(): Promise<{ userId: string; email: string | null; access: CupoAccess } | null> {
  const sb = await createClient();
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return null;
  const access = await getUserCupo(user.id);
  return access ? { userId: user.id, email: user.email ?? null, access } : null;
}

/** Edades (ms) de las consultas del usuario en la última semana (una sola query). */
async function hitAges(userId: string): Promise<number[]> {
  const sb = createAdminClient();
  const since = new Date(Date.now() - WEEK).toISOString();
  const { data } = await sb
    .from('consulta_hits')
    .select('created_at')
    .eq('user_id', userId)
    .gte('created_at', since);
  const now = Date.now();
  return ((data ?? []) as Array<{ created_at: string }>).map((r) => now - new Date(r.created_at).getTime());
}

const countIn = (ages: number[], windowMs: number): number => ages.filter((a) => a <= windowMs).length;

/**
 * Horas en que volver a pedir la misma placa NO descuenta (sigue siendo la misma consulta). Pasado ese plazo,
 * pedirla desde el buscador es una ACTUALIZACIÓN: descuenta 1 y trae datos nuevos. El reporte anterior se
 * sigue abriendo gratis desde "Mis reportes", tal como salió.
 */
export const HORAS_DESBLOQUEO = 24;

/**
 * ¿Esta cuenta YA gastó una consulta en esta placa (últimas 24 h)? El reporte es uno por placa y puede
 * haberlo generado otra persona: tener cupo no basta para ver su Completo, hay que haberlo consultado.
 */
export async function placaDesbloqueada(userId: string, placa: string): Promise<boolean> {
  const { count, error } = await createAdminClient()
    .from('consulta_hits')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('placa', placa)
    .gte('created_at', new Date(Date.now() - HORAS_DESBLOQUEO * HOUR).toISOString());
  return !error && (count ?? 0) > 0;
}

/** Nivel que el cupo le da a la cuenta PARA ESA PLACA: el de su cupo si ya la consultó; si no, BASIC. */
export async function nivelPorCupo(userId: string, access: CupoAccess, placa: string): Promise<'BASIC' | CupoTier> {
  return access.enabled && (await placaDesbloqueada(userId, placa)) ? access.tier : 'BASIC';
}

/** Consultas hechas DENTRO del paquete actual (desde que se activó). */
async function packHits(userId: string, pack: CupoPack): Promise<number> {
  const { count } = await createAdminClient()
    .from('consulta_hits')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .gte('created_at', pack.startsAt);
  return count ?? 0;
}

/** Reportes Completo obtenidos por la cuenta desde siempre: consultas de cupo/paquete + compras y prueba. */
export async function contarCompletos(userId: string): Promise<number> {
  const sb = createAdminClient();
  const [hits, compras] = await Promise.all([
    sb.from('consulta_hits').select('id', { count: 'exact', head: true }).eq('user_id', userId),
    sb.from('purchases').select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('status', 'paid'),
  ]);
  return (hits.count ?? 0) + (compras.count ?? 0);
}

/** Estado del cupo para la UI (NO consume). */
export async function getCupoStatus(userId: string, access: CupoAccess): Promise<CupoStatus> {
  const ages = await hitAges(userId);
  const used = { hour: countIn(ages, HOUR), day: countIn(ages, DAY), week: countIn(ages, WEEK) };
  const packUsed = access.pack ? await packHits(userId, access.pack) : 0;
  return {
    pack: access.pack ? { ...access.pack, used: packUsed, remaining: Math.max(0, access.pack.total - packUsed), expired: !!access.packExpired } : null,
    enabled: access.enabled,
    tier: access.tier,
    limits: { hour: access.quotaHour, day: access.quotaDay, week: access.quotaWeek },
    used,
    remaining: {
      hour: Math.max(0, access.quotaHour - used.hour),
      day: Math.max(0, access.quotaDay - used.day),
      week: Math.max(0, access.quotaWeek - used.week),
    },
  };
}

export interface CupoCheck {
  ok: boolean;
  window?: 'hora' | 'día' | 'semana' | 'paquete';
  resetInMin?: number;
  /** true = ya había consultado esta placa: no se descontó. */
  repetida?: boolean;
  remaining?: CupoWindows;
}

/**
 * Verifica el cupo y, si hay, REGISTRA la consulta (consume 1). Reporta qué ventana bloqueó y en
 * cuántos minutos se libera (cuando la consulta más antigua de esa ventana sale de ella). Cuenta-
 * luego-inserta como `freeConsultaRateOk`; bajo la baja concurrencia de estas cuentas la carrera es
 * despreciable. Si la cuenta ya consultó esa placa hace menos de 24 h NO vuelve a descontar.
 */
export async function checkAndRecordCupo(userId: string, access: CupoAccess, placa: string): Promise<CupoCheck> {
  if (await placaDesbloqueada(userId, placa)) {
    return { ok: true, repetida: true, remaining: (await getCupoStatus(userId, access)).remaining };
  }
  const sb = createAdminClient();
  const ages = await hitAges(userId);
  const hour = countIn(ages, HOUR);
  const day = countIn(ages, DAY);
  const week = countIn(ages, WEEK);

  // Minutos hasta que se libere un cupo en la ventana: la consulta MÁS ANTIGUA dentro de ella sale primero.
  const resetMin = (windowMs: number): number => {
    const inWin = ages.filter((a) => a <= windowMs);
    const oldest = inWin.length ? Math.max(...inWin) : 0;
    return Math.max(1, Math.ceil((windowMs - oldest) / 60_000));
  };
  if (access.pack) {
    // Paquete mensual: tope = consultas del paquete; vencido = sin cupo (no se acumula).
    if (access.packExpired) return { ok: false, window: 'paquete' };
    if ((await packHits(userId, access.pack)) >= access.pack.total) return { ok: false, window: 'paquete' };
  }
  if (hour >= access.quotaHour) return { ok: false, window: 'hora', resetInMin: resetMin(HOUR) };
  if (day >= access.quotaDay) return { ok: false, window: 'día', resetInMin: resetMin(DAY) };
  if (week >= access.quotaWeek) return { ok: false, window: 'semana', resetInMin: resetMin(WEEK) };

  await sb.from('consulta_hits').insert({ user_id: userId, placa });
  return {
    ok: true,
    remaining: {
      hour: Math.max(0, access.quotaHour - hour - 1),
      day: Math.max(0, access.quotaDay - day - 1),
      week: Math.max(0, access.quotaWeek - week - 1),
    },
  };
}

/**
 * REEMBOLSA la(s) consulta(s) de una placa para el usuario (borra sus filas `consulta_hits`). Se usa
 * cuando la placa NO existe (`plateNotFound`): una consulta a una placa inexistente NO debe consumir
 * cupo. Idempotente (borrar-por-placa): el polling del reporte puede llamarla varias veces sin efecto
 * extra. Fail-safe: nunca lanza (no debe romper la entrega del reporte). Devuelve cuántas borró.
 */
export async function refundCupoHits(userId: string, plateRaw: string): Promise<number> {
  try {
    const sb = createAdminClient();
    const placa = (plateRaw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!placa) return 0;
    const { data } = await sb.from('consulta_hits').delete().eq('user_id', userId).eq('placa', placa).select('id');
    return (data as Array<unknown> | null)?.length ?? 0;
  } catch {
    return 0;
  }
}

/** ¿El reporte guardado ya cubre el nivel del cupo? (para no re-encolar de gusto). */
function reportCoversTier(report: unknown, tier: CupoTier): boolean {
  const secs = ((report as { sections?: Array<{ kind?: string; status?: string }> })?.sections) ?? [];
  const coversPro = secs.some((s) => s.kind === 'CAPTURA' || s.kind === 'HISTORIAL' || s.kind === 'GRAVAMENES');
  if (tier === 'PRO') return coversPro;
  return coversPro && secs.some((s) => s.kind === 'IA' && s.status === 'AVAILABLE');
}

/** ¿La cuenta ya recibió ESTA versión del reporte (Completo)? Cobrarle otra vez por lo mismo no es actualizar. */
async function yaTieneVersion(userId: string, placa: string, generatedAt: string): Promise<boolean> {
  const { data } = await createAdminClient()
    .from('reportes_usuario')
    .select('gen:report->>generatedAt')
    .eq('user_id', userId)
    .eq('placa', placa)
    .neq('tier', 'BASIC');
  return ((data ?? []) as unknown as Array<{ gen: string | null }>).some((r) => r.gen === generatedAt);
}

/** ¿Su última actualización de esta placa terminó en error? Ya la pagó → volver a pedirla la reintenta gratis. */
async function actualizacionFallida(userId: string, placa: string): Promise<boolean> {
  const { data } = await createAdminClient()
    .from('pedidos')
    .select('estado, origin')
    .eq('user_id', userId)
    .eq('placa', placa)
    .order('created_at', { ascending: false })
    .limit(1);
  const p = (data ?? [])[0] as { estado: string; origin: string | null } | undefined;
  return p?.estado === 'error' && p.origin === 'actualizacion';
}

/** Última copia Completo vigente de esta placa en "Mis reportes" (para ofrecer verla sin gastar saldo). */
export async function copiaPrevia(userId: string, placa: string): Promise<{ id: string; createdAt: string } | null> {
  const { data } = await createAdminClient()
    .from('reportes_usuario')
    .select('id, created_at')
    .eq('user_id', userId)
    .eq('placa', placa)
    .neq('tier', 'BASIC')
    .gt('expires_at', new Date().toISOString())
    .order('created_at', { ascending: false })
    .limit(1);
  const r = (data ?? [])[0] as { id: string; created_at: string } | undefined;
  return r ? { id: r.id, createdAt: r.created_at } : null;
}

/**
 * Encola (si hace falta) el reporte del nivel del cupo para una placa. Idempotente: 'ready' si ya
 * está, 'generating' si hay pedido activo, 'queued' si lo encola. NO cobra (ya consumió cupo). Reusa
 * la cola `pedidos` del motor; marca `origin='cupo'` para trazabilidad.
 * `cobrada` = esta consulta descontó saldo: si el reporte guardado tiene 24 h o más, o es el mismo que la
 * cuenta ya recibió, se pide uno NUEVO (`origin='actualizacion'`: el motor no reutiliza nada).
 */
export async function enqueueCupoConsulta(
  userId: string,
  email: string | null,
  plateRaw: string,
  tier: CupoTier,
  whatsapp?: string | null,
  cobrada = false,
): Promise<'queued' | 'generating' | 'ready' | 'invalid'> {
  const placa = (plateRaw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (placa.length < 6 || placa.length > 7) return 'invalid';
  try {
    const sb = createAdminClient();
    const { data: rep } = await sb.from('reportes').select('report').eq('placa', placa).maybeSingle();
    const gen = (rep?.report as { generatedAt?: string } | undefined)?.generatedAt ?? '';
    const viejo = !!gen && Date.now() - Date.parse(gen) >= HORAS_DESBLOQUEO * HOUR;
    const actualizar = !!gen && (cobrada
      ? viejo || (await yaTieneVersion(userId, placa, gen))
      : await actualizacionFallida(userId, placa));
    if (rep?.report && reportCoversTier(rep.report, tier) && !actualizar) return 'ready';
    const { data: ped } = await sb
      .from('pedidos').select('id').eq('placa', placa).in('estado', ['pendiente', 'procesando']).limit(1);
    if (ped && ped.length) return 'generating';
    // `whatsapp` (opcional): lo pasa el bot para que la entrega (VPS → N8N_WEBHOOK_URL → WhatsApp)
    // llegue al número que pidió. La web no lo pasa (queda null, comportamiento previo).
    await sb.from('pedidos').insert({ placa, estado: 'pendiente', tier, user_id: userId, email, origin: actualizar ? 'actualizacion' : 'cupo', whatsapp: whatsapp ?? null });
    return 'queued';
  } catch {
    return 'invalid';
  }
}
