'use client';

import { useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { getMyReports, usingSupabase, type Account, type ReportHistoryItem } from '@/lib/account';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { Badge } from '@/components/ui/Badge';
import { PACK_DIAS, PAQUETES, PRECIO_INDIVIDUAL, mensajePaquete, pedirPorWhatsApp, soles, solesPorConsulta } from '@/lib/planes';

const CARD = 'rounded-xl border border-border bg-surface shadow-sm';

const fmtDate = (iso: string): string =>
  new Date(iso).toLocaleDateString('es-PE', { day: '2-digit', month: 'short', year: 'numeric' });
const fmtDia = (iso: string): string => new Date(iso).toLocaleDateString('es-PE', { day: 'numeric', month: 'long' });

function ReportRow({ r }: { r: ReportHistoryItem }) {
  const days = Math.max(0, Math.ceil((Date.parse(r.expiresAt) - Date.now()) / 86_400_000));
  return (
    <div className="flex items-center gap-3 border-t border-border px-4 py-3 first:border-t-0">
      <div className="grid h-10 w-10 flex-none place-items-center rounded-lg bg-azul-50">
        <Icon name="directions_car" className="text-[22px] text-primary" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="font-mono text-sm font-bold tracking-wide text-foreground">{r.plate}</span>
          <Badge tone={r.tier === 'BASIC' ? 'neutral' : 'brand'} size="sm" icon={null}>
            {r.tier === 'BASIC' ? 'Básico' : 'Completo'}
          </Badge>
        </div>
        <p className="mt-0.5 font-body text-[13px] text-muted">
          {fmtDate(r.createdAt)} · {days <= 1 ? 'vence hoy' : `disponible ${days} días más`}
        </p>
      </div>
      <Button variant="ghost" size="sm" iconRight="arrow_forward" href={`/reporte/${r.plate}?snap=${r.id}`}>
        Ver
      </Button>
    </div>
  );
}

/* ── Plan y estadísticas ──────────────────────────────────────────── */
interface Ventanas { hour: number; day: number; week: number }
export interface EstadoPlan {
  enabled?: boolean;
  packExpired?: boolean;
  pack?: { name: string; total: number; expiresAt: string; used?: number; remaining?: number } | null;
  limits?: Ventanas;
  used?: Ventanas;
  remaining?: Ventanas;
  /** Reportes Completo obtenidos por esta cuenta desde siempre (cupo, paquete, compra o prueba). */
  completos?: number;
  /** Horas en que repetir una placa no descuenta (período de Memoria de la consola). */
  horasRepetir?: number;
}

function Stat({ label, value, hint, wide }: { label: string; value: ReactNode; hint: string; wide?: boolean }) {
  return (
    <div className={`${CARD} px-4 py-4 ${wide ? 'col-span-2 sm:col-span-1' : ''}`}>
      <p className="font-body text-[13px] font-semibold text-muted">{label}</p>
      <p className="mt-1 font-heading text-[28px] font-extrabold leading-none tabular-nums text-foreground">{value}</p>
      <p className="mt-1.5 font-body text-[12.5px] leading-snug text-muted">{hint}</p>
    </div>
  );
}

function Barra({ label, used, total }: { label: string; used: number; total: number }) {
  const left = Math.max(0, total - used);
  const pct = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 100;
  const color = left === 0 ? 'bg-danger' : left <= Math.max(1, Math.ceil(total * 0.2)) ? 'bg-warning' : 'bg-accent';
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2 font-body text-[13px]">
        <span className="text-muted">{label}</span>
        <span className="tabular-nums text-foreground"><strong>{used}</strong> de {total} usadas</span>
      </div>
      <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-azul-50" role="progressbar" aria-label={label}
        aria-valuemin={0} aria-valuemax={total} aria-valuenow={Math.min(used, total)}>
        <div className={`h-full rounded-full ${color}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/** Lo que le queda para consultar ahora mismo: paquete, cupo asignado o cuenta gratuita. */
function quedan(p: EstadoPlan): { value: string; hint: string } {
  if (p.enabled && p.pack) return { value: String(p.pack.remaining ?? p.pack.total), hint: `de las ${p.pack.total} consultas de tu paquete, hasta el ${fmtDia(p.pack.expiresAt)}` };
  if (p.enabled && p.remaining && p.limits) {
    // Manda el tope más corto: sin saldo en la semana, el del día no sirve.
    const hoy = Math.min(p.remaining.day, p.remaining.week);
    if (hoy > 0 && p.remaining.hour === 0) return { value: String(hoy), hint: 'consultas; llegaste al tope por hora, espera un rato' };
    return p.remaining.week < p.remaining.day
      ? { value: String(hoy), hint: `de ${p.limits.week} consultas por semana` }
      : { value: String(hoy), hint: `de ${p.limits.day} consultas para hoy` };
  }
  return { value: '0', hint: p.packExpired ? 'consultas: tu paquete venció' : 'consultas de Completo. El Básico es gratis' };
}

function PlanCard({ plan, email }: { plan: EstadoPlan; email: string }) {
  const [recargar, setRecargar] = useState(false);
  const sinPlan = !plan.enabled;
  return (
    <div className={`${CARD} p-5`}>
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-heading text-[15px] font-bold text-foreground">Tu plan</h2>
        {plan.enabled
          ? <Badge tone="success" size="sm" icon={null}>{plan.pack ? `Paquete ${plan.pack.name}` : 'Cupo activo'}</Badge>
          : <Badge tone="neutral" size="sm" icon={null}>{plan.packExpired ? 'Paquete vencido' : 'Gratis'}</Badge>}
      </div>

      <div className="mt-3 flex flex-col gap-3">
        {plan.enabled && plan.pack && (
          <Barra label="Este paquete" used={plan.pack.used ?? 0} total={plan.pack.total} />
        )}
        {plan.enabled && !plan.pack && plan.limits && plan.used && (
          <>
            <Barra label="Hoy" used={plan.used.day} total={plan.limits.day} />
            <Barra label="Últimos 7 días" used={plan.used.week} total={plan.limits.week} />
          </>
        )}
        {sinPlan && (
          <p className="font-body text-[13px] leading-snug text-muted">
            El Básico es gratis en cualquier placa. El Completo cuesta {soles(PRECIO_INDIVIDUAL)} por placa, o menos con un paquete mensual.
          </p>
        )}
        {plan.enabled && (
          <p className="font-body text-[12.5px] leading-snug text-muted">
            Abrir un reporte de esta lista no descuenta. Consultar otra vez la misma placa después de {plan.horasRepetir ?? 24} horas la actualiza y usa 1 consulta.
          </p>
        )}
      </div>

      <Button variant="accent" size="sm" block icon="add" className="mt-4" onClick={() => setRecargar((v) => !v)} aria-expanded={recargar}>
        {sinPlan ? 'Comprar consultas' : 'Recargar consultas'}
      </Button>
      {recargar && (
        <div className="mt-3 flex flex-col gap-2">
          {PAQUETES.map((p) => (
            <a key={p.id} href={pedirPorWhatsApp(mensajePaquete(p, email))} target="_blank" rel="noopener noreferrer"
              className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2.5 font-body text-sm text-foreground hover:bg-azul-50">
              <span><strong>{p.consultas} consultas</strong><span className="block text-[12.5px] text-muted">{solesPorConsulta(p)} cada una</span></span>
              <strong className="whitespace-nowrap text-primary">{soles(p.precio)}</strong>
            </a>
          ))}
          <p className="font-body text-[12.5px] leading-snug text-muted">
            Escríbenos y lo activamos en tu cuenta por {PACK_DIAS} días.
            {plan.enabled && plan.pack ? ' Reemplaza al paquete actual: lo que te quede no se suma.' : ''}
          </p>
        </div>
      )}
    </div>
  );
}

const OPCION = 'flex w-full items-center gap-2.5 px-5 py-3 text-left font-body text-sm font-semibold text-foreground hover:bg-azul-50 cursor-pointer';

function Opciones({ account, onLogout }: { account: Account; onLogout: () => void }) {
  return (
    <div className={`${CARD} divide-y divide-border overflow-hidden`}>
      {account.hasPassword ? (
        <Link href="/cuenta/nueva-clave?desde=cuenta" className={OPCION}>
          <Icon name="key" className="text-[20px] text-primary" /> Cambiar contraseña
        </Link>
      ) : (
        <p className="flex items-start gap-2.5 px-5 py-3 font-body text-[13px] leading-snug text-muted">
          <Icon name="key" className="text-[20px] text-primary" /> Entras con Google o Facebook: tu contraseña se cambia ahí.
        </p>
      )}
      <Link href="/ayuda" className={OPCION}><Icon name="help" className="text-[20px] text-primary" /> Ayuda</Link>
      <Link href="/legal/solicitar-datos" className={OPCION}><Icon name="shield_person" className="text-[20px] text-primary" /> Mis datos personales</Link>
      <button type="button" onClick={onLogout} className={OPCION}><Icon name="logout" className="text-[20px] text-primary" /> Cerrar sesión</button>
    </div>
  );
}

/* ── Panel de la cuenta ───────────────────────────────────────────── */
export function AccountView({ account, onLogout }: { account: Account; onLogout: () => void }) {
  const [reports, setReports] = useState<ReportHistoryItem[] | null>(null);
  const [plan, setPlan] = useState<EstadoPlan | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  useEffect(() => {
    getMyReports().then(setReports).catch(() => setReports([]));
    fetch('/api/cupo/estado', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : {}))
      .then((d: EstadoPlan) => setPlan(d))
      .catch(() => setPlan({}));
    // ¿Esta cuenta es admin? El servidor decide (ADMIN_EMAILS es server-only).
    fetch('/api/admin/me')
      .then((r) => (r.ok ? r.json() : { isAdmin: false }))
      .then((d) => setIsAdmin(Boolean(d?.isAdmin)))
      .catch(() => setIsAdmin(false));
  }, []);

  const firstName = account.fullName?.trim().split(/\s+/)[0];
  const q = plan ? quedan(plan) : null;

  return (
    <div className="mx-auto max-w-[960px] px-4 py-12 sm:px-6">
      <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h1 className="font-heading text-[26px] font-extrabold tracking-tight text-foreground">
            Hola{firstName ? `, ${firstName}` : ''}
          </h1>
          <p className="break-all font-body text-sm text-muted">{account.email}</p>
        </div>
        <Button variant="secondary" size="sm" icon="add" href="/">Nueva consulta</Button>
      </div>

      <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-3">
        <Stat label="Te quedan" value={q?.value ?? '–'} hint={q ? q.hint : 'Cargando…'} wide />
        <Stat label="Últimos 30 días" value={reports?.length ?? '–'} hint="reportes en tu historial" />
        <Stat label="Completo" value={plan ? plan.completos ?? 0 : '–'} hint="reportes obtenidos en total" />
      </div>

      <div className="grid items-start gap-5 lg:grid-cols-[1fr_300px]">
        <div className="min-w-0">
          <h2 className="mb-3 font-heading text-lg font-bold text-foreground">Mis reportes</h2>
          <div className={`${CARD} overflow-hidden`}>
            {reports === null ? (
              <div className="p-8 text-center font-body text-sm text-muted">Cargando…</div>
            ) : reports.length > 0 ? (
              reports.map((r) => <ReportRow key={r.id} r={r} />)
            ) : (
              <div className="px-6 py-12 text-center">
                <div className="mx-auto mb-3 grid h-12 w-12 place-items-center rounded-full bg-azul-50">
                  <Icon name="description" className="text-[24px] text-primary" />
                </div>
                <p className="font-body font-semibold text-foreground">Aún no tienes consultas en tu historial</p>
                <p className="mx-auto mt-1 max-w-xs font-body text-sm text-muted">
                  Cada reporte que consultes queda guardado aquí, tal como salió, durante 30 días.
                </p>
                <div className="mt-4">
                  <Button variant="accent" size="sm" href="/" iconRight="arrow_forward">Consultar una placa</Button>
                </div>
              </div>
            )}
          </div>
          {!usingSupabase && (
            <p className="mt-3 font-body text-[12px] text-slate-400">El historial real se activa con Supabase configurado.</p>
          )}
        </div>

        <aside className="flex flex-col gap-4 lg:pt-10">
          {plan ? <PlanCard plan={plan} email={account.email} /> : <div className={`${CARD} h-40 animate-pulse`} />}
          <Opciones account={account} onLogout={onLogout} />
          {isAdmin && (
            <div className="rounded-xl border border-azul-200 bg-azul-50 p-5 shadow-sm">
              <p className="mb-3 flex items-center gap-2 font-heading text-sm font-bold text-foreground">
                <Icon name="admin_panel_settings" className="text-[20px] text-primary" /> Administración
              </p>
              <div className="flex flex-col gap-2">
                <Button variant="primary" size="sm" block href="/admin/pagos">Confirmar pagos Yape</Button>
                <Button variant="secondary" size="sm" block href="/admin/usuarios">Usuarios y paquetes</Button>
              </div>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}

/** Mientras se comprueba la sesión: misma forma que el panel, para no mostrar antes el formulario de acceso. */
export function PanelCargando() {
  const b = 'animate-pulse rounded-xl border border-border bg-surface';
  return (
    <div className="mx-auto max-w-[960px] px-4 py-12 sm:px-6" role="status" aria-label="Cargando tu cuenta">
      <div className="mb-6 h-[58px] w-56 animate-pulse rounded-lg bg-surface" />
      <div className="mb-6 grid gap-3 sm:grid-cols-3"><div className={`${b} h-[104px]`} /><div className={`${b} h-[104px]`} /><div className={`${b} h-[104px]`} /></div>
      <div className="grid gap-5 lg:grid-cols-[1fr_300px]"><div className={`${b} h-72`} /><div className={`${b} h-72`} /></div>
    </div>
  );
}
