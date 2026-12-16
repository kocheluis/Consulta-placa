'use client';

import { useParams, useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import type {
  Report,
  SectionResult,
  InsurancePolicy,
  SiniestroIndicator,
  SectionCatalogEntry,
  OwnerInfo,
  PapeletasPayload,
  PapeletasPorSat,
  CapturaIndicator,
  RevisionTecnica,
  GravamenesPayload,
  GarantiaDetalle,
  HistorialPayload,
  TransporteInfo,
  VehicleSpecs,
  GnvPayload,
  ImpuestoVehicularPayload,
  IaAnalysis,
  Valuation,
} from '@app/shared';
import {
  formatPlateDisplay,
  computeScore,
  ScoreLevel,
  SectionStatus,
  SECTION_CATALOG,
  TIER_RANK,
  ReportTier,
} from '@app/shared';
import { useConsulta, type CupoInfo, type SnapshotInfo } from '@/lib/use-consulta';
import { getPaidTier, buyReport, getAccount, type Tier } from '@/lib/account';
import { Icon } from '@/components/ui/Icon';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { Tag } from '@/components/ui/Tag';
import { RiskGauge } from '@/components/RiskGauge';
import { StateScreen } from '@/components/StateScreen';
import { AuthGate } from '@/components/AuthGate';
import { PRECIO_INDIVIDUAL, PAQUETES, soles } from '@/lib/planes';
import { deviceSignals } from '@/lib/device';
import { ReportPdf, PdfSection, sectionFinding } from '@/components/ReportPdf';

// Activo por defecto (el pipeline ya está vivo). Kill-switch: NEXT_PUBLIC_PRO_ENABLED=false.
const PRO_ENABLED = process.env.NEXT_PUBLIC_PRO_ENABLED !== 'false';

/* ── Mapeos de presentación ───────────────────────────────────────── */
type GaugeLevel = 'limpio' | 'revisar' | 'alerta';
const SCORE_TO_GAUGE: Record<string, GaugeLevel> = {
  [ScoreLevel.GOOD]: 'limpio',
  [ScoreLevel.WARNING]: 'revisar',
  [ScoreLevel.BAD]: 'alerta',
};
type Tone = 'success' | 'warning' | 'danger' | 'neutral';
const SCORE_TO_TONE: Record<string, Tone> = {
  [ScoreLevel.GOOD]: 'success',
  [ScoreLevel.WARNING]: 'warning',
  [ScoreLevel.BAD]: 'danger',
  [ScoreLevel.UNKNOWN]: 'neutral',
};
/* ── Helpers de UI ────────────────────────────────────────────────── */
function DefGrid({ items }: { items: [string, string | null | undefined][] }) {
  const rows = items.filter(([, v]) => v != null && v !== '');
  if (rows.length === 0) return null;
  return (
    <div className="grid grid-cols-2 gap-x-6 gap-y-3">
      {rows.map(([k, v]) => (
        <div key={k} className="flex flex-col gap-0.5">
          <span className="font-body text-xs font-semibold uppercase tracking-wide text-slate-400">{k}</span>
          <span className="font-body text-[15px] font-medium text-foreground">{v}</span>
        </div>
      ))}
    </div>
  );
}

function StatusLine({ tone, icon, children }: { tone: Tone; icon: string; children: ReactNode }) {
  const bg: Record<Tone, string> = {
    success: 'bg-success-bg text-success',
    warning: 'bg-warning-bg text-warning-fg',
    danger: 'bg-danger-bg text-danger',
    neutral: 'bg-slate-100 text-muted',
  };
  return (
    <div className="flex items-center gap-3 rounded-xl border border-border bg-surface p-3.5">
      <div className={`grid h-10 w-10 flex-none place-items-center rounded-lg ${bg[tone]}`}>
        <Icon name={icon} className="text-[22px]" />
      </div>
      <p className="font-body text-[15px] font-semibold text-foreground">{children}</p>
    </div>
  );
}

function Unavailable({ status, onRetry }: { status: string; onRetry: () => void }) {
  if (status === SectionStatus.NOT_FOUND) {
    return <p className="font-body text-sm text-muted">Sin resultados en la fuente.</p>;
  }
  return (
    <div className="flex flex-col items-start gap-2.5">
      <p className="font-body text-sm text-warning-fg">Información no disponible en este momento.</p>
      <Button variant="secondary" size="sm" icon="refresh" onClick={onRetry}>
        Reintentar
      </Button>
    </div>
  );
}

/* ── Página ───────────────────────────────────────────────────────── */
export default function ReportePage() {
  const params = useParams<{ placa: string }>();
  const placa = (params.placa ?? '').toUpperCase();
  const [refreshToken, setRefreshToken] = useState(0);
  // Modo operador: ?preview=TOKEN muestra el reporte COMPLETO (sin candado ni lead gate)
  // para incrustarlo en la consola del operador; el token lo valida el route handler.
  const [preview, setPreview] = useState<string | undefined>(undefined);
  // Historial: ?snap=<id> abre la copia CONGELADA de una consulta pasada (no se regenera).
  const [snap, setSnap] = useState<string | undefined>(undefined);
  useEffect(() => {
    try {
      const qs = new URLSearchParams(window.location.search);
      setPreview(qs.get('preview') || undefined);
      setSnap(qs.get('snap') || undefined);
    } catch { /* noop */ }
  }, []);
  // ACCESO OBLIGATORIO: toda consulta requiere cuenta (antes: lead gate de correo en localStorage).
  // null = verificando la sesión; false = pedir login/registro; true = puede ver (o preview de operador).
  const [unlocked, setUnlocked] = useState<boolean | null>(null);
  useEffect(() => {
    if (preview) { setUnlocked(true); return; }
    getAccount().then((a) => setUnlocked(!!a)).catch(() => setUnlocked(false));
  }, [preview]);
  // Sin sesión NO se consulta nada (ni se encola): primero la cuenta.
  const state = useConsulta(placa, refreshToken, PRO_ENABLED && unlocked === true, preview, snap);
  const actualizar = () => setRefreshToken((n) => n + 1);
  // Reintento SOLO-ERRORES: encola en el backend la re-corrida de las fuentes que fallaron (el motor
  // reusa las buenas y repara las malas). Distinto de `actualizar`, que solo RE-LEE el reporte cacheado.
  const retryErrors = async () => {
    try {
      await fetch(`/api/reporte/${encodeURIComponent(placa)}/reintentar`, { method: 'POST' });
    } catch { /* sin red → el refetch de abajo igual actualiza el estado */ }
    actualizar(); // el pedido nuevo pone `generating:true` → la vista sondea hasta el reporte reparado
  };


  // Al quedar listo el reporte, retén ~0.9 s mostrando 100% antes de revelarlo (cierre visual).
  const [reveal, setReveal] = useState(false);
  const ready = state.phase === 'done' && !!state.report && (state.report.sections.length > 0 || !!state.report.vehicle);
  useEffect(() => {
    if (!ready) { setReveal(false); return; }
    const t = setTimeout(() => setReveal(true), 900);
    return () => clearTimeout(t);
  }, [ready]);

  // Sin pipeline PRO: invitación restyleada. (En preview de operador se omite.)
  if (!PRO_ENABLED && !preview) {
    return (
      <div className="bg-background px-4 py-12 sm:py-16">
        <ProGate placa={placa} mode="soon" />
      </div>
    );
  }

  // Aún resolviendo si pedir contacto: evita el parpadeo gate↔reporte.
  if (unlocked === null) {
    return <div className="min-h-[60vh] bg-background" />;
  }

  // Sin cuenta: iniciar sesión o crear cuenta (vuelve a este reporte al terminar).
  if (!unlocked) {
    return <AuthGate placa={placa} />;
  }

  if (state.phase === 'loading' || (ready && !reveal)) {
    return <LoadingView placa={placa} finishing={ready} />;
  }
  if (state.phase === 'error' && state.needsPro) {
    return (
      <div className="bg-background px-4 py-12 sm:py-16">
        <ProGate placa={placa} mode="required" />
      </div>
    );
  }
  if (state.phase === 'error') {
    return (
      <div className="bg-background px-4 py-16 sm:py-24">
        <StateScreen
          tone="danger"
          icon="error"
          title="No pudimos generar el reporte"
          description={state.error || 'Ocurrió un problema al consultar las fuentes. No se te cobró nada.'}
        >
          <div className="flex flex-wrap justify-center gap-3">
            <Button variant="accent" size="lg" icon="refresh" onClick={actualizar}>
              Reintentar
            </Button>
            <Button variant="secondary" size="lg" href="/" icon="arrow_back">
              Nueva consulta
            </Button>
          </div>
        </StateScreen>
      </div>
    );
  }
  if (!state.report) {
    return (
      <div className="bg-background px-4 py-16 sm:py-24">
        <StateScreen
          tone="warning"
          icon="search_off"
          title="No encontramos esa placa"
          description={`No hay registros para ${formatPlateDisplay(placa)} en las fuentes oficiales. Revisa el formato (ej. ABC-123).`}
        >
          <Button variant="accent" size="lg" href="/" iconRight="arrow_forward">
            Probar otra placa
          </Button>
        </StateScreen>
      </div>
    );
  }

  // Placa INEXISTENTE (SUNARP confirmó "No se ha encontrado la placa"): banner claro, SIN secciones ni
  // CTAs de pago (no hay datos que vender). Va ANTES del gate de "stub vacío" porque un reporte
  // plateNotFound también trae vehicle:null. Esta consulta NO consume crédito (refund en el backend).
  if (state.report.plateNotFound) {
    const fecha = new Date(state.report.generatedAt || Date.now()).toLocaleDateString('es-PE', { day: '2-digit', month: 'long', year: 'numeric' });
    return (
      <div className="bg-background px-4 py-16 sm:py-24">
        <StateScreen
          tone="warning"
          icon="search_off"
          title="Placa no registrada"
          description={`La placa ${formatPlateDisplay(placa)} no figura en el Registro de Propiedad Vehicular de SUNARP al ${fecha}. Puede que no exista o que aún no haya sido inscrita. No se te cobró ni se consumió ninguna consulta.`}
        >
          <Button variant="accent" size="lg" href="/" iconRight="arrow_forward">
            Probar otra placa
          </Button>
        </StateScreen>
      </div>
    );
  }

  // Sin reporte aún (stub vacío): ofrecer la CONSULTA GRATIS (BASIC) en vez del dashboard vacío.
  if (!preview && state.report.sections.length === 0 && !state.report.vehicle) {
    return <FreeConsultaGate placa={placa} onStarted={actualizar} cupo={state.cupo} />;
  }

  return (
    <ReportView
      report={state.report}
      cached={state.cached}
      onRetry={actualizar}
      onRetryErrors={retryErrors}
      preview={preview}
      serverTier={state.tier}
      serverCupo={state.cupo}
      generating={state.generating}
      updating={state.updating}
      snapshot={state.snapshot}
    />
  );
}

/* ── CTA de consulta con CUPO: genera el reporte del nivel asignado usando 1 del cupo (sin pago) ── */
function CupoConsultCTA({ placa, tier, onStarted, onBuy, previa }: { placa: string; tier: 'PRO' | 'ULTRA'; onStarted: () => void; onBuy?: () => void; previa?: { id: string; createdAt: string } | null }) {
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [sinSaldo, setSinSaldo] = useState(false);
  const run = async () => {
    setLoading(true);
    setErr(null);
    try {
      const r = await fetch('/api/cupo/consultar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ placa }),
      });
      const d = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (r.ok && d.ok) {
        onStarted(); // consumió 1 del cupo + encoló el reporte de su nivel → empieza el polling
        return;
      }
      setSinSaldo(r.status === 429);
      setErr(d.error || 'No pudimos generar el reporte con tu cupo.');
    } catch {
      setErr('Hubo un problema de conexión. Inténtalo de nuevo.');
    }
    setLoading(false);
  };
  void tier; // un solo reporte de pago (Completo); el nivel del cupo ya no se muestra
  return (
    <div className="flex flex-col items-center gap-2 text-center">
      <Button variant="accent" size="lg" icon="workspace_premium" onClick={run} disabled={loading}>
        {loading ? 'Abriendo…' : previa ? 'Actualizar reporte · usa 1 consulta' : 'Ver reporte Completo · usa 1 consulta'}
      </Button>
      {previa && (
        // <a> y no Link: es la misma ruta con otro ?snap y la página lo lee al cargar.
        <a href={`/reporte/${placa}?snap=${previa.id}`} className="font-body text-sm font-semibold text-primary hover:underline">
          Ver el que ya tienes, del {fmtDay(previa.createdAt)} (no descuenta)
        </a>
      )}
      <p className="max-w-sm font-body text-[12.5px] leading-snug text-muted">
        {previa
          ? 'Ya consultaste esta placa. Actualizar vuelve a consultar todas las fuentes y tarda unos minutos.'
          : 'Se descuenta 1 consulta de tu plan. Si hay que generarlo, tarda unos minutos. Queda guardado en Mis reportes.'}
      </p>
      {err && <p className="font-body text-sm text-danger" role="alert">{err}</p>}
      {sinSaldo && (
        <div className="flex flex-wrap justify-center gap-2">
          <Button variant="secondary" size="sm" href="/cuenta">Recargar consultas</Button>
          {onBuy && <Button variant="ghost" size="sm" onClick={onBuy}>Comprar solo este reporte</Button>}
        </div>
      )}
    </div>
  );
}

/* ── Consulta gratis (BASIC): encola el pedido y arranca el polling ─── */
function FreeConsultaGate({ placa, onStarted, cupo }: { placa: string; onStarted: () => void; cupo?: CupoInfo }) {
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const start = async () => {
    setLoading(true);
    setErr(null);
    try {
      const r = await fetch('/api/consulta-gratis', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ placa }),
      });
      const d = (await r.json()) as { ok?: boolean; error?: string };
      if (d.ok) {
        onStarted(); // hay pedido en cola → empieza el polling del reporte
        return;
      }
      setErr(d.error || 'No pudimos iniciar la consulta. Verifica el formato de la placa (ej. ABC-123).');
    } catch {
      setErr('Hubo un problema de conexión. Inténtalo de nuevo.');
    }
    setLoading(false);
  };
  // Usuario con cupo asignado: en vez de la consulta gratis BASIC, genera directo su nivel (PRO/ULTRA)
  // con su cupo. Así no cae en el paywall/Yape (que es justo lo que reportó el admin).
  if (cupo?.enabled) {
    return (
      <div className="bg-background px-4 py-16 sm:py-24">
        <StateScreen
          tone="brand"
          icon="workspace_premium"
          title="Consulta con tu paquete"
          description="Tu cuenta tiene un paquete de consultas activo. Abre el reporte Completo de esta placa sin pagar aparte."
          footer={`Placa ${formatPlateDisplay(placa)}`}
        >
          <CupoConsultCTA placa={placa} tier={cupo.tier} onStarted={onStarted} />
        </StateScreen>
      </div>
    );
  }
  return (
    <div className="bg-background px-4 py-16 sm:py-24">
      <StateScreen
        tone="brand"
        icon="bolt"
        title="Consulta gratis"
        description="Genera gratis la identidad del vehículo, su SOAT y su revisión técnica (toma unos segundos). El historial de dueños, papeletas, orden de captura y gravámenes quedan en el reporte Pro."
        footer={`Placa ${formatPlateDisplay(placa)}`}
      >
        <div className="flex flex-col items-center gap-3">
          <Button variant="accent" size="lg" icon="bolt" onClick={start} disabled={loading}>
            {loading ? 'Iniciando…' : 'Generar mi consulta gratis'}
          </Button>
          {err && <p className="font-body text-sm text-danger">{err}</p>}
        </div>
      </StateScreen>
    </div>
  );
}

/* ── Vista del reporte ────────────────────────────────────────────── */
/** Nivel mínimo por tipo de sección (del catálogo) para contar solo las fallidas VISIBLES al usuario. */
const KIND_TIER = new Map<string, ReportTier>();
for (const e of SECTION_CATALOG) if (e.dataKind) KIND_TIER.set(e.dataKind, e.tier);

function ReportView({
  report, cached, onRetry, onRetryErrors, preview, serverTier, serverCupo, generating, updating, snapshot,
}: {
  report: Report; cached: boolean; onRetry: () => void; onRetryErrors?: () => void | Promise<void>;
  preview?: string; serverTier?: Tier; serverCupo?: CupoInfo; generating?: boolean; updating?: boolean; snapshot?: SnapshotInfo;
}) {
  const router = useRouter();
  const v = report.vehicle;
  const score = computeScore(report);

  // Nivel desbloqueado por el usuario para esta placa (pago por reporte).
  // En preview de operador se fuerza ULTRA para mostrar todas las secciones.
  // Init desde el nivel EFECTIVO del servidor (pago + cupo) para no parpadear el paywall antes de que
  // el useEffect sincronice: un usuario con cupo debe abrir ya desbloqueado.
  const [currentTier, setCurrentTier] = useState<Tier>(preview ? 'ULTRA' : (serverTier ?? 'BASIC'));
  const [buying, setBuying] = useState<'PRO' | 'ULTRA' | null>(null);
  const [pendingYape, setPendingYape] = useState<{ tier: 'PRO' | 'ULTRA'; orderId?: string } | null>(null);
  const onRetryRef = useRef(onRetry);
  onRetryRef.current = onRetry;
  const kicked = useRef<string>(''); // evita re-encolar en bucle (clave placa+nivel)

  useEffect(() => {
    if (preview) { setCurrentTier('ULTRA'); return; }
    // El servidor ya resolvió el nivel EFECTIVO (pago por reporte + CUPO) al servir el reporte; es la
    // fuente de verdad del candado. Antes se re-resolvía con getPaidTier (solo `purchases`), que ignora
    // el cupo → un usuario con cupo veía el candado + Yape aunque el reporte ya viniera con datos
    // PRO/ULTRA. Tomamos el mayor para no pisar un nivel recién comprado mientras llega el re-fetch.
    if (serverTier) setCurrentTier((prev) => ((TIER_RANK[serverTier as ReportTier] ?? 1) > (TIER_RANK[prev as ReportTier] ?? 1) ? serverTier : prev));
  }, [report.placa, preview, serverTier]);

  // ¿El reporte guardado YA cubre el nivel pagado? (guiado por datos, sobrevive recargas).
  // PRO = corrieron las fuentes PRO (aparece CAPTURA/HISTORIAL/GRAVAMENES); ULTRA = además la IA.
  const rankNow = TIER_RANK[currentTier as ReportTier] ?? 1;
  const proReady = report.sections.some((s) => s.kind === 'CAPTURA' || s.kind === 'HISTORIAL' || s.kind === 'GRAVAMENES');
  const ultraReady = report.sections.some((s) => s.kind === 'IA' && s.status === SectionStatus.AVAILABLE);
  // La pantalla de carga del panel pagado solo tiene sentido si algo se está GENERANDO (pago recién
  // hecho o consulta por cupo encolada). Sin esto, un usuario con nivel desbloqueado (cupo) pero sin
  // datos aún y sin pedido en curso quedaba en un spinner infinito. Con `buying` cubrimos la ventana
  // entre el pago y que el backend marque el pedido como en curso.
  const generatingNow = !!generating || !!buying;
  const awaitingUltra = !preview && currentTier === 'ULTRA' && !ultraReady && generatingNow;
  const awaitingPro = !preview && rankNow >= TIER_RANK[ReportTier.PRO] && !proReady && generatingNow;
  const awaitingPaid = awaitingPro || awaitingUltra;
  const awaitingTier: 'PRO' | 'ULTRA' = awaitingUltra ? 'ULTRA' : 'PRO';

  // Cierre visual del panel de pago: cuando el reporte pagado queda listo, mantén el anillo en
  // 100% ~0.9 s antes de revelar las secciones (mismo gesto que el reporte gratis). Al terminar,
  // `awaitingTier` vuelve a 'PRO' por defecto, así que recordamos el último nivel en curso.
  const lastPaidTier = useRef<'PRO' | 'ULTRA'>('PRO');
  if (awaitingPaid) lastPaidTier.current = awaitingTier;
  const [paidFinishing, setPaidFinishing] = useState(false);
  const wasAwaiting = useRef(awaitingPaid);
  useEffect(() => {
    if (wasAwaiting.current && !awaitingPaid) {
      setPaidFinishing(true);
      const t = setTimeout(() => setPaidFinishing(false), 900);
      wasAwaiting.current = awaitingPaid;
      return () => clearTimeout(t);
    }
    wasAwaiting.current = awaitingPaid;
  }, [awaitingPaid]);

  const comprar = async (tier: 'PRO' | 'ULTRA') => {
    setBuying(tier);
    try {
      const res = await buyReport(report.placa, tier);
      if (res.status === 'paid') {
        // Aprobado (mock/inline): al desbloquear el nivel, `awaitingPaid` mostrará la pantalla
        // de carga hasta que el motor genere el reporte completo.
        setCurrentTier(await getPaidTier(report.placa));
        onRetryRef.current();
      } else if (res.redirectUrl) {
        window.location.href = res.redirectUrl; // IziPay real
        return;
      } else {
        setPendingYape({ tier, orderId: res.orderId }); // Yape manual
      }
    } catch (err) {
      if ((err as Error).message === 'AUTH_REQUIRED') {
        router.push(`/cuenta?next=/reporte/${report.placa}`);
        return;
      }
    } finally {
      setBuying(null);
    }
  };

  // Reconsulta el nivel pagado (tras yapear, el usuario pulsa "Verificar"). Si ya está pagado,
  // cierra el modal; `awaitingPaid` toma el relevo y muestra la carga.
  const verificarPago = async (): Promise<Tier> => {
    const t = await getPaidTier(report.placa);
    if (t !== 'BASIC') { setCurrentTier(t); setPendingYape(null); onRetryRef.current(); }
    return t;
  };

  // Esperando el reporte del nivel pagado: (1) asegura que la generación esté encolada (una vez
  // por placa+nivel) y (2) sondea cada 4 s hasta que el reporte esté listo. Sobrevive recargas.
  useEffect(() => {
    if (!awaitingPaid) return;
    const tierKey = `${report.placa}:${awaitingTier}`;
    if (kicked.current !== tierKey) {
      kicked.current = tierKey;
      void fetch('/api/generar-reporte', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ placa: report.placa }),
      }).catch(() => {});
    }
    const iv = setInterval(() => onRetryRef.current(), 4000);
    return () => clearInterval(iv);
  }, [awaitingPaid, awaitingTier, report.placa]);

  // Fuentes con ERROR visibles en el nivel actual (las de niveles superiores no se cuentan: el
  // usuario ni las ve). Alimenta el banner "Reintentar fuentes con error".
  const rankForFails = preview ? TIER_RANK[ReportTier.ULTRA] : rankNow;
  const failedVisible = report.sections.filter((s) => {
    if (s.status !== SectionStatus.UNAVAILABLE) return false;
    const t = KIND_TIER.get(s.kind);
    return !t || (TIER_RANK[t] ?? 1) <= rankForFails;
  }).length;

  // Reintento solo-errores: dispara el endpoint y deja el banner en "reintentando" hasta que el
  // backend confirme la generación (`generating`) o pasen ~10 s (si el POST no encoló nada).
  const [retrying, setRetrying] = useState(false);
  const retrySections = async () => {
    if (retrying || !onRetryErrors) { onRetry(); return; }
    setRetrying(true);
    try { await onRetryErrors(); } finally { setTimeout(() => setRetrying(false), 10000); }
  };

  // Sondeo mientras HAY una generación en curso (p. ej. un reintento de fuentes): el efecto de
  // arriba solo cubre `awaitingPaid`; sin este, el reporte reparado no llegaba hasta recargar.
  useEffect(() => {
    if (!generating || awaitingPaid) return;
    const iv = setInterval(() => onRetryRef.current(), 4000);
    return () => clearInterval(iv);
  }, [generating, awaitingPaid]);

  // El reporte de pago aún no está listo → el resto del reporte (gratis) sigue visible; solo el
  // panel PRO/ULTRA muestra la carga (ver <PaidPanelLoading/> en el <main> de abajo).

  // Fuentes consultadas: preferimos la lista a nivel INSTITUCIÓN del reporte (SAT Lima, Síguelo, MTC,
  // Superbid, FISE, Infogás…). Reportes viejos sin el campo → set derivado de las secciones (colapsado).
  const sources = report.sourcesConsulted?.length
    ? report.sourcesConsulted
    : Array.from(new Set(report.sections.map((s) => s.source).filter(Boolean)));
  const scoredConcepts = score.concepts.filter((c) => c.score != null);
  const summary = v ? [v.brand, v.model, v.year, v.color].filter(Boolean).join(' · ') : 'Vehículo';

  // ── Documento PDF (solo al imprimir): diseño "Reporte PDF" del design system (Claude Design). Solo las
  // secciones del nivel que el usuario TIENE (lo bloqueado no se imprime) y sin las "próximamente".
  const pdfRank = preview ? TIER_RANK[ReportTier.ULTRA] : rankNow;
  const pdfEntries = SECTION_CATALOG.filter((e) => !e.comingSoon && (TIER_RANK[e.tier] ?? 1) <= pdfRank);
  const pdfSection = (kind: string | null) => (kind ? report.sections.find((s) => s.kind === kind) : undefined);
  const pdfFindings = pdfEntries
    .map((entry) => ({ entry, finding: sectionFinding(entry, pdfSection(entry.dataKind), report) }))
    .filter((x): x is { entry: SectionCatalogEntry; finding: NonNullable<typeof x.finding> } => x.finding != null);
  const pdfFolio = `PP-${new Date(snapshot?.createdAt ?? report.generatedAt).getFullYear() || ''}-${(snapshot?.id ?? report.id ?? report.placa).replace(/[^a-zA-Z0-9]/g, '').slice(0, 6).toUpperCase()}`;
  const pdfDoc = (
    <ReportPdf
      report={report}
      score={score}
      complete={pdfRank >= TIER_RANK[ReportTier.PRO]}
      issuedAt={snapshot?.createdAt ?? new Date().toISOString()}
      folio={pdfFolio}
      sources={sources.map(String)}
      findings={pdfFindings}
      details={pdfFindings.map(({ entry, finding }) => (
        <PdfSection key={entry.key} icon={entry.icon} title={entry.label} finding={finding}>
          <SectionBody entry={entry} section={pdfSection(entry.dataKind)} vehicle={v} onRetry={() => {}} />
        </PdfSection>
      ))}
    />
  );

  return (
    <>
    {pdfDoc}
    <div className="bg-background print:hidden">
      {/* Alerta de robo (máxima jerarquía) */}
      {v?.stolenAlert && (
        <div
          role="alert"
          className="border-b border-danger/30 bg-danger-bg px-4 py-3 text-center"
        >
          <p className="mx-auto flex max-w-[1240px] items-center justify-center gap-2 font-body text-sm font-bold text-danger">
            <Icon name="gpp_bad" fill className="text-[20px]" />
            Vehículo reportado como robado — verifica con SUNARP / PNP antes de cualquier trato.
          </p>
        </div>
      )}

      {/* Barra del reporte */}
      <div className="border-b border-border bg-surface">
        <div className="mx-auto flex max-w-[1240px] flex-wrap items-center gap-3 px-4 py-3 sm:px-7">
          <div className="flex items-center gap-2.5">
            <Icon name="directions_car" className="text-xl text-muted" />
            <span className="font-mono text-[15px] font-bold tracking-wide text-foreground">
              {formatPlateDisplay(report.placa)}
            </span>
            {v && <span className="font-body text-sm text-muted">· {summary}</span>}
          </div>
          <div className="ml-auto flex flex-wrap items-center gap-2.5 print:hidden">
            {report.status === 'PARTIAL' && (
              <Badge tone="warning" size="sm">
                Reporte parcial
              </Badge>
            )}
            <ReportShareActions placa={report.placa} snap={snapshot?.id} pdfOnly={!!preview} />
            {!snapshot && (
              <Button variant="secondary" size="sm" icon="refresh" onClick={onRetry}>
                Volver a cargar
              </Button>
            )}
          </div>
        </div>
      </div>

      {/* Copia CONGELADA del historial: así salió el reporte el día de la consulta. */}
      {snapshot && (
        <div className="mx-auto max-w-[1240px] px-4 pt-4 sm:px-7">
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-azul-200 bg-azul-50 px-4 py-3">
            <Icon name="history" className="text-[20px] text-primary" />
            <p className="flex-1 font-body text-sm text-azul-700">
              Reporte del {fmtDay(snapshot.createdAt)}, tal como salió ese día (no se actualiza). Disponible en tu historial hasta el {fmtDay(snapshot.expiresAt)}.
            </p>
            <Button variant="secondary" size="sm" href={`/reporte/${report.placa}`} icon="refresh" className="print:hidden">
              Consultar de nuevo
            </Button>
          </div>
        </div>
      )}

      {/* Actualización en curso: se sigue viendo el reporte anterior hasta que llegue el nuevo. */}
      {updating && !snapshot && (
        <div className="mx-auto max-w-[1240px] px-4 pt-4 sm:px-7" role="status">
          <div className="flex items-center gap-3 rounded-xl border border-azul-200 bg-azul-50 px-4 py-3">
            <span className="h-4 w-4 flex-none animate-spin rounded-full border-2 border-azul-200 border-t-primary" aria-hidden />
            <p className="flex-1 font-body text-sm text-azul-700">
              Estamos actualizando este reporte; tarda unos minutos. Por ahora ves el del {fmtDay(report.generatedAt)}. Puedes salir: el nuevo quedará en Mis reportes.
            </p>
          </div>
        </div>
      )}

      {/* Fuentes con error: el usuario puede reprocesar SOLO esas (el motor reusa las que sí salieron). */}
      {failedVisible > 0 && !snapshot && !updating && (
        <div className="mx-auto max-w-[1240px] px-4 pt-4 sm:px-7">
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-warning/40 bg-warning-bg px-4 py-3">
            <Icon name="warning" className="text-[20px] text-warning-fg" />
            <p className="flex-1 font-body text-sm text-warning-fg">
              {generating || retrying
                ? `Reintentando ${failedVisible === 1 ? 'la fuente que no respondió' : `las ${failedVisible} fuentes que no respondieron`}… puede tardar unos minutos.`
                : `${failedVisible === 1 ? '1 fuente no respondió' : `${failedVisible} fuentes no respondieron`} en esta consulta. Puedes reintentar solo esas — lo demás se conserva.`}
            </p>
            {generating || retrying ? (
              <span className="h-4 w-4 flex-none animate-spin rounded-full border-2 border-warning/40 border-t-warning-fg" aria-hidden />
            ) : (
              <Button variant="secondary" size="sm" icon="refresh" onClick={retrySections}>
                Reintentar fuentes con error
              </Button>
            )}
          </div>
        </div>
      )}

      <div className="mx-auto grid max-w-[1240px] items-start gap-6 px-4 py-7 sm:px-7 lg:grid-cols-[300px_1fr]">
        {/* Sidebar */}
        <aside className="pp-stagger flex flex-col gap-4 lg:sticky lg:top-20">
          <Card padded>
            <div className="mb-3.5 flex items-center gap-3">
              <div className="grid h-12 w-12 place-items-center rounded-xl bg-azul-50">
                <Icon name="directions_car" className="text-[26px] text-primary" />
              </div>
              <div className="min-w-0">
                <p className="font-mono text-base font-bold tracking-wide text-foreground">
                  {formatPlateDisplay(report.placa)}
                </p>
                {v && <p className="mt-0.5 truncate font-body text-[13px] text-muted">{summary}</p>}
              </div>
            </div>
            {score.overall != null ? (
              <RiskGauge score={score.overall} level={SCORE_TO_GAUGE[score.level]} size={76} />
            ) : (
              <div className="rounded-lg border border-border bg-background px-4 py-3 text-center">
                <p className="font-body text-[13px] text-muted">
                  Score no disponible: faltan datos de las fuentes para puntuar.
                </p>
              </div>
            )}
            {cached && (
              <p className="mt-3 font-body text-[12px] text-muted">
                Datos de una consulta previa. Pulsa «Actualizar» para volver a consultar las fuentes.
              </p>
            )}
          </Card>

          {/* Score por concepto — solo los conceptos con datos (los no puntuables no se listan). */}
          {scoredConcepts.length > 0 && (
            <Card title="Score por concepto" icon="insights">
              <div className="flex flex-col gap-3">
                {scoredConcepts.map((c) => (
                  <div key={c.concept} className="flex items-center justify-between gap-2">
                    <span className="font-body text-sm text-foreground">{c.label}</span>
                    <span className="flex items-center gap-2">
                      <span className="font-mono text-sm font-bold text-foreground">{c.score}</span>
                      <Badge tone={SCORE_TO_TONE[c.level]} size="sm" icon={null}>
                        {c.level === ScoreLevel.GOOD ? 'OK' : c.level === ScoreLevel.WARNING ? 'Revisar' : 'Alerta'}
                      </Badge>
                    </span>
                  </div>
                ))}
              </div>
            </Card>
          )}

          {sources.length > 0 && (
            <Card padded className="border-azul-200 bg-azul-50">
              <p className="mb-2 font-body text-xs font-bold uppercase tracking-wide text-azul-700">Fuentes consultadas</p>
              <div className="flex flex-wrap gap-1.5">
                {sources.map((s) => (
                  <Tag key={s} variant="source">
                    {s}
                  </Tag>
                ))}
              </div>
            </Card>
          )}
        </aside>

        {/* BASIC (gratis) arriba; PRO+ULTRA en UN solo panel abajo (oculto → desbloquear → elegir nivel). */}
        <main className="pp-stagger flex flex-col gap-6" style={{ ["--pp-base" as string]: "120ms" }}>
          {/* El "Reintentar" de cada sección fallida dispara el reintento REAL (backend re-corre las
              fuentes con error), no solo el refetch del reporte cacheado. */}
          <TierPanel tierKey={ReportTier.BASIC} report={report} vehicle={v} currentTier={currentTier} onActivate={comprar} buying={buying} onRetry={retrySections} />
          {awaitingPaid || paidFinishing ? (
            <PaidPanelLoading tier={awaitingPaid ? awaitingTier : lastPaidTier.current} finishing={paidFinishing} />
          ) : (
            <PaidPanel report={report} vehicle={v} currentTier={currentTier} onActivate={comprar} buying={buying} onRetry={retrySections} onRefetch={onRetry} cupo={serverCupo} generating={generatingNow} />
          )}
        </main>
      </div>

      <div className="mx-auto max-w-[1240px] px-4 pb-12 sm:px-7">
        <div className="mb-6">
          <ReportShareActions placa={report.placa} snap={snapshot?.id} variant="card" pdfOnly={!!preview} />
        </div>
        <p className="border-t border-border pt-4 font-body text-xs text-muted">{report.disclaimer}</p>
        <Link href="/" className="mt-4 inline-flex items-center gap-1.5 font-body text-sm font-semibold text-primary hover:underline">
          <Icon name="arrow_back" className="text-[18px]" /> Nueva consulta
        </Link>
      </div>

      {pendingYape && (
        <YapeModal
          plate={formatPlateDisplay(report.placa)}
          tier={pendingYape.tier}
          orderId={pendingYape.orderId}
          onVerify={verificarPago}
          onClose={() => setPendingYape(null)}
        />
      )}
    </div>
    </>
  );
}

/* ── Panel por nivel (BASIC / PRO / ULTRA) ────────────────────────── */
const TIER_PANEL_META: Record<string, { name: string; short: string; icon: string; price?: string; desc: string; accent: string }> = {
  [ReportTier.BASIC]: {
    name: 'Reporte Basic', short: 'Basic', icon: 'bolt',
    desc: 'Identidad del vehículo, propietario, SOAT y revisión técnica.',
    accent: 'bg-azul-50 text-primary',
  },
  [ReportTier.PRO]: {
    name: 'Reporte Completo', short: 'Completo', icon: 'workspace_premium', price: '9.90',
    desc: 'Historial de dueños y precios, papeletas, orden de captura, gravámenes y siniestralidad.',
    accent: 'bg-teal-50 text-teal-700',
  },
  [ReportTier.ULTRA]: {
    name: 'Reporte Completo', short: 'Completo', icon: 'auto_awesome', price: '9.90',
    desc: 'Todas las fuentes + valorización de mercado y recomendación de compra con IA.',
    accent: 'bg-teal-50 text-teal-700',
  },
};

function TierPanel({
  tierKey, report, vehicle, currentTier, onActivate, buying, onRetry,
}: {
  tierKey: ReportTier;
  report: Report;
  vehicle: Report['vehicle'];
  currentTier: Tier;
  onActivate: (tier: 'PRO' | 'ULTRA') => void;
  buying: 'PRO' | 'ULTRA' | null;
  onRetry: () => void;
}) {
  const meta = TIER_PANEL_META[tierKey]!;
  const entries = SECTION_CATALOG.filter((e) => e.tier === tierKey);
  const locked = TIER_RANK[tierKey] > TIER_RANK[currentTier as ReportTier];
  const needed: 'PRO' | 'ULTRA' = tierKey === ReportTier.ULTRA ? 'ULTRA' : 'PRO';
  const sectionByKind = (kind: string | null): SectionResult | undefined =>
    kind ? report.sections.find((s) => s.kind === kind) : undefined;

  return (
    <section className="overflow-hidden rounded-2xl border border-border bg-surface shadow-sm">
      {/* Encabezado del panel */}
      <div className="flex items-center gap-3 border-b border-border px-5 py-4">
        <div className={`grid h-11 w-11 flex-none place-items-center rounded-xl ${meta.accent}`}>
          <Icon name={meta.icon} className="text-[24px]" />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="font-heading text-lg font-extrabold tracking-tight text-foreground">{meta.name}</h2>
          <p className="mt-0.5 font-body text-[13px] leading-snug text-muted">{meta.desc}</p>
        </div>
        {tierKey === ReportTier.BASIC ? (
          <Badge tone="success" size="sm" icon="check">Incluido</Badge>
        ) : locked ? (
          <Badge tone="neutral" size="sm" icon="lock">{meta.short}</Badge>
        ) : (
          <Badge tone="success" size="sm" icon="lock_open">Activo</Badge>
        )}
      </div>

      {/* Cuerpo del panel */}
      <div className="p-5">
        {locked ? (
          <TierTeaser
            entries={entries}
            priceLabel={meta.price ? `S/ ${meta.price}` : ''}
            shortName={meta.short}
            busy={buying === needed}
            onActivate={() => onActivate(needed)}
          />
        ) : (
          <div className="flex flex-col gap-3">
            {entries.map((entry) => (
              <SectionBlock
                key={entry.key}
                entry={entry}
                section={sectionByKind(entry.dataKind)}
                vehicle={vehicle}
                onRetry={onRetry}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

/** Teaser de un nivel bloqueado: lista lo que incluye + UN botón para activarlo. */
function TierTeaser({
  entries, priceLabel, shortName, busy, onActivate,
}: {
  entries: readonly SectionCatalogEntry[];
  priceLabel: string;
  shortName: string;
  busy: boolean;
  onActivate: () => void;
}) {
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-2.5 sm:grid-cols-2">
        {entries.map((e) => (
          <div key={e.key} className="flex items-start gap-2.5 rounded-xl border border-border bg-background p-3">
            <Icon name={e.icon} className="mt-0.5 text-[20px] text-slate-400" />
            <div className="min-w-0">
              <p className="font-body text-[14px] font-semibold text-foreground">{e.label}</p>
              <p className="font-body text-[12.5px] leading-snug text-muted">{e.blurb}</p>
            </div>
          </div>
        ))}
      </div>
      <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border bg-background px-4 py-5 text-center">
        <Button variant="accent" size="lg" icon="lock_open" onClick={onActivate} disabled={busy}>
          {busy ? 'Procesando…' : `Activar ${shortName}${priceLabel ? ` · ${priceLabel}` : ''}`}
        </Button>
        <p className="max-w-sm font-body text-[12.5px] leading-snug text-muted">
          Al activarlo, nuestros especialistas procesan tu reporte con todas las fuentes oficiales.
          Estará listo en <strong className="text-foreground">3 a 10 minutos</strong>.
        </p>
      </div>
    </div>
  );
}

/** Un bloque de sección dentro de un panel: encabezado (icono + título) + cuerpo real. */
function SectionBlock({
  entry, section, vehicle, onRetry,
}: {
  entry: SectionCatalogEntry;
  section?: SectionResult;
  vehicle: Report['vehicle'];
  onRetry: () => void;
}) {
  return (
    <div className="rounded-xl border border-border bg-background p-4">
      <div className="mb-2.5 flex items-center gap-2">
        <Icon name={entry.icon} className="text-[20px] text-primary" />
        <h4 className="flex-1 font-heading text-[15px] font-bold text-foreground">{entry.label}</h4>
        {entry.comingSoon && (
          <Badge tone="neutral" size="sm" icon="schedule">Próximamente</Badge>
        )}
      </div>
      <SectionBody entry={entry} section={section} vehicle={vehicle} onRetry={onRetry} />
    </div>
  );
}

/* ── Panel combinado PRO + ULTRA (un solo panel) ──────────────────── */
function PaidPanel({
  report, vehicle, currentTier, onActivate, buying, onRetry, onRefetch, cupo, generating,
}: {
  report: Report;
  vehicle: Report['vehicle'];
  currentTier: Tier;
  onActivate: (tier: 'PRO' | 'ULTRA') => void;
  buying: 'PRO' | 'ULTRA' | null;
  /** Reintento de las secciones con error (dispara el reproceso en el backend). */
  onRetry: () => void;
  /** Solo RE-LEE el reporte (sin reprocesar) — para el CTA de cupo (onStarted). */
  onRefetch?: () => void;
  cupo?: CupoInfo;
  generating?: boolean;
}) {
  const rank = TIER_RANK[currentTier as ReportTier] ?? 1;
  const unlockedPro = rank >= TIER_RANK[ReportTier.PRO];
  const unlockedUltra = rank >= TIER_RANK[ReportTier.ULTRA];
  const proEntries = SECTION_CATALOG.filter((e) => e.tier === ReportTier.PRO);
  const ultraEntries = SECTION_CATALOG.filter((e) => e.tier === ReportTier.ULTRA);
  const sectionByKind = (kind: string | null): SectionResult | undefined =>
    kind ? report.sections.find((s) => s.kind === kind) : undefined;
  const proReady = report.sections.some((s) => s.kind === 'CAPTURA' || s.kind === 'HISTORIAL' || s.kind === 'GRAVAMENES');

  // Usuario con CUPO: su nivel ya viene desbloqueado, pero si el reporte todavía NO tiene datos PRO y
  // nada se está generando, ofrecemos GENERAR con su cupo (en vez de mostrar secciones vacías). Así el
  // usuario con cupo nunca ve el paywall/Yape — que es justo lo reportado.
  // También si otra persona lo está generando: con `unlockedPro` en false aún no gastó su consulta aquí.
  if (cupo?.enabled && !proReady && (!generating || !unlockedPro)) {
    return (
      <section className="overflow-hidden rounded-2xl border border-border bg-surface shadow-sm">
        <div className="flex items-center gap-3 border-b border-border px-5 py-4">
          <div className="grid h-11 w-11 flex-none place-items-center rounded-xl bg-teal-50 text-teal-700">
            <Icon name="workspace_premium" className="text-[24px]" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="font-heading text-lg font-extrabold tracking-tight text-foreground">Reporte Completo con tu paquete</h2>
            <p className="mt-0.5 font-body text-[13px] leading-snug text-muted">
              Historial de dueños, papeletas, gravámenes, orden de captura y más, con tu plan activo.
            </p>
          </div>
          <Badge tone="info" size="sm" icon="workspace_premium">Paquete</Badge>
        </div>
        <div className="p-5">
          <div className="rounded-xl border border-dashed border-border bg-background px-4 py-6">
            <CupoConsultCTA placa={report.placa} tier={cupo.tier} onStarted={onRefetch ?? onRetry} onBuy={() => onActivate('ULTRA')} previa={cupo.previa} />
          </div>
        </div>
      </section>
    );
  }

  // Aún no desbloqueado (BASIC): un solo panel oculto con dos pasos (Desbloquear → elegir nivel).
  if (!unlockedPro) {
    return <LockedPaidPanel placa={report.placa} proEntries={proEntries} ultraEntries={ultraEntries} onActivate={onActivate} buying={buying} onTrialStarted={onRefetch ?? onRetry} />;
  }

  // Desbloqueado (Pro o Ultra): muestra las secciones Pro; ULTRA muestra además IA, o upsell si es Pro.
  return (
    <section className="overflow-hidden rounded-2xl border border-border bg-surface shadow-sm">
      <div className="flex items-center gap-3 border-b border-border px-5 py-4">
        <div className="grid h-11 w-11 flex-none place-items-center rounded-xl bg-teal-50 text-teal-700">
          <Icon name={unlockedUltra ? 'auto_awesome' : 'workspace_premium'} className="text-[24px]" />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="font-heading text-lg font-extrabold tracking-tight text-foreground">
            Reporte Completo
          </h2>
          <p className="mt-0.5 font-body text-[13px] leading-snug text-muted">
            {unlockedUltra
              ? 'Todo el detalle registral + análisis con IA.'
              : 'Historial de dueños, papeletas, gravámenes, orden de captura y siniestralidad.'}
          </p>
        </div>
        <Badge tone="success" size="sm" icon="lock_open">Activo</Badge>
      </div>
      <div className="flex flex-col gap-3 p-5">
        {proEntries.map((entry) => (
          <SectionBlock key={entry.key} entry={entry} section={sectionByKind(entry.dataKind)} vehicle={vehicle} onRetry={onRetry} />
        ))}
        {unlockedUltra
          ? ultraEntries.map((entry) => (
              <SectionBlock key={entry.key} entry={entry} section={sectionByKind(entry.dataKind)} vehicle={vehicle} onRetry={onRetry} />
            ))
          : <UltraUpsell busy={buying === 'ULTRA'} onActivate={() => onActivate('ULTRA')} />}
      </div>
    </section>
  );
}

/** Panel bloqueado (usuario BASIC): qué trae el Completo + prueba gratis (si aplica) + compra S/ 9.90. */
function LockedPaidPanel({
  placa, proEntries, ultraEntries, onActivate, buying, onTrialStarted,
}: {
  placa: string;
  proEntries: readonly SectionCatalogEntry[];
  ultraEntries: readonly SectionCatalogEntry[];
  onActivate: (tier: 'PRO' | 'ULTRA') => void;
  buying: 'PRO' | 'ULTRA' | null;
  onTrialStarted: () => void;
}) {
  const all = [...proEntries, ...ultraEntries];
  return (
    <section className="overflow-hidden rounded-2xl border border-border bg-surface shadow-sm">
      <div className="flex items-center gap-3 border-b border-border px-5 py-4">
        <div className="grid h-11 w-11 flex-none place-items-center rounded-xl bg-teal-50 text-teal-700">
          <Icon name="workspace_premium" className="text-[24px]" />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="font-heading text-lg font-extrabold tracking-tight text-foreground">Reporte Completo</h2>
          <p className="mt-0.5 font-body text-[13px] leading-snug text-muted">
            Historial de dueños y precios, papeletas, gravámenes, orden de captura, siniestralidad y análisis con IA.
          </p>
        </div>
        <Badge tone="neutral" size="sm" icon="lock">Bloqueado</Badge>
      </div>
      <div className="p-5">
        <div className="grid gap-2.5 sm:grid-cols-2">
          {all.map((e) => (
            <div key={e.key} className="flex items-start gap-2.5 rounded-xl border border-border bg-background p-3">
              <Icon name={e.icon} className="mt-0.5 text-[20px] text-slate-400" />
              <div className="min-w-0">
                <p className="flex items-center gap-1.5 font-body text-[14px] font-semibold text-foreground">
                  {e.label}
                  {e.tier === ReportTier.ULTRA && <Badge tone="info" size="sm" icon={null}>Con IA</Badge>}
                </p>
                <p className="font-body text-[12.5px] leading-snug text-muted">{e.blurb}</p>
              </div>
            </div>
          ))}
        </div>

        <TrialCTA placa={placa} onStarted={onTrialStarted} />

        <div className="mt-4 rounded-xl border border-dashed border-border bg-background px-4 py-5">
          <div className="flex flex-col items-center gap-2.5 text-center">
            <Button variant="accent" size="lg" icon="lock_open" onClick={() => onActivate('ULTRA')} disabled={!!buying}>
              {buying ? 'Procesando…' : `Activar reporte Completo · ${soles(PRECIO_INDIVIDUAL)}`}
            </Button>
            <p className="max-w-md font-body text-[12.5px] leading-snug text-muted">
              Incluye todas las fuentes, la recomendación de compra con IA y la valorización de mercado. Estará listo en 3 a 10 minutos.
            </p>
            <a href="/planes" className="font-body text-[13px] font-semibold text-primary hover:underline">
              ¿Consultas seguido? Paquetes de {PAQUETES.map((p) => p.consultas).join(' y ')} consultas al mes desde {soles(PAQUETES[0]!.precio)}
            </a>
          </div>
        </div>
      </div>
    </section>
  );
}

/** Compras Pro ANTIGUAS (antes de unir Pro+Ultra): ofrece completar con IA y valorización. */
function UltraUpsell({ busy, onActivate }: { busy: boolean; onActivate: () => void }) {
  return (
    <div className="rounded-xl border border-dashed border-teal-300 bg-teal-50/60 p-4">
      <div className="mb-2 flex items-center gap-2">
        <Icon name="auto_awesome" className="text-[20px] text-teal-700" />
        <h4 className="font-heading text-[15px] font-bold text-foreground">Agrega el análisis con IA</h4>
        <Badge tone="info" size="sm" icon={null}>Con IA</Badge>
      </div>
      <p className="mb-3 font-body text-[13px] leading-snug text-muted">
        Recomendación de compra con IA a partir de todo el reporte y valorización de mercado.
      </p>
      <Button variant="accent" size="md" icon="auto_awesome" onClick={onActivate} disabled={busy}>
        {busy ? 'Procesando…' : `Activar reporte Completo · ${soles(PRECIO_INDIVIDUAL)}`}
      </Button>
    </div>
  );
}

/** Prueba gratis del reporte Completo (1 por cuenta y por dispositivo; ver /api/prueba-completa). */
function TrialCTA({ placa, onStarted }: { placa: string; onStarted: () => void }) {
  const [eligible, setEligible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const signals = useRef<{ localId: string; fp: string } | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const s = await deviceSignals();
        signals.current = s;
        const r = await fetch(`/api/prueba-completa?l=${encodeURIComponent(s.localId)}&f=${encodeURIComponent(s.fp)}`, { cache: 'no-store' });
        const d = (await r.json().catch(() => ({}))) as { eligible?: boolean };
        if (alive) setEligible(Boolean(d.eligible));
      } catch { /* sin prueba visible */ }
    })();
    return () => { alive = false; };
  }, []);

  if (!eligible) return null;
  const usar = async () => {
    setBusy(true);
    setErr(null);
    try {
      const s = signals.current ?? (await deviceSignals());
      const r = await fetch('/api/prueba-completa', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ placa, localId: s.localId, fp: s.fp }),
      });
      const d = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (r.ok && d.ok) { setEligible(false); onStarted(); return; }
      if (d.error === 'prueba_usada') { setEligible(false); return; }
      setErr(d.error === 'placa_no_registrada' ? 'Esta placa no está registrada en SUNARP.' : 'No pudimos activar tu prueba. Inténtalo de nuevo.');
    } catch {
      setErr('Sin conexión. Inténtalo de nuevo.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-5 flex flex-col items-center gap-2 rounded-xl border border-teal-300 bg-teal-50/70 px-4 py-5 text-center">
      <p className="flex items-center gap-1.5 font-heading text-[16px] font-bold text-foreground">
        <Icon name="redeem" className="text-[20px] text-teal-700" /> Tu primer reporte Completo es gratis
      </p>
      <p className="max-w-md font-body text-[12.5px] leading-snug text-muted">
        Una prueba por cuenta y por dispositivo. Úsala en esta placa: tendrás todas las fuentes, el análisis con IA y la valorización.
      </p>
      <Button variant="accent" size="lg" icon="redeem" onClick={usar} disabled={busy}>
        {busy ? 'Activando…' : 'Usar mi prueba gratis en esta placa'}
      </Button>
      {err && <p className="font-body text-[12.5px] text-danger-fg" role="alert">{err}</p>}
    </div>
  );
}

/* ── Modal de pago con Yape personal (manual) ─────────────────────── */
function YapeModal({
  plate,
  tier,
  orderId,
  onVerify,
  onClose,
}: {
  plate: string;
  tier: 'PRO' | 'ULTRA';
  orderId?: string;
  onVerify: () => Promise<Tier>;
  onClose: () => void;
}) {
  const number = process.env.NEXT_PUBLIC_YAPE_NUMBER ?? '';
  const name = process.env.NEXT_PUBLIC_YAPE_NAME ?? 'PlacaPe';
  const price = PRECIO_INDIVIDUAL.toFixed(2);
  void tier;
  const ref = (orderId ?? '').slice(0, 8).toUpperCase();
  const [checking, setChecking] = useState(false);
  const [notYet, setNotYet] = useState(false);

  const check = async () => {
    setChecking(true);
    setNotYet(false);
    const t = await onVerify();
    setChecking(false);
    if (t === 'BASIC') setNotYet(true);
  };

  // Entra y sale por el MISMO camino (regla de Apple): en el celular es una hoja que sube desde abajo
  // (donde está el pulgar); en PC aparece centrada con fundido + escala. El velo oscurece para enfocar.
  const [shown, setShown] = useState(false);
  const dismiss = () => { setShown(false); setTimeout(onClose, 320); };
  useEffect(() => {
    const raf = requestAnimationFrame(() => setShown(true));
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') dismiss(); };
    window.addEventListener('keydown', onKey);
    return () => { cancelAnimationFrame(raf); document.body.style.overflow = prev; window.removeEventListener('keydown', onKey); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="fixed inset-0 z-50 grid items-end sm:place-items-center sm:p-4" role="dialog" aria-modal="true" aria-label="Pagar con Yape">
      <div
        onClick={dismiss}
        className={`absolute inset-0 bg-azul-950/50 transition-opacity duration-300 ${shown ? 'opacity-100' : 'opacity-0'}`}
      />
      <div
        className={`relative w-full rounded-t-3xl bg-surface p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] shadow-xl transition-[transform,opacity] duration-[420ms] ease-[cubic-bezier(0.32,0.72,0,1)] sm:max-w-[420px] sm:rounded-2xl sm:pb-6 ${
          shown ? 'translate-y-0 opacity-100 sm:scale-100' : 'translate-y-full sm:translate-y-2 sm:scale-[0.96] sm:opacity-0'
        }`}
      >
        <div aria-hidden className="mx-auto -mt-2 mb-4 h-1.5 w-10 rounded-full bg-slate-200 sm:hidden" />
        <div className="mb-4 flex items-center justify-between">
          <h3 className="font-heading text-lg font-bold text-foreground">Paga con Yape</h3>
          <button onClick={dismiss} aria-label="Cerrar" className="text-muted transition-transform hover:text-foreground active:scale-90">
            <Icon name="close" className="text-[22px]" />
          </button>
        </div>
        <p className="mb-4 font-body text-sm text-muted">
          Desbloquea tu reporte <strong className="text-foreground">Completo</strong> de la placa{' '}
          <span className="font-mono font-bold text-foreground">{plate}</span>.
        </p>
        <div className="mb-4 rounded-xl border border-border bg-background p-4">
          <div className="flex items-baseline justify-between">
            <span className="font-body text-sm text-muted">Monto</span>
            <span className="font-heading text-2xl font-extrabold text-foreground">S/ {price}</span>
          </div>
          <div className="mt-3 flex items-center justify-between">
            <span className="font-body text-sm text-muted">Yapear a</span>
            <span className="font-mono text-base font-bold text-foreground">{number || '—'}</span>
          </div>
          <p className="mt-0.5 text-right font-body text-[13px] text-muted">{name}</p>
          {ref && (
            <div className="mt-3 rounded-lg bg-azul-50 px-3 py-2 text-center">
              <p className="font-body text-[12px] text-azul-700">En el mensaje del Yape escribe:</p>
              <p className="font-mono text-base font-bold tracking-wider text-primary">{ref}</p>
            </div>
          )}
        </div>
        <p className="mb-4 font-body text-[13px] leading-snug text-muted">
          Apenas confirmemos tu pago (unos minutos) tu reporte se desbloquea. Pulsa «Ya yapeé» para verificar.
        </p>
        {notYet && (
          <p className="mb-3 rounded-md border border-warning/40 bg-warning-bg px-3 py-2 font-body text-[13px] text-warning-fg">
            Aún no vemos tu pago. Si ya yapeaste, espera unos minutos y verifica de nuevo.
          </p>
        )}
        <div className="flex gap-2.5">
          <Button variant="accent" block size="md" icon="check" onClick={check} disabled={checking}>
            {checking ? 'Verificando…' : 'Ya yapeé'}
          </Button>
          <Button variant="secondary" size="md" onClick={dismiss}>
            Cerrar
          </Button>
        </div>
      </div>
    </div>
  );
}

function ComingSoon({ blurb }: { blurb: string }) {
  return (
    <div className="flex items-start gap-2.5">
      <Icon name="schedule" className="mt-0.5 text-[18px] text-slate-400" />
      <p className="font-body text-sm text-muted">
        {blurb} <span className="text-slate-400">(próximamente)</span>
      </p>
    </div>
  );
}

/** Cuerpo de cada sección desbloqueada: dato real o "próximamente". */
function SectionBody({
  entry,
  section,
  vehicle,
  onRetry,
}: {
  entry: SectionCatalogEntry;
  section?: SectionResult;
  vehicle: Report['vehicle'];
  onRetry: () => void;
}) {
  if (entry.key === 'identidad') {
    if (section?.status === SectionStatus.AVAILABLE && vehicle) {
      return (
        <DefGrid
          items={[
            ['Marca', vehicle.brand],
            ['Modelo', vehicle.model],
            ['Año', vehicle.year ? String(vehicle.year) : null],
            ['Color', vehicle.color],
            ['Serie', vehicle.serie],
            ['VIN', vehicle.vin],
            ['Motor', vehicle.engineNumber],
            ['Placa anterior', vehicle.platePrevious],
            ['Estado', vehicle.registralStatus],
            ['Anotaciones', vehicle.annotations],
            ['Sede', vehicle.sede],
          ]}
        />
      );
    }
    return section ? <Unavailable status={section.status} onRetry={onRetry} /> : <ComingSoon blurb={entry.blurb} />;
  }

  if (entry.key === 'propietarios') {
    return vehicle?.owner ? <PropietariosBody owner={vehicle.owner} /> : <ComingSoon blurb={entry.blurb} />;
  }

  if (entry.key === 'identidad_especifica') {
    return section ? <IdentidadEspecificaBody section={section} brand={vehicle?.brand} model={vehicle?.model} onRetry={onRetry} /> : <ComingSoon blurb={entry.blurb} />;
  }

  if (entry.key === 'soat') {
    return section ? <SegurosBody section={section} onRetry={onRetry} /> : <ComingSoon blurb={entry.blurb} />;
  }

  if (entry.key === 'siniestralidad') {
    return section ? <SiniestroBody section={section} onRetry={onRetry} /> : <ComingSoon blurb={entry.blurb} />;
  }

  if (entry.key === 'papeletas') {
    return section ? <PapeletasBody section={section} onRetry={onRetry} /> : <ComingSoon blurb={entry.blurb} />;
  }

  if (entry.key === 'captura') {
    return section ? <CapturaBody section={section} onRetry={onRetry} /> : <ComingSoon blurb={entry.blurb} />;
  }

  if (entry.key === 'impuesto_vehicular') {
    return section ? <ImpuestoVehicularBody section={section} onRetry={onRetry} /> : <ComingSoon blurb={entry.blurb} />;
  }

  if (entry.key === 'revision_tecnica') {
    return section ? <RevisionBody section={section} vehicle={vehicle} onRetry={onRetry} /> : <ComingSoon blurb={entry.blurb} />;
  }

  if (entry.key === 'gravamenes') {
    return section ? <GravamenesBody section={section} onRetry={onRetry} /> : <ComingSoon blurb={entry.blurb} />;
  }

  if (entry.key === 'historial') {
    return section ? <HistorialBody section={section} onRetry={onRetry} /> : <ComingSoon blurb={entry.blurb} />;
  }

  if (entry.key === 'transporte') {
    return section ? <TransporteBody section={section} onRetry={onRetry} /> : <ComingSoon blurb={entry.blurb} />;
  }

  if (entry.key === 'gnv') {
    // Reportes viejos traen GNV como COMING_SOON (buildReport la agregaba de fábrica) → "próximamente",
    // no "reintentar": la fuente no corrió en esa generación.
    return section && section.status !== SectionStatus.COMING_SOON
      ? <GnvBody section={section} onRetry={onRetry} />
      : <ComingSoon blurb={entry.blurb} />;
  }

  if (entry.key === 'valorizacion') {
    return section ? <ValorizacionBody section={section} onRetry={onRetry} /> : <ComingSoon blurb={entry.blurb} />;
  }

  if (entry.key === 'ia') {
    return section ? <IaBody section={section} onRetry={onRetry} /> : <ComingSoon blurb={entry.blurb} />;
  }

  return <ComingSoon blurb={entry.blurb} />;
}

/* ── Análisis con IA (ULTRA) ──────────────────────────────────────── */
function ValorizacionBody({ section, onRetry }: { section: SectionResult; onRetry: () => void }) {
  if (section.status !== SectionStatus.AVAILABLE) return <Unavailable status={section.status} onRetry={onRetry} />;
  const v = section.payload as Valuation | undefined;
  if (!v) return <Unavailable status={SectionStatus.UNAVAILABLE} onRetry={onRetry} />;
  const soles = (n: number) => `S/ ${Math.round(n).toLocaleString('es-PE')}`;
  const confTone: Record<string, Tone> = { alta: 'success', media: 'warning', baja: 'neutral' };

  if (!v.available) {
    return (
      <div className="flex flex-col gap-3">
        <StatusLine tone="neutral" icon="info">No se pudo estimar el precio base (modelo poco común o importado).{v.basis ? ` ${v.basis}` : ''}</StatusLine>
        <p className="font-body text-[11px] leading-snug text-slate-400">{v.disclaimer}</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {/* Rango estimado (banda de uso promedio, con ajustes aplicados) */}
      <div className="rounded-xl border border-border bg-background p-4">
        <div className="flex items-center justify-between gap-2">
          <span className="font-body text-xs font-bold uppercase tracking-wide text-muted">Precio estimado (uso promedio)</span>
          <Badge tone={confTone[v.confidence] ?? 'neutral'} size="sm" icon={null}>confianza {v.confidence}</Badge>
        </div>
        <p className="mt-1 font-heading text-[26px] font-bold text-foreground">{soles(v.netMin)} – {soles(v.netMax)}</p>
        {v.basis && <p className="mt-0.5 font-body text-[12px] text-muted">{v.basis}</p>}
      </div>

      {v.blocked && <StatusLine tone="danger" icon="gpp_bad">Anotación de robo vigente — no proceder con la compra.</StatusLine>}

      {/* Precio por rango de kilometraje */}
      <div>
        <p className="mb-1.5 font-body text-xs font-bold uppercase tracking-wide text-muted">Precio por rango de kilometraje</p>
        <div className="flex flex-col gap-1.5">
          {v.bands.map((b, i) => (
            <div key={i} className={`flex items-center justify-between gap-2 rounded-lg border p-2.5 ${b.isExpected ? 'border-border bg-background' : 'border-border bg-surface'}`}>
              <div className="flex flex-col">
                <span className="font-body text-[13px] font-semibold text-foreground">
                  {b.label}
                  {b.isExpected && <Badge tone="info" size="sm" icon={null}>referencia</Badge>}
                </span>
                <span className="font-body text-[11.5px] text-muted">{b.kmRange}</span>
              </div>
              <span className="font-mono text-[13px] text-foreground">{soles(b.priceMin)} – {soles(b.priceMax)}</span>
            </div>
          ))}
        </div>
        {v.expectedKm != null && (
          <p className="mt-1 font-body text-[11px] text-slate-400">
            Km esperado por antigüedad ≈ {v.expectedKm.toLocaleString('es-PE')} km (≈15 000/año). El kilometraje real no es público en Perú.
          </p>
        )}
      </div>

      {/* Ajustes por condición (ya reflejados en los precios) */}
      {v.adjustments.length > 0 && (
        <div>
          <p className="mb-1.5 font-body text-xs font-bold uppercase tracking-wide text-muted">Ajustes por condición del vehículo</p>
          <div className="flex flex-col gap-1.5">
            {v.adjustments.map((a, i) => (
              <div key={i} className="rounded-lg border border-border bg-surface p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-body text-[13px] font-semibold text-foreground">{a.factor}</span>
                  <span className="font-mono text-[12px] text-danger">{a.impact}</span>
                </div>
                <p className="mt-0.5 font-body text-[12px] text-muted">{a.detail}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      <p className="font-body text-[11px] leading-snug text-slate-400">{v.disclaimer}</p>
    </div>
  );
}

function IaBody({ section, onRetry }: { section: SectionResult; onRetry: () => void }) {
  if (section.status !== SectionStatus.AVAILABLE) return <Unavailable status={section.status} onRetry={onRetry} />;
  const a = section.payload as IaAnalysis | undefined;
  if (!a) return <Unavailable status={SectionStatus.UNAVAILABLE} onRetry={onRetry} />;
  const V: Record<string, { tone: Tone; icon: string; label: string }> = {
    comprar: { tone: 'success', icon: 'thumb_up', label: 'Comprar' },
    precaucion: { tone: 'warning', icon: 'warning', label: 'Con precaución' },
    evitar: { tone: 'danger', icon: 'gpp_bad', label: 'Evitar' },
  };
  const verdict = V[a.verdict] ?? V.precaucion!;
  const sevTone: Record<string, Tone> = { alta: 'danger', media: 'warning', baja: 'neutral' };
  return (
    <div className="flex flex-col gap-3">
      <StatusLine tone={verdict.tone} icon={verdict.icon}>Veredicto de la IA: {verdict.label}</StatusLine>
      {a.summary && <p className="font-body text-[15px] leading-relaxed text-foreground">{a.summary}</p>}

      {a.redFlags.length > 0 && (
        <div className="flex flex-col gap-2">
          {a.redFlags.map((f, i) => (
            <div key={i} className="rounded-lg border border-border bg-surface p-3">
              <div className="flex items-center gap-2">
                <Badge tone={sevTone[f.severity] ?? 'neutral'} size="sm" icon={null}>{f.severity}</Badge>
                <span className="font-body text-[14px] font-semibold text-foreground">{f.title}</span>
              </div>
              <p className="mt-1 font-body text-[13px] text-muted">{f.detail}</p>
            </div>
          ))}
        </div>
      )}

      {a.positives.length > 0 && (
        <div className="rounded-lg border border-success/30 bg-success-bg p-3">
          <p className="mb-1 font-body text-xs font-bold uppercase tracking-wide text-success">Puntos a favor</p>
          <ul className="list-disc pl-5 font-body text-[13px] text-foreground">
            {a.positives.map((p, i) => <li key={i}>{p}</li>)}
          </ul>
        </div>
      )}

      <div className="rounded-lg border border-border bg-background p-3">
        <p className="font-body text-[13px] leading-relaxed text-foreground"><strong>Recomendación:</strong> {a.recommendation}</p>
        {a.priceComment && <p className="mt-1.5 font-body text-[12.5px] leading-snug text-muted"><strong>Precio:</strong> {a.priceComment}</p>}
      </div>

      <p className="font-body text-[11px] leading-snug text-slate-400">
        Análisis generado por IA a partir del reporte. Es referencial y no reemplaza una inspección mecánica ni asesoría legal.
      </p>
    </div>
  );
}

/** Resultado de CADA SAT consultada: qué se revisó, no solo lo que salió positivo. */
function PorSatTable({ rows }: { rows: PapeletasPorSat[] }) {
  const estado = (r: PapeletasPorSat): { txt: string; cls: string } =>
    r.status === 'CON_PAPELETAS' ? { txt: 'Con papeletas', cls: 'bg-warning-bg text-warning-fg' }
      : r.status === 'SIN_PAPELETAS' ? { txt: 'Sin papeletas', cls: 'bg-success-bg text-success' }
        : { txt: 'No disponible', cls: 'bg-muted/10 text-muted' };
  return (
    <div className="flex flex-col gap-1.5">
      <p className="font-body text-[12px] font-semibold uppercase tracking-wide text-muted">Resultado por SAT consultada</p>
      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="w-full border-collapse font-body text-[13px]">
          <thead>
            <tr className="bg-muted/5 text-left text-[11px] uppercase tracking-wide text-muted">
              <th className="px-3 py-2 font-semibold">SAT</th>
              <th className="px-3 py-2 font-semibold">Resultado</th>
              <th className="px-3 py-2 text-right font-semibold">Papeletas</th>
              <th className="px-3 py-2 text-right font-semibold">Monto</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const e = estado(r);
              return (
                <tr key={r.entity} className="border-t border-border align-top">
                  <td className="px-3 py-2 font-semibold text-foreground">
                    {r.entity}
                    {r.note && <div className="mt-0.5 text-[11px] font-normal leading-snug text-muted">{r.note}</div>}
                  </td>
                  <td className="px-3 py-2"><span className={`whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-semibold ${e.cls}`}>{e.txt}</span></td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums text-foreground">{r.status === 'ERROR' ? '—' : r.count ?? (r.status === 'CON_PAPELETAS' ? '?' : '0')}</td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums text-foreground whitespace-nowrap">
                    {r.status === 'ERROR' ? '—' : r.amount != null && r.amount > 0 ? `${r.estimado ? '~' : ''}S/ ${r.amount.toFixed(2)}` : r.status === 'CON_PAPELETAS' ? 'Ver portal' : 'S/ 0.00'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function PapeletasBody({ section, onRetry }: { section: SectionResult; onRetry: () => void }) {
  if (section.status !== SectionStatus.AVAILABLE) return <Unavailable status={section.status} onRetry={onRetry} />;
  const p = section.payload as PapeletasPayload | undefined;
  if (!p) return <Unavailable status={SectionStatus.UNAVAILABLE} onRetry={onRetry} />;
  const dondeTxt = p.checkedScopes && p.checkedScopes.length ? p.checkedScopes.join(' ni ') : 'las jurisdicciones consultadas';
  if (p.total === 0) {
    return (
      <div className="flex flex-col gap-3">
        <StatusLine tone="success" icon="verified">{`Sin papeletas pendientes en ${dondeTxt}`}</StatusLine>
        {p.porSat && p.porSat.length > 0 && <PorSatTable rows={p.porSat} />}
      </div>
    );
  }
  // `p.count` = nº REAL de papeletas (si el grid del SAT se pudo leer). Si quedó indefinido, hubo
  // resultado pero no se leyó el detalle: NO inventamos un conteo (antes caía a `p.total`, que es el
  // nº de jurisdicciones → mostraba "1 papeleta" engañoso).
  const knownCount = p.count;
  const amountTxt = p.pendingAmount > 0 ? ` · S/ ${p.pendingAmount.toFixed(2)} pendiente` : '';
  const headline = knownCount != null
    ? `${knownCount} papeleta${knownCount === 1 ? '' : 's'}${amountTxt}`
    : `Papeletas pendientes${amountTxt || ' · importe no disponible (revísalo en el portal)'}`;
  return (
    <div className="flex flex-col gap-3">
      <StatusLine tone="warning" icon="receipt_long">{headline}</StatusLine>
      {p.benefitAmount && p.benefitAmount > 0 ? (
        <StatusLine tone="success" icon="savings">
          {`Beneficio de pronto pago: S/ ${p.benefitAmount.toFixed(2)}${p.benefitUntil ? ` si cancelas antes del ${p.benefitUntil}` : ''}`}
        </StatusLine>
      ) : null}
      {p.porSat && p.porSat.length > 0
        ? <PorSatTable rows={p.porSat} />
        : <DefGrid items={p.items.map((it) => [it.entity, it.amount > 0 ? `S/ ${it.amount.toFixed(2)}` : 'Pendiente (revisar en el portal)'] as [string, string])} />}
      {p.detalle && p.detalle.length > 0 && (
        <div className="flex flex-col gap-2">
          <p className="font-body text-[12px] font-semibold uppercase tracking-wide text-muted">Detalle de papeletas</p>
          <ol className="flex flex-col gap-2">
            {p.detalle.map((d, i) => (
              <li key={i} className="rounded-lg border border-border bg-surface p-2.5">
                <div className="flex items-start justify-between gap-2">
                  <span className="font-body text-[13px] font-semibold leading-snug text-foreground">
                    {d.descripcion || (d.infraccion ? `Falta ${d.infraccion}` : 'Papeleta')}
                  </span>
                  {d.monto != null && d.monto > 0 && (
                    <span className="whitespace-nowrap font-mono text-[13px] text-foreground">{d.estimado ? '~' : ''}S/ {d.monto.toFixed(2)}</span>
                  )}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 font-body text-[12px] text-muted">
                  {d.entity && <span className="rounded bg-azul-50 px-1.5 py-0.5 text-[11px] font-semibold text-azul-700">{d.entity}</span>}
                  {d.infraccion && <span className="font-mono">{d.infraccion}</span>}
                  {d.numero && <span>N° {d.numero}</span>}
                  {d.fecha && <span>{d.fecha}</span>}
                  {d.estado && <span className="capitalize">{d.estado}</span>}
                  {d.estimado && <span className="text-slate-400">monto estimado (tabla RNTV)</span>}
                </div>
              </li>
            ))}
          </ol>
          {p.detalle.some((d) => d.estimado) && (
            <p className="font-body text-[11px] leading-snug text-slate-400">
              Los montos marcados «~» son estimados según la tabla nacional de infracciones (RNTV) porque el portal no publica el importe; el valor real puede variar por rebajas de pronto pago.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function CapturaBody({ section, onRetry }: { section: SectionResult; onRetry: () => void }) {
  if (section.status !== SectionStatus.AVAILABLE) return <Unavailable status={section.status} onRetry={onRetry} />;
  const c = section.payload as CapturaIndicator | undefined;
  if (!c) return <Unavailable status={SectionStatus.UNAVAILABLE} onRetry={onRetry} />;
  return c.hasCapture ? (
    <StatusLine tone="danger" icon="gavel">Registra orden de captura en Lima (SAT) — verifica con la autoridad</StatusLine>
  ) : (
    <StatusLine tone="success" icon="verified">Sin orden de captura registrada en Lima (SAT)</StatusLine>
  );
}

/** GNV (solo vehículos a gas): deuda del crédito de conversión (FISE) + estado de carga (Infogas). */
function GnvBody({ section, onRetry }: { section: SectionResult; onRetry: () => void }) {
  if (section.status !== SectionStatus.AVAILABLE) return <Unavailable status={section.status} onRetry={onRetry} />;
  const g = section.payload as GnvPayload | undefined;
  if (!g) return <Unavailable status={SectionStatus.UNAVAILABLE} onRetry={onRetry} />;
  if (!g.applies) {
    return (
      <StatusLine tone="neutral" icon="info">
        No aplica: el vehículo no registra conversión a gas (GNV/GLP)
      </StatusLine>
    );
  }
  const soles = (n: number) => `S/ ${n.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const hadCredit = g.financed != null && g.financed > 0; // FISE respondió CON crédito de conversión
  return (
    <div className="flex flex-col gap-3">
      {g.hasDebt === true ? (
        <StatusLine tone="warning" icon="local_gas_station">
          Arrastra deuda del crédito de conversión GNV
          {g.debtPending != null && g.debtPending > 0 ? ` — ${soles(g.debtPending)} pendiente` : ''}
          {g.debtOverdue != null && g.debtOverdue > 0 ? ` (${soles(g.debtOverdue)} vencido)` : ''}
        </StatusLine>
      ) : g.hasDebt === false ? (
        <StatusLine tone="success" icon="verified">
          {hadCredit
            ? 'Crédito de conversión GNV totalmente pagado — sin deuda pendiente'
            : 'Sin crédito de conversión GNV (no registra financiamiento FISE)'}
        </StatusLine>
      ) : (
        <StatusLine tone="neutral" icon="help">
          No se pudo confirmar la deuda del crédito de conversión (FISE no respondió)
        </StatusLine>
      )}
      {/* Infogas: estado en el sistema de carga (etiquetas = las del portal). */}
      <DefGrid
        items={[
          ['Tipo de combustible', g.fuel],
          ['¿Tiene crédito? (Infogas)', g.hasCredit == null ? null : g.hasCredit ? 'Sí' : 'No'],
          ['Habilitado para consumir', g.enabled],
          ['Vencimiento de cilindro', g.cylinderExpiry],
          ['Vencimiento de revisión anual', g.annualReviewExpiry],
          // FISE: los 3 montos del crédito SIEMPRE que hubo crédito (S/ 0.00 pendiente = pagado).
          ['Monto financiado (FISE)', hadCredit ? soles(g.financed!) : null],
          ['Monto pagado', hadCredit && g.paid != null ? soles(g.paid) : null],
          ['Monto pendiente de pago', hadCredit && g.debtPending != null ? soles(g.debtPending) : null],
        ]}
      />
    </div>
  );
}

/* ── Impuesto vehicular (afectación — regla de 3 años, derivada de la 1ª inscripción) ── */
function ImpuestoVehicularBody({ section, onRetry }: { section: SectionResult; onRetry: () => void }) {
  if (section.status !== SectionStatus.AVAILABLE) return <Unavailable status={section.status} onRetry={onRetry} />;
  const p = section.payload as ImpuestoVehicularPayload | undefined;
  if (!p) return <Unavailable status={SectionStatus.UNAVAILABLE} onRetry={onRetry} />;

  const office = p.registralOffice ?? '';
  const isLima = /lima/i.test(office);
  const money = (n: number) => `S/ ${n.toLocaleString('es-PE', { minimumFractionDigits: 2 })}`;
  const pendientes = p.sat?.cuotas.filter((c) => c.estado === 'pendiente') ?? [];
  const pagadas = p.sat?.cuotas.filter((c) => c.estado === 'pagado') ?? [];

  // Capa B: validación REAL en el SAT de Lima (pago confirmado, por placa). Manda sobre el estimado de Capa A.
  // Tres estados: (1) deuda pendiente real, (2) SIN deuda pendiente PERO faltan ejercicios devengados que el
  // SAT no registra (hueco: baja/robo/pérdida total u omiso → "sin deuda" ≠ "pagado"), (3) al día limpio.
  const satGap = p.sat?.unemittedYears ?? [];
  const satHasGap = (p.sat?.pendingTotal ?? 0) <= 0 && satGap.length > 0;
  const satFound = p.sat && p.sat.found ? (
    <div className="rounded-xl border border-border bg-background p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="font-body text-xs font-bold uppercase tracking-wide text-muted">Validado en SAT de Lima (pago real)</span>
        <Badge tone={p.sat.pendingTotal > 0 ? 'danger' : satHasGap ? 'warning' : 'success'} size="sm" icon={null}>
          {p.sat.pendingTotal > 0 ? `${money(p.sat.pendingTotal)} pendiente` : satHasGap ? `sin cuotas ${satGap.join(', ')}` : 'al día'}
        </Badge>
      </div>
      {p.sat.pendingTotal > 0 ? (
        <StatusLine tone="danger" icon="error">
          Deuda REAL confirmada en el SAT: {money(p.sat.pendingTotal)} en {p.sat.pendingCount} cuota(s) — años {p.sat.pendingYears.join(', ')}. Es obligación PERSONAL de quien era propietario al 1 de enero de esos años (no del comprador): el impuesto vehicular no se transfiere con el vehículo. Aun así, exige que el vendedor la cancele antes de la transferencia — sin constancia de no adeudo no se formaliza, y una cobranza coactiva podría trabar un embargo sobre la partida.
        </StatusLine>
      ) : satHasGap ? (
        <>
          <StatusLine tone="warning" icon="help">
            El SAT no registra cuotas de {satGap.join(', ')} aunque esos ejercicios ya estaban afectos y vencidos. «Sin deuda pendiente» NO prueba que se pagaron — hay que confirmar cuál de estos dos escenarios aplica:
          </StatusLine>
          <div className="rounded-lg border border-border bg-surface p-3 text-[13px] leading-snug text-foreground">
            <p className="mb-2">
              <strong className="text-success">Descargo por robo / pérdida total (lo más probable en este caso):</strong> el dueño o la aseguradora presentó al SAT la declaración jurada de robo —con la denuncia policial y la anotación del robo en la partida SUNARP— y el vehículo salió del padrón desde el año siguiente. Es correcto: esos ejercicios ya no se emiten, no hay deuda que pagar.
            </p>
            <p>
              <strong className="text-danger">Omiso (nunca se declaró):</strong> el vehículo no llegó a registrarse en el SAT. La deuda existe aunque no figure, y la notaría trabará la transferencia hasta que el propietario regularice (años atrasados + multa).
            </p>
          </div>
          <StatusLine tone="neutral" icon="info">
            Para distinguirlos y protegerte: (1) pide al SAT de Lima la <strong>constancia de no adeudo por placa</strong> (acredita la placa sin deuda al momento de emisión); (2) verifica en SUNARP la anotación de robo y su <strong>cancelación por recupero</strong>; (3) el impuesto lo debe el propietario al 1 de enero de cada año —no eres contribuyente de años anteriores a tu compra—, así que conserva el acta de adjudicación como descargo si el SAT intentara cobrártelos al reinscribir.{p.lastAffectedYear ? ` Además, este vehículo queda inafecto desde ${p.lastAffectedYear + 1} (cumplidos los 3 años del impuesto).` : ''}
          </StatusLine>
        </>
      ) : (
        <StatusLine tone="success" icon="verified">Impuesto vehicular al día en el SAT de Lima — sin deuda pendiente.</StatusLine>
      )}
      {pendientes.length > 0 && (
        <div className="mt-2">
          <p className="mb-1 font-body text-[11px] font-bold uppercase tracking-wide text-muted">Cuotas pendientes</p>
          <div className="flex flex-col gap-1">
            {pendientes.map((c, i) => (
              <div key={i} className="flex items-center justify-between gap-2 font-mono text-[12px]">
                <span className="text-foreground">{c.year} · cuota {c.cuota}{c.vencimiento ? ` · vence ${c.vencimiento}` : ''}</span>
                <span className="text-danger">{money(c.amount)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
      {pagadas.length > 0 && (
        <div className="mt-2">
          <div className="flex items-center justify-between gap-2">
            <p className="font-body text-[11px] font-bold uppercase tracking-wide text-muted">Ya pagado al SAT</p>
            {p.sat.paidTotal > 0 && <span className="font-mono text-[12px] font-semibold text-success">{money(p.sat.paidTotal)} · {p.sat.paidCount} cuota(s)</span>}
          </div>
          <div className="mt-1 flex flex-col gap-1">
            {pagadas.map((c, i) => (
              <div key={i} className="flex items-center justify-between gap-2 font-mono text-[12px]">
                <span className="text-muted">{c.year} · cuota {c.cuota}{c.vencimiento ? ` · vence ${c.vencimiento}` : ''}</span>
                <span className="text-success">{money(c.amount)} ✓</span>
              </div>
            ))}
          </div>
        </div>
      )}
      {(p.sat.multaPaidTotal > 0 || p.sat.multaPendingTotal > 0) && (
        <StatusLine tone={p.sat.multaPendingTotal > 0 ? 'warning' : 'neutral'} icon="gavel">
          {p.sat.multaPendingTotal > 0
            ? `Multa por declaración extemporánea (omiso) PENDIENTE: ${money(p.sat.multaPendingTotal)}. El SAT la cobra por no declarar el vehículo a tiempo — súmala a lo que hay que regularizar.`
            : `El SAT registra una multa por declaración extemporánea (omiso) ya pagada: ${money(p.sat.multaPaidTotal)}. Indica que el vehículo se declaró tarde, pero ya quedó regularizada.`}
        </StatusLine>
      )}
    </div>
  ) : null;

  // Sin validación automática: fuera de Lima pedimos las constancias al propietario; en Lima sin registro,
  // nota neutral (puede tributar en otra jurisdicción o ya estar inafecto).
  const jurisNote = !satFound ? (
    office && !isLima ? (
      <StatusLine tone="neutral" icon="info">
        La validación automática del pago solo cubre Lima (SAT de Lima). La jurisdicción probable es {office}: solicita al propietario las constancias de pago (o de no adeudo) del impuesto vehicular emitidas por el SAT o la municipalidad provincial de {office}.
      </StatusLine>
    ) : p.sat && !p.sat.found ? (
      <StatusLine tone="neutral" icon="info">SAT de Lima: sin registro de impuesto vehicular para esta placa (puede tributar en otra jurisdicción o ya estar inafecto).</StatusLine>
    ) : null
  ) : null;

  const satBlock = satFound ?? jurisNote;

  if (p.registrationYear == null) {
    return satBlock
      ? <div className="flex flex-col gap-3">{satBlock}</div>
      : (
        <StatusLine tone="neutral" icon="help">
          No pudimos determinar el año de la primera inscripción para calcular la afectación al impuesto vehicular.
        </StatusLine>
      );
  }

  const est = p.estimatedAnnual != null
    ? `${p.estimatedCurrency === 'USD' ? 'US$ ' : p.estimatedCurrency === 'PEN' ? 'S/ ' : ''}${p.estimatedAnnual.toLocaleString('es-PE')} /año (aprox.)`
    : null;
  // La sede es la OFICINA REGISTRAL SUNARP del vehículo (dónde está inscrito), que usamos como
  // aproximación: el impuesto lo administra el SAT/municipalidad del DOMICILIO FISCAL del dueño, que
  // suele coincidir con la zona de inscripción pero no lo verificamos. Por eso "probable" + la nota de abajo.
  const jurisdiction = p.registralOffice
    ? `${p.registralOffice}${/lima/i.test(p.registralOffice) ? ' → SAT de Lima' : ''} (oficina registral SUNARP)`
    : null;

  return (
    <div className="flex flex-col gap-3">
      {p.afecto ? (
        <>
          <StatusLine tone="warning" icon="request_quote">
            Afecto al Impuesto al Patrimonio Vehicular hasta {p.lastAffectedYear} — ejercicios {p.affectedYears.join(', ')}
          </StatusLine>
          <StatusLine tone="neutral" icon="info">
            Verifica que estas cuotas estén canceladas antes de comprar. El impuesto es obligación PERSONAL del propietario al 1 de enero de cada año —no se transfiere al comprador como una carga del vehículo—, pero la notaría exige la constancia de no adeudo para inscribir la transferencia: si el vendedor las dejó impagas (o nunca declaró el vehículo y quedó «omiso»), la transferencia se traba hasta que él regularice (años atrasados + multa).
          </StatusLine>
        </>
      ) : (
        <>
          <StatusLine tone="success" icon="verified">
            Inafecto desde {(p.lastAffectedYear ?? p.registrationYear) + 1}: ya cumplió los 3 años del impuesto (1ª inscripción {p.registrationYear})
          </StatusLine>
          <StatusLine tone="neutral" icon="info">
            Solo conviene revisar que no arrastre deudas antiguas impagas de los ejercicios {p.affectedYears.join(', ')}.
          </StatusLine>
        </>
      )}
      <DefGrid
        items={[
          ['Año de 1ª inscripción (SUNARP)', String(p.registrationYear)],
          ['Ejercicios afectos', p.affectedYears.length ? p.affectedYears.join(', ') : null],
          ['Cuotas ya devengadas', p.afecto && p.dueYears.length ? p.dueYears.join(', ') : null],
          ['Cuota anual estimada', est],
          ['Valor declarado (1ª inscripción)', p.declaredValue],
          ['Jurisdicción probable', jurisdiction],
        ]}
      />
      {p.breakdown.length > 0 && (
        <div>
          <p className="mb-1.5 font-body text-xs font-bold uppercase tracking-wide text-muted">Obligación por ejercicio (quién debía cada año)</p>
          <div className="flex flex-col gap-1.5">
            {p.breakdown.map((b) => (
              <div key={b.year} className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface p-2.5">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-[13px] font-semibold text-foreground">{b.year}</span>
                  <Badge tone={b.obligado === 'titular' ? 'warning' : 'neutral'} size="sm" icon={null}>
                    {b.obligado === 'titular' ? 'Titular actual (el vendedor)' : b.obligado === 'anterior' ? 'Dueño anterior' : 'Sin determinar'}
                  </Badge>
                </div>
                {b.estimated != null && (
                  <span className="font-mono text-[12px] text-muted">≈ {p.estimatedCurrency === 'USD' ? 'US$ ' : p.estimatedCurrency === 'PEN' ? 'S/ ' : ''}{b.estimated.toLocaleString('es-PE')}</span>
                )}
              </div>
            ))}
          </div>
          {p.currentOwnerSince && (
            <p className="mt-1 font-body text-[11px] text-slate-400">
              El titular actual adquirió el vehículo el {p.currentOwnerSince} (acto notarial). Esa fecha decide quién era contribuyente cada año (el dueño al 1 de enero) — no la de inscripción en SUNARP. El impuesto vehicular es una obligación PERSONAL de ese propietario: no se transfiere al comprador, que recién sería contribuyente desde el 1 de enero del año siguiente a la compra. Aun así conviene exigir al vendedor que lo cancele: sin constancia de no adeudo no se formaliza la transferencia.
            </p>
          )}
        </div>
      )}
      {satBlock}
      <p className="font-body text-[11px] leading-snug text-slate-400">
        El estimado es ≈1% del valor declarado (el SAT calcula sobre la tabla referencial del MEF, el monto exacto puede variar). {p.sat && p.sat.found ? 'Los montos de arriba (pendiente y pagado) provienen del SAT de Lima — pago real, por placa.' : office && !isLima ? `Fuera de Lima el pago se acredita con las constancias del SAT o la municipalidad de ${office}.` : 'El pago real se valida en el SAT de Lima por placa.'}
      </p>
    </div>
  );
}

// Cronograma oficial de la 1ª ITV según el ÚLTIMO dígito de la placa (Reglamento Nacional de
// Inspecciones Técnicas Vehiculares): mes de referencia + etiqueta legible.
const CITV_CRONOGRAMA: Record<string, { month: number; label: string }> = {
  '0': { month: 1, label: 'enero-febrero' }, '1': { month: 3, label: 'marzo' }, '2': { month: 4, label: 'abril' },
  '3': { month: 5, label: 'mayo' }, '4': { month: 6, label: 'junio' }, '5': { month: 7, label: 'julio-agosto' },
  '6': { month: 9, label: 'septiembre' }, '7': { month: 10, label: 'octubre' }, '8': { month: 11, label: 'noviembre' },
  '9': { month: 12, label: 'diciembre' },
};

function RevisionBody({ section, vehicle, onRetry }: { section: SectionResult; vehicle: Report['vehicle']; onRetry: () => void }) {
  const params = useParams<{ placa: string }>();
  if (section.status !== SectionStatus.AVAILABLE) return <Unavailable status={section.status} onRetry={onRetry} />;
  const r = section.payload as RevisionTecnica | undefined;
  if (!r) return <Unavailable status={SectionStatus.UNAVAILABLE} onRetry={onRetry} />;
  // Regla de la ITV (Reglamento): PARTICULAR obligada desde el 4º año (exento los 3 primeros);
  // SERVICIO (taxi/transporte/carga) desde el 3er año. El mes exacto lo fija el cronograma según
  // el último dígito de la placa. Sin certificado, solo es "vencida" si YA le corresponde; si es
  // nuevo —o no sabemos la edad— NO se alarma.
  const year = vehicle?.year ?? null;
  // `esServicio`: señal robusta del transform (uso registral SPRL + CITV + ATU). Fallback: parsear el
  // tipo de servicio del CITV. Un vehículo de SERVICIO (taxi/transporte) requiere CITV SEMESTRAL desde
  // temprano — NO está exento por ser reciente, a diferencia del particular.
  const servicio = r.esServicio ?? /taxi|transporte|colectiv|carga|mercanc|servicio/i.test(r.serviceType ?? '');
  const lastDigit = (params.placa ?? '').replace(/\D/g, '').slice(-1);
  const crono = lastDigit ? CITV_CRONOGRAMA[lastDigit] : undefined;
  const now = new Date();
  const noCert = !r.lastInspection && !r.validUntil;
  // Año de la 1ª ITV: particular = 4º año (refYear+3, exento 3 años); servicio = 3er año (refYear+2).
  const dueYear = year != null ? year + (servicio ? 2 : 3) : null;
  const dueMonth = crono?.month ?? 1;
  // Un taxi/servicio NUNCA está "exento por nuevo": si no tiene CITV vigente, es una falta (la necesita).
  const obligado = servicio || (dueYear != null && (now.getFullYear() > dueYear || (now.getFullYear() === dueYear && now.getMonth() + 1 >= dueMonth)));
  const vencida = !r.hasValid && (!noCert || obligado); // tuvo CITV (vencido) o ya obligado sin él
  const cuando = dueYear != null ? `${crono ? `${crono.label} de ` : ''}${dueYear}` : null;
  return (
    <div className="flex flex-col gap-3">
      {r.hasValid ? (
        <StatusLine tone="success" icon="fact_check">Revisión técnica vigente{servicio ? ' (vehículo de servicio · CITV semestral)' : ''}</StatusLine>
      ) : vencida ? (
        <StatusLine tone="warning" icon="warning">
          {servicio
            ? 'Revisión técnica vencida — como vehículo de servicio (taxi/transporte) requiere CITV semestral vigente para circular; exige la renovación.'
            : 'Revisión técnica vencida o sin registro vigente'}
        </StatusLine>
      ) : (
        <StatusLine tone="success" icon="schedule">
          {cuando
            ? `Aún no requiere revisión técnica — particular: obligatoria desde el 3er año de antigüedad; le corresponde desde ${cuando}.`
            : 'Aún no requiere revisión técnica (vehículo particular reciente / aún no obligado).'}
        </StatusLine>
      )}
      {servicio && (r.hasValid || r.certificate) && (
        <StatusLine tone="neutral" icon="local_taxi">
          Es un vehículo de SERVICIO (taxi/transporte): la revisión técnica es obligatoria de forma SEMESTRAL, por eso figura con CITV aunque el vehículo sea reciente — no es una anomalía.
        </StatusLine>
      )}
      {/lunas|polariza|oscurec/i.test(r.lunasPolarizadas ?? '') && (
        <StatusLine tone="warning" icon="dark_mode">Posibles lunas polarizadas (mención en el CITV — verificar)</StatusLine>
      )}
      <DefGrid
        items={[
          ['Estado', r.status],
          ['Última', r.lastInspection],
          ['Vence', r.validUntil],
          ['Resultado', r.result],
          ['Certificado', r.certificate],
          ['Tipo de servicio', r.serviceType],
          ['Observaciones', r.observaciones],
        ]}
      />
    </div>
  );
}

const siNo = (v: string | null, si: string, no: string): string | null =>
  v == null ? null : /^S[IÍ]$/i.test(v.trim()) ? si : /^NO$/i.test(v.trim()) ? no : v;

/** Detalle del formulario SIGM: qué bien garantiza, hasta cuánto, por cuánto tiempo y la cláusula. */
function GarantiaDetalleBlock({ g, creditor, amountLabel }: { g: GarantiaDetalle; creditor: string | null; amountLabel: string | null }) {
  const b = g.bien;
  const bienTxt = b ? [b.marca, b.modelo].filter(Boolean).join(' ') + (b.placa ? ` · placa ${b.placa}` : '') : null;
  const resumen = creditor && amountLabel
    ? `El vehículo respalda un crédito de ${creditor.split(' · ')[0]} por hasta ${amountLabel.replace(/ \(monto máximo garantizado\)$/, '')}. Para comprarlo libre de cargas, el acreedor debe cancelar esta garantía en el SIGM (Sunarp).`
    : null;
  return (
    <div className="mt-3 flex flex-col gap-3 border-t border-border pt-3">
      {resumen && <p className="font-body text-[13px] text-foreground">{resumen}</p>}
      {g.placaCoincide === false && (
        <StatusLine tone="warning" icon="report">
          La garantía inscrita describe un bien con otra placa ({b?.placa}). Verifica motor y serie antes de comprar.
        </StatusLine>
      )}
      <DefGrid
        items={[
          ['Constituida', g.constituida],
          ['Vigencia del aviso', g.finAviso ? (/INDETERMINADO/i.test(g.finAviso) ? 'Plazo indeterminado (hasta que se cancele)' : g.finAviso) : null],
          ['Bien en garantía', bienTxt],
          ['N.° de motor', b?.motor ?? null],
          ['N.° de serie / VIN', b ? ([...new Set([b.serie, b.vin].filter(Boolean))].join(' / ') || null) : null],
          ['¿Financia la compra del vehículo?', siNo(g.gmpa, 'Sí (garantía prioritaria de adquisición)', 'No')],
          ['¿El acreedor tiene la posesión?', siNo(g.indicadorPosesion, 'Sí', 'No — el dueño conserva el vehículo')],
          ['Preinscripción', siNo(g.preinscripcion, 'Sí', 'No')],
          ['Acuerdo entre las partes', siNo(g.acuerdoPartes, 'Sí', 'No')],
          ['Último formulario', g.formulario ? `${g.formulario.charAt(0)}${g.formulario.slice(1).toLowerCase()}${g.numeroFormulario ? ` N.° ${g.numeroFormulario}` : ''}` : null],
        ]}
      />
      {g.modificaciones.length > 0 && (
        <p className="font-body text-[13px] text-muted">
          <span className="font-semibold text-foreground">Última modificación: </span>
          {g.modificaciones.join(' · ')}
        </p>
      )}
      {g.clausula && (
        <details className="rounded-md border border-border bg-muted/5 p-2">
          <summary className="cursor-pointer font-body text-[13px] font-semibold text-foreground">Ver cláusula del contrato</summary>
          <p className="mt-2 font-body text-[13px] leading-relaxed text-muted">{g.clausula}</p>
        </details>
      )}
    </div>
  );
}

function GravamenesBody({ section, onRetry }: { section: SectionResult; onRetry: () => void }) {
  if (section.status !== SectionStatus.AVAILABLE) return <Unavailable status={section.status} onRetry={onRetry} />;
  const g = section.payload as GravamenesPayload | undefined;
  if (!g) return <Unavailable status={SectionStatus.UNAVAILABLE} onRetry={onRetry} />;
  const vigentes = g.items.filter((it) => it.status !== 'LEVANTADO');
  const levantados = g.items.filter((it) => it.status === 'LEVANTADO');
  const list = vigentes.length > 0 ? vigentes : g.items;
  const enEjecucion = list.some((it) => /EJECUCI/i.test(it.status ?? ''));
  const MAX = 6;
  return (
    <div className="flex flex-col gap-3">
      {enEjecucion ? (
        <StatusLine tone="danger" icon="gavel">
          Garantía mobiliaria EN EJECUCIÓN — el acreedor inició la ejecución de la prenda por falta de pago (el vehículo está siendo recuperado). No concretes la compra sin cancelar y levantar la carga.
        </StatusLine>
      ) : g.hasLiens ? (
        <StatusLine tone="warning" icon="account_balance">
          Registra gravamen/carga — el vehículo podría estar en garantía de un crédito
        </StatusLine>
      ) : levantados.length > 0 ? (
        <StatusLine tone="success" icon="verified">
          Garantía mobiliaria cancelada — el vehículo quedó libre de esa carga
        </StatusLine>
      ) : g.partialHistory ? (
        <StatusLine tone="warning" icon="report">
          Sin gravámenes en los asientos que se pudieron leer — el historial quedó incompleto, así que una carga podría
          estar en un título no leído. Confírmalo con la partida completa en SUNARP antes de comprar.
        </StatusLine>
      ) : (
        <StatusLine tone="success" icon="verified">Sin gravámenes ni cargas vigentes</StatusLine>
      )}
      {g.hasLiens && g.items.length === 0 && (
        <p className="font-body text-[13px] text-muted">
          Detalle (acreedor y monto) no disponible en esta consulta — se obtiene del historial registral (SPRL).
        </p>
      )}
      {list.slice(0, MAX).map((it, i) => (
        <div key={i} className="rounded-lg border border-border bg-surface p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="font-body text-[14px] font-semibold text-foreground">{it.type}</span>
            {/EJECUCI/i.test(it.status ?? '') ? (
              <Badge tone="danger" size="sm" icon={null}>En ejecución</Badge>
            ) : it.status === 'LEVANTADO' ? (
              <Badge tone="neutral" size="sm" icon={null}>Levantado</Badge>
            ) : null}
          </div>
          <DefGrid
            items={[
              ['Acreedor', it.creditor],
              ['Monto', it.amountLabel ?? (it.amount != null ? `S/ ${it.amount.toFixed(2)}` : null)],
              ['Fecha', it.date],
              ['Folio', it.folio ?? null],
            ]}
          />
          {it.detail && (
            <p className="mt-2 rounded-md border border-border bg-muted/5 p-2 font-body text-[13px] text-muted">
              <span className="font-semibold text-foreground">Motivo del incumplimiento: </span>
              {it.detail}
            </p>
          )}
          {it.garantia && <GarantiaDetalleBlock g={it.garantia} creditor={it.creditor} amountLabel={it.amountLabel ?? null} />}
        </div>
      ))}
      {list.length > MAX && (
        <p className="font-body text-xs text-muted">+{list.length - MAX} gravamen(es) más en el historial registral.</p>
      )}
    </div>
  );
}

function IdentidadEspecificaBody({ section, brand, model, onRetry }: { section: SectionResult; brand?: string | null; model?: string | null; onRetry: () => void }) {
  if (section.status !== SectionStatus.AVAILABLE) return <Unavailable status={section.status} onRetry={onRetry} />;
  const s = section.payload as VehicleSpecs | undefined;
  if (!s) return <Unavailable status={SectionStatus.UNAVAILABLE} onRetry={onRetry} />;
  // Modelo COMPLETO = marca + modelo (de SUNARP) + versión (ficha técnica). SUNARP da el modelo genérico
  // ("GLORY", "X70FL"); la versión ("SUV 1.8L", "1.5T 6MT 4X2 FULL") lo precisa → se muestran combinados.
  const fullModel = [brand, model, s.version].filter(Boolean).join(' ');
  return (
    <div className="flex flex-col gap-3">
      {fullModel && (
        <StatusLine tone="neutral" icon="directions_car">
          Modelo: <strong>{fullModel}</strong>
        </StatusLine>
      )}
      <DefGrid
        items={[
          ['Categoría', s.category],
          ['Tipo de uso', s.usage],
          ['Carrocería', s.bodywork],
          ['Combustible', s.fuel],
          ['Cilindrada', s.displacement],
          ['Cilindros', s.cylinders],
          ['Potencia', s.power],
          ['Fórmula rodante', s.driveFormula],
          ['Ejes', s.axles],
          ['Ruedas', s.wheels],
          ['Asientos', s.seats],
          ['Pasajeros', s.passengers],
          ['Longitud', s.length],
          ['Ancho', s.width],
          ['Altura', s.height],
          ['Peso bruto', s.grossWeight],
          ['Peso neto', s.netWeight],
          ['Carga útil', s.payload],
        ]}
      />
      <p className="font-body text-[12px] text-muted">
        Ficha técnica del asiento registral{s.sourceTitle ? ` ${s.sourceTitle}` : ''} (SUNARP). Refleja el estado actual del vehículo (incluye cambios como conversión a GNV o color).
      </p>
    </div>
  );
}

function TransporteBody({ section, onRetry }: { section: SectionResult; onRetry: () => void }) {
  if (section.status !== SectionStatus.AVAILABLE) return <Unavailable status={section.status} onRetry={onRetry} />;
  const t = section.payload as TransporteInfo | undefined;
  if (!t) return <Unavailable status={SectionStatus.UNAVAILABLE} onRetry={onRetry} />;
  const hasAtu = t.modality != null || t.detail != null || t.validUntil != null;
  // Fallback para reportes viejos (sin los campos nuevos): trata isPublicTransport como "hoy es público".
  const currentlyPublic = t.currentlyPublic ?? t.isPublicTransport;
  const wasPublic = t.wasPublic ?? t.isPublicTransport;
  const changes = t.usageChangeDates ?? [];
  // Periodo aproximado como servicio público: si empezó en la 1ª inscripción y hay UN solo cambio de
  // tipo de uso, va de esa inscripción hasta el cambio. `añosEntre` estima la duración (fechas dd/mm/aaaa).
  const parseFecha = (s?: string | null): number | null => {
    const m = /(\d{2})\/(\d{2})\/(\d{4})/.exec(s ?? '');
    return m ? Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1])) : null;
  };
  const publicUntil = changes.length ? changes[changes.length - 1]! : null;
  const publicFrom = changes.length === 1 ? t.firstInscriptionDate ?? null : null;
  const fromMs = parseFecha(publicFrom), toMs = parseFecha(publicUntil);
  const anios = fromMs != null && toMs != null && toMs > fromMs ? Math.round(((toMs - fromMs) / (365.25 * 864e5)) * 10) / 10 : null;
  const periodoTxt = publicFrom && publicUntil
    ? `Fue de servicio público ≈ desde su 1ª inscripción (${publicFrom}) hasta el cambio a particular (${publicUntil})${anios ? ` — ~${anios} año(s)` : ''}.`
    : publicUntil
      ? `Cambió de tipo de uso a particular el ${publicUntil}; antes figuraba como servicio público.`
      : 'Consta una habilitación de servicio público (no se pudo fechar el cambio).';
  return (
    <div className="flex flex-col gap-3">
      {currentlyPublic ? (
        <StatusLine tone="warning" icon="local_taxi">
          Registrado ACTUALMENTE para SERVICIO PÚBLICO{t.serviceKind ? ` — ${t.serviceKind}` : ''} · uso intensivo (mayor desgaste)
        </StatusLine>
      ) : wasPublic ? (
        <StatusLine tone="warning" icon="history">
          FUE vehículo de SERVICIO PÚBLICO — hoy figura como particular. {periodoTxt} El uso intensivo previo puede implicar mayor desgaste: pídelo peritar.
        </StatusLine>
      ) : (
        <StatusLine tone="success" icon="verified">
          Uso particular — no registra servicio público ({t.registralPublicUse != null ? 'asiento SUNARP' : ''}{t.registralPublicUse != null && hasAtu ? ' + ' : ''}{hasAtu || t.registralPublicUse == null ? 'ATU Lima/Callao' : ''})
        </StatusLine>
      )}
      {/* La señal registral (asiento) es nacional; la ATU cubre la habilitación de Lima/Callao. */}
      <DefGrid
        items={[
          ['Tipo de uso ACTUAL (asiento SUNARP)', t.registralUsage],
          ['Categoría', t.category],
          ...(wasPublic && !currentlyPublic ? [['Cambio(s) de tipo de uso', changes.join(' · ') || null] as [string, string | null]] : []),
          ['Modalidad (ATU)', t.modality],
          ['Vigencia', t.validUntil],
          ['Titular', t.holder],
          ['Documento', t.holderDoc],
          ['Detalle', t.detail],
        ]}
      />
    </div>
  );
}

function HistorialBody({ section, onRetry }: { section: SectionResult; onRetry: () => void }) {
  if (section.status !== SectionStatus.AVAILABLE) return <Unavailable status={section.status} onRetry={onRetry} />;
  const h = section.payload as HistorialPayload | undefined;
  if (!h) return <Unavailable status={SectionStatus.UNAVAILABLE} onRetry={onRetry} />;
  // SUNARP marcó la partida como "incompleta, no visualizada por usuario externo" (limitación DE SUNARP,
  // frecuente en placas muy antiguas): no hay histórico de dueños, solo el propietario actual. NO es un error.
  if (h.partidaIncompleta) {
    return (
      <div className="flex flex-col gap-3">
        {h.currentOwner && (
          <div className="rounded-xl border border-border bg-surface p-3">
            <p className="font-body text-xs font-bold uppercase tracking-wide text-muted">Propietario actual (SUNARP)</p>
            <p className="mt-0.5 font-heading text-[15px] font-semibold text-foreground">{h.currentOwner}</p>
          </div>
        )}
        <StatusLine tone="neutral" icon="info">
          SUNARP no expone el historial de dueños de esta placa: su partida figura como incompleta / no visualizable en el registro. Es una limitación del propio SUNARP —frecuente en placas muy antiguas—, no un problema del vehículo. {h.currentOwner ? 'Arriba está el propietario actual según SUNARP.' : 'Solicita al vendedor una copia literal de la partida en SUNARP.'} El historial completo solo estará disponible cuando SUNARP regularice la partida.
        </StatusLine>
      </div>
    );
  }
  // Banderas DURAS (pérdida total): una ASEGURADORA figura como parte del historial (adjudicación tras
  // siniestro) o hay un REMATE por siniestro → el vehículo fue vendido por la aseguradora como pérdida total.
  const perdidaTotal = h.flags.aseguradora || h.flags.remate;
  // El timeline viene cronológico ascendente; mostramos lo más reciente primero.
  const events = [...h.events].reverse();
  const MAX = 12;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-2">
        <Badge tone="info" size="sm" icon="swap_horiz">
          {h.transfers} transferencia(s)
        </Badge>
        <Badge tone="neutral" size="sm" icon="description">
          {h.totalAsientos} asiento(s)
        </Badge>
        {h.unreadable && h.unreadable.length > 0 && (
          <Badge tone="warning" size="sm" icon="warning">
            {h.titlesRead ?? h.totalTitulos - h.unreadable.length} de {h.totalTitulos} títulos leídos
          </Badge>
        )}
      </div>
      {h.unreadable && h.unreadable.length > 0 && (
        <StatusLine tone="warning" icon="report">
          Historial parcial: {h.unreadable.length === 1 ? 'un título no se pudo leer' : `${h.unreadable.length} títulos no se pudieron leer`} en SUNARP
          ({h.unreadable.map((u) => `${u.title}: ${u.reason}`).join(' · ')}). Las transferencias, cargas y dueños se calculan solo
          con lo leído; para confirmarlos, pide la partida completa en SUNARP o vuelve a consultar más tarde.
        </StatusLine>
      )}
      {perdidaTotal && (
        <StatusLine tone="danger" icon="car_crash">
          {h.flags.aseguradora
            ? 'Pérdida total: una aseguradora figura como parte en el historial. El vehículo fue adjudicado/rematado por la aseguradora tras un siniestro. El motivo puede ser choque, robo recuperado, inundación o volcadura —la fuente no lo confirma—: exige el detalle a la aseguradora y un peritaje serio (identidad y estructura). El precio y la reventa quedan fuertemente castigados.'
            : 'Aparece un remate / casa de subastas en el historial: posible adjudicación por siniestro (pérdida total). Verifica el motivo del remate y exige un peritaje.'}
        </StatusLine>
      )}
      {/* "Financiera" es señal BLANDA (una entidad financiera/banco aparece en el historial:
          compra financiada o leasing, muy común). Solo mandamos a «Gravámenes» si ahí HAY algo
          (carga vigente o levantada); si no, la nota lo aclara para no confundir. */}
      {h.flags.financiera && !perdidaTotal && (
        <StatusLine tone="neutral" icon="account_balance">
          {h.flags.gravamen
            ? 'Aparece una entidad financiera en su historial (compra financiada o leasing). Revisa «Gravámenes / prendas» para el estado vigente de la carga.'
            : 'Aparece una entidad financiera en su historial (compra financiada o leasing — muy común). No figura una prenda ni garantía registrada en los asientos disponibles.'}
        </StatusLine>
      )}
      {events.length > 0 ? (
        <ol className="flex flex-col gap-2.5">
          {events.slice(0, MAX).map((e, i) => {
            // Un asiento puede tener varias acciones (2 compra-ventas en tracto sucesivo, o
            // cancelación + compra-venta): se listan por separado, sin sumar montos. Si todas
            // comparten acto, se rotula una vez; si son distintas, cada bloque nombra el suyo.
            const acciones = e.acciones ?? [];
            const actos = [...new Set(acciones.map((a) => a.act).filter(Boolean))];
            const multi = acciones.length > 1;
            const header = actos.length === 1 ? actos[0] : actos.length > 1 ? `${acciones.length} actos en el asiento` : 'Asiento registral';
            return (
              <li key={i} className="rounded-lg border border-border bg-surface p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-body text-[14px] font-semibold text-foreground">{header}</span>
                  {e.date && <span className="font-mono text-[12px] text-muted">{e.date}</span>}
                </div>
                <div className="mt-1 flex flex-col gap-2">
                  {acciones.map((a, j) => (
                    <div key={j} className={multi ? 'border-l-2 border-border pl-2.5' : 'flex flex-col gap-0.5'}>
                      {multi && a.act && <span className="font-body text-[13px] font-semibold text-foreground">{a.act}</span>}
                      {a.price && (
                        <span className="font-body text-[13px] text-foreground">
                          Precio: <strong>{a.price}</strong>
                        </span>
                      )}
                      {a.parties && (
                        // Los campos vienen separados por " · " (Deudor · DNI · estado civil · Dirección ·
                        // Acreedor) → cada uno en su propia línea, en vez de un bloque apretado.
                        <div className="flex flex-col gap-0.5">
                          {a.parties.split(' · ').map((seg, k) => (
                            <span key={k} className="font-body text-[13px] text-muted">{seg}</span>
                          ))}
                        </div>
                      )}
                      {a.note && (
                        <span className="font-body text-[12px] italic leading-snug text-muted">Obs.: {a.note}</span>
                      )}
                    </div>
                  ))}
                  {e.title && <span className="font-mono text-[11px] text-slate-400">{e.title}</span>}
                </div>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="font-body text-sm text-muted">Sin asientos detallados disponibles.</p>
      )}
      {events.length > MAX && (
        <p className="font-body text-xs text-muted">+{events.length - MAX} asiento(s) más en el historial.</p>
      )}
    </div>
  );
}

function PropietariosBody({ owner }: { owner: OwnerInfo }) {
  // Copropiedad: SUNARP puede traer varios propietarios (un "APELLIDOS, NOMBRES" por persona), unidos
  // con " / " en el origen. Se muestra cada uno en su propia línea en vez de todos pegados.
  const names = owner.name.split(' / ').map((s) => s.trim()).filter(Boolean);
  return (
    <div>
      {names.length > 1 ? (
        <ul className="flex flex-col gap-1">
          {names.map((n, i) => (
            <li key={i} className="flex gap-2 font-body text-[15px] font-medium text-foreground">
              <span className="text-muted">{i + 1}.</span>
              <span>{n}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="font-body text-[15px] font-medium text-foreground">{owner.name}</p>
      )}
      {owner.note && <p className="mt-1 font-body text-xs text-muted">{owner.note}</p>}
    </div>
  );
}

function SegurosBody({ section, onRetry }: { section: SectionResult; onRetry: () => void }) {
  if (section.status !== SectionStatus.AVAILABLE) return <Unavailable status={section.status} onRetry={onRetry} />;
  const p = section.payload as InsurancePolicy | undefined;
  if (!p) return <Unavailable status={SectionStatus.UNAVAILABLE} onRetry={onRetry} />;
  const tipo = p.insuranceType ?? 'SOAT';
  return (
    <div className="flex flex-col gap-3">
      {p.hasActiveSoat ? (
        <StatusLine tone="success" icon="verified">{tipo} vigente</StatusLine>
      ) : (
        <StatusLine tone="warning" icon="warning">{`No se encontró ${tipo} vigente a nombre de esta placa`}</StatusLine>
      )}
      <DefGrid
        items={[
          ['Compañía', p.insurer],
          ['Certificado', p.certificate],
          ['Vigencia', [p.validFrom, p.validTo].filter(Boolean).join(' – ') || null],
          ['Uso', p.use],
          ['Clase', p.vehicleClass],
          ['Tipo', p.policyType],
          ['N° de póliza', p.policyNumber],
        ]}
      />
      <p className="font-body text-xs text-muted">
        El <strong className="text-foreground">SOAT</strong> es obligatorio solo para vehículos particulares. Los de{' '}
        transporte público o taxi usan <strong className="text-foreground">CAT</strong> (Certificado contra Accidentes de
        Tránsito), que reemplaza al SOAT — para ellos, no tener SOAT no es una falta. El{' '}
        <strong className="text-foreground">seguro vehicular</strong> es una cobertura opcional; ningún vehículo está
        obligado a tenerlo.
      </p>
    </div>
  );
}

function SiniestroBody({ section, onRetry }: { section: SectionResult; onRetry: () => void }) {
  if (section.status !== SectionStatus.AVAILABLE) return <Unavailable status={section.status} onRetry={onRetry} />;
  const s = section.payload as SiniestroIndicator | undefined;
  if (!s) return <Unavailable status={SectionStatus.UNAVAILABLE} onRetry={onRetry} />;
  return (
    <div className="flex flex-col gap-3">
      {(() => {
        const periodo = s.periodYears === 1 ? 'el último año' : `los últimos ${s.periodYears} años`;
        const esRobo = s.auction?.causa === 'robo';
        if (s.perdidaTotal) {
          // PÉRDIDA TOTAL: robo (sustracción/recuperado) vs siniestro genérico. NO afirmamos "choque"
          // cuando no lo sabemos: el motivo puede ser robo, inundación, volcadura o daño estructural.
          return esRobo ? (
            <StatusLine tone="danger" icon="gpp_maybe">
              Pérdida total por ROBO: el vehículo fue siniestrado por sustracción, la aseguradora lo indemnizó y ahora lo remata. No es un choque — puede estar carrozado e íntegro, pero un recuperado de robo suele venir desmantelado o con problemas de identidad (VIN, número de motor, numeración de chasis). Verifica la anotación de robo y su cancelación en SUNARP y haz peritar la identidad del vehículo antes de comprar.
            </StatusLine>
          ) : (
            <StatusLine tone="danger" icon="car_crash">
              Pérdida total: el vehículo fue rematado por una aseguradora tras un siniestro. La fuente no confirma el motivo (choque, robo recuperado, inundación o volcadura); exige el detalle del siniestro a la aseguradora y un peritaje serio. La reventa y el precio quedan fuertemente castigados.
            </StatusLine>
          );
        }
        return s.hasSiniestro ? (
          <StatusLine tone="warning" icon="build">
            Registra siniestralidad en {periodo} — se recomienda una inspección exhaustiva para verificar reparaciones.
          </StatusLine>
        ) : (
          <StatusLine tone="success" icon="verified">Sin siniestros registrados en {periodo}</StatusLine>
        );
      })()}
      {s.accidentes != null && s.accidentes > 0 && (
        <>
          <p className="font-body text-sm text-foreground">
            <strong>{s.accidentes}</strong> siniestro(s) reportado(s) a la SBS (SOAT · Seguro Vehicular · CAT).
          </p>
          {s.siniestros && s.siniestros.length > 0 && (
            <ol className="flex flex-col gap-2">
              {s.siniestros.map((sin, i) => (
                <li key={i} className="rounded-lg border border-border bg-surface p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-body text-[14px] font-semibold text-foreground">
                      {sin.cantidad} siniestro(s) · {sin.tipo === 'VEHICULAR' ? 'Seguro Vehicular' : sin.tipo}
                    </span>
                    {(sin.desde || sin.hasta) && (
                      <span className="font-mono text-[12px] text-muted">
                        {sin.desde ?? '—'} – {sin.hasta ?? '—'}
                      </span>
                    )}
                  </div>
                  {sin.aseguradora && <p className="mt-0.5 font-body text-[13px] text-muted">{sin.aseguradora}</p>}
                </li>
              ))}
            </ol>
          )}
          <p className="font-body text-[12px] leading-snug text-muted">
            Un «siniestro» es un evento reportado a la aseguradora bajo esa póliza — puede ir desde un
            daño leve (un roce o abolladura) hasta una pérdida total. El número no indica la gravedad;
            se recomienda una inspección para verificar reparaciones.
          </p>
        </>
      )}
      {s.auction && (
        <div className="rounded-lg border border-warning/40 bg-warning-bg p-3">
          <p className="flex items-center gap-1.5 font-body text-[13px] font-bold text-warning-fg">
            <Icon name="gavel" className="text-[16px]" />
            Apareció en subasta{s.auction.fuente ? ` (${s.auction.fuente})` : ''}
            {s.auction.causa === 'robo' ? ' · pérdida total por robo' : s.auction.tipo ? ` · ${s.auction.tipo}` : ''}
          </p>
          {s.auction.subasta && (
            <p className="mt-0.5 font-body text-[13px] text-foreground">
              {s.auction.subasta}
              {s.auction.estado ? ` — ${s.auction.estado}` : ''}
            </p>
          )}
          {s.auction.boletaUrl && (
            <a
              href={s.auction.boletaUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-1 inline-flex items-center gap-1 font-body text-[13px] font-semibold text-primary hover:underline"
            >
              <Icon name="description" className="text-[16px]" /> Ver boleta del lote
            </a>
          )}
        </div>
      )}
    </div>
  );
}

/* ── Estados de plan / carga ──────────────────────────────────────── */
function ProGate({ placa, mode }: { placa: string; mode: 'soon' | 'required' }) {
  return (
    <div className="mx-auto max-w-[560px] overflow-hidden rounded-2xl border border-border bg-surface text-center shadow-sm">
      <div className="px-6 py-12 sm:px-10">
        <div className="mx-auto mb-5 grid h-[84px] w-[84px] place-items-center rounded-full bg-azul-50">
          <Icon name="workspace_premium" className="text-[46px] text-primary" />
        </div>
        <h1 className="font-heading text-[26px] font-extrabold tracking-tight text-foreground">
          Reporte automático
        </h1>
        <p className="mx-auto mb-6 mt-3 max-w-md font-body text-base leading-relaxed text-muted">
          {mode === 'required'
            ? 'El reporte consolidado requiere una cuenta con plan activo. Mientras tanto puedes ver un reporte de ejemplo.'
            : 'El reporte consolidado automático estará disponible muy pronto. Mira cómo se verá con un reporte de ejemplo.'}
        </p>
        <div className="flex flex-wrap justify-center gap-3">
          <Button variant="accent" size="lg" href="/reporte/ejemplo" iconRight="arrow_forward">
            Ver reporte de ejemplo
          </Button>
          {mode === 'required' ? (
            <Button variant="secondary" size="lg" href="/cuenta" icon="person">
              Iniciar sesión
            </Button>
          ) : (
            <Button variant="secondary" size="lg" href="/planes" icon="sell">
              Ver planes
            </Button>
          )}
        </div>
        <p className="mt-5 font-mono text-[12.5px] text-slate-400">Placa {formatPlateDisplay(placa)}</p>
      </div>
    </div>
  );
}

const BUYING_TIPS = [
  'Verifica que el N° de serie (VIN) del vehículo coincida con el de la tarjeta de propiedad.',
  'Revisa que no tenga papeletas ni deudas pendientes antes de cerrar el trato.',
  'Muchos dueños en poco tiempo puede ser una señal de alerta.',
  'Desconfía de precios muy por debajo del mercado: suelen ocultar problemas.',
  'Confirma que no tenga orden de captura ni gravámenes vigentes.',
  'Hazlo revisar por un mecánico de confianza antes de comprar.',
  'Comprueba que el SOAT y la revisión técnica estén vigentes.',
  'Si estuvo como taxi o transporte, espera mayor desgaste por uso intensivo.',
  'Pide el DNI del vendedor y confirma que coincida con el titular registral (SUNARP).',
  'Nunca pagues por adelantado sin ver el vehículo y los documentos originales.',
  'Haz la transferencia de propiedad de inmediato para evitar papeletas ajenas.',
];

/** Progreso simulado: sube rápido y se acerca a ~96% (asíntota); salta a 100% al terminar (`finishing`).
 *  `tau` alto = sube más lento (reportes de pago que tardan minutos); `initial` = punto de partida. */
function useSimulatedProgress(tau: number, initial: number, finishing = false): number {
  const [pct, setPct] = useState(initial);
  useEffect(() => {
    if (finishing) { setPct(100); return; }
    const start = Date.now();
    const id = setInterval(() => {
      const s = (Date.now() - start) / 1000;
      setPct(Math.min(96, Math.max(initial, Math.round(96 * (1 - Math.exp(-s / tau))))));
    }, 350);
    return () => clearInterval(id);
  }, [finishing, tau, initial]);
  return pct;
}

/** Anillo de progreso circular reutilizable. */
function ProgressRing({ pct, label, size = 148 }: { pct: number; label: string; size?: number }) {
  const R = 54;
  const C = 2 * Math.PI * R;
  const off = C * (1 - pct / 100);
  return (
    <div className="relative grid place-items-center">
      <svg width={size} height={size} viewBox="0 0 148 148">
        <circle cx="74" cy="74" r={R} fill="none" stroke="#E2E8F0" strokeWidth="11" />
        <circle
          cx="74" cy="74" r={R} fill="none" stroke="#16B5A3" strokeWidth="11" strokeLinecap="round"
          strokeDasharray={C} strokeDashoffset={off} transform="rotate(-90 74 74)"
          style={{ transition: 'stroke-dashoffset 0.4s ease-out' }}
        />
      </svg>
      <div className="absolute flex flex-col items-center">
        <span className="font-heading text-[34px] font-extrabold leading-none text-foreground">{pct}%</span>
        <span className="mt-1 font-body text-xs text-muted">{label}</span>
      </div>
    </div>
  );
}

/** Consejos de compra que rotan cada 5 s. */
function useBuyingTip(): number {
  const [tip, setTip] = useState(() => Math.floor(Math.random() * BUYING_TIPS.length));
  useEffect(() => {
    const t = setInterval(() => setTip((i) => (i + 1) % BUYING_TIPS.length), 5000);
    return () => clearInterval(t);
  }, []);
  return tip;
}

function BuyingTip({ tip }: { tip: number }) {
  return (
    <div className="w-full rounded-xl border border-azul-200 bg-azul-50 p-4">
      <p className="mb-1.5 flex items-center gap-1.5 font-body text-xs font-bold uppercase tracking-wide text-azul-700">
        <Icon name="lightbulb" className="text-[16px]" /> Consejo al comprar
      </p>
      <p key={tip} className="font-body text-[15px] leading-snug text-foreground">{BUYING_TIPS[tip]}</p>
    </div>
  );
}

function LoadingView({ placa, finishing = false }: { placa: string; finishing?: boolean }) {
  const pct = useSimulatedProgress(20, 4, finishing);
  const tip = useBuyingTip();
  return (
    <div className="bg-background">
      <div className="border-b border-border bg-surface">
        <div className="mx-auto flex max-w-[1240px] items-center gap-2.5 px-4 py-3 sm:px-7">
          <Icon name="directions_car" className="text-xl text-muted" />
          <span className="font-mono text-[15px] font-bold tracking-wide text-foreground">{formatPlateDisplay(placa)}</span>
          <span className="font-body text-sm text-muted">· Consultando portales oficiales…</span>
        </div>
      </div>
      <div className="mx-auto grid max-w-[560px] place-items-center gap-7 px-4 py-14 sm:py-20" aria-busy="true" aria-live="polite">
        <ProgressRing pct={pct} label="Generando" />
        <div className="text-center">
          <h2 className="font-heading text-xl font-bold text-foreground">Generando tu reporte…</h2>
          <p className="mx-auto mt-1.5 max-w-sm font-body text-sm text-muted">
            Estamos consultando los portales oficiales (SUNARP, SOAT, revisión técnica y más). Toma unos segundos — no cierres esta pestaña.
          </p>
        </div>
        <BuyingTip tip={tip} />
      </div>
    </div>
  );
}

/** Carga scoped a la sección de pago: se muestra en lugar del panel PRO/ULTRA mientras el motor
 *  reúne las fuentes de pago. El resto del reporte (gratis) sigue visible; al terminar, se retira
 *  y aparecen las secciones completas. */
function PaidPanelLoading({ tier, finishing = false }: { tier: 'PRO' | 'ULTRA'; finishing?: boolean }) {
  const tierName = 'Completo';
  void tier;
  const pct = useSimulatedProgress(240, 2, finishing);
  const tip = useBuyingTip();
  return (
    <section className="overflow-hidden rounded-2xl border border-border bg-surface shadow-sm">
      <div className="flex items-center gap-3 border-b border-border px-5 py-4">
        <div className="grid h-11 w-11 flex-none place-items-center rounded-xl bg-teal-50 text-teal-700">
          <Icon name={tier === 'ULTRA' ? 'auto_awesome' : 'workspace_premium'} className="text-[24px]" />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="font-heading text-lg font-extrabold tracking-tight text-foreground">Reporte {tierName}</h2>
          <p className="mt-0.5 font-body text-[13px] leading-snug text-muted">Reuniendo las fuentes oficiales…</p>
        </div>
        <Badge tone="info" size="sm" icon="hourglass_top">Procesando</Badge>
      </div>
      <div className="grid place-items-center gap-6 px-4 py-10 sm:py-12" aria-busy="true" aria-live="polite">
        <ProgressRing pct={pct} label="Procesando" size={128} />
        <div className="text-center">
          <h3 className="font-heading text-lg font-bold text-foreground">
            Nuestros especialistas están procesando tu reporte {tierName}
          </h3>
          <p className="mx-auto mt-1.5 max-w-md font-body text-sm text-muted">
            Estamos reuniendo el historial de dueños y precios, papeletas, gravámenes, siniestralidad
            {tier === 'ULTRA' ? ' y el análisis con IA' : ''} desde las fuentes oficiales. Toma de{' '}
            <strong className="text-foreground">3 a 10 minutos</strong>. Puedes dejar esta pestaña
            abierta — se completará aquí mismo apenas esté listo.
          </p>
        </div>
        <div className="w-full max-w-md">
          <BuyingTip tip={tip} />
        </div>
      </div>
    </section>
  );
}

const fmtDay = (iso: string) => new Date(iso).toLocaleDateString('es-PE', { day: 'numeric', month: 'long', year: 'numeric' });

/* ── Descargar PDF (impresión del navegador → "Guardar como PDF") y enviar el enlace al correo de la cuenta ──
   Dos presentaciones: `bar` (barra superior, compacta en celular) y `card` (tarjeta al final del reporte,
   visible en celular sin buscar). Los navegadores INTERNOS de WhatsApp/Facebook/Instagram/TikTok ignoran
   window.print() → ahí se explica cómo abrirlo en Chrome/Safari y se ofrece el correo. */
const IN_APP_UA = /FBAN|FBAV|FB_IAB|Instagram|WhatsApp|musical_ly|TikTok|Line\/|; wv\)/i;

// `pdfOnly` (vista del operador con ?preview=TOKEN): solo «Descargar PDF». Sin correo (iría a la cuenta de
// quien mira, no al cliente) ni compartir (el enlace llevaría el token del operador).
function ReportShareActions({ placa, snap, variant = 'bar', pdfOnly = false }: { placa: string; snap?: string; variant?: 'bar' | 'card'; pdfOnly?: boolean }) {
  const [msg, setMsg] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const descargar = () => {
    if (typeof navigator !== 'undefined' && IN_APP_UA.test(navigator.userAgent)) {
      setMsg('Este navegador (el de la app desde la que abriste el enlace) no permite guardar PDF. Toca ⋮ o ··· → «Abrir en Chrome/Safari» y vuelve a pulsar «Descargar PDF», o usa «Enviar por correo».');
      return;
    }
    setMsg(null);
    try {
      window.print();
    } catch {
      setMsg('Tu navegador no permitió abrir la impresión. Usa «Enviar por correo».');
    }
  };
  const compartir = async () => {
    const url = window.location.href;
    try {
      if (navigator.share) { await navigator.share({ title: `Reporte PlacaPe ${placa}`, url }); return; }
      await navigator.clipboard.writeText(url);
      setMsg('Enlace copiado.');
    } catch { /* el usuario canceló */ }
  };
  const enviar = async () => {
    setSending(true);
    setMsg(null);
    try {
      const r = await fetch(`/api/reporte/${encodeURIComponent(placa)}/enviar`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ snap }),
      });
      const d = (await r.json().catch(() => ({}))) as { to?: string; error?: string };
      setMsg(r.ok ? `Enviado a ${d.to}` : d.error === 'espera_un_minuto' ? 'Espera un minuto para volver a enviarlo.' : 'No se pudo enviar. Inténtalo de nuevo.');
    } catch {
      setMsg('Sin conexión.');
    } finally {
      setSending(false);
    }
  };
  if (variant === 'card') {
    return (
      <section className="rounded-2xl border border-border bg-surface p-5 print:hidden" aria-labelledby="guardar-reporte">
        <div className="flex items-start gap-3">
          <div className="grid h-10 w-10 flex-none place-items-center rounded-xl bg-azul-50">
            <Icon name="download" className="text-[22px] text-primary" />
          </div>
          <div className="min-w-0">
            <h2 id="guardar-reporte" className="font-heading text-base font-bold text-foreground">Guarda o comparte este reporte</h2>
            <p className="mt-0.5 font-body text-[13px] text-muted">
              «Descargar PDF» abre la impresión de tu teléfono o PC: elige «Guardar como PDF».
            </p>
          </div>
        </div>
        <div className={`mt-4 grid gap-2.5 ${pdfOnly ? "sm:max-w-xs" : "sm:grid-cols-3"}`}>
          <Button variant="primary" size="md" icon="picture_as_pdf" onClick={descargar} block>
            Descargar PDF
          </Button>
          {!pdfOnly && (
            <>
              <Button variant="secondary" size="md" icon="mail" onClick={enviar} disabled={sending} block>
                {sending ? 'Enviando…' : 'Enviar por correo'}
              </Button>
              <Button variant="secondary" size="md" icon="share" onClick={compartir} block>
                Compartir enlace
              </Button>
            </>
          )}
        </div>
        {msg && <p className="mt-3 font-body text-[13px] text-muted" role="status">{msg}</p>}
      </section>
    );
  }
  return (
    <>
      <Button variant="secondary" size="sm" icon="picture_as_pdf" onClick={descargar}>
        <span className="sm:hidden">PDF</span>
        <span className="hidden sm:inline">Descargar PDF</span>
      </Button>
      {!pdfOnly && (
        <Button variant="secondary" size="sm" icon="mail" onClick={enviar} disabled={sending}>
          {sending ? 'Enviando…' : <><span className="sm:hidden">Correo</span><span className="hidden sm:inline">Enviar por correo</span></>}
        </Button>
      )}
      {msg && <span className="basis-full font-body text-[12.5px] text-muted" role="status">{msg}</span>}
    </>
  );
}
