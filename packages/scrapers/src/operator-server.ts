/* eslint-disable no-console */
import { createServer } from 'node:http';
import { execSync, execFile } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { readFileSync, existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { runSingleSource, OPERATOR_SOURCES, buildBatchLanes, buildContinuousLanes, type OperatorSourceResult } from './operator/index.js';
import { orchestrateBatch, type OrchJob } from './operator/batch.js';
import { computeErrorRetryPlan } from './operator/retry-plan.js';
import { Pipeline, type PipelineJob } from './operator/pipeline.js';
import { killEngineChrome } from './operator/chrome-path.js';
import { getQueue, type Pedido } from './operator/queue.js';
import { toWebReport } from './operator/report-transform.js';
import { safeFetch } from './operator/http.js';
import { publicarAjustesWeb } from './operator/ajustes-web.js';
import { publishReport, fetchReport, fetchReportsMeta, fetchPublishedReports, saveUserSnapshot, purgeExpiredSnapshots } from './operator/report-store.js';
import { scrapeSunarpViaCdp } from './operator/cdp-sunarp.js';
import { relayNext, relayResult, fiseRelayStatus } from './operator/fise-relay.js';
/** Identidad del relay que hace poll (PC / celular): ?relay=pc&prio=1&label=PC. */
const relayMeta = (u: URL) => ({ id: u.searchParams.get('relay'), prio: u.searchParams.get('prio'), label: u.searchParams.get('label') });
import { analyzeReportWithAI, attachIaSection, attachValuationSection } from './operator/ai-analysis.js';
import { metaGet, metaSet } from './db/repo.js';
import {
  evaluateSources, overallDaily, headlineOf, supabaseKeyKind, shouldRunDaily, limaDateKey, renderHealthEmail,
  type HealthRun, type InfraCheck,
} from './operator/health.js';
import { classifyFailure, firstUrl, remediationText, type Remediation, type RemediationAction, type RemediationItem, type RemediationProbe } from './operator/remediate.js';
import { outcomeOf, levelOf, isClientOrigin, renderClientAlertEmail, summarizeClients, shouldFlush, type ClientOutcome } from './operator/alerts.js';
import { evaluateSecurity, parseAccepted, type SecurityRaw } from './operator/vps-audit.js';
import { SectionKind, SectionStatus, type Report } from '@app/shared';

// Carga secretos del VPS desde un archivo KEY=VALUE (Supabase, CapSolver…), sin hornearlos
// en pm2. Es la FUENTE DE VERDAD: el archivo GANA sobre el entorno de pm2 (así un valor
// viejo/truncado en pm2 no pisa el correcto). Corre antes de leer el entorno (getQueue/consts).
// Solo afecta a las claves presentes en el archivo. Default /root/placape.env
// (override con OPERATOR_ENV_FILE). Dev/Windows (sin archivo) → no-op.
(function loadEnvFile() {
  const f = process.env.OPERATOR_ENV_FILE ?? '/root/placape.env';
  try {
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/);
      if (!m || !m[1]) continue;
      let v = m[2] ?? '';
      // Comentario inline (" # …") SOLO si el valor NO está entrecomillado: un '#' pegado (p. ej.
      // un password "pa#ss") se conserva; uno tras espacio se trata como comentario (estilo dotenv).
      // Evita el footgun de "ENGINE_CONTINUOUS=1   # …" quedando como valor "1   # …" (≠ "1").
      if (!/^["']/.test(v)) v = v.replace(/\s+#.*$/, '');
      process.env[m[1]] = v.trim().replace(/^["']|["']$/g, '');
    }
  } catch { /* sin archivo → nada */ }
})();

/**
 * Panel de control del operador PlacaPe. Servidor Node nativo. Dos modos conviven:
 *  - **Motor automático** (cableado central): un runner toma pedidos de la cola por
 *    orden de llegada y corre el reporte completo solo (SPRL ya es automático). Se
 *    enciende/apaga desde el panel; el estado se persiste. Una **marquesina** muestra
 *    los pedidos pendientes/en-proceso con su fecha y hora.
 *  - **Manual**: el operador pega una placa y corre el motor a mano (QA / reprocesos),
 *    con barra de progreso (SSE) y Cancelar.
 *
 * Uso:  CAPTCHA_API_KEY=... PLACAPE_DB=/root/data/placape.db npx tsx packages/scrapers/src/operator-server.ts
 */
const PORT = Number(process.env.OPERATOR_PORT ?? 3010);
const KEY = process.env.CAPTCHA_API_KEY ?? '';
const PROVIDER = process.env.CAPTCHA_PROVIDER ?? 'capsolver';
const N8N_WEBHOOK = process.env.N8N_WEBHOOK_URL ?? '';
const OUT_BASE = process.env.OPERATOR_OUT_BASE ?? 'd:/Jose/Proyecto_Consulta_placa/validacion-fuentes/operador';
// Fuentes que corre el motor automático por pedido (reporte completo; SPRL incluido).
const AUTO_SOURCES = process.env.AUTO_SOURCES?.split(',').map((s) => s.trim()).filter(Boolean)
  // 'atu' entra por CDP nativo (Chrome real + reCAPTCHA v3 nativo): pasa el score desde la IP
  // del VPS (validado en vivo jul-2026, ENCONTRADO y SIN_REGISTRO). Ver operator/atu-cdp.ts.
  // 'apeseg-soat' = SOAT en TIEMPO REAL (la SBS está congelada en may-2024). El transform prefiere
  // APESEG; SBS queda para la siniestralidad (accidentes) y para el CAT de taxis (APESEG solo trae SOAT).
  // 'fise-gnv'/'infogas-gnv': GATED por combustible — solo consultan si el SPRL confirma vehículo a
  // gas (gate en operator/index.ts); en los demás salen "No aplica" sin gastar captcha/proxy.
  // 'satt-papeletas': SAT Trujillo (récord por placa, SIN captcha); registro con DNI del historial
  // (persona natural) o SATT_DNI/SATT_CELULAR/SATT_CORREO del env (empresa). Gate en operator/index.ts.
  ?? ['sunarp', 'historial', 'superbid', 'sat-captura', 'sat-papeletas', 'callao-papeletas', 'satt-papeletas', 'satp-papeletas', 'satch-papeletas', 'satcaj-papeletas', 'sataqp-papeletas', 'mtc-citv', 'apeseg-soat', 'sbs-soat', 'atu', 'sigm', 'fise-gnv', 'infogas-gnv'];
// Fuentes del reporte GRATUITO (pedido tier=BASIC): identidad + SOAT + revisión técnica.
// SOAT vía APESEG (tiempo real, 1 captcha, rápido). NO se corre SBS en BASIC: su escaneo de
// siniestralidad son 3 tipos = 3 reCAPTCHA (lento) y es un concepto PRO. El paywall hace lo demás.
const BASIC_SOURCES = process.env.BASIC_SOURCES?.split(',').map((s) => s.trim()).filter(Boolean)
  ?? ['sunarp', 'apeseg-soat', 'mtc-citv'];
// Para incrustar el reporte del cliente en la consola (pestaña "Reporte al usuario").
// WEB_REPORT_URL = base de la web (p. ej. https://placape.vercel.app); el token debe
// coincidir con OPERATOR_PREVIEW_TOKEN configurado en la web (Vercel).
const WEB_REPORT_URL = (process.env.WEB_REPORT_URL ?? '').replace(/\/+$/, '');
const OPERATOR_PREVIEW_TOKEN = process.env.OPERATOR_PREVIEW_TOKEN ?? '';
// Vida del enlace de preview firmado (opción B). Corto a propósito: es solo para que el operador
// vea el reporte del cliente en la consola; un enlace filtrado muere pronto. Default 10 min.
const PREVIEW_TTL_SEC = Math.max(60, Number(process.env.OPERATOR_PREVIEW_TTL_SEC ?? 600));
if (!KEY) { console.error('Falta CAPTCHA_API_KEY (CapSolver) en el entorno.'); process.exit(1); }

/**
 * Firma un token de preview EFÍMERO para una placa (opción B). El secreto compartido
 * (OPERATOR_PREVIEW_TOKEN) NUNCA sale al navegador ni a la URL — solo esta firma HMAC con
 * expiración, ligada a la placa. La web lo verifica (ver apps/web/lib/preview-token.ts).
 * Formato: `${exp}.${sigBase64url}`, exp en segundos UNIX. Devuelve null si no hay secreto.
 */
function signPreviewToken(placa: string): string | null {
  if (!OPERATOR_PREVIEW_TOKEN) return null;
  const p = placa.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const exp = Math.floor(Date.now() / 1000) + PREVIEW_TTL_SEC;
  const sig = createHmac('sha256', OPERATOR_PREVIEW_TOKEN).update(`${p}:${exp}`).digest('base64url');
  return `${exp}.${sig}`;
}

const queue = getQueue();
// Cache del endpoint de métricas (escanea reporte.json por placa → costoso). TTL corto.
let metricsCache: { at: number; data: unknown } | null = null;
let autoEngine = metaGet<boolean>('auto_engine_enabled') ?? false; // persistido: sobrevive reinicios
// Fuentes activas del motor automático, elegibles desde la consola. Si hay override, reemplaza
// AUTO_SOURCES para los pedidos PRO/ULTRA nuevos (BASIC sigue con BASIC_SOURCES). Persistido.
let autoSourcesOverride: string[] | null = metaGet<string[]>('auto_sources_override') ?? null;
const activeAuto = (): string[] => (autoSourcesOverride && autoSourcesOverride.length ? autoSourcesOverride : AUTO_SOURCES);
// MEMORIA (reúso PARCIAL por fuente): si está ON, un pedido de una placa con reporte dentro del TTL
// NO re-corre las fuentes con resultado bueno (se jalan del reporte guardado); solo re-corre las que
// fallaron o faltan. Persistido. Distinto del dedup por-dueño (tryReuseReport): este es por-fuente.
let memoryEnabled = metaGet<boolean>('memory_enabled') ?? false;
let memoryTtlH = Math.max(1, Number(metaGet<number>('memory_ttl_hours') ?? 24));
// El mismo período decide cuándo repetir una placa le vuelve a descontar al cliente → se publica para la web.
const horasCobro = (): number => (memoryEnabled ? memoryTtlH : 24);
let plazoPublicado = false;
async function publicarPlazo(): Promise<boolean> {
  const horas = horasCobro();
  try {
    await publicarAjustesWeb({ horasMemoria: horas });
    plazoPublicado = true;
  } catch (e) {
    plazoPublicado = false;
    console.warn(`[memoria] no se pudo avisar a la web el plazo de ${horas} h (reintento en 5 min):`, (e as Error).message);
    setTimeout(() => { if (!plazoPublicado) void publicarPlazo(); }, 300_000).unref();
  }
  return plazoPublicado;
}
void publicarPlazo();
const reuseResults = new Map<string, OperatorSourceResult[]>(); // job.id → fuentes reusadas a fusionar en finalizeJob
// Delay MÍNIMO antes de entregar un reporte REUSADO por memoria a un CLIENTE (perceived-work: un reporte
// que aparece al instante desde caché de otro usuario se ve "regalado"). Se SALTA si es un pedido del
// operador (consola) o si la placa ya está en el historial del mismo usuario (es su propio reporte).
const MEMORY_MIN_DELAY_MS = Math.max(0, Number(process.env.MEMORY_MIN_DELAY_MS ?? 60_000));
const reuseDelayByJob = new Map<string, { at: number; ms: number }>(); // job.id → padding pendiente para el setDone
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
// Fuentes que NO se re-corren en el reúso parcial: fallan SIEMPRE en el VPS (relay GNV bloqueado por red)
// → re-intentarlas solo gasta tiempo. Se conserva su resultado previo tal cual (Opción B). Configurable.
const MEMORY_NO_RERUN = new Set(
  (process.env.MEMORY_NO_RERUN ?? 'fise-gnv,infogas-gnv').split(',').map((s) => s.trim().toLowerCase().replace(/_/g, '-')).filter(Boolean),
);
let engineBusy = false; // un solo reporte a la vez (lo que aguanta el VPS); serializa auto + manual
let currentAutoJobId: string | null = null; // job del pedido que el motor automático atiende ahora

// Recuperación: pedidos que quedaron 'procesando' por un reinicio del motor (pm2 restart a
// medio reporte) → re-encolar a 'pendiente' para que el runner los retome (si no, quedan colgados).
void queue.requeueStuck()
  .then((n) => { if (n) console.log(`[cola] ${n} pedido(s) 'procesando' huérfano(s) → re-encolado(s) a 'pendiente'`); })
  .catch((e) => console.warn('[cola] requeueStuck:', (e as Error).message));

const plateDir = (plate: string) => join(OUT_BASE, plate.toUpperCase().replace(/[^A-Z0-9]/g, ''));
const baseOpts = (plate: string, source?: string) => ({
  outDir: plateDir(plate), captchaProvider: PROVIDER, captchaApiKey: KEY,
  ...(source && source !== 'sunarp' ? { headless: true } : {}),
});

// Pesos (segundos estimados) para que la barra avance de forma realista por fuente.
const WEIGHT: Record<string, number> = { sunarp: 25, historial: 240, superbid: 80 };
const weightOf = (id: string) => WEIGHT[id] ?? 30;
// Tope POR FUENTE (backstop de robustez). Muy por encima de lo normal: solo corta cuelgues
// reales. historial incluye margen para el failover de la 2ª cuenta SPRL; atu incluye margen
// para su CADENA de egresos (directo → túnel → proxy explícito, con relanzamiento de Chrome
// entre egresos — la cadena completa puede pasar de 150s). Override por env
// SRC_TIMEOUT_<FUENTE>_MS no es necesario hoy; ajustar aquí si hiciera falta.
const SRC_TIMEOUT_MS: Record<string, number> = {
  historial: 7 * 60_000, superbid: 45_000, sunarp: 120_000, atu: 4 * 60_000,
  // fise/infogas: cadena de egresos (directo → túnel → proxy) × reintentos de captcha internos.
  'fise-gnv': 4 * 60_000, 'infogas-gnv': 4 * 60_000,
};
const SRC_TIMEOUT_DEFAULT = 150_000; // 2.5 min para las fuentes de captcha (SAT/MTC/SBS/Callao)
// Fuentes en paralelo. DEFAULT 1 (secuencial) porque el VPS actual tiene 1 vCPU: con un
// solo núcleo, 2+ navegadores compiten por CPU y va MÁS LENTO (medido: 386s/6-8 vs ~330s
// secuencial). Sube OPERATOR_CONCURRENCY a 2-4 SOLO tras ampliar el VPS a más vCPUs.
const CONCURRENCY = Math.max(1, Number(process.env.OPERATOR_CONCURRENCY ?? 1));
// El reporte GRATIS (BASIC) son solo 3 fuentes ligeras (SUNARP + SBS + MTC) y el grueso de su
// tiempo es ESPERA de red (CapSolver + portales), no CPU. Además SUNARP corre en un Chrome CDP
// aparte, así que solaparlas con las otras dos casi no compite por el núcleo. Por eso el BASIC
// SÍ va en paralelo (default 3) aunque el reporte de pago (6-8 fuentes pesadas) siga secuencial
// en el VPS de 1 vCPU. Revertir con BASIC_CONCURRENCY=1 si hiciera falta.
const BASIC_CONCURRENCY = Math.max(1, Number(process.env.BASIC_CONCURRENCY ?? 3));
// Motor por LOTES: cuando hay ≥2 pedidos, se atienden juntos (historial en 2 hilos SPRL +
// fuentes ligeras transpuestas con reúso de navegador). BATCH_MAX = cuántos pedidos toma el
// lote; LANE_CONCURRENCY = cuántos carriles (navegadores) corren a la vez (tope de RAM: 4 GB).
const BATCH_MAX = Math.max(1, Number(process.env.BATCH_MAX ?? 8));
const LANE_CONCURRENCY = Math.max(1, Number(process.env.BATCH_LANE_CONCURRENCY ?? 2));
// Ventana de agrupación: al liberarse el motor, ESPERA este tiempo para que los pedidos que llegan
// casi juntos entren al MISMO lote (y corran en paralelo) en vez de que el primero arranque solo.
// 0 = desactivado. (Para un lote deliberado también sirve: apaga el motor, encola todo, prende.)
const BATCH_WINDOW_MS = Math.max(0, Number(process.env.BATCH_WINDOW_MS ?? 6000));
// ── MOTOR CONTINUO (streaming, opt-in ENGINE_CONTINUOUS=1) ────────────────────────────────────
// En vez del lote cerrado (reclama N, corre a completitud, libera el lock), el dispatcher reclama
// pedidos DE A UNO en bucle mientras haya cupo (ENGINE_MAX_INFLIGHT) y los inyecta a carriles de
// vida larga (pool de historial + carril ligero) → un pedido nuevo NO espera a que termine el
// anterior. El motor por lotes queda como fallback (flag off) para revertir sin tocar código.
const ENGINE_CONTINUOUS = process.env.ENGINE_CONTINUOUS === '1';
// El pool continuo PARQUEA los Chrome SPRL con la sesión caliente → killEngineChrome NO debe matarlos.
// El dedup (tryReuseReport), Cancelar y las corridas manuales lo llaman entre pedidos y dejaban al pool
// con un handle muerto (historial fallaba al instante con "Target closed" hasta reiniciar) + cold-logins.
// `??=` : un KEEP_SPRL_WARM=0 explícito en placape.env gana (para revertir sin código).
if (ENGINE_CONTINUOUS) process.env.KEEP_SPRL_WARM ??= '1';
// ATU: reCAPTCHA v3 puntúa por reputación del perfil. Matar su Chrome entre reportes lo deja frío →
// rechazo. Con el motor continuo lo mantenemos tibio (+ el proceso atu-keepalive lo madura). KEEP_ATU_WARM=0
// explícito revierte.
if (ENGINE_CONTINUOUS) process.env.KEEP_ATU_WARM ??= '1';
const ENGINE_MAX_INFLIGHT = Math.max(1, Number(process.env.ENGINE_MAX_INFLIGHT ?? 4));
// Workers globales del carril ligero (fuentes NO-historial en paralelo). Son I/O-bound (esperan
// CapSolver + portales), así que 4 corren bien aun en 2 vCPU. Baja si el VPS aprieta RAM / CapSolver 400.
const ENGINE_LIGHT_CONCURRENCY = Math.max(1, Number(process.env.ENGINE_LIGHT_CONCURRENCY ?? 4));
const srcDone = (job: Job, src: string) => job.results.some((r) => r.source.toLowerCase().replace(/_/g, '-') === src);

interface Job {
  id: string; plate: string; sources: string[];
  results: OperatorSourceResult[]; percent: number; current: string; step: string;
  done: boolean; cancelled: boolean; error?: string;
  /** Fuentes concurrentes para ESTE job (BASIC va en paralelo; pago, secuencial). */
  concurrency?: number;
}
const jobs = new Map<string, Job>();
// Pedidos del lote EN CURSO (para la consola multi-barra: una barra por pedido).
const batchJobs = new Map<string, OrchJob>();
const newId = () => `j${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;

/** Última línea del log de la fuente (sin timestamp) → texto de "paso" en la barra. */
async function lastLogLine(plate: string, id: string): Promise<string> {
  try {
    const txt = await readFile(join(plateDir(plate), `${id}.log`), 'utf8');
    const lines = txt.trim().split('\n');
    return (lines[lines.length - 1] ?? '').replace(/^\S+\s/, '').slice(0, 90);
  } catch { return ''; }
}

// Tope duro por job: si una fuente se cuelga (p. ej. Síguelo sin responder), el motor
// no debe quedar bloqueado para siempre. Por defecto 15 min (override JOB_TIMEOUT_MS).
const JOB_TIMEOUT_MS = Number(process.env.JOB_TIMEOUT_MS ?? 15 * 60 * 1000);

async function runJob(job: Job): Promise<void> {
  const total = job.sources.reduce((s, id) => s + weightOf(id), 0) || 1;
  let doneW = 0;
  const killer = setTimeout(() => {
    if (!job.done) { job.cancelled = true; job.error = 'timeout (job excedió el tope)'; killEngineChrome(); }
  }, JOB_TIMEOUT_MS);
  // Barra de progreso por peso completado (las fuentes corren en paralelo).
  const tick = setInterval(() => {
    job.percent = Math.min(99, Math.round((doneW / total) * 100));
    const running = job.sources.filter((s) => !srcDone(job, s));
    job.current = running[0] ?? '';
    if (running[0]) void lastLogLine(job.plate, running[0]).then((l) => { if (l) job.step = l; });
  }, 800);

  const pending = [...job.sources];
  const runOne = async (src: string): Promise<void> => {
    const t0 = Date.now();
    let result: OperatorSourceResult;
    // Tope POR FUENTE (backstop): ninguna fuente puede consumir todo el presupuesto del job.
    // Si una se pasa, se marca ERROR y el job sigue con las demás → reporte PARCIAL en vez de
    // que una fuente colgada tumbe todo. Muy por encima de lo normal (historial ~4min).
    const cap = SRC_TIMEOUT_MS[src] ?? SRC_TIMEOUT_DEFAULT;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      result = await Promise.race([
        runSingleSource(job.plate, src, baseOpts(job.plate, src)),
        new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`timeout de fuente (${Math.round(cap / 1000)}s)`)), cap); }),
      ]);
    } catch (e) {
      result = { source: src.toUpperCase(), label: src, category: 'OTRO', status: 'ERROR', summary: (e as Error).message, ms: Date.now() - t0 };
    } finally {
      if (timer) clearTimeout(timer);
    }
    doneW += weightOf(src);
    job.results.push(result);
  };
  // Pool de workers: hasta CONCURRENCY fuentes a la vez.
  const worker = async (): Promise<void> => {
    while (pending.length && !job.cancelled) {
      const src = pending.shift();
      if (src) await runOne(src);
    }
  };
  const conc = Math.max(1, job.concurrency ?? CONCURRENCY);
  await Promise.all(Array.from({ length: Math.min(conc, job.sources.length) }, worker));

  clearInterval(tick);
  clearTimeout(killer);
  killEngineChrome(); // libera el Chrome del motor UNA vez, ya que todas las fuentes terminaron
  job.step = '';
  job.current = '';
  job.done = true;
  if (!job.cancelled) {
    job.percent = 100;
    try {
      await mkdir(plateDir(job.plate), { recursive: true });
      await writeFile(join(plateDir(job.plate), 'reporte.json'),
        JSON.stringify({ plate: job.plate, generatedAt: new Date().toISOString(), results: job.results }, null, 2), 'utf8');
    } catch { /* noop */ }
  }
}

// ── REÚSO de reporte (dedup) ────────────────────────────────────────────────────
// Evita re-correr TODAS las fuentes (~3-10 min) cuando ya hay un reporte reciente del MISMO
// dueño. Regla (pedida por el usuario): si existe un reporte de nivel suficiente, con menos de
// REPORT_REUSE_HOURS (48h) y una consulta SUNARP rápida confirma que el propietario NO cambió,
// se reutiliza lo guardado en DB. Si el dueño cambió (se vendió) o no se pudo verificar → regenera.
const REUSE_MS = Math.max(0, Number(process.env.REPORT_REUSE_HOURS ?? 48)) * 3600 * 1000;
// Debajo de esta antigüedad NI SIQUIERA se consulta el dueño: se muestra lo guardado de frente
// (el auto no cambia de dueño de un día para otro). Entre TRUST y REUSE sí se verifica en SUNARP.
const TRUST_MS = Math.max(0, Number(process.env.REPORT_TRUST_HOURS ?? 24)) * 3600 * 1000;
// Pedidos que el operador re-generó a mano (botón "Re-generar") → saltan el reúso.
const forceReprocess = new Set<string>();
const normOwner = (s: string): string =>
  s.toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Z0-9]+/g, ' ').trim();
/** ¿El reporte guardado corrió las fuentes PRO (no solo el combo BASIC)? Se infiere por secciones. */
function storedIsFull(report: Report): boolean {
  return report.sections.some((s) =>
    s.kind === 'CAPTURA' || s.kind === 'HISTORIAL' || s.kind === 'GRAVAMENES' ||
    (s.kind === 'PAPELETAS' && s.status !== 'COMING_SOON'));
}
/**
 * Intenta reutilizar el reporte guardado. Devuelve true si lo reutilizó (ya marcó el pedido
 * `listo`). Precondición: el pedido ya está en 'procesando'.
 */
async function tryReuseReport(p: Pedido, tier: string): Promise<boolean> {
  const existing = await fetchReport(p.placa);
  const storedOwner = existing?.report?.vehicle?.owner?.name;
  if (!existing || !storedOwner) return false;
  // Nivel suficiente: si piden PRO/ULTRA, el guardado debe ser "full" (no solo BASIC).
  if (tier !== 'BASIC' && !storedIsFull(existing.report)) return false;
  // ULTRA exige que el reporte guardado YA tenga el análisis IA (un reporte PRO no lo tiene).
  if (tier === 'ULTRA' && !existing.report.sections.some((s) => s.kind === 'IA' && s.status === 'AVAILABLE')) return false;
  // Frescura: dentro de la ventana de reúso.
  const ageMs = Date.now() - new Date(existing.updatedAt).getTime();
  if (!(ageMs >= 0 && ageMs < REUSE_MS)) return false;
  const hrs = (ageMs / 3600000).toFixed(1);
  const reportPath = join(plateDir(p.placa), 'reporte.json');

  // < TRUST_HOURS (24h): muy reciente → mostrar lo guardado DE FRENTE, sin consultar SUNARP.
  if (ageMs < TRUST_MS) {
    console.log(`[dedup] ${p.placa}: reporte de hace ${hrs}h (< ${TRUST_MS / 3600000}h) → REUTILIZO directo, sin verificar dueño`);
    await queue.setDone(p.id, reportPath);
    return true;
  }

  // TRUST..REUSE (24-48h): verifica en SUNARP que el propietario no cambió (consulta rápida).
  console.log(`[dedup] ${p.placa}: reporte de hace ${hrs}h → verificando propietario en SUNARP…`);
  const dir = plateDir(p.placa);
  await mkdir(dir, { recursive: true }).catch(() => {});
  const sun = await scrapeSunarpViaCdp(p.placa, { shotPath: join(dir, 'sunarp.png') }).catch(() => null);
  if (!sun?.ok || !sun.ownerName) {
    console.log(`[dedup] ${p.placa}: no pude verificar el propietario (SUNARP) → regenero completo`);
    return false;
  }
  if (normOwner(sun.ownerName) !== normOwner(storedOwner)) {
    console.log(`[dedup] ${p.placa}: el propietario cambió → regenero completo`);
    return false;
  }
  console.log(`[dedup] ${p.placa}: mismo propietario y < ${REUSE_MS / 3600000}h → REUTILIZO el reporte guardado (no re-corro fuentes)`);
  killEngineChrome();
  await queue.setDone(p.id, reportPath);
  return true;
}

const normSrc = (s: string): string => s.toLowerCase().replace(/_/g, '-');
/**
 * MEMORIA: plan de reúso PARCIAL por fuente. Lee el `reporte.json` de la placa; si está dentro del
 * TTL, reusa las fuentes con resultado bueno (ENCONTRADO/SIN_REGISTRO) y devuelve solo las que hay que
 * RE-CORRER (ERROR o faltantes de la lista esperada). null = sin reporte dentro del TTL → correr completo.
 */
async function planMemoryReuse(placa: string, sources: string[]): Promise<{ rerun: string[]; reuse: OperatorSourceResult[] } | null> {
  let raw: { generatedAt?: string; results?: OperatorSourceResult[] };
  try { raw = JSON.parse(await readFile(join(plateDir(placa), 'reporte.json'), 'utf8')) as typeof raw; } catch { return null; }
  const gen = raw.generatedAt ? new Date(raw.generatedAt).getTime() : 0;
  const ageMs = Date.now() - gen;
  if (!gen || !(ageMs >= 0 && ageMs < memoryTtlH * 3600000)) return null; // sin reporte o fuera de la ventana
  const expSet = new Set(sources.map(normSrc));
  // reuse = fuentes BUENAS (ENCONTRADO/SIN_REGISTRO) + las "no re-correr" (relay GNV) tal cual estén,
  // aunque hayan fallado: en el VPS fallan siempre → re-intentarlas solo demora; se conserva su previo.
  const reuse = (raw.results ?? []).filter((r) => {
    const n = normSrc(r.source);
    if (!expSet.has(n)) return false;
    return r.status === 'ENCONTRADO' || r.status === 'SIN_REGISTRO' || MEMORY_NO_RERUN.has(n);
  });
  const goodSet = new Set(reuse.map((r) => normSrc(r.source)));
  const rerun = sources.filter((s) => !goodSet.has(normSrc(s))); // las que fallaron o faltan (excepto no-rerun)
  return { rerun, reuse };
}

/**
 * REINTENTO del usuario (pedido `origin='reintento'`, desde el botón de la web): re-corre SOLO las
 * fuentes con ERROR del reporte guardado, sin gate de TTL (reparar ≠ refrescar). Excluye las no-rerun
 * (relay GNV) y las fuentes fuera del catálogo actual. null = sin reporte guardado → corrida completa.
 */
async function planErrorRetry(placa: string): Promise<{ rerun: string[]; reuse: OperatorSourceResult[] } | null> {
  let raw: { results?: OperatorSourceResult[] };
  try { raw = JSON.parse(await readFile(join(plateDir(placa), 'reporte.json'), 'utf8')) as typeof raw; } catch { return null; }
  if (!raw.results?.length) return null;
  return computeErrorRetryPlan(raw.results, OPERATOR_SOURCES.map((s) => s.id), MEMORY_NO_RERUN);
}
const esReintento = (p: Pedido): boolean => String(p.origin ?? '').toLowerCase() === 'reintento';
/** ACTUALIZACIÓN pagada con cupo (`origin='actualizacion'`): el usuario gastó saldo para tener datos NUEVOS
 *  → salta memoria y dedup, que le devolverían el reporte que ya tenía. */
const esActualizacion = (p: Pedido): boolean => String(p.origin ?? '').toLowerCase() === 'actualizacion';

/**
 * Delay mínimo antes de ENTREGAR un reporte reusado por memoria. 0 = sin espera (entrega directa):
 *  - pedido del OPERADOR (consola): el operador quiere velocidad, no perceived-work;
 *  - la placa YA está en el historial de consultas del MISMO usuario → es su propio reporte → instantáneo;
 *  en cualquier otro caso (cliente que ve por 1ª vez una placa cacheada de otro) → MEMORY_MIN_DELAY_MS.
 */
async function reuseDelayFor(p: Pedido): Promise<number> {
  if (MEMORY_MIN_DELAY_MS <= 0) return 0;
  if ((p.origin ?? 'servicio') === 'operador') return 0;
  if (p.userId && (await queue.hasDeliveredForUser(p.userId, p.placa, p.id).catch(() => false))) return 0;
  return MEMORY_MIN_DELAY_MS;
}

/**
 * ENTREGA: avisa a la web que el reporte de este pedido quedó listo → correo + WhatsApp al
 * cliente (la web resuelve el contacto y las plantillas). Marca el pedido 'entregado' si el
 * aviso salió. No-op si falta WEB_REPORT_URL / OPERATOR_PREVIEW_TOKEN. Nunca rompe el flujo.
 */
async function notifyReady(p: Pedido, tier: string): Promise<void> {
  // Historial del usuario: copia CONGELADA de lo que se le entregó (todas las rutas de entrega pasan por aquí,
  // después de publicar). Va antes de los return de aviso: se guarda aunque no haya correo/WhatsApp.
  if (p.userId) await saveUserSnapshot(p, tier);
  if (!WEB_REPORT_URL || !OPERATOR_PREVIEW_TOKEN) return;
  // Sin contacto, la web avisa al ÚLTIMO LEAD de esa placa → un pedido de prueba de la consola (o una
  // placa testigo del chequeo diario) le mandaría correo/WhatsApp a un cliente real. Solo con contacto explícito.
  if (!isClientOrigin(p.origin) && !p.email && !p.whatsapp) return;
  try {
    const r = await safeFetch(`${WEB_REPORT_URL}/api/notify-ready`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-operator-token': OPERATOR_PREVIEW_TOKEN },
      body: JSON.stringify({ placa: p.placa, email: p.email ?? undefined, whatsapp: p.whatsapp ?? undefined, tier }),
    }, { timeoutMs: 30_000 }); // POST no idempotente (manda correo) → sin reintento, solo tiempo límite
    console.log(`[entrega] notify-ready ${p.placa}: HTTP ${r.status}`);
    if (r.ok) await queue.setDelivered(p.id);
  } catch (e) {
    console.warn('[entrega] notify-ready falló (no bloquea):', (e as Error).message);
  }
}

/** Atiende un pedido de la cola: corre el reporte completo y actualiza su estado. */
async function processPedido(p: Pedido): Promise<void> {
  let sources = p.tier === 'BASIC' ? BASIC_SOURCES : activeAuto();
  let reuse: OperatorSourceResult[] = [];
  const tier = (p.tier as string) ?? 'PRO';
  const force = forceReprocess.delete(String(p.id)) || esActualizacion(p);
  console.log(`[motor-auto] atendiendo pedido ${p.id} · ${p.placa} · tier=${tier}${force ? ' · FORCE' : ''} · ${sources.length} fuentes`);
  await queue.setProcessing(p.id);
  if (esReintento(p)) {
    // REINTENTO del usuario: SOLO los errores del reporte guardado (salta el dedup por dueño, que
    // devolvería el reporte cacheado con los mismos errores). Sin reporte previo → corrida completa.
    const plan = await planErrorRetry(p.placa).catch(() => null);
    if (plan && !plan.rerun.length) {
      console.log(`[reintento] ${p.placa}: sin fuentes reparables → entrega tal cual`);
      await queue.setDone(p.id, join(plateDir(p.placa), 'reporte.json')); await notifyReady(p, tier); return;
    }
    if (plan) { sources = plan.rerun; reuse = plan.reuse; console.log(`[reintento] ${p.placa}: re-corro SOLO errores [${sources.join(',')}] · reuso ${reuse.length}`); }
  } else if (!force) {
    // Reúso: si ya hay un reporte reciente del mismo dueño, no re-corremos todas las fuentes.
    try {
      if (await tryReuseReport(p, tier)) {
        console.log(`[motor-auto] pedido ${p.id} LISTO (reutilizado, sin re-correr fuentes)`);
        await notifyReady(p, tier);
        return;
      }
    } catch (e) {
      console.warn('[dedup] verificación falló, regenero:', (e as Error).message);
    }
  }
  const job: Job = { id: newId(), plate: p.placa, sources, results: [], percent: 0, current: sources[0] ?? 'sunarp', step: 'auto', done: false, cancelled: false, concurrency: tier === 'BASIC' ? BASIC_CONCURRENCY : CONCURRENCY };
  jobs.set(job.id, job);
  currentAutoJobId = job.id;
  try {
    await runJob(job);
    // REINTENTO: fusiona las fuentes REUSADAS (las buenas del reporte previo) con las re-corridas,
    // para que el reporte publicado quede completo aunque el job solo corriera las fallidas.
    if (reuse.length) {
      const have = new Set(job.results.map((r) => normSrc(r.source)));
      for (const r of reuse) if (!have.has(normSrc(r.source))) job.results.push(r);
    }
    const ok = job.results.filter((r) => r.status === 'ENCONTRADO' || r.status === 'SIN_REGISTRO').length;
    // Degradación elegante: solo es ERROR si NINGUNA fuente respondió. Si el job se pasó de
    // tiempo (job.error) pero algunas fuentes SÍ respondieron, publicamos el reporte PARCIAL
    // en vez de descartar todo → el cliente igual recibe identidad/SOAT/etc. que sí salieron.
    if (ok === 0) {
      await queue.setError(p.id, job.error ?? 'ninguna fuente respondió');
      console.log(`[motor-auto] pedido ${p.id} ERROR${job.error ? ` (${job.error})` : ''}`);
      recordClientOutcome(p, job.results, job.error ?? 'ninguna fuente respondió');
    } else {
      // Publica el reporte en Supabase ANTES de marcar el pedido 'listo'. Si se hiciera al revés,
      // habría una carrera: `generating` pasa a false (pedido listo) pero el reporte aún no está
      // publicado → la web recibe el stub vacío y muestra "Generar consulta gratis" (y deja de
      // sondear). Publicando primero, cuando `generating` cae a false el reporte YA está visible.
      try {
        let report = toWebReport(p.placa, job.results, new Date().toISOString(), String(p.id));
        // ULTRA: análisis con IA sobre el reporte completo (recomendación + banderas + precio).
        if (tier === 'ULTRA') {
          const ia = await analyzeReportWithAI(report);
          if (ia) {
            const at = new Date().toISOString();
            report = attachIaSection(report, ia, at);
            // Valorización: precio base de la IA + bandas de km + ajustes por condición del reporte.
            report = attachValuationSection(report, ia, at, new Date().getFullYear());
            console.log(`[ia] análisis IA agregado a ${p.placa} · veredicto=${ia.verdict}${ia.valuation?.baseMax ? ` · base ~S/${ia.valuation.baseMax}` : ''}`);
          }
        }
        const pub = await publishReport(p.placa, report, { userId: p.userId ?? null, pedidoId: String(p.id) });
        console.log(`[reportes] publicado para ${p.placa}: ${pub ? 'sí' : 'no (¿Supabase sin configurar?)'}`);
      } catch (e) { console.warn('[reportes] transform/publish falló:', (e as Error).message); }
      await queue.setDone(p.id, join(plateDir(p.placa), 'reporte.json'));
      console.log(`[motor-auto] pedido ${p.id} LISTO${job.error ? ` (PARCIAL: ${job.error})` : ''} (${ok}/${job.results.length} fuentes)`);
      recordClientOutcome(p, job.results);
      // Entrega al cliente: correo + WhatsApp con el enlace del reporte listo.
      await notifyReady(p, tier);
      if (N8N_WEBHOOK) {
        try {
          await safeFetch(N8N_WEBHOOK, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ plate: p.placa, whatsapp: p.whatsapp, email: p.email, results: job.results, at: new Date().toISOString() }) }, { timeoutMs: 30_000 });
          await queue.setDelivered(p.id);
          console.log(`[motor-auto] pedido ${p.id} ENTREGADO (n8n)`);
        } catch (e) { console.warn('[motor-auto] entrega n8n falló:', (e as Error).message); }
      }
    }
  } catch (e) {
    await queue.setError(p.id, (e as Error).message);
    recordClientOutcome(p, job.results, (e as Error).message);
  } finally {
    currentAutoJobId = null;
    setTimeout(() => jobs.delete(job.id), 60000);
  }
}

/** Publica + entrega un pedido del LOTE (ULTRA agrega IA + valorización). Espejo del cierre de processPedido. */
async function finalizeJob(p: Pedido, job: OrchJob): Promise<void> {
  // MEMORIA: fusiona las fuentes REUSADAS (del reporte anterior, dentro del TTL) con las re-corridas,
  // para que el reporte final quede completo aunque el job solo haya corrido las fuentes fallidas.
  const reused = reuseResults.get(job.id);
  if (reused && reused.length) {
    const have = new Set(job.results.map((r) => normSrc(r.source)));
    for (const r of reused) if (!have.has(normSrc(r.source))) job.results.push(r);
    reuseResults.delete(job.id);
  }
  const ok = job.results.filter((r) => r.status === 'ENCONTRADO' || r.status === 'SIN_REGISTRO').length;
  if (ok === 0) {
    // Sin publicar (no hay nada bueno), pero sí el snapshot de esta generación: sin él, la consola y el
    // chequeo de salud no sabrían POR QUÉ cayó cada fuente.
    const snap = String(job.id).replace(/[^a-zA-Z0-9_-]/g, '');
    if (snap) await writeFile(join(plateDir(p.placa), `reporte-${snap}.json`), JSON.stringify({ plate: p.placa, generatedAt: new Date().toISOString(), results: job.results }, null, 2), 'utf8').catch(() => {});
    await queue.setError(p.id, 'ninguna fuente respondió'); console.log(`[motor-lote] ${p.placa} ERROR (ninguna fuente respondió)`);
    recordClientOutcome(p, job.results, 'ninguna fuente respondió');
    return;
  }
  try {
    let report = toWebReport(p.placa, job.results, new Date().toISOString(), job.id);
    if (job.tier === 'ULTRA') {
      const ia = await analyzeReportWithAI(report);
      if (ia) {
        const at = new Date().toISOString();
        report = attachIaSection(report, ia, at);
        report = attachValuationSection(report, ia, at, new Date().getFullYear());
      }
    }
    await publishReport(p.placa, report, { userId: p.userId ?? null, pedidoId: job.id });
    const payload = JSON.stringify({ plate: p.placa, generatedAt: new Date().toISOString(), results: job.results }, null, 2);
    await writeFile(join(plateDir(p.placa), 'reporte.json'), payload, 'utf8'); // "vivo" = la última generación
    // SNAPSHOT por pedido: congela las fuentes de ESTA generación → la consola puede mostrar las fuentes
    // de una generación anterior al seleccionarla (antes solo se veía la más reciente, compartían reporte.json).
    const snap = String(job.id).replace(/[^a-zA-Z0-9_-]/g, '');
    if (snap) await writeFile(join(plateDir(p.placa), `reporte-${snap}.json`), payload, 'utf8').catch(() => {});
  } catch (e) { console.warn('[reportes] transform/publish falló:', (e as Error).message); }
  // MEMORIA: si fue un reúso parcial de un reporte NO propio del cliente, respeta el mínimo (~1 min) antes
  // de entregarlo. Si el re-correr ya tardó ≥ el mínimo, no espera nada.
  const rd = reuseDelayByJob.get(job.id);
  if (rd) {
    reuseDelayByJob.delete(job.id);
    const pad = rd.ms - (Date.now() - rd.at);
    if (pad > 0) { console.log(`[memoria] ${p.placa}: espera ${Math.round(pad / 1000)}s extra (mínimo de reúso)`); await sleep(pad); }
  }
  await queue.setDone(p.id, join(plateDir(p.placa), 'reporte.json'));
  await notifyReady(p, job.tier);
  recordClientOutcome(p, job.results);
}

/**
 * Atiende un LOTE de pedidos (≥2) juntos: historial en 2 hilos SPRL + fuentes ligeras
 * transpuestas (reúso de navegador), con tope de carriles por RAM. Entrega cada reporte apenas
 * su pedido tiene TODAS sus fuentes (ASAP), sin esperar al resto del lote. Aplica reúso (dedup)
 * por placa antes de correr. `engineBusy` sigue serializando: un lote a la vez.
 */
async function processBatch(pedidos: Pedido[]): Promise<void> {
  console.log(`[motor-lote] ${pedidos.length} pedidos: ${pedidos.map((p) => p.placa).join(', ')}`);
  const pedidoById = new Map<string, Pedido>();
  const orchJobs: OrchJob[] = [];
  for (const p of pedidos) {
    const tier = (p.tier as string) ?? 'PRO';
    pedidoById.set(String(p.id), p);
    const force = forceReprocess.delete(String(p.id)) || esActualizacion(p);
    let sources = tier === 'BASIC' ? BASIC_SOURCES : activeAuto();
    if (esReintento(p)) {
      // REINTENTO del usuario: SOLO los errores del reporte guardado (salta el dedup por dueño).
      const plan = await planErrorRetry(p.placa).catch(() => null);
      if (plan && !plan.rerun.length) {
        console.log(`[reintento] ${p.placa}: sin fuentes reparables → entrega tal cual`);
        await queue.setDone(p.id, join(plateDir(p.placa), 'reporte.json')); await notifyReady(p, tier); continue;
      }
      if (plan) {
        sources = plan.rerun;
        reuseResults.set(String(p.id), plan.reuse); // finalizeJob fusiona reusadas + re-corridas
        console.log(`[reintento] ${p.placa}: re-corro SOLO errores [${sources.join(',')}] · reuso ${plan.reuse.length}`);
      }
    } else if (!force) {
      try {
        if (await tryReuseReport(p, tier)) { console.log(`[motor-lote] ${p.placa} reutilizado (sin re-correr)`); await notifyReady(p, tier); continue; }
      } catch (e) { console.warn('[dedup] verificación falló, regenero:', (e as Error).message); }
    }
    orchJobs.push({ id: String(p.id), plate: p.placa, tier, sources: [...sources], outDir: plateDir(p.placa), results: [], percent: 0, done: false });
  }
  if (!orchJobs.length) return; // todos reutilizados
  for (const j of orchJobs) { batchJobs.set(j.id, j); await mkdir(plateDir(j.plate), { recursive: true }).catch(() => {}); }
  try {
    await orchestrateBatch(orchJobs, {
      laneConcurrency: LANE_CONCURRENCY,
      lanes: buildBatchLanes({ captchaApiKey: KEY, captchaProvider: PROVIDER, headless: true }),
      onJobDone: async (job) => {
        const p = pedidoById.get(job.id)!;
        console.log(`[motor-lote] ${p.placa} LISTO (${job.results.length}/${job.sources.length} fuentes)`);
        await finalizeJob(p, job);
      },
    });
  } catch (e) { console.warn('[motor-lote] orquestación falló:', (e as Error).message); }
  finally {
    for (const j of orchJobs) setTimeout(() => batchJobs.delete(j.id), 60000);
    killEngineChrome(); // libera RAM al final del lote (el pool de historial cierra sus propios Chrome)
  }
}

/**
 * Bucle del motor automático: si está encendido y libre, reclama un LOTE (FIFO, atómico). 1 pedido
 * → ruta single de siempre; ≥2 → motor por lotes (2 hilos historial + ligeras transpuestas).
 */
function startRunner(): void {
  setInterval(() => {
    if (!autoEngine || engineBusy) return;
    engineBusy = true; // toma el lock sincrónicamente para evitar carreras con /api/run
    void (async () => {
      try {
        // ¿Hay algo pendiente? (lectura, no reclama todavía).
        if (!(await queue.next())) return;
        // Ventana de agrupación: deja que los pedidos casi-simultáneos se acumulen antes de reclamar
        // → entran al MISMO lote y corren en paralelo (en vez de que el primero arranque solo).
        if (BATCH_WINDOW_MS > 0) await new Promise((r) => setTimeout(r, BATCH_WINDOW_MS));
        const batch = await queue.claimBatch(BATCH_MAX);
        if (batch.length === 0) return;
        if (batch.length === 1) await processPedido(batch[0]!); // ya está 'procesando' (claim)
        else await processBatch(batch);
      } catch (e) { console.warn('[motor-auto] ciclo:', (e as Error).message); }
      finally { engineBusy = false; }
    })();
  }, 5000);
}

// ── MOTOR CONTINUO: pipeline de vida larga + dispatcher que reclama sin frontera de lote ─────────
let pipeline: Pipeline | null = null;
let dispatching = false; // evita solapar dos bucles de claim (como engineBusy, pero solo para el claim)
const contJobs = new Map<string, PipelineJob>();     // pedidos en vuelo (para la consola multi-barra)
const contPedidoById = new Map<string, Pedido>();    // id → Pedido (para finalizeJob)

/** Construye (perezoso) el pipeline continuo: pool de historial persistente + carril ligero. Se
 *  arma la 1ª vez que el motor está encendido y hay trabajo; los Chrome SPRL quedan calientes. */
function getPipeline(): Pipeline {
  if (pipeline) return pipeline;
  const cont = buildContinuousLanes({ captchaApiKey: KEY, captchaProvider: PROVIDER, headless: true, lightConcurrency: ENGINE_LIGHT_CONCURRENCY });
  pipeline = new Pipeline({
    lanes: cont.lanes,
    onSubmit: cont.armGates, // re-arma los gates (combustible + existencia) por corrida (no reusa señales viejas)
    jobTimeoutMs: JOB_TIMEOUT_MS, // historial colgado / ambos slots bloqueados → cierre parcial
    onProgress: (job) => { const j = contJobs.get(job.id); if (j) { j.results = job.results; j.percent = job.percent; } },
    onJobDone: async (job) => {
      const p = contPedidoById.get(job.id);
      try {
        if (p) { console.log(`[motor-cont] ${p.placa} LISTO (${job.results.length}/${job.sources.length} fuentes)`); await finalizeJob(p, job); }
      } finally {
        contPedidoById.delete(job.id);
        setTimeout(() => contJobs.delete(job.id), 60000);
      }
    },
  });
  console.log(`[motor-cont] pipeline continuo iniciado · maxInflight=${ENGINE_MAX_INFLIGHT} · light=${ENGINE_LIGHT_CONCURRENCY}`);
  return pipeline;
}

/**
 * Bucle del MOTOR CONTINUO: mientras haya cupo (inFlight < MAX), reclama pedidos DE A UNO y los
 * inyecta al pipeline SIN esperar a que terminen los anteriores. Aplica reúso (dedup) por placa.
 * Un pedido nuevo entra al pipeline apenas hay cupo → "encolar y atender casi de inmediato".
 */
function startContinuousRunner(): void {
  setInterval(() => {
    if (!autoEngine || dispatching) return;
    dispatching = true;
    void (async () => {
      const pl = getPipeline();
      while (autoEngine && pl.inFlight() < ENGINE_MAX_INFLIGHT) {
        const [p] = await queue.claimBatch(1); // claim atómico → ya queda 'procesando'
        if (!p) break;
        const tier = (p.tier as string) ?? 'PRO';
        const force = forceReprocess.delete(String(p.id)) || esActualizacion(p);
        const fullSources = tier === 'BASIC' ? BASIC_SOURCES : activeAuto();
        let jobSources: string[] = [...fullSources];
        let reuse: OperatorSourceResult[] = [];
        let reuseJobDelay = 0; // padding a respetar en finalizeJob si el reúso parcial termina en <1 min
        if (esReintento(p)) {
          // REINTENTO del usuario: SOLO los errores del reporte guardado. Salta memoria y dedup por
          // dueño (ambos devolverían el reporte cacheado con los MISMOS errores — justo lo reportado).
          const plan = await planErrorRetry(p.placa).catch(() => null);
          if (plan && !plan.rerun.length) {
            console.log(`[reintento] ${p.placa}: sin fuentes reparables (errores solo del relay GNV o ninguno) → entrega tal cual`);
            await queue.setDone(p.id, join(plateDir(p.placa), 'reporte.json')); await notifyReady(p, tier); continue;
          }
          if (plan) { jobSources = plan.rerun; reuse = plan.reuse; console.log(`[reintento] ${p.placa}: re-corro SOLO errores [${jobSources.join(',')}] · reuso ${reuse.length}`); }
          else console.log(`[reintento] ${p.placa}: sin reporte previo → corrida completa`);
        } else if (memoryEnabled && !force) {
          // MEMORIA ON y NO es "Re-generar": reúso parcial por fuente (solo re-corre las fallidas/faltantes).
          // force ⇒ el operador pidió datos FRESCOS explícitamente → salta también la memoria (antes la
          // rama de memoria ignoraba force y "Re-generar" devolvía fuentes cacheadas dentro del TTL).
          const plan = await planMemoryReuse(p.placa, fullSources).catch(() => null);
          if (plan) {
            const reuseDelay = await reuseDelayFor(p).catch(() => 0);
            if (!plan.rerun.length) {
              // Reúso COMPLETO: entrega directa, pero para un cliente respeta el mínimo (perceived-work).
              if (reuseDelay > 0) { console.log(`[memoria] ${p.placa}: reúso completo → espera ${Math.round(reuseDelay / 1000)}s (reporte no propio del usuario)`); await sleep(reuseDelay); }
              console.log(`[memoria] ${p.placa}: todo fresco (<${memoryTtlH}h) → reúso completo, 0 re-corridas`);
              // ULTRA: el reporte publicado puede ser de un PRO (sin IA). Se re-arma con las fuentes reusadas
              // y pasa por finalizeJob → análisis IA + valorización + publicación (antes se entregaba sin IA).
              if (tier === 'ULTRA') {
                await finalizeJob(p, { id: String(p.id), plate: p.placa, tier, sources: [...fullSources], outDir: plateDir(p.placa), results: [...plan.reuse], percent: 100, done: true });
                continue;
              }
              await queue.setDone(p.id, join(plateDir(p.placa), 'reporte.json')); await notifyReady(p, tier); continue;
            }
            jobSources = plan.rerun; reuse = plan.reuse; reuseJobDelay = reuseDelay;
            console.log(`[memoria] ${p.placa}: reuso ${reuse.length} · re-corro [${jobSources.join(',')}]${reuseDelay > 0 ? ` · min ${Math.round(reuseDelay / 1000)}s` : ''}`);
          }
        } else if (!force) {
          try {
            if (await tryReuseReport(p, tier)) { console.log(`[motor-cont] ${p.placa} reutilizado (sin re-correr)`); await notifyReady(p, tier); continue; }
          } catch (e) { console.warn('[dedup] verificación falló, regenero:', (e as Error).message); }
        }
        const job: PipelineJob = { id: String(p.id), plate: p.placa, tier, sources: [...jobSources], outDir: plateDir(p.placa), results: [], percent: 0, done: false };
        if (reuse.length) reuseResults.set(job.id, reuse);
        if (reuseJobDelay > 0) reuseDelayByJob.set(job.id, { at: Date.now(), ms: reuseJobDelay });
        await mkdir(plateDir(p.placa), { recursive: true }).catch(() => {});
        contPedidoById.set(job.id, p);
        contJobs.set(job.id, job);
        if (!pl.submit(job)) {
          // Esa placa ya está en vuelo (otra corrida en curso) → suelto el claim y la re-encolo.
          console.log(`[motor-cont] ${p.placa} ya en vuelo → re-encolo`);
          contPedidoById.delete(job.id); contJobs.delete(job.id); reuseResults.delete(job.id);
          await queue.requeue(p.id);
        }
      }
    })().catch((e) => console.warn('[motor-cont] ciclo:', (e as Error).message)).finally(() => { dispatching = false; });
  }, 2000);
}

// ── SALUD DIARIA DE FUENTES ─────────────────────────────────────────────────────────────────────
// Cada día (desde la hora configurada, hora de Lima) encola las placas TESTIGO como pedidos PRO por la
// ruta real del motor (sin memoria ni dedup), espera a que terminen y evalúa cada fuente + la
// infraestructura (motor, llave Supabase, Chromium de Playwright, saldo CapSolver, relay FISE).
// Guarda el resultado para la consola y avisa por correo (Resend) y/o webhook.
interface HealthCfg { enabled: boolean; hour: number; plates: string[] }
const normPlates = (v: unknown): string[] => [...new Set((Array.isArray(v) ? v : String(v ?? '').split(','))
  .map((s) => String(s).toUpperCase().replace(/[^A-Z0-9]/g, '')).filter((s) => s.length >= 5 && s.length <= 8))].slice(0, 5);
let healthCfg: HealthCfg = metaGet<HealthCfg>('health_cfg') ?? {
  enabled: true, hour: Math.min(23, Math.max(0, Number(process.env.HEALTH_HOUR ?? 6))), plates: normPlates(process.env.HEALTH_PLATES ?? ''),
};
let healthCurrent: HealthRun | null = null;
const HEALTH_WAIT_MS = Math.max(10 * 60_000, Number(process.env.HEALTH_TIMEOUT_MS ?? 60 * 60_000));
const HEALTH_MIN_BALANCE = Number(process.env.HEALTH_MIN_BALANCE ?? 3);

/**
 * Relays residenciales de FISE (PC = principal, celular = respaldo): un renglón por equipo con su estado
 * y, si está caído, CÓMO reactivarlo (`fix`). FISE solo falla si NINGUNO late. Sin el token del relay
 * en los comandos: el correo de salud sale del VPS y el token vive en cada equipo (config local).
 */
const RELAY_ACTIVAR: Record<string, string> = {
  pc: 'En la PC (PowerShell, carpeta del proyecto): powershell -ExecutionPolicy Bypass -File tools\\fise-relay-pc.ps1   · estado: ... -File tools\\fise-relay-pc.ps1 -Estado',
  celular: 'En el celular (Termux): sh ~/.termux/boot/fise-relay   · instalación desde cero: curl -fsSL https://raw.githubusercontent.com/kocheluis/Consulta-placa/main/tools/fise-relay-setup.sh | sh -s -- http://IP-DEL-VPS:3011 TOKEN',
};
function relayHealthChecks(): InfraCheck[] {
  const st = fiseRelayStatus() as { enabled?: boolean; alive?: boolean; active?: string | null; relays?: Array<{ id: string; label: string; prio: number; alive: boolean; lastSeenAgoS: number; done: number; fails: number }> };
  if (!st.enabled) return [{ id: 'relay', label: 'Relay FISE', severity: 'warn', detail: 'FISE_RELAY_TOKEN sin configurar → FISE fallará', fix: 'placape-ops fise-token' }];
  const conocidos = new Map((st.relays ?? []).map((r) => [r.id, r]));
  // Siempre se listan los dos equipos esperados (aunque uno nunca haya conectado), más cualquier otro.
  const ids = [...new Set(['pc', 'celular', ...conocidos.keys()])];
  const out: InfraCheck[] = ids.map((id) => {
    const r = conocidos.get(id);
    const nombre = r?.label ?? (id === 'pc' ? 'PC de casa' : id === 'celular' ? 'Celular' : id);
    const rol = (r?.prio ?? (id === 'pc' ? 1 : 2)) === 1 ? 'principal' : 'respaldo';
    const label = `Relay FISE · ${nombre} (${rol})`;
    if (r?.alive) {
      const uso = st.active === id ? 'atendiendo FISE' : 'en espera';
      return { id: `relay-${id}`, label, severity: 'ok', detail: `latiendo · ${uso} · ${r.done} ok / ${r.fails} fallas` };
    }
    const hace = r ? `sin señal hace ${Math.max(1, Math.round(r.lastSeenAgoS / 60))} min` : 'nunca conectó';
    return { id: `relay-${id}`, label, severity: 'warn', detail: hace, fix: RELAY_ACTIVAR[id] };
  });
  if (!st.alive) out.unshift({ id: 'relay', label: 'Relay FISE', severity: 'warn', detail: 'ningún relay de respaldo late (ni PC ni celular): FISE depende solo de la consulta directa del VPS' });
  return out;
}

async function infraChecks(): Promise<InfraCheck[]> {
  const out: InfraCheck[] = [];
  out.push(autoEngine
    ? { id: 'motor', label: 'Motor automático', severity: 'ok', detail: 'encendido' }
    : { id: 'motor', label: 'Motor automático', severity: 'fail', detail: 'APAGADO: los pedidos de clientes no se atienden (consola → encender motor)' });
  const kind = supabaseKeyKind(process.env.SUPABASE_SERVICE_ROLE_KEY ?? '');
  if (queue.kind !== 'supabase') {
    out.push({ id: 'cola', label: 'Cola Supabase', severity: 'fail', detail: 'el motor usa la cola LOCAL (sqlite): faltan SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY en placape.env → no ve los pedidos de la web' });
  } else if (kind === 'publica') {
    out.push({ id: 'cola', label: 'Cola Supabase', severity: 'fail', detail: 'la llave es la anon/publishable: RLS bloquea la cola (historial vacío, inserts 42501). Usa la service_role o sb_secret_' });
  } else {
    try {
      await queue.history(1);
      out.push({ id: 'cola', label: 'Cola Supabase', severity: kind === 'service' ? 'ok' : 'warn', detail: kind === 'service' ? 'conectada (service_role)' : 'conectada, pero no reconozco el tipo de llave' });
    } catch (e) { out.push({ id: 'cola', label: 'Cola Supabase', severity: 'fail', detail: `no responde: ${(e as Error).message.slice(0, 160)}` }); }
  }
  try {
    out.push(existsSync(chromium.executablePath())
      ? { id: 'chromium', label: 'Chromium de Playwright', severity: 'ok', detail: 'instalado' }
      : { id: 'chromium', label: 'Chromium de Playwright', severity: 'fail', detail: 'NO instalado → SAT/Callao/MTC/SBS/APESEG caen al instante. Arreglo: cd /root/app && npx playwright install --with-deps chromium' });
  } catch (e) { out.push({ id: 'chromium', label: 'Chromium de Playwright', severity: 'fail', detail: (e as Error).message.slice(0, 160) }); }
  if (PROVIDER === 'capsolver') {
    try {
      const r = await fetch('https://api.capsolver.com/getBalance', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientKey: KEY }), signal: AbortSignal.timeout(15_000) });
      const j = await r.json() as { errorId?: number; balance?: number; errorDescription?: string };
      if (j.errorId) out.push({ id: 'captcha', label: 'Saldo CapSolver', severity: 'fail', detail: `la API rechaza la llave: ${j.errorDescription ?? j.errorId}` });
      else {
        const b = Number(j.balance ?? 0);
        out.push({ id: 'captcha', label: 'Saldo CapSolver', severity: b < HEALTH_MIN_BALANCE ? 'warn' : 'ok',
          detail: `US$ ${b.toFixed(2)}${b < HEALTH_MIN_BALANCE ? ` (bajo el mínimo de US$ ${HEALTH_MIN_BALANCE}: recarga)` : ''}` });
      }
    } catch (e) { out.push({ id: 'captcha', label: 'Saldo CapSolver', severity: 'warn', detail: `no pude consultar: ${(e as Error).message.slice(0, 120)}` }); }
  }
  out.push(...relayHealthChecks());
  return out;
}

async function lastLines(plate: string, src: string, n: number): Promise<string[]> {
  try { return (await readFile(join(plateDir(plate), `${src}.log`), 'utf8')).trim().split('\n').slice(-n).map((l) => l.slice(0, 200)); }
  catch { return []; }
}

/** Resultados de la generación de ESE pedido: su snapshot, o el reporte vivo si es posterior al arranque. */
async function resultsOfPedido(placa: string, id: string, since: number): Promise<OperatorSourceResult[] | null> {
  const snap = id.replace(/[^a-zA-Z0-9_-]/g, '');
  for (const f of [`reporte-${snap}.json`, 'reporte.json']) {
    try {
      const j = JSON.parse(await readFile(join(plateDir(placa), f), 'utf8')) as { generatedAt?: string; results?: OperatorSourceResult[] };
      if (f === 'reporte.json' && !(Date.parse(j.generatedAt ?? '') >= since)) continue;
      return j.results ?? null;
    } catch { /* siguiente */ }
  }
  return null;
}

/** Correo al operador por Resend. `to` vacío o sin RESEND_API_KEY → no-op. */
async function sendOpsMail(tag: string, to: string[], mail: { subject: string; text: string; html: string }): Promise<boolean> {
  if (!process.env.RESEND_API_KEY || !to.length) return false;
  try {
    const r = await fetch('https://api.resend.com/emails', { method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.HEALTH_ALERT_FROM ?? 'PlacaPe Salud <no-reply@placape.pe>', to, subject: mail.subject, text: mail.text, html: mail.html }),
      signal: AbortSignal.timeout(20_000) });
    console.log(`[${tag}] correo → HTTP ${r.status}`);
    return r.ok;
  } catch (e) { console.warn(`[${tag}] correo falló:`, (e as Error).message); return false; }
}
const emailList = (v: string | undefined): string[] => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/** Aviso urgente al celular del operador por un bot de Telegram (gratis; no gasta cupo de correo).
 *  Sin TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID → no-op. Texto plano, recortado al tope de Telegram. */
const TELEGRAM_ON = (): boolean => !!(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);
async function sendTelegram(tag: string, text: string): Promise<boolean> {
  if (!TELEGRAM_ON()) return false;
  let ok = false;
  for (const chat of emailList(process.env.TELEGRAM_CHAT_ID)) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({ chat_id: chat, text: text.length > 3900 ? `${text.slice(0, 3900)}\n…(sigue en el correo/consola)` : text, disable_web_page_preview: true }) });
      console.log(`[${tag}] telegram → HTTP ${r.status}`);
      ok = ok || r.ok;
    } catch (e) { console.warn(`[${tag}] telegram falló:`, (e as Error).name); } // sin .message: puede traer la URL con el token
  }
  return ok;
}

async function sendHealthAlert(run: HealthRun): Promise<void> {
  const mail = renderHealthEmail(run);
  const onlyIssues = process.env.HEALTH_EMAIL_ONLY_ON_ISSUES === '1';
  if (!(onlyIssues && run.overall === 'ok')) await sendOpsMail('salud', emailList(process.env.HEALTH_ALERT_EMAIL), mail);
  // Telegram solo si hay algo que atender (el detalle completo va en el correo y en la consola).
  if (run.overall !== 'ok') {
    const rem = run.remediation ? remediationText(run.remediation) : [];
    await sendTelegram('salud', [mail.subject, '', ...rem].join('\n').trim());
  }
  if (process.env.HEALTH_WEBHOOK_URL) {
    try {
      await fetch(process.env.HEALTH_WEBHOOK_URL, { method: 'POST', signal: AbortSignal.timeout(15_000), headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'daily', ...run, subject: mail.subject, text: mail.text }) });
    } catch (e) { console.warn('[salud] webhook falló:', (e as Error).message); }
  }
}

// ── ALARMAS DE CLIENTE ──────────────────────────────────────────────────────────────────────────
// Cada pedido de un cliente (todo lo que no sea 'operador') deja su resultado de entrega. Si el cliente
// recibió un reporte con fuentes en ERROR —o ninguno— se avisa al operador: lo fatal al instante, el
// resto agrupado en una ventana (una caída de portal no dispara 20 correos). Se guardan para el diario.
const ALERT_WINDOW_MS = Math.max(60_000, Number(process.env.ALERT_WINDOW_MIN ?? 5) * 60_000);
const ALERT_MAX_PER_HOUR = Math.max(1, Number(process.env.ALERT_MAX_PER_HOUR ?? 6));
const ALERTS_ON = process.env.CLIENT_ALERTS !== '0';
const CONSOLE_URL = process.env.CONSOLE_URL ?? '';
const alertBuffer: ClientOutcome[] = [];
const alertSentAt: number[] = [];

function recordClientOutcome(p: Pedido, results: OperatorSourceResult[], fatalMsg?: string): void {
  if (!isClientOrigin(p.origin)) return;
  try {
    const o = outcomeOf(p, results, new Date().toISOString(), fatalMsg);
    const hist = metaGet<ClientOutcome[]>('client_outcomes') ?? [];
    hist.unshift(o);
    const cutoff = Date.now() - 8 * 86_400_000;
    metaSet('client_outcomes', hist.filter((x) => Date.parse(x.at) >= cutoff).slice(0, 600));
    const lvl = levelOf(o);
    if (lvl !== 'ok') {
      console.log(`[alarma] ${o.placa} ${o.tier} ${o.origin}: ${lvl === 'critico' ? 'SIN REPORTE' : `${o.failed.length}/${o.total} con error (${o.failed.map((f) => f.source).join(',')})`}`);
      if (ALERTS_ON) alertBuffer.push(o);
    }
  } catch (e) { console.warn('[alarma] no pude registrar la entrega:', (e as Error).message); }
}

async function flushClientAlerts(): Promise<void> {
  const now = Date.now();
  while (alertSentAt.length && now - alertSentAt[0]! > 3_600_000) alertSentAt.shift();
  if (!shouldFlush(alertBuffer, now, ALERT_WINDOW_MS, alertSentAt.length, ALERT_MAX_PER_HOUR)) return;
  const batch = alertBuffer.splice(0, alertBuffer.length);
  const mail = renderClientAlertEmail(batch, CONSOLE_URL || undefined);
  alertSentAt.push(now);
  const to = emailList(process.env.ALERT_EMAIL ?? process.env.HEALTH_ALERT_EMAIL);
  const mailed = await sendOpsMail('alarma', to, mail);
  const pinged = await sendTelegram('alarma', `${mail.subject}\n\n${mail.text}`);
  const sent = mailed || pinged;
  const hook = process.env.ALERT_WEBHOOK_URL ?? process.env.HEALTH_WEBHOOK_URL;
  if (hook) {
    try {
      await fetch(hook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({ kind: 'client-alert', subject: mail.subject, text: mail.text, outcomes: batch }) });
    } catch (e) { console.warn('[alarma] webhook falló:', (e as Error).message); }
  }
  if (!sent && !hook) console.warn(`[alarma] ${batch.length} alarma(s) sin canal: configura RESEND_API_KEY + ALERT_EMAIL/HEALTH_ALERT_EMAIL o TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID`);
}
setInterval(() => { void flushClientAlerts().catch((e) => console.warn('[alarma] flush:', (e as Error).message)); }, 30_000);

// ── AUDITORÍA DE SEGURIDAD DEL VPS (para el reporte diario; solo Linux) ───────────────────────────
// Comandos FIJOS (sin entrada externa). `|| true` en cada uno: un comando ausente no rompe el resto.
const SEC_ALLOWED_PORTS = (process.env.SEC_ALLOWED_PORTS ?? `22,${process.env.FISE_RELAY_PORT ?? 3011}`).split(',').map(Number).filter(Boolean);
const OPS_LOG = '/var/log/placape-ops.log';
function sh(cmd: string, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve) => {
    execFile('bash', ['-c', cmd], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (_e, stdout) => resolve(String(stdout ?? '')));
  });
}
async function collectSecurityRaw(): Promise<SecurityRaw> {
  const envFile = process.env.OPERATOR_ENV_FILE ?? '/root/placape.env';
  const journal = "journalctl -u ssh -u sshd --since '24 hours ago' --no-pager -q 2>/dev/null";
  const [sshdT, ufw, f2b, failed, accepted, ss, keys, disk, upd, unatt, envMode, pm2] = await Promise.all([
    sh("sshd -T 2>/dev/null | grep -Ei '^(passwordauthentication|permitrootlogin) ' || true"),
    sh('ufw status 2>/dev/null | head -1 || true'),
    sh('systemctl is-active fail2ban 2>/dev/null || true'),
    sh(`${journal} | grep -cE 'Failed password|Invalid user' || true`),
    sh(`${journal} | grep -E 'Accepted ' | tail -100 || true`),
    sh('ss -tlnH 2>/dev/null || true'),
    sh(`for f in /root/.ssh/authorized_keys /home/*/.ssh/authorized_keys; do [ -f "$f" ] || continue; u=$(stat -c %U "$f"); ssh-keygen -lf "$f" 2>/dev/null | awk -v u="$u" '{c=""; for(i=3;i<NF;i++) c=c" "$i; print u":"$2 c}'; done || true`),
    sh("df -P / | awk 'NR==2{gsub(\"%\",\"\",$5); print $5}' || true"),
    sh("apt-get -s -o Debug::NoLocking=1 upgrade 2>/dev/null | grep -c '^Inst .*-security' || true", 60_000),
    sh('systemctl is-enabled unattended-upgrades 2>/dev/null || true'),
    sh(`stat -c %a ${JSON.stringify(envFile)} 2>/dev/null || true`),
    sh('pm2 jlist 2>/dev/null || true'),
  ]);
  const raw: SecurityRaw = {
    sshdT, ufw, fail2ban: f2b, failedSsh24h: Number(failed.trim()) || 0, acceptedLogins: parseAccepted(accepted),
    listening: ss, allowedPublicPorts: SEC_ALLOWED_PORTS,
    keysNow: keys.split('\n').map((s) => s.trim()).filter(Boolean),
    keysBaseline: metaGet<string[]>('ssh_keys_baseline'),
    diskPct: Number(disk.trim()) || undefined, securityUpdates: Number(upd.trim()) || 0, unattended: unatt.trim(),
    rebootRequired: existsSync('/var/run/reboot-required'), envMode: envMode.trim() || undefined,
  };
  if (!raw.keysBaseline && raw.keysNow?.length) metaSet('ssh_keys_baseline', raw.keysNow);
  try {
    const procs = JSON.parse(pm2 || '[]') as Array<{ name: string; pm2_env?: { status?: string; restart_time?: number; cron_restart?: string } }>;
    const prev = metaGet<Record<string, number>>('pm2_restarts') ?? {};
    const nowR: Record<string, number> = {};
    raw.pm2RestartsDelta = {};
    for (const p of procs) {
      nowR[p.name] = p.pm2_env?.restart_time ?? 0;
      raw.pm2RestartsDelta[p.name] = Math.max(0, nowR[p.name]! - (prev[p.name] ?? nowR[p.name]!));
    }
    // Un proceso que corre por cron (p. ej. sprl-keepalive: --cron-restart y --no-autorestart) queda "stopped"
    // entre corridas POR DISEÑO: no es una caída.
    raw.pm2Down = procs.filter((p) => p.pm2_env?.status !== 'online' && !(p.pm2_env?.status === 'stopped' && p.pm2_env?.cron_restart))
      .map((p) => `${p.name} (${p.pm2_env?.status ?? '?'})`);
    metaSet('pm2_restarts', nowR);
  } catch { /* sin pm2 */ }
  try {
    const since = Date.now() - 86_400_000;
    raw.opsCalls24h = (await readFile(OPS_LOG, 'utf8')).split('\n').filter((l) => Date.parse(l.slice(0, 25)) >= since).length;
  } catch { /* sin acceso de Claude instalado */ }
  return raw;
}
async function securityChecks(): Promise<InfraCheck[]> {
  if (process.platform !== 'linux') return [];
  try { return evaluateSecurity(await collectSecurityRaw()); }
  catch (e) { return [{ id: 'sec-err', label: 'Auditoría de seguridad', severity: 'warn', detail: `no corrió: ${(e as Error).message.slice(0, 160)}` }]; }
}

async function runHealthCheck(trigger: HealthRun['trigger']): Promise<HealthRun> {
  const since = Date.now();
  const run: HealthRun = { trigger, startedAt: new Date(since).toISOString(), plates: [...healthCfg.plates], pedidos: [], infra: [], sources: [], overall: 'ok', headline: 'en curso…' };
  healthCurrent = run;
  try {
    run.infra = await infraChecks();
    const queueOk = !run.infra.some((c) => c.id === 'cola' && c.severity === 'fail');
    if (!run.plates.length) run.note = 'Sin placas testigo: solo se chequeó la infraestructura (configúralas en la consola → Salud de fuentes).';
    else if (!autoEngine) run.note = 'Motor apagado: no se corrieron las placas testigo (no se atenderían).';
    else if (!queueOk) run.note = 'La cola Supabase no funciona: no se pudieron encolar las placas testigo.';
    else {
      for (const placa of run.plates) {
        try {
          const p = await queue.enqueue({ placa, tier: 'PRO', origin: 'operador' });
          forceReprocess.add(String(p.id)); // datos frescos: con memoria/dedup el chequeo no probaría nada
          run.pedidos.push({ placa, id: String(p.id), estado: 'pendiente' });
        } catch (e) { run.infra.push({ id: `encolar-${placa}`, label: `Encolar ${placa}`, severity: 'fail', detail: (e as Error).message.slice(0, 160) }); }
      }
      console.log(`[salud] ${trigger}: ${run.pedidos.length} placa(s) testigo encoladas (${run.pedidos.map((x) => x.placa).join(',')})`);
      const final = new Set(['listo', 'entregado', 'error']);
      while (run.pedidos.some((x) => !final.has(x.estado)) && Date.now() - since < HEALTH_WAIT_MS) {
        await sleep(30_000);
        try {
          const hist = await queue.history(300);
          for (const x of run.pedidos) { const h = hist.find((q) => String(q.id) === x.id); if (h) x.estado = h.estado; }
        } catch { /* reintenta en la próxima vuelta */ }
      }
      const pend = run.pedidos.filter((x) => !final.has(x.estado));
      if (pend.length) run.note = `Sin terminar tras ${Math.round(HEALTH_WAIT_MS / 60_000)} min: ${pend.map((x) => `${x.placa} (${x.estado})`).join(', ')}`;
      const byPlate = await Promise.all(run.pedidos.map(async (x) => ({ placa: x.placa, results: await resultsOfPedido(x.placa, x.id, since) })));
      run.sources = evaluateSources(byPlate, activeAuto());
      for (const s of run.sources) {
        const first = s.errors[0];
        if (first && s.verdict !== 'ok') s.logTail = await lastLines(first.placa, s.source, 4);
      }
    }
  } catch (e) {
    run.note = `el chequeo se interrumpió: ${(e as Error).message}`;
  }
  run.finishedAt = new Date().toISOString();
  run.security = await securityChecks();
  run.clients = summarizeClients(metaGet<ClientOutcome[]>('client_outcomes') ?? [], Date.now() - 86_400_000);
  run.headline = headlineOf(overallDaily({ infra: run.infra, sources: run.sources }), run.infra, run.sources);
  run.overall = overallDaily(run);
  console.log(`[salud] ${run.overall.toUpperCase()} · ${run.headline}`);
  try {
    metaSet('health_last', run);
    const hist = metaGet<Array<Record<string, unknown>>>('health_history') ?? [];
    hist.unshift({ at: run.startedAt, overall: run.overall, headline: run.headline, v: Object.fromEntries(run.sources.map((s) => [s.source, s.verdict])) });
    metaSet('health_history', hist.slice(0, 30));
  } finally { healthCurrent = null; }
  if (REMEDIATE_ON) {
    try {
      await remediateAfterHealth(run);
      metaSet('health_last', run);
      const hist = metaGet<Array<Record<string, unknown>>>('health_history') ?? [];
      if (hist[0] && hist[0].at === run.startedAt) {
        hist[0] = { at: run.startedAt, overall: run.overall, headline: run.headline, v: Object.fromEntries(run.sources.map((s) => [s.source, s.verdict])) };
        metaSet('health_history', hist);
      }
    } catch (e) { console.warn('[mantenimiento] falló:', (e as Error).message); }
  }
  await sendHealthAlert(run);
  return run;
}

// ── MANTENIMIENTO AUTOMÁTICO (agente de mantenimiento, niveles 1 y 3) ─────────────────────────────
// Tras el chequeo: reinicia procesos pm2 caídos (lista blanca), clasifica cada fuente que falló, prueba si
// su portal responde desde el VPS y la REINTENTA (ronda inmediata + otra tras HEALTH_REMEDIATE_GAP_MIN).
// Lo que se recupera se marca "recuperada"; lo que no, va al correo con la causa probable y qué hacer.
// En SERIE y con la placa testigo: no compite con los pedidos de clientes. HEALTH_REMEDIATE=0 lo apaga.
const REMEDIATE_ON = process.env.HEALTH_REMEDIATE !== '0';
const REMEDIATE_ROUNDS = Math.min(3, Math.max(0, Number(process.env.HEALTH_REMEDIATE_RETRIES ?? 2)));
const REMEDIATE_GAP_MS = Math.max(60_000, Number(process.env.HEALTH_REMEDIATE_GAP_MIN ?? 15) * 60_000);
const PM2_HEALABLE = new Set(['xvfb', 'sprl-keepalive']); // nunca 'operador' (es este mismo proceso)

async function probeUrl(url: string): Promise<RemediationProbe> {
  const t0 = Date.now();
  try {
    const r = await fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    return { url, reachable: r.status < 500, detail: `HTTP ${r.status} en ${Date.now() - t0} ms` };
  } catch (e) {
    const err = e as Error & { cause?: { code?: string; message?: string } };
    const code = String(err.cause?.code ?? err.cause?.message ?? err.message);
    // Portales del Estado con cadena TLS incompleta: el servidor SÍ responde (los scrapers lo toleran).
    if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/i.test(code)) return { url, reachable: true, detail: 'responde (certificado incompleto)' };
    return { url, reachable: false, detail: code.slice(0, 80) };
  }
}

async function healPm2(): Promise<RemediationAction[]> {
  if (process.platform !== 'linux') return [];
  const out: RemediationAction[] = [];
  type Proc = { name: string; pm2_env?: { status?: string; cron_restart?: string } };
  const list = async (): Promise<Proc[]> => JSON.parse((await sh('pm2 jlist 2>/dev/null || true')) || '[]') as Proc[];
  try {
    for (const p of await list()) {
      const st = p.pm2_env?.status;
      if (st === 'online' || !PM2_HEALABLE.has(p.name)) continue;
      if (st === 'stopped' && p.pm2_env?.cron_restart) continue; // de cron: detenido entre corridas por diseño
      await sh(`pm2 restart ${p.name} 2>&1 || true`, 30_000); // nombre de la lista blanca, sin entrada externa
      await sleep(5_000);
      const after = (await list()).find((x) => x.name === p.name)?.pm2_env?.status;
      out.push({ label: `Reinicio de ${p.name}`, ok: after === 'online', detail: `estaba ${st ?? '?'} → ahora ${after ?? '?'}` });
    }
  } catch (e) { out.push({ label: 'Revisión de procesos pm2', ok: false, detail: (e as Error).message.slice(0, 120) }); }
  return out;
}

async function remediateAfterHealth(run: HealthRun): Promise<void> {
  const rem: Remediation = { startedAt: new Date().toISOString(), items: [], actions: [] };
  run.remediation = rem;
  rem.actions.push(...await healPm2());

  for (const src of run.sources.filter((x) => x.verdict === 'falla' || x.verdict === 'intermitente')) {
    const e = src.errors[0];
    if (!e) continue;
    const text = `${e.summary}\n${(src.logTail ?? []).join('\n')}`;
    const kind = classifyFailure(text);
    const url = firstUrl(text);
    const item: RemediationItem = { source: src.source, placa: e.placa, kind, attempts: [], fixed: false,
      probe: url && kind === 'portal-caido' ? await probeUrl(url) : null };
    rem.items.push(item);
  }
  if (rem.items.length) console.log(`[mantenimiento] ${rem.items.length} fuente(s) a reintentar: ${rem.items.map((i) => `${i.source}(${i.kind})`).join(', ')}`);

  for (let round = 1; round <= REMEDIATE_ROUNDS; round++) {
    const pending = rem.items.filter((i) => !i.fixed);
    if (!pending.length) break;
    if (round > 1) await sleep(REMEDIATE_GAP_MS);
    for (const it of pending) {
      const at = new Date().toISOString();
      try {
        const r = await runSingleSource(it.placa, it.source, baseOpts(it.placa, it.source));
        const ok = r.status === 'ENCONTRADO' || r.status === 'SIN_REGISTRO';
        it.attempts.push({ at, ok, status: r.status, summary: String(r.summary ?? '').slice(0, 200) });
        if (ok) it.fixed = true;
        else if (it.kind === 'desconocido') it.kind = classifyFailure(String(r.summary ?? ''));
      } catch (err) {
        it.attempts.push({ at, ok: false, status: 'ERROR', summary: (err as Error).message.slice(0, 200) });
      }
      console.log(`[mantenimiento] ronda ${round} · ${it.source}: ${it.fixed ? 'RECUPERADA' : 'sigue fallando'}`);
    }
  }

  for (const it of rem.items.filter((i) => i.fixed)) {
    const row = run.sources.find((x) => x.source === it.source);
    if (row && row.verdict !== 'ok') { row.recoveredFrom = row.verdict; row.verdict = 'ok'; }
  }
  rem.finishedAt = new Date().toISOString();
  run.headline = headlineOf(overallDaily({ infra: run.infra, sources: run.sources }), run.infra, run.sources);
  run.overall = overallDaily(run);
  const left = rem.items.filter((i) => !i.fixed).length;
  console.log(`[mantenimiento] fin · ${rem.items.length - left}/${rem.items.length} recuperadas · ${rem.actions.length} acción(es) · ${run.overall.toUpperCase()}`);
}

function startHealthScheduler(): void {
  setInterval(() => {
    if (!healthCfg.enabled || healthCurrent) return;
    const now = Date.now();
    if (!shouldRunDaily(now, healthCfg.hour, metaGet<string>('health_last_day'))) return;
    metaSet('health_last_day', limaDateKey(now)); // se marca ANTES de correr: un reinicio a medias no lo duplica
    void runHealthCheck('diario').catch((e) => { healthCurrent = null; console.warn('[salud] falló:', (e as Error).message); });
  }, 60_000);
}

function readBody(req: import('node:http').IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
  });
}
const sendJson = (res: import('node:http').ServerResponse, code: number, obj: unknown) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
};

/**
 * Persiste un RETRY exitoso: reemplaza el resultado de esa fuente en el `reporte.json` de la placa
 * y RE-PUBLICA el reporte del usuario, preservando IA/valorización ya calculadas (para no re-correr
 * la IA). Así el reintento "pisa" el error tanto en la consola (al refrescar) como en el reporte del cliente.
 */
async function mergeRetryIntoReport(plate: string, result: OperatorSourceResult): Promise<void> {
  const norm = (s: string) => s.toLowerCase().replace(/_/g, '-');
  const file = join(plateDir(plate), 'reporte.json');
  let raw: { generatedAt?: string; results?: OperatorSourceResult[] } = {};
  try { raw = JSON.parse(await readFile(file, 'utf8')) as typeof raw; } catch { /* reporte.json nuevo */ }
  const results = raw.results ?? [];
  const i = results.findIndex((r) => norm(r.source) === norm(result.source));
  if (i >= 0) results[i] = result; else results.push(result);
  const generatedAt = raw.generatedAt ?? new Date().toISOString();
  await mkdir(plateDir(plate), { recursive: true }).catch(() => {});
  await writeFile(file, JSON.stringify({ plate, generatedAt, results }, null, 2), 'utf8');

  // Re-publica: reconstruye desde los resultados y CONSERVA IA/VALORIZACION del reporte vivo.
  const existing = await fetchReport(plate);
  let report = toWebReport(plate, results, generatedAt, existing?.pedidoId ?? String(Date.now()));
  if (existing?.report) {
    const keep = (k: unknown) => k === SectionKind.IA || k === SectionKind.VALORIZACION;
    const preserved = existing.report.sections.filter((s) => keep(s.kind) && s.status === SectionStatus.AVAILABLE);
    if (preserved.length) {
      const kinds = new Set(preserved.map((s) => s.kind));
      report = { ...report, sections: [...report.sections.filter((s) => !kinds.has(s.kind)), ...preserved] };
    }
  }
  await publishReport(plate, report, { userId: existing?.userId ?? null, pedidoId: existing?.pedidoId ?? null });
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
    const path = url.pathname;

    if (path === '/' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(HTML);
    }
    if (path === '/api/sources' && req.method === 'GET') return sendJson(res, 200, OPERATOR_SOURCES);
    // Relay residencial de FISE (celular Termux, ver operator/fise-relay.ts): el worker hace
    // polling aquí con su token (env FISE_RELAY_TOKEN; sin él los endpoints quedan deshabilitados).
    if (path === '/api/fise-relay/next' && req.method === 'GET') {
      const r = relayNext(url.searchParams.get('token') ?? req.headers['x-relay-token'], relayMeta(url));
      return sendJson(res, r.code, r.body);
    }
    if (path === '/api/fise-relay/result' && req.method === 'POST') {
      const body = await readBody(req);
      const r = relayResult(url.searchParams.get('token') ?? req.headers['x-relay-token'] ?? body.token, body, relayMeta(url));
      return sendJson(res, r.code, r.body);
    }
    if (path === '/api/fise-relay/status' && req.method === 'GET') return sendJson(res, 200, fiseRelayStatus());
    // Fuentes activas del motor automático (elegibles desde la consola). GET → catálogo + activas;
    // POST {sources:[ids]} → fija el override (vacío = volver al default AUTO_SOURCES). Solo afecta PRO/ULTRA.
    if (path === '/api/auto-sources' && req.method === 'GET') {
      return sendJson(res, 200, { all: OPERATOR_SOURCES, active: activeAuto(), default: AUTO_SOURCES, overridden: !!autoSourcesOverride });
    }
    if (path === '/api/auto-sources' && req.method === 'POST') {
      const body = await readBody(req);
      const arr = Array.isArray(body.sources) ? [...new Set((body.sources as unknown[]).map((s) => String(s)))].filter(Boolean) : [];
      autoSourcesOverride = arr.length ? arr : null;
      metaSet('auto_sources_override', autoSourcesOverride);
      console.log(`[motor] fuentes activas → ${autoSourcesOverride ? autoSourcesOverride.join(',') : '(default) ' + AUTO_SOURCES.join(',')}`);
      return sendJson(res, 200, { active: activeAuto(), overridden: !!autoSourcesOverride });
    }
    // Memoria (reúso parcial por fuente). GET → estado; POST {enabled,ttlHours} → fija y persiste.
    if (path === '/api/memory' && req.method === 'GET') {
      return sendJson(res, 200, { enabled: memoryEnabled, ttlHours: memoryTtlH, options: [24, 36, 48, 60], horasCobro: horasCobro(), plazoPublicado });
    }
    if (path === '/api/memory' && req.method === 'POST') {
      const body = await readBody(req);
      if (typeof body.enabled === 'boolean') { memoryEnabled = body.enabled; metaSet('memory_enabled', memoryEnabled); }
      if (body.ttlHours != null) { memoryTtlH = Math.max(1, Number(body.ttlHours) || 24); metaSet('memory_ttl_hours', memoryTtlH); }
      console.log(`[memoria] ${memoryEnabled ? 'ON' : 'OFF'} · TTL ${memoryTtlH}h`);
      await publicarPlazo();
      return sendJson(res, 200, { enabled: memoryEnabled, ttlHours: memoryTtlH, horasCobro: horasCobro(), plazoPublicado });
    }

    // Salud diaria de fuentes: estado/último resultado, configuración (placas testigo + hora) y corrida manual.
    if (path === '/api/health' && req.method === 'GET') {
      return sendJson(res, 200, {
        cfg: healthCfg, running: healthCurrent, last: metaGet('health_last'), history: metaGet('health_history') ?? [],
        relays: relayHealthChecks(),
        alerts: { email: !!(process.env.RESEND_API_KEY && process.env.HEALTH_ALERT_EMAIL), webhook: !!process.env.HEALTH_WEBHOOK_URL, telegram: TELEGRAM_ON(),
          client: ALERTS_ON && (TELEGRAM_ON() || !!(process.env.RESEND_API_KEY && (process.env.ALERT_EMAIL || process.env.HEALTH_ALERT_EMAIL))) },
        clients24h: summarizeClients(metaGet<ClientOutcome[]>('client_outcomes') ?? [], Date.now() - 86_400_000),
      });
    }
    // Entregas a clientes recientes (las con problema primero) + alarmas aún en la ventana de agrupado.
    if (path === '/api/alerts' && req.method === 'GET') {
      const all = metaGet<ClientOutcome[]>('client_outcomes') ?? [];
      return sendJson(res, 200, { pending: alertBuffer, recent: all.filter((o) => levelOf(o) !== 'ok').slice(0, 100) });
    }
    // El dueño confirma que las llaves SSH actuales son legítimas (nueva línea base de la auditoría).
    if (path === '/api/health/accept-keys' && req.method === 'POST') {
      if (process.platform !== 'linux') return sendJson(res, 400, { error: 'solo en el VPS' });
      const raw = await collectSecurityRaw();
      metaSet('ssh_keys_baseline', raw.keysNow ?? []);
      console.log(`[seguridad] línea base de llaves SSH aceptada: ${(raw.keysNow ?? []).length} llave(s)`);
      return sendJson(res, 200, { ok: true, keys: raw.keysNow ?? [] });
    }
    if (path === '/api/health/config' && req.method === 'POST') {
      const body = await readBody(req);
      healthCfg = {
        enabled: typeof body.enabled === 'boolean' ? body.enabled : healthCfg.enabled,
        hour: body.hour != null ? Math.min(23, Math.max(0, Math.floor(Number(body.hour) || 0))) : healthCfg.hour,
        plates: body.plates != null ? normPlates(body.plates) : healthCfg.plates,
      };
      metaSet('health_cfg', healthCfg);
      console.log(`[salud] config → ${healthCfg.enabled ? `diario ${healthCfg.hour}:00 Lima` : 'desactivado'} · placas ${healthCfg.plates.join(',') || '(ninguna)'}`);
      return sendJson(res, 200, { cfg: healthCfg });
    }
    if (path === '/api/health/test-telegram' && req.method === 'POST') {
      if (!TELEGRAM_ON()) return sendJson(res, 400, { error: 'Falta TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID en placape.env' });
      const ok = await sendTelegram('prueba', 'PlacaPe: mensaje de prueba. Las alarmas urgentes del motor llegarán a este chat.');
      return sendJson(res, ok ? 200 : 502, ok ? { ok: true } : { error: 'Telegram no aceptó el mensaje: revisa el token y el chat id' });
    }
    if (path === '/api/health/run' && req.method === 'POST') {
      if (healthCurrent) return sendJson(res, 409, { error: 'ya hay un chequeo de salud en curso' });
      void runHealthCheck('manual').catch((e) => { healthCurrent = null; console.warn('[salud] falló:', (e as Error).message); });
      return sendJson(res, 200, { ok: true });
    }

    // Motor automático: estado + encender/apagar (persistido en meta).
    if (path === '/api/engine' && req.method === 'GET') {
      const cj = currentAutoJobId ? jobs.get(currentAutoJobId) : null;
      const current = cj
        ? { jobId: cj.id, placa: cj.plate, percent: cj.percent, step: cj.step, source: cj.current, done: cj.done,
            // Estado por fuente (para el % de carga individual en la consola): hecha (su status),
            // corriendo (la actual) o en cola.
            sources: cj.sources.map((s) => {
              const r = cj.results.find((x) => x.source.toLowerCase().replace(/_/g, '-') === s);
              return { source: s, status: r ? r.status : (s === cj.current ? 'RUNNING' : 'PENDING') };
            }) }
        : null;
      // Tarjeta por pedido para la consola multi-barra: estado por fuente (✓ hecha / ⟳ corriendo / en cola).
      const cardOf = (plate: string, srcs: string[], results: OperatorSourceResult[], percent: number, running: string, jobId?: string, contMode = false) => ({
        jobId, placa: plate, percent,
        sources: srcs.map((s) => {
          const r = results.find((x) => x.source.toLowerCase().replace(/_/g, '-') === s);
          // Continuo: las fuentes aún sin resultado están corriendo/en-cola en el pool PARALELO → se
          // marcan RUNNING (muestran actividad en las barras). Batch/single: solo la 'current' corre.
          return { source: s, status: r ? r.status : ((contMode || s === running) ? 'RUNNING' : 'PENDING') };
        }),
      });
      // Pedidos EN PROCESO: los del lote (batchJobs) + los del motor continuo (contJobs) + el del
      // path single (si hay). Una barra por cada uno.
      const currentJobs = [
        ...[...batchJobs.values()].filter((j) => !j.done).map((j) => cardOf(j.plate, j.sources, j.results, j.percent, '')),
        ...[...contJobs.values()].filter((j) => !j.done).map((j) => cardOf(j.plate, j.sources, j.results, j.percent, '', j.id, true)),
        ...(cj ? [cardOf(cj.plate, cj.sources, cj.results, cj.percent, cj.current, cj.id)] : []),
      ];
      const busy = ENGINE_CONTINUOUS ? (pipeline?.inFlight() ?? 0) > 0 : engineBusy;
      // Ya NO se envía el token crudo al navegador (opción B): solo si hay secreto configurado.
      // El preview se firma por placa y bajo demanda en /api/preview-token.
      return sendJson(res, 200, { enabled: autoEngine, busy, queue: queue.kind, autoSources: activeAuto(), current, currentJobs, web: { base: WEB_REPORT_URL, hasToken: !!OPERATOR_PREVIEW_TOKEN } });
    }
    if (path === '/api/engine/toggle' && req.method === 'POST') {
      autoEngine = !autoEngine; metaSet('auto_engine_enabled', autoEngine);
      console.log(`[motor-auto] ${autoEngine ? 'ENCENDIDO' : 'APAGADO'} por el operador`);
      return sendJson(res, 200, { enabled: autoEngine });
    }
    // Cola: tablero (marquesina) + encolar pedido (lo usa la web/Supabase; aquí también para QA).
    if (path === '/api/pedidos' && req.method === 'GET') return sendJson(res, 200, await queue.board());
    // Historial de pedidos (todos los estados) para la tabla de la consola, enriquecido con el
    // "índice" del reporte VIVO de cada placa (id + fecha de generación + si ESTE pedido lo produjo).
    // Así el operador ve qué versión del reporte está publicada aunque regenerar sobrescriba la fila.
    if (path === '/api/pedidos/history' && req.method === 'GET') {
      const list = await queue.history(2000);
      const meta = await fetchReportsMeta(list.map((p) => p.placa));
      const enriched = list.map((p) => {
        const m = meta.get(String(p.placa).toUpperCase().replace(/[^A-Z0-9]/g, ''));
        return {
          ...p,
          reportId: m?.reportId ?? null,
          reportGeneratedAt: m?.generatedAt ?? null,
          // ¿El reporte publicado para esta placa lo generó ESTE pedido? (marca la fila "viva").
          isLiveReport: !!m?.pedidoId && String(m.pedidoId) === String(p.id),
        };
      });
      return sendJson(res, 200, enriched);
    }
    // Métricas del dashboard: lista de "eventos" (un pedido = un evento) derivada de la cola +
    // el reporte.json de cada placa (para saber qué fuentes fallaron). El front hace el bucketing,
    // KPIs, heatmap, conversión, etc. NOTA: `fails` sale del ÚLTIMO reporte de la placa (proxy) hasta
    // que se persista un resumen por pedido (sources_summary). Cache 30s (el escaneo de disco es caro).
    if (path === '/api/metrics' && req.method === 'GET') {
      if (metricsCache && Date.now() - metricsCache.at < 30_000) return sendJson(res, 200, metricsCache.data);
      const list = await queue.history(3000);
      const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
      const placas = [...new Set(list.map((p) => norm(String(p.placa))))];
      const failMap = new Map<string, string[]>();
      await Promise.all(placas.map(async (pl) => {
        try {
          const raw = JSON.parse(await readFile(join(plateDir(pl), 'reporte.json'), 'utf8')) as { results?: OperatorSourceResult[] };
          failMap.set(pl, (raw.results ?? []).filter((r) => r.status === 'ERROR').map((r) => r.source.toLowerCase().replace(/_/g, '-')));
        } catch { /* placa sin reporte.json todavía */ }
      }));
      const events = list.map((p) => {
        const pl = norm(String(p.placa));
        const ts = p.createdAt ? Date.parse(p.createdAt) : Date.now();
        const st = p.startedAt ? Date.parse(p.startedAt) : 0;
        const fin = p.finishedAt ? Date.parse(p.finishedAt) : 0;
        const dur = st && fin && fin > st ? Math.round((fin - st) / 1000) : 0;
        const origin = String(p.origin ?? 'servicio').toLowerCase() === 'operador' ? 'operador' : 'servicio';
        const user = origin === 'operador' ? 'operador (consola)' : String(p.email || p.userId || p.whatsapp || '—');
        return { ts, placa: pl, tier: p.tier ?? 'PRO', origin, user, estado: p.estado, dur, fails: failMap.get(pl) ?? [] };
      });
      metricsCache = { at: Date.now(), data: { events, generatedAt: new Date().toISOString() } };
      return sendJson(res, 200, metricsCache.data);
    }
    // ESTADÍSTICAS AGREGADAS (sin PII: ni correos, ni placas, ni titulares) de todas las consultas
    // registradas → para publicar cifras reales (p. ej. el cierre de la marcha blanca) y para `placape-ops stats`.
    // Hallazgos = sobre la ÚLTIMA generación (reporte.json) de cada placa distinta consultada.
    if (path === '/api/stats' && req.method === 'GET') {
      const list = await queue.history(20000);
      const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
      const count = <T,>(arr: T[], key: (x: T) => string) => arr.reduce<Record<string, number>>((m, x) => { const k = key(x); m[k] = (m[k] ?? 0) + 1; return m; }, {});
      const ts = list.map((p) => (p.createdAt ? Date.parse(p.createdAt) : 0)).filter(Boolean).sort((a, b) => a - b);
      const durs = list.map((p) => (p.startedAt && p.finishedAt ? (Date.parse(p.finishedAt) - Date.parse(p.startedAt)) / 1000 : 0)).filter((d) => d > 0).sort((a, b) => a - b);
      const placas = [...new Set(list.map((p) => norm(String(p.placa))))];
      const clientes = new Set(list.filter((p) => String(p.origin ?? '') !== 'operador').map((p) => String(p.userId || p.email || p.whatsapp || '')).filter(Boolean));
      // HALLAZGOS desde los reportes PUBLICADOS en Supabase (sobreviven a la reconstrucción del VPS; el disco no).
      const pubs = await fetchPublishedReports().catch(() => [] as Report[]);
      const hallPub = { reportes: pubs.length, papeletas: 0, ordenCaptura: 0, gravamenVigente: 0, siniestro: 0, alertaRobo: 0, cambioMotor: 0, historialConBanderas: 0, conAlgunaAlerta: 0, conAnalisisIa: 0 };
      for (const rep of pubs) {
        const sec = (k: string) => rep.sections?.find((x) => x.kind === k && x.status === 'AVAILABLE');
        const pl = (k: string) => (sec(k)?.payload ?? {}) as Record<string, unknown>;
        const actos = ((pl('HISTORIAL').events ?? []) as Array<{ acciones?: Array<{ act?: unknown }> }>).flatMap((e) => (e.acciones ?? []).map((a) => String(a.act ?? '')));
        const flags = (pl('HISTORIAL').flags ?? {}) as Record<string, unknown>;
        const f = {
          papeletas: Number(pl('PAPELETAS').total) > 0,
          ordenCaptura: Boolean(pl('CAPTURA').hasCapture),
          gravamenVigente: Boolean(pl('GRAVAMENES').hasLiens),
          siniestro: Boolean(pl('SINIESTRALIDAD').hasSiniestro) || Boolean(pl('SINIESTRALIDAD').perdidaTotal),
          alertaRobo: Boolean(rep.vehicle?.stolenAlert),
          cambioMotor: actos.some((a) => /cambio de motor|rectificaci[oó]n de (no.?s*)?motor/i.test(a)),
          historialConBanderas: Object.values(flags).some(Boolean),
        };
        for (const [k, v] of Object.entries(f)) if (v) { const h = hallPub as Record<string, number>; h[k] = (h[k] ?? 0) + 1; }
        if (Object.values(f).some(Boolean)) hallPub.conAlgunaAlerta++;
        if (sec('IA')) hallPub.conAnalisisIa++;
      }
      const hall = { conReporte: 0, papeletas: 0, ordenCaptura: 0, garantiaSigm: 0, remateSiniestro: 0, creditoGnv: 0, historialConBanderas: 0, conAlgunaAlerta: 0 };
      const fuenteOk: Record<string, { ok: number; total: number }> = {};
      await Promise.all(placas.map(async (pl) => {
        let rs: OperatorSourceResult[];
        try { rs = (JSON.parse(await readFile(join(plateDir(pl), 'reporte.json'), 'utf8')) as { results?: OperatorSourceResult[] }).results ?? []; } catch { return; }
        if (!rs.length) return;
        hall.conReporte++;
        const id = (r: OperatorSourceResult) => r.source.toLowerCase().replace(/_/g, '-');
        const found = (rx: RegExp) => rs.some((r) => rx.test(id(r)) && r.status === 'ENCONTRADO');
        const f = {
          papeletas: found(/papeletas/), ordenCaptura: found(/captura/), garantiaSigm: found(/sigm/),
          remateSiniestro: found(/superbid/), creditoGnv: found(/fise/),
          historialConBanderas: rs.some((r) => /historial/.test(id(r)) && r.status === 'ENCONTRADO' && !/sin banderas/i.test(String(r.summary ?? ''))),
        };
        for (const [k, v] of Object.entries(f)) if (v) { const h = hall as Record<string, number>; h[k] = (h[k] ?? 0) + 1; }
        if (Object.values(f).some(Boolean)) hall.conAlgunaAlerta++;
        for (const r of rs) { const s = (fuenteOk[id(r)] ??= { ok: 0, total: 0 })!; s.total++; if (r.status === 'ENCONTRADO' || r.status === 'SIN_REGISTRO') s.ok++; }
      }));
      const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : 0);
      return sendJson(res, 200, {
        generatedAt: new Date().toISOString(),
        periodo: { desde: ts[0] ? new Date(ts[0]).toISOString() : null, hasta: ts.length ? new Date(ts[ts.length - 1]!).toISOString() : null },
        pedidos: { total: list.length, posibleTope: list.length >= 1000 && list.length % 1000 === 0, porEstado: count(list, (p) => String(p.estado)), porNivel: count(list, (p) => String(p.tier ?? 'PRO')), porOrigen: count(list, (p) => String(p.origin ?? 'servicio')) },
        placasDistintas: placas.length,
        clientesDistintos: clientes.size,
        duracionSeg: durs.length ? { mediana: Math.round(durs[Math.floor(durs.length / 2)]!), p90: Math.round(durs[Math.floor(durs.length * 0.9)]!) } : null,
        hallazgos: { ...hallPub, pctConAlgunaAlerta: pct(hallPub.conAlgunaAlerta, hallPub.reportes) },
        // Del disco del VPS (solo las generaciones posteriores a su reconstrucción).
        hallazgosDisco: { ...hall, pctConAlgunaAlerta: pct(hall.conAlgunaAlerta, hall.conReporte) },
        exitoPorFuente: Object.fromEntries(Object.entries(fuenteOk).sort().map(([k, v]) => [k, `${pct(v.ok, v.total)}% (${v.ok}/${v.total})`])),
      });
    }
    // Resultados crudos de un pedido (reporte.json de su placa) para ver fuentes + logs. Con `id` →
    // el SNAPSHOT de esa generación (reporte-<id>.json); sin id → el reporte.json vivo (última generación).
    if (path === '/api/pedido-report' && req.method === 'GET') {
      const placa = (url.searchParams.get('placa') ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!placa) return sendJson(res, 400, { error: 'falta placa' });
      const id = (url.searchParams.get('id') ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
      if (id) {
        try { const t = await readFile(join(plateDir(placa), `reporte-${id}.json`), 'utf8'); return sendJson(res, 200, JSON.parse(t)); }
        catch { /* generación anterior a esta feature (sin snapshot) → cae al vivo, marcado stale */ }
      }
      try {
        const txt = await readFile(join(plateDir(placa), 'reporte.json'), 'utf8');
        return sendJson(res, 200, id ? { ...JSON.parse(txt), stale: true } : JSON.parse(txt));
      } catch { return sendJson(res, 200, { plate: placa, results: [], missing: true }); }
    }
    // Reporte NORMALIZADO (lo que ve el cliente): aplica toWebReport a los resultados crudos.
    if (path === '/api/pedido-webreport' && req.method === 'GET') {
      const placa = (url.searchParams.get('placa') ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!placa) return sendJson(res, 400, { error: 'falta placa' });
      try {
        const raw = JSON.parse(await readFile(join(plateDir(placa), 'reporte.json'), 'utf8')) as { generatedAt?: string; results?: OperatorSourceResult[] };
        const report = toWebReport(placa, raw.results ?? [], raw.generatedAt ?? new Date().toISOString(), placa);
        return sendJson(res, 200, report);
      } catch { return sendJson(res, 200, { missing: true }); }
    }
    // Token de preview FIRMADO y efímero (opción B) para incrustar el reporte del cliente en la
    // consola. El secreto no sale al navegador; solo esta firma con expiración, ligada a la placa.
    if (path === '/api/preview-token' && req.method === 'GET') {
      const placa = (url.searchParams.get('placa') ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!placa) return sendJson(res, 400, { error: 'falta placa' });
      return sendJson(res, 200, { token: signPreviewToken(placa), ttl: PREVIEW_TTL_SEC, base: WEB_REPORT_URL });
    }
    if (path === '/api/pedido' && req.method === 'POST') {
      const body = await readBody(req);
      const placa = String(body.placa ?? '').trim();
      if (!placa) return sendJson(res, 400, { error: 'falta placa' });
      // Nivel elegido en la consola (BASIC/PRO/ULTRA); default PRO. Decide las fuentes que corre el motor.
      const tier = ['BASIC', 'PRO', 'ULTRA'].includes(String(body.tier)) ? String(body.tier) : 'PRO';
      // Marca de origen: los pedidos creados en la consola son del OPERADOR (los de la web quedan
      // en 'servicio' por el DEFAULT de la columna). Permite distinguirlos en el historial.
      const p = await queue.enqueue({ placa, tier, whatsapp: String(body.whatsapp ?? '') || undefined, email: String(body.email ?? '') || undefined, origin: 'operador' });
      // "Nuevo pedido" de la consola fuerza datos FRESCOS SOLO si la memoria está OFF (así el operador ve
      // fresco por defecto). Con 🧠 Memoria ON, respeta el reúso —era el bug: la consola SIEMPRE forzaba,
      // así que la memoria nunca aplicaba a los pedidos del operador y "recalculaba todo". "Re-generar"
      // (requeue) sí sigue forzando siempre (regeneración explícita = fresco sí o sí).
      if (!memoryEnabled) forceReprocess.add(String(p.id));
      console.log(`[cola] pedido encolado ${p.id} · ${p.placa} · tier=${tier} · origen=operador`);
      return sendJson(res, 200, p);
    }
    // Re-generar un pedido existente: lo vuelve a 'pendiente' (el runner lo retoma si el motor está ON).
    if (path === '/api/pedido/requeue' && req.method === 'POST') {
      const body = await readBody(req);
      const id = body.id;
      if (id === undefined || id === null || id === '') return sendJson(res, 400, { error: 'falta id' });
      await queue.requeue(id as string | number);
      forceReprocess.add(String(id)); // re-generación manual → salta el reúso (datos frescos sí o sí)
      console.log(`[cola] pedido ${id} re-encolado por el operador (force: regenera sin reúso)`);
      return sendJson(res, 200, { ok: true });
    }

    // Inicia un job y devuelve su id (el progreso se sigue por SSE).
    if (path === '/api/run' && req.method === 'POST') {
      const body = await readBody(req);
      const plate = String(body.placa ?? '').trim();
      if (!plate) return sendJson(res, 400, { error: 'falta placa' });
      if (engineBusy) return sendJson(res, 409, { error: 'motor ocupado (otro reporte en curso), intenta en un momento' });
      const sources = Array.isArray(body.sources) && body.sources.length ? (body.sources as string[]) : ['sunarp'];
      const job: Job = { id: newId(), plate, sources, results: [], percent: 0, current: sources[0] ?? 'sunarp', step: 'iniciando…', done: false, cancelled: false };
      jobs.set(job.id, job);
      engineBusy = true;
      console.log(`[operador] run ${plate} (${sources.join(',')}) job=${job.id}`);
      void runJob(job).catch((e) => { job.error = (e as Error).message; job.done = true; }).finally(() => { engineBusy = false; });
      return sendJson(res, 200, { jobId: job.id });
    }

    // Progreso en vivo (Server-Sent Events).
    if (path.startsWith('/api/progress/') && req.method === 'GET') {
      const job = jobs.get(path.split('/').pop() ?? '');
      if (!job) return sendJson(res, 404, { error: 'job no encontrado' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      const send = () => res.write(`data: ${JSON.stringify({ percent: job.percent, current: job.current, step: job.step, results: job.results, done: job.done, cancelled: job.cancelled, error: job.error })}\n\n`);
      send();
      const iv = setInterval(() => {
        send();
        if (job.done) { clearInterval(iv); res.end(); setTimeout(() => jobs.delete(job.id), 60000); }
      }, 700);
      req.on('close', () => clearInterval(iv));
      return;
    }

    // Cancela un pedido en proceso. Single/lote: marca cancelado + mata el Chrome del motor.
    // CONTINUO: lo saca del pipeline SIN matar el Chrome (para no tumbar los demás pedidos ni la
    // sesión SPRL caliente) y lo marca 'error' en la cola. Las fuentes en curso terminan solas.
    if (path.startsWith('/api/cancel/') && req.method === 'POST') {
      const id = path.split('/').pop() ?? '';
      const job = jobs.get(id);
      if (job && !job.done) { job.cancelled = true; killEngineChrome(); console.log(`[operador] cancel job=${job.id}`); }
      const cj = contJobs.get(id);
      if (cj && !cj.done && pipeline) {
        pipeline.cancel(cj.plate);
        contJobs.delete(id); contPedidoById.delete(id);
        try { await queue.setError(id, 'cancelado por el operador'); } catch { /* noop */ }
        console.log(`[motor-cont] cancelado por el operador: ${cj.plate} (#${id})`);
      }
      return sendJson(res, 200, { cancelled: true });
    }

    if (path === '/api/retry' && req.method === 'POST') {
      const body = await readBody(req);
      const plate = String(body.placa ?? '').trim();
      const source = String(body.source ?? '').trim();
      if (!plate || !source) return sendJson(res, 400, { error: 'falta placa o source' });
      console.log(`[operador] retry ${plate} · ${source}`);
      const result = await runSingleSource(plate, source, baseOpts(plate, source));
      // Persiste el retry EXITOSO: pisa el error en reporte.json + RE-PUBLICA el reporte del usuario
      // (así el reintento "chanca" el error tanto en la consola como en el reporte del cliente).
      if (result.status === 'ENCONTRADO' || result.status === 'SIN_REGISTRO') {
        try { await mergeRetryIntoReport(plate, result); console.log(`[retry] ${plate}/${source} persistido + republicado`); }
        catch (e) { console.warn('[retry] persistencia falló:', (e as Error).message); }
      }
      return sendJson(res, 200, result);
    }

    if (path === '/api/send' && req.method === 'POST') {
      const body = await readBody(req);
      const payload = {
        plate: body.placa, whatsapp: body.whatsapp, email: body.email,
        sprl: body.sprl, precioCompra: body.precioCompra, results: body.results, at: new Date().toISOString(),
      };
      let sent = false;
      if (N8N_WEBHOOK) {
        try {
          const r = await safeFetch(N8N_WEBHOOK, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }, { timeoutMs: 30_000 });
          sent = r.ok;
          console.log(`[operador] enviado a n8n (${r.status})`);
        } catch (e) { console.warn('[operador] n8n falló:', (e as Error).message); }
      } else {
        console.log('[operador] N8N_WEBHOOK_URL no configurado → pedido marcado listo localmente');
      }
      return sendJson(res, 200, { sent, n8n: !!N8N_WEBHOOK });
    }

    if (path.startsWith('/log/') && req.method === 'GET') {
      const parts = path.split('/').filter(Boolean);
      const plate = (parts[1] ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      const id = (parts[2] ?? '').replace(/[^a-z0-9-]/gi, '');
      if (!plate || !id) return sendJson(res, 404, { error: 'no encontrado' });
      try {
        const buf = await readFile(join(OUT_BASE, plate, `${id}.log`));
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(buf);
      } catch { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('(sin log todavía)'); }
    }

    // PDF de un asiento de Síguelo guardado por el historial (<out>/<PLACA>/asientos/<título>.pdf). Solo
    // consola (escucha en 127.0.0.1): trae nombres/DNI de terceros → nunca se expone al cliente.
    if (path.startsWith('/asiento/') && req.method === 'GET') {
      const parts = path.split('/').filter(Boolean);
      const plate = (parts[1] ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      const file = (parts[2] ?? '').replace(/[^0-9-]/g, '');
      if (!plate || !/^\d{4}-\d+$/.test(file)) return sendJson(res, 404, { error: 'no encontrado' });
      try {
        const buf = await readFile(join(OUT_BASE, plate, 'asientos', `${file}.pdf`));
        res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${plate}-${file}.pdf"` });
        return res.end(buf);
      } catch { return sendJson(res, 404, { error: 'asiento no guardado' }); }
    }
    if (path.startsWith('/shot/') && req.method === 'GET') {
      const parts = path.split('/').filter(Boolean);
      const plate = (parts[1] ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      const file = (parts[2] ?? '').replace(/[^A-Za-z0-9._-]/g, '');
      if (!plate || !file.endsWith('.png')) return sendJson(res, 404, { error: 'no encontrado' });
      try {
        const buf = await readFile(join(OUT_BASE, plate, file));
        res.writeHead(200, { 'Content-Type': 'image/png' });
        return res.end(buf);
      } catch { return sendJson(res, 404, { error: 'screenshot no encontrado' }); }
    }

    sendJson(res, 404, { error: 'ruta no encontrada' });
  } catch (e) {
    console.error('[operador] error:', (e as Error).message);
    sendJson(res, 500, { error: (e as Error).message });
  }
});

// Si el puerto sigue ocupado por la instancia anterior (reinicio de pm2), sal con código
// !=0 para que pm2 reintente; no dejes el proceso colgado emitiendo 'error'.
server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[operador] puerto ${PORT} ocupado (la instancia anterior aún no soltó el puerto). Saliendo para que pm2 reintente.`);
    process.exit(1);
  }
  throw err;
});

// Apagado ordenado: al reiniciar/parar (pm2 manda SIGINT/SIGTERM) cierra el servidor
// —liberando el puerto al instante— y mata el Chrome del motor. Evita el EADDRINUSE.
let shuttingDown = false;
function shutdown(sig: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[operador] ${sig} recibido → cerrando servidor y Chrome…`);
  try { void pipeline?.close(); } catch { /* noop */ } // motor continuo: cierra canales → workers salen
  try { killEngineChrome(); } catch { /* noop */ }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref(); // forzar salida si close() se cuelga
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// Escucha SOLO en loopback: el panel no tiene auth propia, su seguridad ES el túnel SSH /
// el reverse proxy. (Acceso: ssh -L 3010:localhost:3010 root@VPS). No exponer al internet.
/** Libera el puerto matando el proceso HUÉRFANO que lo tenga (p. ej. un Node que `tsx` no cerró al
 *  reiniciar a mitad de pedido). Evita el crash-loop EADDRINUSE sin intervención manual. Best-effort:
 *  usa `ss` para hallar el PID y lo mata; si no hay `ss`, cae a `fuser`. Nunca se mata a sí mismo. */
function freePort(port: number): void {
  try {
    const out = execSync(`ss -ltnp 'sport = :${port}'`, { encoding: 'utf8' });
    const pids = [...new Set([...out.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1])))].filter((p) => p && p !== process.pid);
    for (const pid of pids) { console.warn(`[operador] puerto ${port} tomado por huérfano pid=${pid} → lo mato`); try { process.kill(pid, 'SIGKILL'); } catch { /* ya murió */ } }
  } catch { try { execSync(`fuser -k ${port}/tcp`); } catch { /* sin ss/fuser */ } }
}

let listenTries = 0;
const onListen = (): void => {
  console.log(`\n🛠  Panel del operador PlacaPe → http://localhost:${PORT}`);
  console.log(`   CapSolver: ${PROVIDER} · entrega n8n: ${N8N_WEBHOOK ? 'configurada' : 'sin webhook (modo local)'}`);
  console.log(`   Cola: ${queue.kind} · motor automático: ${autoEngine ? 'ENCENDIDO' : 'APAGADO'} · modo: ${ENGINE_CONTINUOUS ? `CONTINUO (maxInflight=${ENGINE_MAX_INFLIGHT})` : 'LOTES'} · fuentes auto: ${AUTO_SOURCES.join(',')}\n`);
  if (ENGINE_CONTINUOUS) startContinuousRunner(); else startRunner();
  startHealthScheduler();
  console.log(`   Salud de fuentes: ${healthCfg.enabled ? `diario desde las ${healthCfg.hour}:00 (Lima)` : 'desactivada'} · placas testigo: ${healthCfg.plates.join(',') || '(ninguna — configúralas en la consola)'}`);
};
// Auto-arreglo del EADDRINUSE: si el puerto quedó tomado por un huérfano (reinicio a mitad de pedido),
// lo libera y reintenta hasta 3 veces en vez de crash-loopear indefinidamente.
server.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EADDRINUSE' && listenTries < 3) {
    listenTries++;
    console.error(`[operador] EADDRINUSE en :${PORT} (intento ${listenTries}/3) → libero el puerto y reintento…`);
    freePort(PORT);
    setTimeout(() => server.listen(PORT, '127.0.0.1'), 1500);
  } else {
    console.error(`[operador] no pude escuchar en :${PORT}: ${e.message}`);
    process.exit(1);
  }
});
server.once('listening', onListen);
server.listen(PORT, '127.0.0.1');

// ── Listener PÚBLICO del relay FISE ─────────────────────────────────────────────────────────────
// El server principal bindea a loopback A PROPÓSITO (la consola no tiene login; se entra por túnel
// SSH / reverse proxy) — pero el celular del relay necesita alcanzar sus endpoints desde internet.
// Este segundo listener EXPONE SOLO /api/fise-relay/* (token obligatorio, ver fise-relay.ts) en
// 0.0.0.0:FISE_RELAY_PORT (default 3011). Solo se abre si FISE_RELAY_TOKEN está configurado; la
// consola y el resto de la API siguen inaccesibles desde afuera.
const RELAY_PORT = Number(process.env.FISE_RELAY_PORT ?? 3011);
if (process.env.FISE_RELAY_TOKEN) {
  const relayServer = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://localhost:${RELAY_PORT}`);
      if (url.pathname === '/api/fise-relay/next' && req.method === 'GET') {
        const r = relayNext(url.searchParams.get('token') ?? req.headers['x-relay-token'], relayMeta(url));
        return sendJson(res, r.code, r.body);
      }
      if (url.pathname === '/api/fise-relay/result' && req.method === 'POST') {
        const body = await readBody(req);
        const r = relayResult(url.searchParams.get('token') ?? req.headers['x-relay-token'] ?? body.token, body, relayMeta(url));
        return sendJson(res, r.code, r.body);
      }
      if (url.pathname === '/api/fise-relay/status' && req.method === 'GET') return sendJson(res, 200, fiseRelayStatus());
      return sendJson(res, 404, { error: 'solo /api/fise-relay/*' });
    } catch (e) { return sendJson(res, 500, { error: (e as Error).message }); }
  });
  let relayTries = 0;
  relayServer.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code === 'EADDRINUSE' && relayTries < 3) {
      relayTries++;
      console.error(`[fise-relay] EADDRINUSE en :${RELAY_PORT} (intento ${relayTries}/3) → libero y reintento…`);
      freePort(RELAY_PORT);
      setTimeout(() => relayServer.listen(RELAY_PORT, '0.0.0.0'), 1500);
    } else console.warn(`[fise-relay] no pude escuchar en :${RELAY_PORT}: ${e.message} (el relay queda sin listener público)`);
  });
  relayServer.once('listening', () => console.log(`[fise-relay] listener público en 0.0.0.0:${RELAY_PORT} (solo /api/fise-relay/*, token obligatorio)`));
  relayServer.listen(RELAY_PORT, '0.0.0.0');
}

const HTML = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Consola del operador · PlacaPe</title>
<style>
  :root{--azul:#2563EB;--teal:#0D9488;--bg:#EEF1F6;--card:#fff;--bd:#DCE2EC;--mut:#5D6B7E;--ok:#15803D;--err:#B91C1C;--warn:#B45309;--ink:#1F2733;--shadow:0 1px 2px rgba(24,39,75,.05),0 6px 18px rgba(24,39,75,.06)}
  *{box-sizing:border-box} body{margin:0;font:15px/1.5 system-ui,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--ink)}
  header{background:#fff;color:var(--ink);border-bottom:1px solid var(--bd);padding:12px 24px;display:flex;align-items:center;gap:11px;box-shadow:var(--shadow)}
  header .logo{width:28px;height:28px;border-radius:8px;background:linear-gradient(135deg,var(--teal),var(--azul));display:grid;place-items:center;font-size:15px;flex:0 0 auto}
  header b{font-size:16px;color:var(--ink)} header .sub{color:var(--mut);font-size:12.5px}
  main{max-width:1340px;margin:0 auto;padding:20px}
  .card,.ctlbar,.hleft,.hpanel,.panel,.mcard,.kpi,.schip,.ftbar,.mtbar{box-shadow:var(--shadow)}
  .row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
  input,textarea{font:inherit;padding:10px 12px;border:1px solid var(--bd);border-radius:10px;background:#fff}
  input#placa{font:600 18px ui-monospace,monospace;letter-spacing:2px;text-transform:uppercase;width:160px}
  button{font:600 14px inherit;padding:10px 16px;border:0;border-radius:10px;background:var(--azul);color:#fff;cursor:pointer}
  button.sec{background:#fff;color:var(--azul);border:1px solid var(--bd)}
  button.ok{background:var(--teal)} button.danger{background:#fff;color:var(--err);border:1px solid #FCA5A5} button:disabled{opacity:.5;cursor:not-allowed}
  .src{display:inline-flex;align-items:center;gap:6px;font-size:13px;color:var(--mut);margin-right:8px}
  .cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:12px;margin-top:16px}
  .card{background:var(--card);border:1px solid var(--bd);border-radius:12px;padding:14px}
  .card h3{margin:0 0 6px;font-size:15px} .badge{font:700 11px ui-monospace,monospace;padding:2px 8px;border-radius:999px}
  .b-ENCONTRADO{background:#DCFCE7;color:var(--ok)} .b-SIN_REGISTRO{background:#E2E8F0;color:#475569}
  .b-ERROR{background:#FEE2E2;color:var(--err)} .b-REQUIERE_DNI{background:#FEF3C7;color:var(--warn)}
  .sum{font-size:13px;color:#334155;margin:6px 0} .meta{font-size:12px;color:var(--mut)}
  .card img{width:100%;max-height:150px;object-fit:cover;object-position:top;border:1px solid var(--bd);border-radius:8px;margin-top:8px;cursor:zoom-in}
  .hpanel .card img{max-height:130px}
  .panel{background:var(--card);border:1px solid var(--bd);border-radius:12px;padding:16px;margin-top:18px}
  .panel h2{margin:0 0 10px;font-size:16px} textarea{width:100%;min-height:90px;font:13px ui-monospace,monospace}
  #log{font:12px ui-monospace,monospace;background:#0F172A;color:#cbd5e1;border-radius:10px;padding:10px;max-height:160px;overflow:auto;margin-top:14px;white-space:pre-wrap}
  label{display:block;font-size:12px;color:var(--mut);margin:8px 0 3px}
  .card.wide{grid-column:1/-1}
  .flag-banner{background:#FEE2E2;color:#B91C1C;font-weight:700;padding:8px 12px;border-radius:8px;margin:8px 0}
  .ok-banner{background:#DCFCE7;color:#15803D;font-weight:600;padding:8px 12px;border-radius:8px;margin:8px 0}
  .tl{margin:10px 0;border-left:3px solid var(--bd);padding-left:14px}
  .tl-i{margin:0 0 12px}
  .tl-d{font:700 12px ui-monospace,monospace;color:var(--azul)}
  .tl-b{font-size:13px;color:#334155}
  .tl-p{color:#0C6F64;font-weight:700}
  .tl-o{font-size:12px;color:var(--mut);margin-top:2px}
  .barwrap{height:12px;background:#E2E8F0;border-radius:999px;overflow:hidden;margin-top:10px}
  #bar{height:100%;width:0;background:linear-gradient(90deg,var(--teal),var(--azul));transition:width .4s ease}
  #prog .row{justify-content:space-between;align-items:center}
  #step{font-size:13px;color:var(--mut)} #pct{font:700 15px ui-monospace,monospace;color:var(--azul)}
  .ctlbar{background:var(--card);border:1px solid var(--bd);border-radius:12px;padding:12px 14px;margin-bottom:16px}
  .ctl-lbl{font-weight:700;margin-right:4px}
  .sw{min-width:104px} .sw.on{background:var(--ok)} .sw.off{background:#94A3B8}
  .ctlbar input{padding:8px 10px}
  .marquee{overflow:hidden;white-space:nowrap;background:#0F172A;color:#cbd5e1;border-radius:10px;padding:9px 0;margin-top:11px}
  .marquee .track{display:inline-block;padding-left:100%;animation:mq 28s linear infinite}
  .marquee:hover .track{animation-play-state:paused}
  @keyframes mq{from{transform:translateX(0)}to{transform:translateX(-100%)}}
  .mq-i{margin:0 22px;font:13px ui-monospace,monospace}
  .mq-proc{color:#FCD34D;font-weight:700} .mq-pend{color:#93C5FD} .mq-empty{color:#64748B}
  .tabs{display:flex;gap:6px;margin:18px 0 12px;border-bottom:1px solid var(--bd)}
  .tab{padding:9px 18px;background:transparent;color:var(--mut);border:1px solid transparent;border-bottom:0;border-radius:10px 10px 0 0;cursor:pointer;font-weight:700;font-size:14px;margin-bottom:-1px}
  .tab.active{background:var(--card);color:var(--azul);border-color:var(--bd);border-bottom:1px solid var(--card)}
  table.ped{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--bd);border-radius:12px;overflow:hidden;font-size:13.5px}
  table.ped th{text-align:left;padding:9px 12px;background:#F8FAFC;color:var(--mut);font-size:11.5px;text-transform:uppercase;letter-spacing:.04em}
  table.ped td{padding:9px 12px;border-top:1px solid var(--bd)}
  table.ped tbody tr{cursor:pointer} table.ped tbody tr:hover td{background:#F1F5F9}
  table.ped tr.sel td{background:#EFF6FF;box-shadow:inset 3px 0 0 var(--azul)}
  table.ped tr.subrow td{background:#F8FAFC;color:#475569;font-size:12.5px} table.ped tr.subrow:hover td{background:#EEF2F7}
  .gtoggle{cursor:pointer;color:var(--azul);font-weight:800;display:inline-block;width:14px;text-align:center;user-select:none}
  .tg{font:700 10.5px ui-monospace,monospace;padding:2px 7px;border-radius:999px;white-space:nowrap}
  .tg-BASIC{background:#E2E8F0;color:#475569} .tg-PRO{background:#DBEAFE;color:#1D4ED8} .tg-ULTRA{background:#EDE9FE;color:#6D28D9}
  .og-operador{background:#FEF3C7;color:#92400E} .og-servicio{background:#DCFCE7;color:#15803D}
  .ridx{font:600 12px ui-monospace,monospace;color:#334155} .ridx .liv{color:var(--teal);font-weight:800} .ridx .dead{color:#CBD5E1}
  .pager{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:10px;font-size:13px;color:var(--mut)}
  .pager button{padding:6px 12px;font-size:13px;background:#fff;color:var(--azul);border:1px solid var(--bd)}
  .pager button:disabled{opacity:.4} .pager select{padding:6px 8px;border:1px solid var(--bd);border-radius:8px;background:#fff;font:inherit}
  .pill{font:700 11px ui-monospace,monospace;padding:2px 8px;border-radius:999px;white-space:nowrap}
  .p-listo,.p-entregado{background:#DCFCE7;color:var(--ok)} .p-procesando{background:#FEF9C3;color:var(--warn)}
  .p-pendiente{background:#E0F2FE;color:#0369A1} .p-error{background:#FEE2E2;color:var(--err)}
  .prog2{margin-top:11px;background:#0F172A;color:#E2E8F0;border-radius:10px;padding:11px 14px}
  .prog2 .top{display:flex;justify-content:space-between;align-items:center;font-size:13px}
  .prog2 .pl{font:700 14px ui-monospace,monospace;color:#fff}
  .prog2 .pc{font:700 15px ui-monospace,monospace;color:#7DD3FC}
  .prog2 .st{color:#94A3B8;font-size:12.5px;margin-top:4px;min-height:16px}
  .prog2 .bw{height:10px;background:#1E293B;border-radius:999px;overflow:hidden;margin-top:8px}
  .prog2 .bf{height:100%;width:0;background:linear-gradient(90deg,var(--teal),#3B82F6);transition:width .5s ease}
  .prog2.idle{background:#F1F5F9;color:var(--mut)} .prog2.idle .pl{color:#334155}
  .prog2 .chip{display:inline-block;font-size:11px;margin-right:7px;color:#94A3B8}
  #engBars .prog2+.prog2{margin-top:8px}
  .pmeta{font-size:13px;color:var(--mut);margin:6px 0 12px;display:flex;gap:14px;flex-wrap:wrap}
  .pdetail h2{font-size:16px;margin:4px 0 2px}

  /* ── consola nueva: filtros, split, métricas ── */
  :root{--faint:#94A3B8;--violet:#6D28D9;--card2:#F8FAFC;--run:#2563EB}
  .sumchips{display:flex;gap:10px;flex-wrap:wrap;margin:4px 0 12px}
  .schip{flex:1 1 130px;min-width:120px;background:var(--card);border:1px solid var(--bd);border-radius:12px;padding:10px 13px;cursor:pointer}
  .schip:hover{border-color:#c3ccdb} .schip.on{border-color:var(--azul);box-shadow:0 0 0 2px rgba(37,99,235,.2)}
  .schip .sn{font:800 22px/1 ui-monospace,monospace} .schip .sk{font-size:11.5px;color:var(--mut);margin-top:4px}
  .schip.s-proc .sn{color:var(--warn)} .schip.s-pend .sn{color:var(--azul)} .schip.s-ok .sn{color:var(--ok)} .schip.s-err .sn{color:var(--err)} .schip.s-all .sn{color:#334155}
  .ftbar{background:var(--card);border:1px solid var(--bd);border-radius:12px;padding:10px 12px;margin-bottom:14px;display:flex;gap:9px;align-items:flex-end;flex-wrap:wrap}
  .ffld{display:flex;flex-direction:column;gap:4px}
  .ffld label{font-size:10px;text-transform:uppercase;letter-spacing:.04em;color:var(--faint);font-weight:600;font-family:ui-monospace,monospace}
  .ffld input,.ffld select{font:inherit;font-size:13px;padding:6px 8px;border:1px solid var(--bd);border-radius:8px;background:#fff}
  .ffld input.pl{width:110px;text-transform:uppercase;font-family:ui-monospace,monospace}
  .fseg{display:flex;border:1px solid var(--bd);border-radius:8px;overflow:hidden}
  .fseg button{border:0;background:#fff;color:var(--mut);padding:6px 10px;font:inherit;font-size:12px;font-weight:600;cursor:pointer;border-right:1px solid var(--bd)}
  .fseg button:last-child{border-right:0} .fseg button.on{background:var(--azul);color:#fff}
  .fclr{background:#fff;border:1px solid var(--bd);color:var(--mut);border-radius:8px;padding:6px 11px;font:inherit;font-size:12px;cursor:pointer}
  .hsplit{display:grid;grid-template-columns:minmax(0,1fr) 440px;gap:14px;align-items:start}
  @media(max-width:1180px){.hsplit{grid-template-columns:minmax(0,1fr)}.hpanel{position:static}}
  .hleft,.hpanel{background:var(--card);border:1px solid var(--bd);border-radius:12px}
  .hleft-hd{display:flex;align-items:center;justify-content:space-between;padding:9px 13px;border-bottom:1px solid var(--bd);flex-wrap:wrap;gap:8px}
  .hl-ttl{font-weight:700;font-size:13.5px} .perpage-top{font-size:12px;color:var(--mut)}
  .perpage-top select{font:inherit;font-size:12.5px;padding:4px 6px;border:1px solid var(--bd);border-radius:7px}
  .tbl-scroll{overflow-x:auto} .hleft table.ped{border:0;border-radius:0}
  .hpanel{position:sticky;top:12px;padding:4px 15px 15px} .hpanel .dempty{padding:40px 18px;text-align:center;color:var(--faint);font-size:13px}
  .hpanel h2{font-size:16px;margin:10px 0 2px}
  .fsr{display:flex;align-items:center;gap:10px;margin:7px 0}
  .fsr .sn{width:118px;font:600 11.5px ui-monospace,monospace;flex:0 0 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .fsr .tk{flex:1;height:8px;background:#E5E9F0;border-radius:999px;overflow:hidden}
  .fsr .fl{height:100%;border-radius:999px;transition:width .5s ease}
  .fsr .fl-ok{background:var(--ok)} .fsr .fl-run{background:var(--run)} .fsr .fl-err{background:var(--err)} .fsr .fl-pend{background:#CBD5E1}
  .fsr .fl-miss{background:repeating-linear-gradient(45deg,#D9C08A,#D9C08A 6px,#E8DBB6 6px,#E8DBB6 12px)} .st2.miss{color:var(--warn)}
  .fsr .st2{flex:0 0 auto;min-width:104px;text-align:right;font:600 10px ui-monospace,monospace;display:flex;gap:6px;align-items:center;justify-content:flex-end}
  .fsr .tm{color:var(--mut);font-weight:700}
  .st2.ok{color:var(--ok)} .st2.run{color:var(--run)} .st2.err{color:var(--err)} .st2.pend{color:var(--faint)}
  .loglinks2{display:flex;flex-wrap:wrap;gap:6px} .loglinks2 a{font:600 11px ui-monospace,monospace;color:var(--teal);text-decoration:none;border:1px solid var(--bd);border-radius:7px;padding:3px 8px;background:var(--card2)}
  .fsr .reint{flex:0 0 auto;border:1px solid #FCA5A5;background:#FEF2F2;color:var(--err);border-radius:7px;padding:1px 8px;font:700 12px system-ui;cursor:pointer;margin-left:2px} .fsr .reint:hover{background:#FEE2E2} .fsr .reint:disabled{opacity:.5;cursor:default}
  .reintall{border:1px solid #FCA5A5;background:#FEF2F2;color:var(--err);border-radius:7px;padding:2px 9px;font:700 11px system-ui;cursor:pointer;margin-left:6px} .reintall:hover{background:#FEE2E2} .reintall:disabled{opacity:.5;cursor:default}
  /* Reintento de fuente: barra indeterminada + banner arriba, para que el operador NO quede ciego. */
  .fsr .fl-retry{background:repeating-linear-gradient(45deg,var(--run),var(--run) 8px,#8FB4F7 8px,#8FB4F7 16px);animation:retrymove .8s linear infinite}
  @keyframes retrymove{from{background-position:0 0}to{background-position:23px 0}}
  .st2.retry{color:var(--run)}
  .retrybanner{display:flex;align-items:center;gap:9px;background:#EFF6FF;border:1px solid #BFDBFE;color:#1D4ED8;border-radius:10px;padding:9px 12px;margin-bottom:10px;font:600 12.5px system-ui}
  .retrybanner .spin{width:14px;height:14px;border:2px solid #BFDBFE;border-top-color:#1D4ED8;border-radius:50%;animation:rspin .8s linear infinite;flex:0 0 auto}
  @keyframes rspin{to{transform:rotate(360deg)}}
  .shotgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:8px;margin:8px 0}
  .shotc{border:1px solid var(--bd);border-radius:8px;overflow:hidden;cursor:zoom-in;background:var(--card2)}
  .shotc img{width:100%;height:66px;object-fit:cover;display:block}
  .shotc .cc{font:600 10px ui-monospace,monospace;padding:3px 6px;display:flex;justify-content:space-between;align-items:center;border-top:1px solid var(--bd)}
  .shotc .cc .dd{width:7px;height:7px;border-radius:50%}
  #lightbox{position:fixed;inset:0;background:rgba(8,12,20,.82);display:none;align-items:center;justify-content:center;z-index:60;padding:24px}
  #lightbox.on{display:flex} #lightbox .lbi{max-width:900px;width:100%;background:#fff;border-radius:12px;overflow:hidden}
  #lightbox .lbh{display:flex;justify-content:space-between;align-items:center;padding:10px 14px;border-bottom:1px solid var(--bd);font:700 13px ui-monospace,monospace}
  #lightbox .lbh button{border:0;background:transparent;font-size:20px;cursor:pointer;color:var(--mut)}
  #lightbox img{width:100%;display:block;background:#0b1220} #lightbox .lbf{padding:8px 14px;font-size:11.5px;color:var(--faint);border-top:1px solid var(--bd)}
  /* métricas */
  .mtbar{background:var(--card);border:1px solid var(--bd);border-radius:12px;padding:10px 12px;margin-bottom:14px;display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap}
  .mselinfo{font-size:12.5px;color:var(--mut);align-self:center;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  .mselinfo b{color:#334155;font-family:ui-monospace,monospace}
  .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(175px,1fr));gap:11px;margin-bottom:14px}
  .kpi{background:var(--card);border:1px solid var(--bd);border-radius:12px;padding:12px 14px}
  .kpi .kl{font-size:11px;color:var(--mut);display:flex;align-items:center;gap:6px} .kpi .kl .sq{width:8px;height:8px;border-radius:2px}
  .kpi .kv{font:800 26px/1.1 ui-monospace,monospace;margin-top:7px} .kpi .ks{font-size:11px;color:var(--faint);margin-top:3px;font-family:ui-monospace,monospace}
  .kpi.all .kv{color:#334155} .kpi.all .sq{background:var(--azul)} .kpi.ok .kv{color:var(--ok)} .kpi.ok .sq{background:var(--ok)}
  .kpi.err .kv{color:var(--err)} .kpi.err .sq{background:var(--err)} .kpi.top .kv{color:var(--warn);font-size:17px} .kpi.top .sq{background:var(--warn)}
  .kpi.lat .kv{color:var(--teal)} .kpi.lat .sq{background:var(--teal)} .kpi.cost .kv{color:var(--violet)} .kpi.cost .sq{background:var(--violet)} .kpi.pay .kv{color:var(--azul)} .kpi.pay .sq{background:var(--azul)}
  .mcard{background:var(--card);border:1px solid var(--bd);border-radius:12px;padding:13px 15px;margin-bottom:14px}
  .hrow{padding:4px 0;font-size:13px;display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}
  .hlog{margin:4px 0 0;font:11px/1.4 ui-monospace,monospace;white-space:pre-wrap;color:#475569;background:var(--card2);border:1px solid var(--bd);border-radius:6px;padding:5px 7px;max-width:640px}
  .hmat{border-collapse:collapse} .hmat td{padding:2px 3px;font-size:12px;white-space:nowrap} .hsq{display:inline-block;width:14px;height:14px;border-radius:3px}
  .mcard h3{margin:0 0 3px;font-size:14px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap} .mcard .msub{font-size:11.5px;color:var(--mut);margin-bottom:12px}
  .mgrid{display:grid;grid-template-columns:1fr 1fr;gap:14px} @media(max-width:820px){.mgrid{grid-template-columns:1fr}} .mgrid .mcard{margin:0}
  .peakpill{font:700 10.5px ui-monospace,monospace;background:rgba(12,111,100,.12);color:var(--teal);padding:2px 8px;border-radius:999px}
  .bars{display:flex;align-items:flex-end;gap:2px;height:150px;padding-top:15px} .bars.dense{gap:1px}
  .bars .b{flex:1;background:rgba(30,58,138,.28);border-radius:3px 3px 0 0;min-height:2px;cursor:pointer;position:relative} .bars .b:hover{filter:brightness(1.15)}
  .bars .b.peak{background:linear-gradient(180deg,var(--azul),var(--teal))} .bars .b.sel{background:linear-gradient(180deg,var(--violet),var(--azul));outline:2px solid var(--violet);outline-offset:1px}
  .bars .b .bl{position:absolute;top:-14px;left:50%;transform:translateX(-50%);font:700 9px ui-monospace,monospace;color:var(--mut);opacity:0;white-space:nowrap;pointer-events:none} .bars .b:hover .bl{opacity:1}
  .axis{display:flex;gap:2px;margin-top:5px} .axis span{flex:1;text-align:center;font:500 9px ui-monospace,monospace;color:var(--faint);overflow:hidden}
  .donutwrap{display:flex;align-items:center;gap:16px;flex-wrap:wrap} .donut{position:relative;width:120px;height:120px} .donut .ct{position:absolute;inset:0;display:grid;place-items:center;text-align:center} .donut .ct .p{font:800 24px ui-monospace,monospace;color:var(--ok)} .donut .ct .l{font-size:10px;color:var(--mut)}
  .dleg{display:flex;flex-direction:column;gap:7px;font-size:12.5px} .dleg .li{display:flex;align-items:center;gap:7px} .dleg .sw{width:11px;height:11px;border-radius:3px} .dleg b{font-family:ui-monospace,monospace}
  .fbar,.sbar,.rbar{display:flex;align-items:center;gap:9px;margin:7px 0}
  .fbar .fn,.sbar .fn,.rbar .fn{width:112px;font:600 11px ui-monospace,monospace;flex:0 0 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .fbar .ft,.sbar .ft,.rbar .ft{flex:1;height:19px;background:var(--card2);border:1px solid var(--bd);border-radius:6px;overflow:hidden}
  .fbar .ff{height:100%;background:linear-gradient(90deg,rgba(185,28,28,.55),var(--err));display:flex;align-items:center;justify-content:flex-end;padding-right:6px;color:#fff;font:700 10px ui-monospace,monospace;border-radius:6px 0 0 6px;min-width:22px}
  .rbar .ff{height:100%;background:linear-gradient(90deg,rgba(30,58,138,.45),var(--azul));display:flex;align-items:center;justify-content:flex-end;padding-right:6px;color:#fff;font:700 10px ui-monospace,monospace;border-radius:6px 0 0 6px;min-width:22px} .rbar .ff.op{background:linear-gradient(90deg,rgba(180,83,9,.45),var(--warn))}
  .sbar .sf{height:100%;display:flex;align-items:center;justify-content:flex-end;padding-right:6px;color:#fff;font:700 10px ui-monospace,monospace;border-radius:6px 0 0 6px;min-width:26px}
  .sbar .sf.hi{background:linear-gradient(90deg,rgba(21,128,61,.55),var(--ok))} .sbar .sf.mid{background:linear-gradient(90deg,rgba(180,83,9,.55),var(--warn))} .sbar .sf.lo{background:linear-gradient(90deg,rgba(185,28,28,.55),var(--err))}
  .fbar .fnote{width:150px;font-size:10px;color:var(--faint);flex:0 0 auto} .fbar .smeta,.sbar .smeta,.rbar .rmeta{width:62px;text-align:right;font:600 10px ui-monospace,monospace;color:var(--faint);flex:0 0 auto}
  @media(max-width:560px){.fbar .fnote{display:none}}
  .fempty{color:var(--ok);font-size:13px;padding:6px 0}
  .tstack{display:flex;height:26px;border-radius:7px;overflow:hidden;border:1px solid var(--bd);margin-bottom:12px} .tstack div{display:flex;align-items:center;justify-content:center;font:700 10px ui-monospace,monospace;overflow:hidden}
  .tstack .s-b{background:rgba(148,163,184,.42);color:#334155} .tstack .s-p{background:var(--azul);color:#fff} .tstack .s-u{background:var(--violet);color:#fff}
  .tleg{display:flex;flex-direction:column;gap:7px;font-size:12.5px} .tleg .li{display:flex;align-items:center;gap:7px} .tleg .sw{width:11px;height:11px;border-radius:3px} .tleg b{font-family:ui-monospace,monospace} .tleg .bar{flex:1}
  .paidnote{margin-top:11px;font-size:12px;color:var(--mut);border-top:1px solid var(--bd);padding-top:9px} .paidnote b{color:var(--azul);font-family:ui-monospace,monospace}
  .convtop{display:flex;align-items:baseline;gap:12px;margin-bottom:12px;flex-wrap:wrap} .convpct{font:800 32px ui-monospace,monospace;color:var(--azul)} .convsub{font-size:12px;color:var(--mut);flex:1;min-width:160px}
  .funnel{display:flex;flex-direction:column;gap:8px} .fstage{display:flex;align-items:center;gap:9px} .fst-l{width:88px;font:600 11px ui-monospace,monospace;color:var(--mut);flex:0 0 auto}
  .fst-bar{flex:1;height:23px;background:var(--card2);border:1px solid var(--bd);border-radius:6px;overflow:hidden} .fst-fill{height:100%;display:flex;align-items:center;justify-content:flex-end;padding-right:7px;font:700 11px ui-monospace,monospace;border-radius:6px 0 0 6px;min-width:24px}
  .fst-fill.base{background:rgba(148,163,184,.5);color:#334155} .fst-fill.conv{background:linear-gradient(90deg,rgba(30,58,138,.45),var(--azul));color:#fff}
  .heat{display:grid;grid-template-columns:38px repeat(24,minmax(18px,1fr));gap:3px;min-width:640px} .heat .hh{font:500 9px ui-monospace,monospace;color:var(--faint);text-align:center;align-self:end;padding-bottom:2px} .heat .hlb{font:600 10px ui-monospace,monospace;color:var(--mut);display:flex;align-items:center}
  .heat .hcell{height:18px;border-radius:3px;border:1px solid rgba(226,232,240,.6)} .heat .hcell.pk{outline:2px solid var(--teal);outline-offset:-1px}
  .heatleg{display:flex;align-items:center;gap:5px;margin-top:11px} .heatleg .hsw{width:17px;height:11px;border-radius:3px;border:1px solid var(--bd)}
  .recwrap{overflow-x:auto} .fchip{font:600 10px ui-monospace,monospace;background:rgba(185,28,28,.12);color:var(--err);padding:1px 6px;border-radius:5px;margin:0 3px 3px 0;display:inline-block} .cchip{font:600 10px ui-monospace,monospace;background:rgba(21,128,61,.13);color:var(--ok);padding:1px 6px;border-radius:5px}
  /* estado del motor en el header + tarjeta de nuevo pedido (look maqueta) */
  header .motorlbl{color:var(--mut);font-size:12.5px}
  .engpill{display:inline-flex;align-items:center;gap:8px;background:#fff;border:1px solid var(--bd);border-radius:999px;padding:5px 14px;font-weight:700;font-size:12.5px;color:var(--ink);cursor:pointer;box-shadow:var(--shadow)}
  .engpill::before{content:"";width:9px;height:9px;border-radius:50%;background:#94A3B8;flex:0 0 auto}
  .engpill.on::before{background:var(--ok);box-shadow:0 0 0 3px rgba(21,128,61,.18)}
  .engmeta{color:var(--mut);font-size:12px}
  .relaychip{display:none;align-items:center;gap:7px;font:600 12px ui-monospace,monospace;padding:5px 12px;border-radius:999px;border:1px solid var(--bd);background:#fff;cursor:default}
  .relaychip.show{display:inline-flex}
  .relaychip .dot{width:8px;height:8px;border-radius:50%;background:#94A3B8;flex:0 0 auto}
  .relaychip.on{color:var(--ok);border-color:#BBF7D0;background:#F0FDF4} .relaychip.on .dot{background:var(--ok);box-shadow:0 0 0 3px rgba(21,128,61,.16)}
  .relaychip.off{color:var(--err);border-color:#FCA5A5;background:#FEF2F2} .relaychip.off .dot{background:var(--err)}
  .cl{font-weight:700;font-size:13px;color:var(--ink);display:inline-flex;align-items:center;gap:6px;padding-bottom:7px;white-space:nowrap}
  .newtag{font:700 9px ui-monospace,monospace;letter-spacing:.05em;background:var(--teal);color:#fff;padding:1px 5px;border-radius:4px;vertical-align:middle}
  .srcbtn{font-size:12.5px;padding:6px 12px;border-radius:999px}
  .memlbl{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;color:var(--ink);cursor:pointer;background:var(--card2);border:1px solid var(--bd);border-radius:999px;padding:5px 12px} .memlbl input{cursor:pointer;margin:0}
  #memTtl{font-size:12.5px;padding:5px 9px;border:1px solid var(--bd);border-radius:8px;background:#fff;color:var(--ink)} #memTtl:disabled{opacity:.45}
  .prog2.idle{background:var(--card2);color:var(--mut);border:1px solid var(--bd)} .prog2.idle .bw{background:#E5E9F0} .prog2.idle .pl{color:var(--ink)}
</style></head><body>
<header><span class="logo">🛠</span><b>Consola del operador · PlacaPe</b><span class="sub">scraping · VPS Perú</span><span style="flex:1"></span><span id="relayChip" class="relaychip" title="Relay residencial de FISE (celular Termux). Verde = el celular hace polling; rojo = no late (FISE fallará). Ver docs/fise-relay-celular.md."><span class="dot"></span><span id="relayTxt">FISE relay</span></span><span class="motorlbl">Motor automático</span><button id="engBtn" class="engpill off" onclick="toggleEngine()">…</button><span id="engInfo" class="engmeta"></span></header>
<main>
  <div class="ctlbar">
    <div class="row" style="align-items:flex-end;gap:10px;flex-wrap:wrap">
      <span class="cl">＋ Nuevo pedido <span class="newtag">NUEVO</span></span>
      <div class="ffld"><label>Placa</label><input id="qplaca" class="pl" placeholder="ABC123" maxlength="8"></div>
      <div class="ffld"><label>Nivel</label>
        <select id="qtier"><option value="BASIC">Básico (gratis)</option><option value="ULTRA" selected>Completo</option></select></div>
      <div class="ffld"><label>WhatsApp</label><input id="qwa" placeholder="+51…" style="width:120px"></div>
      <div class="ffld"><label>Correo</label><input id="qmail" placeholder="cliente@…" style="width:150px"></div>
      <button class="ok" onclick="enqueue()">Encolar pedido</button>
    </div>
    <div class="row" style="margin-top:10px;gap:8px;align-items:center;flex-wrap:wrap">
      <button class="sec srcbtn" onclick="toggleAutoSrc()">⚙ Fuentes del motor ▾</button>
      <span class="meta" id="autoSrcSummary"></span>
      <span style="flex:1 1 auto"></span>
      <label class="memlbl" title="Con memoria ON, un pedido de una placa ya consultada dentro del período NO re-corre las fuentes buenas (se jalan del reporte guardado); solo re-corre las que fallaron o faltan. El período también es el plazo para volver a descontar: si un cliente repite una placa después de esas horas, usa 1 consulta y recibe datos nuevos."><input type="checkbox" id="memChk" onchange="saveMemory()"> 🧠 Memoria</label>
      <select id="memTtl" onchange="saveMemory()" disabled title="Período de la memoria"><option value="24">24 h</option><option value="36">36 h</option><option value="48">48 h</option><option value="60">60 h</option></select>
      <span class="meta" id="memNota" style="flex-basis:100%;text-align:right"></span>
    </div>
    <div id="autoSrcBox" style="display:none;margin-top:8px;padding:11px;border:1px solid var(--bd);border-radius:10px;background:var(--card2)"></div>
    <div id="engBars"><div class="prog2 idle"><div class="top"><span class="pl">Motor libre</span><span class="pc"></span></div><div class="st">Sin pedidos en proceso</div><div class="bw"><div class="bf"></div></div></div></div>
  </div>

  <div class="tabs">
    <button class="tab active" id="tab-b-hist" onclick="showTab('hist')">Historial de pedidos</button>
    <button class="tab" id="tab-b-metrics" onclick="showTab('metrics')">Métricas &amp; KPIs</button>
    <button class="tab" id="tab-b-health" onclick="showTab('health')">Salud de fuentes</button>
    <button class="tab" id="tab-b-manual" onclick="showTab('manual')">Manual / QA</button>
  </div>

  <section id="tab-health" style="display:none">
    <div class="mcard">
      <div class="row" style="gap:10px;align-items:flex-end;flex-wrap:wrap">
        <div class="ffld"><label>Placas testigo (máx. 5, separadas por coma)</label><input id="h-plates" style="width:260px" placeholder="ABC123, DEF456"></div>
        <div class="ffld"><label>Hora diaria (Lima)</label><select id="h-hour"></select></div>
        <label class="memlbl"><input type="checkbox" id="h-on"> Chequeo diario activo</label>
        <button class="sec" onclick="hsave()">Guardar</button>
        <span style="flex:1 1 auto"></span>
        <button class="ok" id="h-run" onclick="hrun()">Correr chequeo ahora</button>
      </div>
      <div class="msub" id="h-cfgnote" style="margin-top:8px"></div>
    </div>
    <div id="h-body"></div>
  </section>

  <section id="tab-hist">
    <div class="sumchips" id="sumchips"></div>
    <div class="ftbar">
      <div class="ffld"><label>Placa</label><input class="pl" id="hf-placa" maxlength="8" placeholder="ABC123" oninput="hfInput()"></div>
      <div class="ffld"><label>Estado</label><select id="hf-estado" onchange="hfInput()"><option value="">Todos</option><option>pendiente</option><option>procesando</option><option>listo</option><option>entregado</option><option>error</option></select></div>
      <div class="ffld"><label>Nivel</label><select id="hf-tier" onchange="hfInput()"><option value="">Todos</option><option value="BASIC">Básico</option><option value="COMPLETO">Completo</option></select></div>
      <div class="ffld"><label>Origen</label><select id="hf-origin" onchange="hfInput()"><option value="">Todos</option><option value="operador">operador</option><option value="servicio">servicio</option></select></div>
      <div class="ffld"><label>Usuario</label><input id="hf-user" style="width:140px" placeholder="correo / id" oninput="hfInput()"></div>
      <div class="ffld"><label>Fecha</label><div class="fseg" id="hf-fecha"><button data-v="hoy" onclick="setHFecha('hoy')">Hoy</button><button data-v="7d" onclick="setHFecha('7d')">7 d</button><button data-v="mes" onclick="setHFecha('mes')">Mes</button><button data-v="todo" class="on" onclick="setHFecha('todo')">Todo</button><button data-v="custom" onclick="setHFecha('custom')">Custom</button></div></div>
      <div class="ffld" id="hf-custom" style="display:none;flex-direction:row;gap:8px"><div class="ffld"><label>Desde</label><input type="date" id="hf-desde" onchange="hfInput()"></div><div class="ffld"><label>Hasta</label><input type="date" id="hf-hasta" onchange="hfInput()"></div></div>
      <div style="flex:1 1 auto"></div>
      <button class="fclr" onclick="clearHF()">✕ Limpiar</button>
    </div>
    <div class="hsplit">
      <div class="hleft">
        <div class="hleft-hd"><span class="hl-ttl">Historial <span id="histcount" class="meta"></span></span>
          <span class="perpage-top">Filas por página <select id="perTop" onchange="setPerPage(this.value)"><option>25</option><option value="50" selected>50</option><option>100</option><option value="99999">Todas</option></select></span></div>
        <div class="tbl-scroll"><table class="ped"><thead><tr><th>Placa</th><th>Origen</th><th>Nivel</th><th>Usuario</th><th>Reporte</th><th>Estado</th><th>Creado</th><th>Terminado</th><th>Duración</th></tr></thead><tbody id="histbody"><tr><td colspan="9" style="color:#64748B">Cargando…</td></tr></tbody></table></div>
        <div class="pager" id="histpager"></div>
      </div>
      <div class="hpanel" id="pdetail"><div class="dempty">Selecciona un pedido para ver fuentes, capturas, reporte y logs.</div></div>
    </div>
  </section>

  <section id="tab-metrics" style="display:none">
    <div class="mtbar">
      <div class="ffld"><label>Rango</label><div class="fseg" id="m-range"><button data-v="hoy" onclick="msetRange('hoy')">Hoy</button><button data-v="7d" class="on" onclick="msetRange('7d')">7 d</button><button data-v="mes" onclick="msetRange('mes')">Mes</button><button data-v="todo" onclick="msetRange('todo')">Todo</button><button data-v="custom" onclick="msetRange('custom')">Custom</button></div></div>
      <div class="ffld m-custom" style="display:none"><label>Desde</label><input type="date" id="m-from"></div>
      <div class="ffld m-custom" style="display:none"><label>Hasta</label><input type="date" id="m-to"></div>
      <div class="ffld"><label>Granularidad</label><div class="fseg" id="m-gran"><button data-v="600000" onclick="msetGran(600000)">10 min</button><button data-v="1800000" onclick="msetGran(1800000)">30 min</button><button data-v="3600000" class="on" onclick="msetGran(3600000)">1 h</button><button data-v="86400000" onclick="msetGran(86400000)">1 día</button></div></div>
      <button class="ok" onclick="mgen()">Generar</button>
      <div style="flex:1 1 auto"></div>
      <div class="mselinfo" id="m-selinfo"></div>
    </div>
    <div class="kpis" id="kpis"></div>
    <div class="mcard">
      <h3>Reportes generados en el tiempo <span class="peakpill" id="peakLabel"></span></h3>
      <div class="msub">Gráfica principal. <b>Clic en una barra</b> → KPIs, dona, ranking, fallas y la tabla se recalculan sobre ese punto.</div>
      <div class="bars" id="mainChart"></div><div class="axis" id="mainAxis"></div>
    </div>
    <div class="mcard">
      <h3>Actividad por día y hora <span class="peakpill" id="heatPeak"></span></h3>
      <div class="msub">Mapa de calor por <b>día de la semana × hora</b> — ubica las ventanas pico.</div>
      <div style="overflow-x:auto"><div class="heat" id="heat"></div></div><div class="heatleg" id="heatLeg"></div>
    </div>
    <div class="mgrid">
      <div class="mcard"><h3>Limpios vs. con fallas</h3><div class="msub">Limpio = ninguna fuente en ERROR.</div><div class="donutwrap"><div class="donut" id="donut"></div><div class="dleg" id="donutLegend"></div></div></div>
      <div class="mcard"><h3>Conversión Básico → Completo</h3><div class="msub">De las consultas gratis, cuántas pasaron al Completo de la misma placa.</div><div id="convBox"></div></div>
      <div class="mcard"><h3>¿Qué fuentes fallan más?</h3><div class="msub">Errores por fuente en el ámbito.</div><div id="fails"></div></div>
      <div class="mcard"><h3>Tasa de éxito por fuente</h3><div class="msub">% de corridas OK (peor primero).</div><div id="successRate"></div></div>
      <div class="mcard"><h3>Tipo de reporte</h3><div class="msub">Básico (gratis) vs. Completo.</div><div id="tierBreak"></div></div>
      <div class="mcard"><h3>Ranking de usuarios</h3><div class="msub">Quién genera más reportes (top 8).</div><div id="userRank"></div></div>
    </div>
    <div class="mcard" style="padding:0">
      <div class="hleft-hd"><span class="hl-ttl">Registros del ámbito <span id="recCount" class="meta"></span></span><span class="meta">se actualiza con el rango / punto</span></div>
      <div class="recwrap"><table class="ped" style="border:0"><thead><tr><th>Fecha / hora</th><th>Placa</th><th>Nivel</th><th>Origen</th><th>Estado</th><th>Fallas</th><th>Duración</th></tr></thead><tbody id="recBody"></tbody></table></div>
      <div class="pager" id="recNote"></div>
    </div>
  </section>

  <section id="tab-manual" style="display:none">

  <div class="row">
    <input id="placa" placeholder="ABC123" maxlength="8">
    <button id="go" onclick="run()">Generar reporte (manual)</button>
    <button class="sec" onclick="toggleSrc()">Fuentes ▾</button>
  </div>
  <div id="srcbox" class="row" style="display:none;margin-top:10px"></div>

  <div class="panel" id="prog" style="display:none">
    <div class="row">
      <b id="step">…</b>
      <div class="row"><span id="pct">0%</span><button class="danger" onclick="cancelRun()">Cancelar</button></div>
    </div>
    <div class="barwrap"><div id="bar"></div></div>
  </div>

  <div id="cards" class="cards"></div>

  <div class="panel" id="sprlPanel" style="display:none">
    <h2>Historial de propietarios (SPRL · manual)</h2>
    <div class="meta">Pega aquí el JSON de asientos descifrado (snippet de consola del SPRL). Es el dato premium.</div>
    <textarea id="sprl" placeholder='{"asientos":[...]}'></textarea>
    <label>Precio de compra del último propietario (Síguelo Plus · manual · gratis)</label>
    <input id="precio" placeholder="ej. US$ 18,881 (CONTADO)" style="width:100%">
    <h2 style="margin-top:14px">Entrega</h2>
    <div class="row">
      <div><label>WhatsApp</label><input id="wa" placeholder="9XXXXXXXX"></div>
      <div><label>Correo</label><input id="mail" placeholder="cliente@correo.com"></div>
      <div style="align-self:flex-end"><button class="ok" onclick="send()">Marcar listo y enviar</button></div>
    </div>
  </div>
  </section>
  <div id="log"></div>
</main>
<div id="lightbox" onclick="lbClose(event)"><div class="lbi" onclick="event.stopPropagation()"><div class="lbh"><span id="lbTitle"></span><button onclick="lbClose()">✕</button></div><img id="lbImg" alt="captura"><div class="lbf" id="lbFoot"></div></div></div>
<script>
var SOURCES=[], LAST=null, ES=null, JOB=null, WEB_BASE='', WEB_HASTOKEN=false;
function log(m){var l=document.getElementById('log');l.textContent+= (new Date().toLocaleTimeString())+'  '+m+'\\n';l.scrollTop=l.scrollHeight;}
function plate(){return document.getElementById('placa').value.toUpperCase().replace(/[^A-Z0-9]/g,'');}
fetch('/api/sources').then(function(r){return r.json()}).then(function(s){SOURCES=s;var b=document.getElementById('srcbox');
  b.innerHTML=s.map(function(x){return '<label class="src"><input type="checkbox" '+(x.default?'checked':'')+' value="'+x.id+'"> '+x.label+'</label>'}).join('');});
function toggleSrc(){var b=document.getElementById('srcbox');b.style.display=b.style.display==='none'?'flex':'none';}
function chosen(){var c=[].slice.call(document.querySelectorAll('#srcbox input:checked'));return c.map(function(i){return i.value})}
function badge(s){return '<span class="badge b-'+s+'">'+s+'</span>'}
function esc(x){return String(x==null?'':x).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
function flagBanner(f){if(!f)return'';var b=[];if(f.aseguradora)b.push('ASEGURADORA');if(f.remate)b.push('CASA DE REMATE');if(f.financiera)b.push('FINANCIERA');if(f.gravamen)b.push('GRAVAMEN');if(f.embargo)b.push('EMBARGO');
  if(!b.length)return '<div class="ok-banner">✓ Sin banderas — no pasó por aseguradora ni remate</div>';
  return '<div class="flag-banner">🚩 REVISAR: '+b.join(' · ')+'</div>';}
function timelineHtml(r){if(!r.data||!r.data.timeline)return'';
  return flagBanner(r.data.flags)+'<div class="tl">'+r.data.timeline.slice().reverse().map(function(a){
    return '<div class="tl-i"><div class="tl-d">'+esc((a.fechaPresentacion||'').slice(0,10))+'</div>'+
    '<div class="tl-b"><b>'+esc(a.acto||a.tipo||'')+'</b>'+(a.precio?' · <span class="tl-p">'+esc(a.precio)+'</span>':'')+
    (a.formaPago?' · '+esc(a.formaPago):'')+'<div class="tl-o">'+esc((a.participantes||'').slice(0,100))+'</div></div></div>';
  }).join('')+'</div>';}
function srcId(code){return code.toLowerCase().replace(/_/g,'-');}
function card(r,pl,withRetry,pfx){pl=pl||plate();pfx=pfx||'c';var cid=pfx+'-'+r.source;
  var logLink='<a href="/log/'+pl+'/'+srcId(r.source)+'" target="_blank" style="font-size:13px;color:#0C6F64;margin-left:8px">ver log</a>';
  var actions='<div style="margin-top:8px">'+(withRetry?'<button class="sec" onclick="retry(\\''+r.source+'\\',\\''+pl+'\\',\\''+pfx+'\\')">Reintentar</button> ':'')+logLink+'</div>';
  if(r.source==='HISTORIAL'&&r.data&&r.data.timeline){
    return '<div class="card wide" id="'+cid+'"><h3>'+r.label+' '+badge(r.status)+'</h3><div class="sum">'+esc(r.summary||'')+'</div>'+
    timelineHtml(r)+'<div class="meta">'+(r.ms/1000).toFixed(1)+'s · sede '+esc((r.data.sede||''))+'</div>'+actions+'</div>';}
  var img=r.screenshot?'<img src="/shot/'+pl+'/'+srcId(r.source)+'.png?t='+Date.now()+'" onclick="lbOpenImg(this.src,\\''+srcId(r.source)+' · '+esc(pl)+'\\')">':'';
  var capTxt=(r.data&&r.data.captcha)?' · captcha: '+esc(r.data.captcha):'';
  return '<div class="card" id="'+cid+'"><h3>'+r.label+' '+badge(r.status)+'</h3><div class="sum">'+esc(r.summary||'')+'</div>'+
  '<div class="meta">'+(r.ms/1000).toFixed(1)+'s'+capTxt+'</div>'+img+actions+'</div>';}
function renderCards(results,pl,cont,withRetry,pfx){cont=cont||'cards';pfx=pfx||'c';var box=document.getElementById(cont);if(!box)return;
  box.innerHTML=(results&&results.length)?results.map(function(r){return card(r,pl,withRetry,pfx)}).join(''):'<div class="meta">Sin resultados de fuentes para esta placa.</div>';}
function showProg(on){document.getElementById('prog').style.display=on?'block':'none';}
function setBar(pct,txt){document.getElementById('bar').style.width=pct+'%';document.getElementById('pct').textContent=pct+'%';document.getElementById('step').textContent=txt||'';}
function run(){var p=plate();if(!p){alert('Pon una placa');return;}
  var go=document.getElementById('go');go.disabled=true;go.textContent='Corriendo…';
  document.getElementById('cards').innerHTML='';document.getElementById('sprlPanel').style.display='none';LAST=null;
  showProg(true);setBar(0,'iniciando…');log('▶ generando '+p+' …');
  fetch('/api/run',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({placa:p,sources:chosen()})})
   .then(function(r){return r.json()}).then(function(o){
     if(!o.jobId){throw new Error(o.error||'sin jobId');}
     JOB=o.jobId; ES=new EventSource('/api/progress/'+JOB);
     ES.onmessage=function(ev){var s=JSON.parse(ev.data);
       setBar(s.percent, esc(s.current||'')+(s.step?' · '+esc(s.step):''));
       renderCards(s.results, plate(), 'cards', true, 'm');
       if(s.done){ES.close();ES=null;finish(s);}
     };
     ES.onerror=function(){/* el SSE cierra al terminar; si no terminó, reintenta el navegador */};
   }).catch(function(e){log('✖ '+e);endRun();});}
function finish(s){endRun();
  if(s.error){log('✖ '+s.error);return;}
  if(s.cancelled){log('⏹ cancelado por el operador');renderCards(s.results, plate(), 'cards', true, 'm');return;}
  LAST={results:s.results};renderCards(s.results, plate(), 'cards', true, 'm');
  document.getElementById('sprlPanel').style.display='block';
  var ok=s.results.filter(function(x){return x.status==='ENCONTRADO'||x.status==='SIN_REGISTRO'}).length;
  log('✔ '+ok+'/'+s.results.length+' fuentes respondieron');}
function endRun(){var go=document.getElementById('go');go.disabled=false;go.textContent='Generar reporte';showProg(false);if(ES){ES.close();ES=null;}}
function cancelRun(){if(!JOB)return;log('⏹ cancelando…');fetch('/api/cancel/'+JOB,{method:'POST'});}
function retry(code,pl,pfx){pl=pl||plate();pfx=pfx||'c';var id=srcId(code);log('↻ reintentando '+code+' ('+pl+') …');
  fetch('/api/retry',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({placa:pl,source:id})})
   .then(function(r){return r.json()}).then(function(res){var el=document.getElementById(pfx+'-'+res.source);
     if(el){el.outerHTML=card(res,pl,true,pfx);}
     log('↻ '+res.source+' → '+res.status);}).catch(function(e){log('✖ '+e)});}
function send(){if(!LAST){alert('Genera el reporte primero');return;}
  var body={placa:plate(),whatsapp:document.getElementById('wa').value,email:document.getElementById('mail').value,sprl:document.getElementById('sprl').value,precioCompra:document.getElementById('precio').value,results:LAST.results};
  log('✉ marcando listo / enviando …');
  fetch('/api/send',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
   .then(function(r){return r.json()}).then(function(x){log(x.sent?'✉ enviado por n8n':'✓ marcado listo (n8n sin configurar)');}).catch(function(e){log('✖ '+e)});}
document.getElementById('placa').addEventListener('keydown',function(e){if(e.key==='Enter')run();});

// ── Motor automático + progreso + historial ──────────────────────────────────
function loadEngine(){fetch('/api/engine').then(function(r){return r.json()}).then(function(s){
  if(s.web){WEB_BASE=s.web.base||'';WEB_HASTOKEN=!!s.web.hasToken;}
  var b=document.getElementById('engBtn');
  b.textContent=s.enabled?'ENCENDIDO':'APAGADO'; b.className='engpill '+(s.enabled?'on':'off');
  document.getElementById('engInfo').textContent=(s.busy?'· atendiendo un pedido ':'· libre ')+'· cola: '+esc(s.queue);
  // Panel del motor = UNA barra por pedido en proceso (lote o single). Vacío → "Esperando pedidos".
  var wrap=document.getElementById('engBars'); var jobs=s.currentJobs||[];
  if(jobs.length){
    wrap.innerHTML=jobs.map(function(c){
      var chips=(c.sources||[]).map(function(x){
        var m=(x.status==='ENCONTRADO'||x.status==='SIN_REGISTRO')?'✓ ':(x.status==='RUNNING'?'⟳ ':(x.status==='ERROR'?'✕ ':'· '));
        return '<span class="chip">'+m+esc(x.source)+'</span>';
      }).join('');
      var pct=c.percent||0;
      var cancel=c.jobId?' <button onclick="cancelAuto(\\''+esc(c.jobId)+'\\')" title="Cancelar este pedido" style="margin-left:10px;border:1px solid #FCA5A5;background:#FEF2F2;color:#B91C1C;border-radius:8px;padding:2px 9px;font:600 11px system-ui;cursor:pointer">✕ Cancelar</button>':'';
      return '<div class="prog2"><div class="top"><span class="pl">⚙ '+esc(c.placa)+'</span><span class="pc">'+pct+'%'+cancel+'</span></div>'+
        '<div class="st">'+(chips||'procesando…')+'</div>'+
        '<div class="bw"><div class="bf" style="width:'+pct+'%"></div></div></div>';
    }).join('');
  }else{
    wrap.innerHTML='<div class="prog2 idle"><div class="top"><span class="pl">Motor '+(s.enabled?'encendido':'apagado')+'</span><span class="pc"></span></div>'+
      '<div class="st">'+(s.enabled?'Esperando pedidos…':'Motor apagado')+'</div><div class="bw"><div class="bf" style="width:0%"></div></div></div>';
  }
}).catch(function(){});}
// Salud del relay residencial de FISE (celular Termux). Solo se muestra si está configurado en el VPS
// (FISE_RELAY_TOKEN). Verde = el celular late; rojo = no late hace rato → FISE fallará (avisa ANTES de
// que un reporte reviente). Fuente: /api/fise-relay/status (ver operator/fise-relay.ts).
function loadRelay(){fetch('/api/fise-relay/status').then(function(r){return r.json()}).then(function(s){
  var chip=document.getElementById('relayChip'); if(!chip)return;
  if(!s||!s.enabled){chip.className='relaychip';return;} // relay apagado → chip oculto
  var txt=document.getElementById('relayTxt');
  var ago=(s.lastSeenAgoS==null)?null:Number(s.lastSeenAgoS);
  var agoStr=ago==null?'nunca':(ago<60?ago+'s':(Math.floor(ago/60)+'m'));
  if(s.alive){chip.className='relaychip show on';txt.textContent='FISE relay ✓'+(ago!=null&&ago>=8?' ('+agoStr+')':'');
    chip.title='Relay FISE OK · último poll hace '+agoStr+' · pendientes '+s.pending+' · en vuelo '+s.inFlight+' · atendidos '+s.done;}
  else{chip.className='relaychip show off';txt.textContent=(ago==null?'FISE relay ✕ sin conexión aún':'FISE relay ✕ offline hace '+agoStr);
    chip.title=(ago==null?'El celular nunca hizo poll → FISE fallará. Arranca el worker en el celular. Ver docs/fise-relay-celular.md':'El celular NO late hace '+agoStr+' → FISE fallará. Revisa el worker (wake-lock / Termux:Boot). Ver docs/fise-relay-celular.md');}
}).catch(function(){});}
function toggleEngine(){fetch('/api/engine/toggle',{method:'POST'}).then(function(r){return r.json()}).then(function(s){
  log(s.enabled?'⚙ motor automático ENCENDIDO':'⚙ motor automático APAGADO');loadEngine();});}
function cancelAuto(jid){if(!confirm('¿Cancelar el pedido en proceso? Quedará marcado como error y podrás re-generarlo.'))return;
  log('⏹ cancelando job '+jid+' …');
  fetch('/api/cancel/'+jid,{method:'POST'}).then(function(){log('⏹ cancelado');loadEngine();loadHistory();}).catch(function(e){log('✖ '+e)});}
function fmtTime(iso){if(!iso)return'—';try{var d=new Date(iso);return d.toLocaleDateString()+' '+d.toTimeString().slice(0,5);}catch(e){return esc(iso);}}
function fmtDur(a,b){if(!a||!b)return'—';try{var ms=new Date(b)-new Date(a);if(ms<0)return'—';var s=Math.round(ms/1000);return s<60?s+'s':(Math.floor(s/60)+'m '+(s%60)+'s');}catch(e){return'—';}}
function showTab(t){
  ['hist','manual','metrics','health'].forEach(function(x){
    var s=document.getElementById('tab-'+x); if(s)s.style.display=(x===t)?'block':'none';
    var b=document.getElementById('tab-b-'+x); if(b)b.className='tab'+(x===t?' active':'');
  });
  if(t==='metrics')loadMetrics();
  if(t==='health')loadHealth();
}
// ── Salud de fuentes ──
var HV={ok:['OK','#15803D','#DCFCE7'],intermitente:['Intermitente','#B45309','#FEF3C7'],falla:['CAÍDA','#B91C1C','#FEE2E2'],dependencia:['Dependencia caída','#6D28D9','#EDE9FE'],'sin-dato':['Sin dato','#B91C1C','#FEE2E2']};
var HSEV={ok:['✓','var(--ok)'],warn:['⚠','var(--warn)'],fail:['✕','var(--err)']};
var HOV={ok:['Todo en orden','p-listo'],alerta:['Alerta','p-procesando'],critico:['Crítico','p-error']};
var HCFG_LOADED=false,HTIMER=null;
function hrow(c){var s=HSEV[c.severity]||HSEV.warn;return '<div class="hrow"><b style="color:'+s[1]+'">'+s[0]+'</b> <b>'+esc(c.label)+'</b> <span class="meta">'+esc(c.detail)+'</span>'+(c.fix?'<div style="margin:4px 0 2px 22px"><code style="display:block;white-space:pre-wrap;word-break:break-all;background:#0E1B22;color:#D7F3EE;padding:6px 8px;border-radius:6px;font-size:12px">'+esc(c.fix)+'</code></div>':'')+'</div>';}
function loadHealth(){fetch('/api/health').then(function(r){return r.json()}).then(function(d){
  if(!HCFG_LOADED){HCFG_LOADED=true;var hs=document.getElementById('h-hour'),o='';for(var i=0;i<24;i++)o+='<option value="'+i+'">'+(i<10?'0':'')+i+':00</option>';hs.innerHTML=o;hs.value=String(d.cfg.hour);
    document.getElementById('h-plates').value=(d.cfg.plates||[]).join(', ');document.getElementById('h-on').checked=!!d.cfg.enabled;}
  document.getElementById('h-cfgnote').innerHTML=(d.alerts.email?'📧 Aviso por correo activo':'📧 Sin correo de aviso (falta RESEND_API_KEY / HEALTH_ALERT_EMAIL en placape.env)')+(d.alerts.telegram?' · 📲 Telegram activo <a href="#" onclick="htg();return false">(probar)</a>':' · 📲 Sin Telegram (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID)')+(d.alerts.webhook?' · webhook activo':'')+' · Cada placa testigo corre un reporte PRO completo por la ruta real del motor.';
  document.getElementById('h-run').disabled=!!d.running;
  if(HTIMER){clearTimeout(HTIMER);HTIMER=null;}
  if(d.running)HTIMER=setTimeout(function(){if(document.getElementById('tab-health').style.display!=='none')loadHealth();},15000);
  var run=d.running||d.last,h='';
  if((d.relays||[]).length)h+='<div class="mcard"><h3>Relays FISE · en vivo</h3><div class="msub">FISE se consulta directo desde el VPS (dominio consultas.fise.pe). Si el VPS no lo alcanza, responde la PC y, si ella no late, el celular. Si un equipo está caído, abajo está el comando para reactivarlo.</div>'+d.relays.map(hrow).join('')+'</div>';
  if(d.running)h+='<div class="webnote" style="margin-bottom:10px">⟳ Chequeo en curso desde '+esc(fmtTime(d.running.startedAt))+' — '+esc((d.running.pedidos||[]).map(function(x){return x.placa+': '+x.estado}).join(' · ')||'revisando infraestructura…')+'</div>';
  if(!run){h+='<div class="mcard"><div class="msub">Aún no hay chequeos. Configura las placas testigo y pulsa "Correr chequeo ahora".</div></div>';document.getElementById('h-body').innerHTML=h;return;}
  if(!d.running){var ov=HOV[run.overall]||HOV.alerta;h+='<div class="mcard"><h3><span class="pill '+ov[1]+'">'+ov[0]+'</span> '+esc(run.headline)+'</h3><div class="msub">'+(run.trigger==='manual'?'Manual':'Diario')+' · '+esc(fmtTime(run.startedAt))+(run.finishedAt?' → '+esc(fmtTime(run.finishedAt)):'')+' · placas: '+esc((run.plates||[]).join(', ')||'—')+'</div>'+(run.note?'<div class="webnote" style="margin-top:8px">'+esc(run.note)+'</div>':'')+'</div>';}
  var cl=d.clients24h;
  if(cl){h+='<div class="mcard"><h3>Clientes · últimas 24 h</h3><div class="msub">'+(d.alerts.client?'🚨 Alarma por correo activa: cada reporte con error a un cliente avisa al instante (agrupado cada pocos minutos).':'🚨 Alarma a clientes SIN correo (falta RESEND_API_KEY / ALERT_EMAIL en placape.env) — solo queda en el log.')+'</div>'+
    '<div class="hrow"><b>'+cl.total+'</b> entregas · <b style="color:#15803D">'+cl.ok+'</b> completas · <b style="color:#B45309">'+cl.conError+'</b> con error · <b style="color:#B91C1C">'+cl.sinReporte+'</b> sin reporte · pagadas '+cl.pagados+' ('+cl.pagadosConProblema+' con problema)</div>'+
    ((cl.top||[]).length?'<div class="hrow meta">Fuentes que más fallaron a clientes: '+esc(cl.top.map(function(t){return t.source+' ×'+t.count}).join(', '))+'</div>':'')+
    (cl.problemas||[]).slice(0,10).map(function(o){return '<div class="hrow"><b>'+esc(o.placa)+'</b> <span class="meta">'+esc(nivelTxt(o.tier)+' · '+o.origin+' · '+o.contact+' · '+fmtTime(o.at))+'</span> — <span style="color:'+(o.fatal?'#B91C1C':'#B45309')+'">'+(o.fatal?'SIN REPORTE: '+esc(o.fatalMsg||''):esc(o.failed.map(function(f){return f.source}).join(', ')))+'</span></div>'}).join('')+'</div>';}
  h+='<div class="mcard"><h3>Infraestructura</h3>'+(run.infra||[]).filter(function(c){return !/^relay/.test(c.id);}).map(hrow).join('')+'</div>';
  if((run.security||[]).length){var kf=run.security.some(function(c){return c.id==='sec-keys'&&c.severity==='fail'});
    h+='<div class="mcard"><h3>Seguridad del VPS</h3>'+run.security.map(function(c){var s=HSEV[c.severity]||HSEV.warn;return '<div class="hrow"><b style="color:'+s[1]+'">'+s[0]+'</b> <b>'+esc(c.label)+'</b> <span class="meta">'+esc(c.detail)+'</span></div>';}).join('')+
    (kf?'<div style="margin-top:8px"><button class="sec" onclick="haccept()">Aceptar llaves actuales (las agregué yo)</button></div>':'')+'</div>';}
  if((run.sources||[]).length){h+='<div class="mcard" style="padding:0"><div class="hleft-hd"><span class="hl-ttl">Fuentes</span><span class="meta">lo roto primero</span></div><div class="tbl-scroll"><table class="ped" style="border:0"><thead><tr><th>Fuente</th><th>Estado</th><th>OK / error</th><th>Detalle</th></tr></thead><tbody>'+run.sources.map(function(s){var v=HV[s.verdict]||HV['sin-dato'];
    return '<tr><td><b>'+esc(s.source)+'</b></td><td><span class="pill" style="background:'+v[2]+';color:'+v[1]+'">'+v[0]+'</span></td><td class="meta">'+s.ok+' / '+s.err+'</td><td style="font-size:12px;white-space:normal">'+(s.errors||[]).slice(0,2).map(function(e){return '<div><b>'+esc(e.placa)+':</b> '+esc(e.summary)+'</div>'}).join('')+((s.logTail||[]).length?'<pre class="hlog">'+esc(s.logTail.join('\\n'))+'</pre>':'')+'</td></tr>';}).join('')+'</tbody></table></div></div>';}
  var hist=d.history||[];
  if(hist.length){var srcs=[];hist.forEach(function(x){Object.keys(x.v||{}).forEach(function(k){if(srcs.indexOf(k)<0)srcs.push(k)})});
    var cols=hist.slice(0,14).reverse();
    h+='<div class="mcard"><h3>Últimos '+cols.length+' chequeos</h3><div class="msub">Una columna por chequeo (el más reciente a la derecha).</div><div style="overflow-x:auto"><table class="hmat"><tbody>'+srcs.map(function(k){return '<tr><td class="meta">'+esc(k)+'</td>'+cols.map(function(x){var vv=(x.v||{})[k],v=HV[vv];return '<td><span class="hsq" title="'+esc(fmtTime(x.at)+' · '+(vv||'no corrió'))+'" style="background:'+(v?v[1]:'#E2E8F0')+'"></span></td>'}).join('')+'</tr>'}).join('')+'</tbody></table></div></div>';}
  document.getElementById('h-body').innerHTML=h;
}).catch(function(e){document.getElementById('h-body').innerHTML='<div class="mcard">✖ '+esc(String(e))+'</div>'});}
function hsave(){fetch('/api/health/config',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled:document.getElementById('h-on').checked,hour:Number(document.getElementById('h-hour').value),plates:document.getElementById('h-plates').value})})
  .then(function(r){return r.json()}).then(function(x){document.getElementById('h-plates').value=(x.cfg.plates||[]).join(', ');log('✓ salud: '+(x.cfg.enabled?'diario desde las '+x.cfg.hour+':00':'desactivado')+' · placas '+((x.cfg.plates||[]).join(',')||'—'));loadHealth();}).catch(function(e){log('✖ '+e)});}
function haccept(){if(!confirm('¿Confirmas que TODAS las llaves SSH listadas son tuyas o autorizadas por ti?'))return;fetch('/api/health/accept-keys',{method:'POST'}).then(function(r){return r.json()}).then(function(x){if(x.error){log('✖ '+x.error);return;}log('✓ línea base de llaves SSH: '+(x.keys||[]).length+' llave(s). Se reflejará en el próximo chequeo.');}).catch(function(e){log('✖ '+e)});}
function htg(){fetch('/api/health/test-telegram',{method:'POST'}).then(function(r){return r.json()}).then(function(x){log(x.error?'✖ '+x.error:'✔ mensaje de prueba enviado a Telegram')}).catch(function(e){log('✖ '+e)});}
function hrun(){fetch('/api/health/run',{method:'POST'}).then(function(r){return r.json()}).then(function(x){if(x.error){log('✖ '+x.error);return;}log('⟳ chequeo de salud iniciado');setTimeout(function(){loadHealth();loadHistory();},1500);}).catch(function(e){log('✖ '+e)});}
var SELECTED=null, SELECTED_ID=null, DTAB='fuentes', HISTSEEN=false;
var HISTLIST=[], HISTPAGE=0, HISTPER=50;
// ── Filtros del historial (client-side sobre HISTLIST; el server manda hasta 2000) ──
var HF={placa:'',estado:'',tier:'',origin:'',user:'',fecha:'todo',desde:'',hasta:''};
function histTs(p){return p.createdAt?Date.parse(p.createdAt):0;}
function isoDate(ts){var d=new Date(ts);function z(n){return(n<10?'0':'')+n;}return d.getFullYear()+'-'+z(d.getMonth()+1)+'-'+z(d.getDate());}
function filteredHist(){return HISTLIST.filter(function(p){
  if(HF.placa&&String(p.placa||'').toUpperCase().indexOf(HF.placa.toUpperCase())<0)return false;
  if(HF.estado&&p.estado!==HF.estado)return false;
  if(HF.tier&&(String(p.tier||'PRO').toUpperCase()==='BASIC')!==(HF.tier==='BASIC'))return false;
  if(HF.origin&&((String(p.origin||'servicio').toLowerCase()==='operador')?'operador':'servicio')!==HF.origin)return false;
  if(HF.user){var u=(String(p.origin||'').toLowerCase()==='operador')?'operador':String(p.email||p.userId||p.whatsapp||'');if(u.toLowerCase().indexOf(HF.user.toLowerCase())<0)return false;}
  if(HF.fecha!=='todo'){var ts=histTs(p),now=Date.now();
    if(HF.fecha==='hoy'){var d0=new Date();d0.setHours(0,0,0,0);if(ts<d0.getTime())return false;}
    else if(HF.fecha==='7d'){if(ts<now-604800000)return false;}
    else if(HF.fecha==='mes'){if(ts<now-2592000000)return false;}
    else if(HF.fecha==='custom'){if(HF.desde&&ts<new Date(HF.desde+'T00:00:00').getTime())return false;if(HF.hasta&&ts>new Date(HF.hasta+'T23:59:59').getTime())return false;}
  }
  return true;
});}
function renderSumChips(){
  var d0=new Date();d0.setHours(0,0,0,0);var t0=d0.getTime();
  var proc=0,pend=0,err=0,okhoy=0;
  for(var i=0;i<HISTLIST.length;i++){var p=HISTLIST[i];if(p.estado==='procesando')proc++;else if(p.estado==='pendiente')pend++;else if(p.estado==='error')err++;if((p.estado==='listo'||p.estado==='entregado')&&histTs(p)>=t0)okhoy++;}
  var defs=[['proc',proc,'En proceso','procesando'],['pend',pend,'Pendientes','pendiente'],['ok',okhoy,'Listos hoy','__okhoy'],['err',err,'Con error','error'],['all',HISTLIST.length,'Todos','']];
  document.getElementById('sumchips').innerHTML=defs.map(function(d){
    var on=(d[3]==='__okhoy')?(HF.estado===''&&HF.fecha==='hoy'):(HF.estado===d[3]&&d[3]!=='');
    return '<div class="schip s-'+d[0]+(on?' on':'')+'" onclick="chipFilter(\\''+d[3]+'\\')"><div class="sn">'+d[1]+'</div><div class="sk">'+d[2]+'</div></div>';
  }).join('');
}
function chipFilter(f){
  if(f==='__okhoy'){HF.estado='';document.getElementById('hf-estado').value='';setHFecha('hoy');return;}
  HF.estado=(HF.estado===f)?'':f;document.getElementById('hf-estado').value=HF.estado;HISTPAGE=0;renderHistory();
}
function setHFecha(v){HF.fecha=v;var segs=document.querySelectorAll('#hf-fecha button');for(var i=0;i<segs.length;i++)segs[i].className=(segs[i].getAttribute('data-v')===v)?'on':'';
  var cust=document.getElementById('hf-custom');if(cust)cust.style.display=(v==='custom')?'flex':'none';
  if(v==='custom'){var f=document.getElementById('hf-desde'),h=document.getElementById('hf-hasta');if(f&&!f.value){f.value=isoDate(Date.now()-604800000);HF.desde=f.value;}if(h&&!h.value){h.value=isoDate(Date.now());HF.hasta=h.value;}}
  HISTPAGE=0;renderHistory();
}
function hfInput(){HF.placa=document.getElementById('hf-placa').value;HF.user=document.getElementById('hf-user').value;HF.estado=document.getElementById('hf-estado').value;HF.tier=document.getElementById('hf-tier').value;HF.origin=document.getElementById('hf-origin').value;var d=document.getElementById('hf-desde'),h=document.getElementById('hf-hasta');HF.desde=d?d.value:'';HF.hasta=h?h.value:'';HISTPAGE=0;renderHistory();}
function clearHF(){HF={placa:'',estado:'',tier:'',origin:'',user:'',fecha:'todo',desde:'',hasta:''};['hf-placa','hf-user','hf-estado','hf-tier','hf-origin'].forEach(function(i){var e=document.getElementById(i);if(e)e.value='';});setHFecha('todo');}
function pestado(e){return '<span class="pill p-'+esc(e)+'">'+esc(e)+'</span>';}
// Badge de nivel y de origen. Internamente siguen BASIC/PRO/ULTRA; al cliente se le venden dos: Básico y Completo.
function nivelTxt(t){return String(t||'PRO').toUpperCase()==='BASIC'?'Básico':'Completo';}
function otier(t){var v=nivelTxt(t);return '<span class="tg tg-'+(v==='Básico'?'BASIC':'PRO')+'"'+(String(t||'PRO').toUpperCase()==='PRO'?' title="Nivel PRO anterior: sin análisis de IA"':'')+'>'+v+'</span>';}
function oorigen(o){var v=(String(o||'servicio').toLowerCase()==='operador')?'operador':'servicio';return '<span class="tg og-'+esc(v)+'">'+esc(v)+'</span>';}
// Índice del reporte VIVO de la placa: id (= pedido que lo generó) + hora de generación + si ESTE
// pedido es el que produjo el reporte publicado (● vivo · ○ lo generó otro pedido de la placa). La
// hora cambia en cada regeneración → así se distingue una versión nueva aunque se sobrescriba la fila.
function oreporte(p){
  if(!p.reportId)return '<span class="meta">—</span>';
  var dot=p.isLiveReport
    ?'<span class="liv" title="Este pedido generó el reporte publicado">●</span>'
    :'<span class="dead" title="El reporte publicado lo generó otro pedido de esta placa">○</span>';
  var t=p.reportGeneratedAt?fmtTime(p.reportGeneratedAt):'';
  return '<span class="ridx">'+dot+' #'+esc(String(p.reportId).slice(0,8))+(t?' · '+esc(t):'')+'</span>';
}
function loadHistory(){fetch('/api/pedidos/history').then(function(r){return r.json()}).then(function(list){
  HISTLIST=list||[];
  renderHistory();
  if(!HISTSEEN&&HISTLIST[0]){HISTSEEN=true; selectPedido(HISTLIST[0].placa,HISTLIST[0].id);}  // por defecto: el último pedido
}).catch(function(){});}
// Usuario que generó el pedido: operador (consola) o, en servicio, su email/id/whatsapp.
function ousuario(p){
  if(String(p.origin||'').toLowerCase()==='operador')return '<span class="tg og-operador">operador</span>';
  var u=p.email||p.userId||p.whatsapp||'';
  if(!u)return '<span class="meta">—</span>';
  var s=String(u), sh=s.length>22?s.slice(0,20)+'…':s;
  return '<span class="meta" title="'+esc(s)+'">'+esc(sh)+'</span>';
}
// Agrupa los pedidos por placa (HISTLIST viene desc por creado → cada grupo queda desc, y el orden
// de grupos es por su generación más reciente). El grupo tiene un "registro principal" (el más
// reciente, en la tabla) y sub-registros (generaciones anteriores, indexadas, expandibles).
function groupHistory(){
  var src=filteredHist(),m={},order=[];
  for(var i=0;i<src.length;i++){var p=src[i],k=p.placa;if(!m[k]){m[k]={placa:k,list:[]};order.push(k);}m[k].list.push(p);}
  return order.map(function(k){return m[k];});
}
function histRow(p,isMain,tog,nSubs,groupPlaca){
  var placaCell=isMain
    ?('<span>'+(tog||'<span style="display:inline-block;width:14px"></span>')+' <b style="font:700 13px ui-monospace,monospace">'+esc(p.placa)+'</b>'+(nSubs?' <span class="meta" title="'+nSubs+' generación(es) anterior(es)">+'+nSubs+'</span>':'')+'</span>')
    :('<span style="padding-left:22px;color:#94A3B8">↳ <span style="font:600 12px ui-monospace,monospace">'+esc(p.placa)+'</span></span>');
  return '<tr'+(groupPlaca?' class="subrow" data-group="'+esc(groupPlaca)+'" style="display:none"':'')+' data-placa="'+esc(p.placa)+'" onclick="selectPedido(\\''+esc(p.placa)+'\\',\\''+esc(p.id)+'\\')">'+
    '<td>'+placaCell+'</td>'+
    '<td>'+oorigen(p.origin)+'</td>'+
    '<td>'+otier(p.tier)+'</td>'+
    '<td>'+ousuario(p)+'</td>'+
    '<td>'+oreporte(p)+'</td>'+
    '<td>'+pestado(p.estado)+(p.error?'<div style="color:#B91C1C;font-size:11px;margin-top:2px">'+esc((p.error||'').slice(0,42))+'</div>':'')+'</td>'+
    '<td>'+esc(fmtTime(p.createdAt))+'</td>'+
    '<td>'+esc(fmtTime(p.finishedAt))+'</td>'+
    '<td style="font:600 12px ui-monospace,monospace;color:#0C6F64">'+fmtDur(p.startedAt||p.createdAt,p.finishedAt)+'</td></tr>';
}
function renderHistory(){
  var tb=document.getElementById('histbody');
  renderSumChips();
  var groups=groupHistory(), total=groups.length;
  var hc=document.getElementById('histcount'); if(hc)hc.textContent='· '+filteredHist().length+' pedido(s) · '+total+' placa(s)';
  if(!total){tb.innerHTML='<tr><td colspan="9" style="color:#64748B">'+(HISTLIST.length?'Sin pedidos que coincidan con el filtro':'Sin pedidos todavía')+'</td></tr>';renderPager(0,1,0);return;}
  var pages=Math.max(1,Math.ceil(total/HISTPER));
  if(HISTPAGE>=pages)HISTPAGE=pages-1; if(HISTPAGE<0)HISTPAGE=0;
  var start=HISTPAGE*HISTPER, slice=groups.slice(start,start+HISTPER);
  var html='';
  slice.forEach(function(g){
    var main=g.list[0], subs=g.list.slice(1), n=subs.length;
    var tog=n?'<span class="gtoggle" onclick="event.stopPropagation();toggleGroup(this,\\''+esc(g.placa)+'\\')" title="Ver generaciones anteriores">▸</span>':'<span style="display:inline-block;width:14px"></span>';
    html+=histRow(main,true,tog,n,null);
    for(var j=0;j<subs.length;j++)html+=histRow(subs[j],false,'',0,g.placa);
  });
  tb.innerHTML=html;
  renderPager(total,pages,start+slice.length);
  markSel();
}
// Expande/colapsa los sub-registros (generaciones anteriores) de una placa.
function toggleGroup(el,placa){
  var open=el.textContent.indexOf('▾')>=0; el.textContent=open?'▸':'▾';
  var rows=document.querySelectorAll('#histbody tr.subrow[data-group="'+placa+'"]');
  for(var i=0;i<rows.length;i++)rows[i].style.display=open?'none':'table-row';
}
function renderPager(total,pages,shownEnd){
  var el=document.getElementById('histpager'); if(!el)return;
  if(!total){el.innerHTML='';return;}
  el.innerHTML='<button onclick="histPage(-1)"'+(HISTPAGE<=0?' disabled':'')+'>‹ Anterior</button>'+
    '<span>Página '+(HISTPAGE+1)+' de '+pages+'</span>'+
    '<button onclick="histPage(1)"'+(HISTPAGE>=pages-1?' disabled':'')+'>Siguiente ›</button>'+
    '<span style="margin-left:auto">'+(HISTPAGE*HISTPER+1)+'–'+shownEnd+' de '+total+'</span>';
}
function setPerPage(v){HISTPER=parseInt(v,10)||50;HISTPAGE=0;var t=document.getElementById('perTop');if(t)t.value=String(HISTPER);renderHistory();}
function histPage(d){HISTPAGE+=d;renderHistory();}
function markSel(){var rows=document.querySelectorAll('#histbody tr');for(var i=0;i<rows.length;i++){var sub=rows[i].getAttribute('data-group')?'subrow':'';var sel=(rows[i].getAttribute('data-placa')===SELECTED)?'sel':'';rows[i].className=(sub&&sel)?sub+' '+sel:(sub||sel);}}
function hHeader(pl){return '<h2>'+esc(pl)+' <button class="sec" style="font-size:13px;padding:6px 12px" onclick="requeuePedido()">↻ Re-generar reporte</button></h2>';}
function detailTabs(){return '<div class="tabs" style="margin:10px 0 12px">'+
  '<button class="tab'+(DTAB==='fuentes'?' active':'')+'" onclick="showDetailTab(\\'fuentes\\')">Fuentes</button>'+
  '<button class="tab'+(DTAB==='reporte'?' active':'')+'" onclick="showDetailTab(\\'reporte\\')">Reporte al usuario</button></div>';}
function selectPedido(pl,id){SELECTED=pl;SELECTED_ID=id;DTAB='fuentes';markSel();showDetailTab('fuentes');}
function showDetailTab(t){DTAB=t;if(t==='reporte')loadWebReport();else loadFuentes();}
// ── Reintento por fuente: re-corre SOLO esa fuente (/api/retry persiste el éxito en reporte.json y
// RE-PUBLICA el reporte del cliente) y recarga la vista → la barra y el "Reporte al usuario" se actualizan.
var FAILEDSRC=[];
// Fuentes que se están REINTENTANDO ahora mismo (clave placa|src). El reintento corre INLINE en el
// servidor (bloquea la respuesta minutos) y NO encola → sin esto la consola no mostraba NADA. Marcamos
// la fuente como "reintentando…" al instante y re-renderizamos; renderFuentes respeta este set aunque
// el reporte.json siga con el error viejo, y lo limpiamos al resolver.
var RETRYING={};
function retrySource(src,btn){var pl=SELECTED;if(!pl)return;src=srcId(src);var k=pl+'|'+src;
  if(RETRYING[k])return; // ya en curso → evita doble reintento (y doble carga en el servidor)
  RETRYING[k]=1;
  log('↻ reintentando '+src+' ('+pl+') …');
  if(SELECTED===pl&&DTAB==='fuentes')loadFuentes(); // pinta "reintentando…" + banner arriba YA
  fetch('/api/retry',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({placa:pl,source:src})})
   .then(function(r){return r.json()}).then(function(res){log('↻ '+src+' → '+(res.status||res.error||'?'));delete RETRYING[k];if(SELECTED===pl&&DTAB==='fuentes')loadFuentes();})
   .catch(function(e){log('✖ '+e);delete RETRYING[k];if(SELECTED===pl&&DTAB==='fuentes')loadFuentes();});}
function retryFailed(){var pl=SELECTED,list=(FAILEDSRC||[]).slice();if(!pl||!list.length)return;
  list.forEach(function(s){RETRYING[pl+'|'+s]=1;}); // marca TODAS de una → banner "Reintentando N…"
  log('↻ reintentando '+list.length+' fuente(s) fallida(s) …');
  if(SELECTED===pl&&DTAB==='fuentes')loadFuentes();
  var i=0;(function next(){if(i>=list.length){if(SELECTED===pl&&DTAB==='fuentes')loadFuentes();return;}
    var s=list[i++],k=pl+'|'+s;
    fetch('/api/retry',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({placa:pl,source:s})})
     .then(function(r){return r.json()}).then(function(res){log('↻ '+s+' → '+(res.status||res.error||'?'));delete RETRYING[k];if(SELECTED===pl&&DTAB==='fuentes')loadFuentes();next();}).catch(function(){delete RETRYING[k];if(SELECTED===pl&&DTAB==='fuentes')loadFuentes();next();});})();}
// ── Pestaña FUENTES: barras PERSISTENTES por fuente (color + tiempo) + capturas miniatura + logs ──
// Fusiona el reporte.json (resultados finales con ms + capturas) con el estado EN VIVO (/api/engine)
// para que las fuentes aún en curso muestren su barra; así las barras nunca desaparecen.
function loadFuentes(){var pl=SELECTED,d=document.getElementById('pdetail');if(!d)return;
  if(!d.querySelector('.fsr')&&!d.querySelector('.shotgrid'))d.innerHTML=hHeader(pl)+detailTabs()+'<div class="pmeta">Cargando…</div>';
  // ¿Generación MÁS RECIENTE de la placa? HISTLIST viene desc por creado → el primero de la placa es el último.
  // Si es una generación ANTERIOR, se pide su SNAPSHOT (reporte-<id>.json) → muestra SUS fuentes, no las de la última.
  var latest=null;for(var m=0;m<HISTLIST.length;m++){if(HISTLIST[m].placa===pl){latest=HISTLIST[m];break;}}
  var oldGen=!!(latest&&String(latest.id)!==String(SELECTED_ID));
  var repUrl='/api/pedido-report?placa='+encodeURIComponent(pl)+(oldGen?'&id='+encodeURIComponent(SELECTED_ID):'');
  Promise.all([
    fetch(repUrl).then(function(r){return r.json()}).catch(function(){return {results:[]};}),
    fetch('/api/engine').then(function(r){return r.json()}).catch(function(){return {};})
  ]).then(function(a){
    if(SELECTED!==pl||DTAB!=='fuentes')return;
    var rep=a[0]||{},s=a[1]||{},results=rep.results||[];
    // El job en curso es de la ÚLTIMA generación → no aplica a una generación anterior seleccionada.
    var cj=oldGen?null:(((s.currentJobs)||[]).filter(function(c){return c.placa===pl;})[0]);
    // Fuentes ESPERADAS (para marcar "sin resultado" las descartadas) solo aplican a la ÚLTIMA corrida.
    var cur=null;for(var k=0;k<HISTLIST.length;k++){if(String(HISTLIST[k].id)===String(SELECTED_ID)){cur=HISTLIST[k];break;}}
    var tier=(cur&&cur.tier)||'PRO';
    var expected=(!oldGen&&tier!=='BASIC')?(s.autoSources||[]):[];
    renderFuentes(pl,rep,results,cj,expected,oldGen);
    if(cj&&DTAB==='fuentes'&&SELECTED===pl)setTimeout(function(){if(DTAB==='fuentes'&&SELECTED===pl)loadFuentes();},4000);
  });}
function fbarCls(status){return (status==='ERROR')?'err':((status==='RUNNING')?'run':((status==='PENDING')?'pend':((status==='MISSING')?'miss':'ok')));}
function renderFuentes(pl,rep,results,cj,expected,oldGen){var d=document.getElementById('pdetail');if(!d)return;expected=expected||[];
  var byId={};results.forEach(function(r){byId[srcId(r.source)]=r;});
  var cjById={};if(cj&&cj.sources)cj.sources.forEach(function(x){cjById[srcId(x.source)]=x;});
  var order=[],seen={};function add(id){id=srcId(id);if(!seen[id]){seen[id]=1;order.push(id);}}
  if(cj&&cj.sources)cj.sources.forEach(function(x){add(x.source);});
  results.forEach(function(r){add(r.source);});
  expected.forEach(function(s){add(s);}); // incluye fuentes que NO llegaron al reporte (descartadas)
  var okN=0,errN=0,runN=0,missN=0,retryN=0,failed=[];
  var bars=order.map(function(id){var r=byId[id],live=cjById[id];
    // Si el pedido está EN CURSO (cj), el estado EN VIVO manda sobre el reporte.json guardado (que es de
    // la consulta ANTERIOR de esta placa) → no se "pega" el resultado viejo. Sin job corriendo = reporte final.
    var status=cj?(live?live.status:'PENDING'):(r?r.status:'MISSING');
    var cls=fbarCls(status),w=(cls==='pend')?0:((cls==='run')?55:100);
    // Reintento manual EN CURSO (inline en el servidor): pisa el error viejo con "reintentando…" animado,
    // así el operador ve que algo está pasando (antes quedaba ciego minutos). Se limpia al resolver.
    var retrying=!oldGen&&RETRYING[pl+'|'+id];
    if(retrying){cls='retry';w=60;}
    if(cls==='retry')retryN++;else if(cls==='ok')okN++;else if(cls==='err'){errN++;failed.push(id);}else if(cls==='run')runN++;else if(cls==='miss'){missN++;failed.push(id);}
    var t=(!cj&&!retrying&&r&&r.ms!=null&&cls!=='run'&&cls!=='pend')?('<span class="tm">'+(r.ms/1000).toFixed(1)+'s</span>'):'';
    var lab=retrying?'reintentando…':((cls==='run')?'corriendo…':((cls==='pend')?'en cola':((cls==='miss')?'sin resultado':esc(status))));
    var rbtn=(!retrying&&!oldGen&&(cls==='err'||cls==='miss'))?('<button class="reint" title="Reintentar solo esta fuente" onclick="retrySource(\\''+id+'\\',this)">↻</button>'):'';
    return '<div class="fsr"><span class="sn" title="'+esc(id)+'">'+esc(id)+'</span><div class="tk"><div class="fl fl-'+cls+'" style="width:'+w+'%"></div></div><span class="st2 '+cls+'">'+t+lab+'</span>'+rbtn+'</div>';
  }).join('');
  FAILEDSRC=oldGen?[]:failed;
  // Capturas y logs son POR PLACA (se sobrescriben cada corrida) → solo tienen sentido en la última generación.
  var shots=(oldGen?[]:order.filter(function(id){if(cj){var lv=cjById[id];return lv&&lv.status!=='PENDING'&&lv.status!=='RUNNING';}var r=byId[id];return r&&r.screenshot;})).map(function(id){
    var st=cj?((cjById[id]||{}).status):((byId[id]||{}).status),cls=fbarCls(st);
    var col=(cls==='err')?'var(--err)':((cls==='run')?'var(--run)':'var(--ok)'),u='/shot/'+encodeURIComponent(pl)+'/'+id+'.png?t='+Date.now();
    return '<div class="shotc" onclick="lbOpenImg(\\''+u+'\\',\\''+id+' · '+esc(pl)+'\\')"><img src="'+u+'" onerror="this.parentNode.style.display=\\'none\\'"><div class="cc"><span>'+esc(id)+'</span><span class="dd" style="background:'+col+'"></span></div></div>';
  }).join('');
  // Títulos del historial (Síguelo): estado de cada uno + su PDF (y la captura del fallo si no se leyó).
  var hEst=(!oldGen&&byId['historial']&&byId['historial'].data&&byId['historial'].data.titulosEstado)||[];
  var asientosBlock=hEst.length?('<div class="lh" style="margin-top:16px">📄 Asientos del historial · '+hEst.filter(function(e){return e.estado==='ok';}).length+' de '+hEst.length+' leídos</div><div class="loglinks2">'+hEst.map(function(e){
    var c=e.estado==='ok'?'var(--ok)':(e.estado==='no_legible'?'var(--run)':'var(--err)');
    var lab=e.estado==='ok'?'leído':(e.estado==='no_legible'?'ilegible':('falló'+(e.detalle?(' · '+esc(e.detalle)):'')));
    var pdf=e.pdf?('<a href="/asiento/'+encodeURIComponent(pl)+'/'+encodeURIComponent(e.titulo)+'" target="_blank">'+esc(e.titulo)+' (PDF)</a>'):('<span>'+esc(e.titulo)+'</span>');
    var diag=e.estado==='fallo'?(' <a href="#" onclick="lbOpenImg(\\'/shot/'+encodeURIComponent(pl)+'/siguelo-'+encodeURIComponent(e.titulo)+'.png?t='+Date.now()+'\\',\\''+esc(e.titulo)+'\\');return false">captura</a>'):'';
    return '<span style="display:inline-flex;gap:6px;align-items:center">'+pdf+' <b style="color:'+c+'">'+lab+'</b>'+diag+'</span>';
  }).join(''))+'</div>':'';
  var shotBlock=shots?('<div class="lh" style="margin-top:16px">📸 Capturas por fuente · clic para ampliar</div><div class="shotgrid">'+shots+'</div>'):'';
  var logsBlock=oldGen?'':('<div class="lh" style="margin-top:16px">Logs por fuente</div><div class="loglinks2">'+order.map(function(id){return '<a href="/log/'+encodeURIComponent(pl)+'/'+id+'" target="_blank">'+esc(id)+'</a>';}).join('')+'</div>');
  var note=oldGen?('<div class="webnote" style="margin-bottom:10px">📌 <b>Generación anterior</b>'+(rep.generatedAt?(' · '+esc(fmtTime(rep.generatedAt))):'')+' — estas son sus fuentes. Las capturas y logs solo se guardan de la corrida <b>más reciente</b> de la placa.'+(rep.stale?' <b style="color:var(--warn)">(snapshot no disponible; se muestra la última)</b>':'')+'</div>'):'';
  var pct=cj?(cj.percent||0):100;
  var probN=errN+missN;
  // Banner ARRIBA del panel mientras haya reintentos en curso (el reintento es inline en el servidor →
  // no aparece en la cola/"En proceso"; este banner es la señal de que está corriendo).
  var retryList=oldGen?[]:order.filter(function(id){return RETRYING[pl+'|'+id];});
  var rbanner=retryList.length?('<div class="retrybanner"><span class="spin"></span>Reintentando '+retryList.length+' fuente(s): <b>'+esc(retryList.join(', '))+'</b> … corre en el servidor, puede tardar unos minutos.</div>'):'';
  var meta='<div class="pmeta">'+order.length+' fuentes · <span style="color:var(--ok)">'+okN+' ok</span>'+(retryN?' · <span style="color:var(--run)">'+retryN+' reintentando</span>':'')+(runN?' · <span style="color:var(--run)">'+runN+' corriendo</span>':'')+(errN?' · <span style="color:var(--err)">'+errN+' con error</span>':'')+(missN?' · <span style="color:var(--warn)">'+missN+' sin resultado</span>':'')+((probN&&!oldGen)?' <button class="reintall" onclick="retryFailed()">↻ Reintentar '+probN+'</button>':'')+(cj?' · '+pct+'%':(rep.generatedAt?' · generado '+esc(fmtTime(rep.generatedAt)):''))+'</div>';
  var body=order.length?(note+rbanner+meta+'<div style="margin-top:8px">'+bars+'</div>'+asientosBlock+shotBlock+logsBlock):('<div class="pmeta">'+(cj?('Procesando… '+pct+'%'):'Aún sin reporte para esta placa.')+'</div>');
  d.innerHTML=hHeader(pl)+detailTabs()+body;}
// ── Pestaña REPORTE AL USUARIO: el Report normalizado (lo que ve el cliente) ──
// Render NATIVO local por defecto: lee el reporte.json del propio VPS (/api/pedido-webreport)
// con TODOS los payloads, sin candado ni token ni Vercel → nunca se rompe. El iframe con la web
// REAL del cliente queda como opción bajo demanda (botón "Ver como lo ve el cliente"), útil para
// QA visual pero dependiente de que el OPERATOR_PREVIEW_TOKEN del VPS coincida con el de Vercel.
function loadWebReport(){var pl=SELECTED,d=document.getElementById('pdetail');
  d.innerHTML=hHeader(pl)+detailTabs()+'<div class="pmeta">Cargando reporte…</div>';
  fetch('/api/pedido-webreport?placa='+encodeURIComponent(pl)).then(function(r){return r.json()}).then(function(rep){
    var webBtn=WEB_BASE?'<button class="sec" onclick="openClientWeb()">Ver como lo ve el cliente (web) ↗</button>':'';
    d.innerHTML=hHeader(pl)+detailTabs()+
      '<div class="row" style="justify-content:space-between;align-items:center;margin-bottom:10px">'+
        '<span class="meta">Vista nativa · datos del VPS, sin candado (no depende de Vercel ni del token).</span>'+webBtn+'</div>'+
      ((rep&&!rep.missing)?renderWebReport(rep):'<div class="pmeta">Aún sin reporte consolidado (el pedido no ha terminado).</div>')+
      '<div id="clientWebBox"></div>';
  }).catch(function(e){d.innerHTML=hHeader(pl)+detailTabs()+'<div class="pmeta">✖ '+esc(e)+'</div>';});}
// Abre DIRECTO la web REAL del cliente (?preview=TOKEN) en una pestaña nueva. La pestaña se abre
// SÍNCRONA dentro del clic (si esperáramos al fetch del token, el bloqueador de popups la mataría)
// y le inyectamos la URL firmada cuando llega el token. No se embebe en iframe: la web pone
// X-Frame-Options: DENY / CSP frame-ancestors 'none' (anti-clickjacking) → pestaña nueva, no iframe.
function openClientWeb(){var pl=SELECTED;if(!pl)return;
  var w=window.open('about:blank','_blank');       // abre YA, dentro del gesto de clic
  if(w){try{w.opener=null;}catch(e){}}             // corta el opener (anti reverse-tabnabbing)
  // Pide un token de preview FIRMADO y efímero (opción B): el secreto no viaja en la URL, solo la
  // firma con expiración → un enlace filtrado muere pronto y solo abre esta placa.
  fetch('/api/preview-token?placa='+encodeURIComponent(pl)).then(function(r){return r.json()}).then(function(o){
    var tok=o&&o.token;
    var url=WEB_BASE+'/reporte/'+encodeURIComponent(pl)+(tok?'?preview='+encodeURIComponent(tok):'');
    if(w){w.location.href=url;return;}
    // El popup fue bloqueado → dejamos el enlace a mano en la caja (fallback, un solo clic).
    var box=document.getElementById('clientWebBox');
    if(box)box.innerHTML='<div class="card wide" style="margin-top:14px"><a href="'+url+'" target="_blank" rel="noopener noreferrer" style="display:inline-block;background:var(--teal);color:#fff;font-weight:600;padding:10px 16px;border-radius:10px;text-decoration:none">Abrir el reporte del cliente ↗</a>'+
      '<div class="meta" style="margin-top:8px">'+(tok?'Enlace firmado · válido solo para esta placa':'<b style="color:#B45309">⚠ sin OPERATOR_PREVIEW_TOKEN: se verá con candado</b>')+'</div></div>';
  }).catch(function(e){if(w){try{w.close();}catch(x){}}var box=document.getElementById('clientWebBox');if(box)box.innerHTML='<div class="meta">✖ '+esc(e)+'</div>';});}
// (showLiveLogs se fusionó en loadFuentes/renderFuentes: barras persistentes por fuente en vivo y al terminar.)
// Render compacto del reporte normalizado (lo que recibe el cliente).
var KIND_LABEL={REGISTRAL:'Identidad',IDENTIDAD_ESPECIFICA:'Identidad específica y características',SEGUROS:'SOAT',SINIESTRALIDAD:'Siniestralidad',PAPELETAS:'Papeletas e infracciones',CAPTURA:'Orden de captura',REVISION_TECNICA:'Revisión técnica',TRANSPORTE:'Uso como taxi/transporte',GRAVAMENES:'Gravámenes/prendas',HISTORIAL:'Historial de registros',MULTAS_ELECTORALES:'Multas electorales',IA:'Análisis con IA'};
// Badge de estado por sección: verde=AVAILABLE, rojo=UNAVAILABLE/ERROR (fuente falló → re-generar), gris=el resto.
function secBadge(st){var c=st==='AVAILABLE'?'b-ENCONTRADO':((st==='UNAVAILABLE'||st==='ERROR')?'b-ERROR':'b-SIN_REGISTRO');
  return '<span class="badge '+c+'" style="float:right">'+esc(st||'')+'</span>';}
function defRows(items){var rows=items.filter(function(x){return x[1]!=null&&x[1]!==''});if(!rows.length)return'';
  return '<div style="font-size:13px;line-height:1.7">'+rows.map(function(x){return '<div><span style="color:#64748B">'+x[0]+':</span> '+esc(x[1])+'</div>'}).join('')+'</div>';}
function sectionSummary(s){var p=s.payload;if(s.status!=='AVAILABLE')return '('+String(s.status||'').toLowerCase()+')';if(!p)return '—';
  switch(s.kind){
    case 'SEGUROS':return (p.hasActiveSoat?'SOAT vigente':'Sin SOAT vigente')+(p.insurer?' · '+esc(p.insurer):'');
    case 'SINIESTRALIDAD':return (p.hasSiniestro?'Registra siniestralidad':'Sin siniestros')+(p.auction?' · subasta: '+esc(p.auction.subasta||p.auction.fuente||''):'');
    case 'PAPELETAS':return (p.count||p.total||0)+' papeleta(s)'+(p.pendingAmount?' · S/ '+Number(p.pendingAmount).toFixed(2):'')+(p.benefitAmount?' · beneficio S/ '+Number(p.benefitAmount).toFixed(2)+(p.benefitUntil?' hasta '+esc(p.benefitUntil):''):'');
    case 'CAPTURA':return p.hasCapture?'CON orden de captura':'Sin orden de captura';
    case 'REVISION_TECNICA':return (p.hasValid?'Vigente':'Vencida/sin registro')+(p.validUntil?' hasta '+esc(p.validUntil):'');
    case 'TRANSPORTE':return p.isPublicTransport?('Taxi/transporte: '+esc(p.modality||'sí')+(p.detail?' · '+esc(p.detail):'')):'No figura como taxi';
    case 'GRAVAMENES':return (p.hasLiens?'Registra gravamen/carga':'Sin gravámenes')+(p.items&&p.items.length?' ('+p.items.length+')':'');
    case 'IDENTIDAD_ESPECIFICA':return 'Versión: '+esc(p.version||'—')+(p.bodywork?' · '+esc(p.bodywork):'')+(p.fuel?' · '+esc(p.fuel):'')+(p.displacement?' · '+esc(p.displacement):'');
    case 'HISTORIAL':return (p.transfers||0)+' transferencia(s) · '+(p.totalAsientos||0)+' asientos'+(p.flags&&(p.flags.aseguradora||p.flags.remate)?' · ⚠ banderas':'');
    case 'IA':return 'Veredicto: '+esc(p.verdict||'—')+((p.redFlags&&p.redFlags.length)?' · '+p.redFlags.length+' bandera(s)':'')+(p.summary?' · '+esc(String(p.summary).slice(0,80)):'');
    default:return '—';
  }
}
function renderWebReport(rep){var v=rep.vehicle,html='';
  if(v&&v.stolenAlert)html+='<div class="flag-banner">🚩 ALERTA DE ROBO — verificar con SUNARP/PNP</div>';
  if(v){html+='<div class="card wide"><h3>Identidad básica del vehículo</h3>'+
    defRows([['Placa',v.plateDisplay],['Marca',v.brand],['Modelo',v.model],['Año',v.year],['Color',v.color],['Serie',v.serie],['VIN',v.vin],['Motor',v.engineNumber],['Placa anterior',v.platePrevious],['Estado',v.registralStatus],['Sede',v.sede]])+
    (v.owner?'<div style="margin-top:8px;font-size:13px"><span style="color:#64748B">Propietario(s):</span> '+esc(v.owner.name)+'</div>':'')+'</div>';}
  var secs=(rep.sections||[]).filter(function(s){return s.kind!=='REGISTRAL'&&s.status!=='COMING_SOON'});
  html+='<div class="cards">'+secs.map(function(s){return '<div class="card"><h3>'+esc(KIND_LABEL[s.kind]||s.kind)+secBadge(s.status)+'</h3><div class="sum">'+sectionSummary(s)+'</div></div>';}).join('')+'</div>';
  return '<div class="meta" style="margin-bottom:10px">Vista de lo que recibe el cliente. (Básico: identidad/propietarios/SOAT · Completo: el resto.)</div>'+html;
}
// Re-generar = CREAR UN NUEVO pedido (sub-registro) de la misma placa/nivel, NO reusar la fila:
// así cada generación queda con su propio creado/terminado/duración y su usuario (operador).
function requeuePedido(){if(!SELECTED){alert('Selecciona un pedido');return;}
  var cur=null;for(var i=0;i<HISTLIST.length;i++){if(String(HISTLIST[i].id)===String(SELECTED_ID)){cur=HISTLIST[i];break;}}
  var tier=(cur&&cur.tier)||'PRO';
  log('↻ re-generando '+SELECTED+' ('+tier+') — nuevo registro …');
  fetch('/api/pedido',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({placa:SELECTED,tier:tier})})
   .then(function(r){return r.json()}).then(function(x){if(x.error){log('✖ '+x.error);return;}log('↻ nuevo pedido #'+esc(x.id)+' ('+nivelTxt(x.tier||tier)+') — el motor lo tomará si está ENCENDIDO');loadHistory();}).catch(function(e){log('✖ '+e)});}
function enqueue(){var p=document.getElementById('qplaca').value.toUpperCase().replace(/[^A-Z0-9]/g,'');if(!p){alert('Pon una placa');return;}
  var tier=document.getElementById('qtier').value;
  fetch('/api/pedido',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({placa:p,tier:tier,whatsapp:document.getElementById('qwa').value,email:document.getElementById('qmail').value})})
   .then(function(r){return r.json()}).then(function(x){log('＋ pedido '+nivelTxt(x.tier||tier)+' encolado: '+esc(x.placa)+' (#'+esc(x.id)+')');document.getElementById('qplaca').value='';loadHistory();}).catch(function(e){log('✖ '+e)});}
// ── Fuentes activas del motor automático (elegibles desde la consola) ──
var AUTOSRC_TOTAL=0;
function updAutoSummary(active,total,ovr){var s=document.getElementById('autoSrcSummary');if(s)s.textContent=active+' de '+total+' fuentes activas · '+(ovr?'personalizado':'por defecto');}
function loadAutoSources(){fetch('/api/auto-sources').then(function(r){return r.json()}).then(function(o){
  var active=o.active||[],all=o.all||[];AUTOSRC_TOTAL=all.length;
  document.getElementById('autoSrcBox').innerHTML=all.map(function(x){var on=active.indexOf(x.id)>=0;
    return '<label class="src" style="margin:0 12px 6px 0"><input type="checkbox" '+(on?'checked':'')+' value="'+esc(x.id)+'" onchange="saveAutoSources()"> '+esc(x.label)+'</label>';}).join('')+
    '<div class="meta" style="margin-top:4px">Aplica a pedidos <b>Completo</b> nuevos (el Básico usa su combo fijo). Desmarca una fuente para que el motor no la corra.</div>';
  updAutoSummary(active.length,all.length,o.overridden);
}).catch(function(){});}
function toggleAutoSrc(){var b=document.getElementById('autoSrcBox');b.style.display=(b.style.display==='none')?'block':'none';if(b.style.display==='block')loadAutoSources();}
function saveAutoSources(){var c=[].slice.call(document.querySelectorAll('#autoSrcBox input:checked')).map(function(i){return i.value});
  fetch('/api/auto-sources',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sources:c})})
   .then(function(r){return r.json()}).then(function(o){var a=o.active||[];log('⚙ fuentes del motor: '+a.length+' activas ('+a.join(', ')+')');updAutoSummary(a.length,AUTOSRC_TOTAL,o.overridden);}).catch(function(e){log('✖ '+e)});}
// ── Memoria (reúso parcial por fuente dentro del TTL) ──
function memNota(o){var n=document.getElementById('memNota');if(!n)return;n.textContent=o.plazoPublicado?('Si un cliente repite una placa después de '+o.horasCobro+' h, descuenta 1 consulta y trae datos nuevos.'):'La web todavía no recibió este plazo; se reintenta cada 5 min. Mientras tanto usa el anterior.';n.style.color=o.plazoPublicado?'':'var(--err)';}
function loadMemory(){fetch('/api/memory').then(function(r){return r.json()}).then(function(o){
  var chk=document.getElementById('memChk'),ttl=document.getElementById('memTtl');
  chk.checked=!!o.enabled; ttl.value=String(o.ttlHours||24); ttl.disabled=!o.enabled; memNota(o);
}).catch(function(){});}
function saveMemory(){var en=document.getElementById('memChk').checked,ttl=parseInt(document.getElementById('memTtl').value,10)||24;
  document.getElementById('memTtl').disabled=!en;
  fetch('/api/memory',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled:en,ttlHours:ttl})})
   .then(function(r){return r.json()}).then(function(o){memNota(o);log('🧠 memoria '+(o.enabled?('ON · reusa fuentes buenas < '+o.ttlHours+'h, re-corre solo las fallidas'):'OFF (corre todas las fuentes)'));}).catch(function(e){log('✖ '+e)});}

// ── Lightbox de capturas ──
function lbOpenImg(src,title){document.getElementById('lbTitle').textContent=title||'captura';document.getElementById('lbImg').src=src;document.getElementById('lbFoot').textContent=(src||'').split('?')[0];document.getElementById('lightbox').classList.add('on');}
function lbClose(ev){if(ev&&ev.target&&ev.target.id&&ev.target.id!=='lightbox')return;document.getElementById('lightbox').classList.remove('on');}
document.addEventListener('keydown',function(e){if(e.key==='Escape')document.getElementById('lightbox').classList.remove('on');});

// ── Dashboard de Métricas ──────────────────────────────────────────────────
var MEVENTS=[], MR={range:'7d',gran:3600000}, SELB=null, MBUCKETS=[], MSTART=0, MEND=0, MLOADED=false;
var DAYms=86400000, HOURms=3600000;
var FNOTE={atu:'IP datacenter (reCAPTCHA v3)','apeseg-soat':'timeout bajo carga',historial:'lockout SPRL por IP','sat-papeletas':'reCAPTCHA v2',sigm:'Turnstile','mtc-citv':'captcha imagen','sat-captura':'captcha imagen','callao-papeletas':'captcha imagen','sbs-soat':'reCAPTCHA v3',sunarp:'Turnstile pasivo'};
var SRC_PAID=['sunarp','historial','sat-captura','sat-papeletas','callao-papeletas','mtc-citv','apeseg-soat','sbs-soat','atu','sigm'], SRC_BASIC=['sunarp','apeseg-soat','mtc-citv'];
var TCOST={BASIC:0.007,PRO:0.025,ULTRA:0.025};
function mpad(n){return(n<10?'0':'')+n;}
function toInput(ts){var d=new Date(ts);return d.getFullYear()+'-'+mpad(d.getMonth()+1)+'-'+mpad(d.getDate());}
function mfDate(ts){var d=new Date(ts);return mpad(d.getDate())+'/'+mpad(d.getMonth()+1);}
function mfTime(ts){var d=new Date(ts);return mpad(d.getHours())+':'+mpad(d.getMinutes());}
function mfDT(ts){return mfDate(ts)+' '+mfTime(ts);}
function mprep(evs){var pb={};evs.forEach(function(e){if(e.tier!=='BASIC'){(pb[e.placa]=pb[e.placa]||[]).push(e.ts);}});
  Object.keys(pb).forEach(function(k){pb[k].sort(function(a,b){return a-b;});});
  evs.forEach(function(e){if(e.tier==='BASIC'){var a=pb[e.placa]||[],f=0;for(var i=0;i<a.length;i++){if(a[i]>e.ts){f=a[i];break;}}if(f){e.conv=true;e.convDelay=f-e.ts;}}});return evs;}
function loadMetrics(){fetch('/api/metrics').then(function(r){return r.json()}).then(function(o){MEVENTS=mprep((o&&o.events)||[]);MLOADED=true;mgen();}).catch(function(){document.getElementById('m-selinfo').innerHTML='<span style="color:var(--err)">No se pudo cargar /api/metrics</span>';});}
function msetRange(v){MR.range=v;var b=document.querySelectorAll('#m-range button');for(var i=0;i<b.length;i++)b[i].className=(b[i].getAttribute('data-v')===v)?'on':'';
  var cust=(v==='custom'),cs=document.querySelectorAll('.m-custom');for(var j=0;j<cs.length;j++)cs[j].style.display=cust?'flex':'none';
  if(cust){var f=document.getElementById('m-from'),h=document.getElementById('m-to');if(f&&!f.value)f.value=toInput(Date.now()-7*DAYms);if(h&&!h.value)h.value=toInput(Date.now());}}
function msetGran(g){MR.gran=g;var b=document.querySelectorAll('#m-gran button');for(var i=0;i<b.length;i++)b[i].className=(parseInt(b[i].getAttribute('data-v'),10)===g)?'on':'';}
function mBounds(){var end=Date.now(),start,t=new Date();t.setHours(0,0,0,0);
  if(MR.range==='hoy')start=t.getTime();
  else if(MR.range==='7d')start=end-7*DAYms;
  else if(MR.range==='mes')start=end-30*DAYms;
  else if(MR.range==='todo')start=MEVENTS.length?MEVENTS[0].ts:end-30*DAYms;
  else{var f=document.getElementById('m-from').value,h=document.getElementById('m-to').value;start=f?new Date(f+'T00:00:00').getTime():end-7*DAYms;end=h?new Date(h+'T23:59:59').getTime():end;}
  return [start,end];}
function bucketize(evs,start,end,g){var s0=Math.floor(start/g)*g,map={};
  evs.forEach(function(e){if(e.ts>=start&&e.ts<end){var k=Math.floor(e.ts/g);(map[k]=map[k]||[]).push(e);}});
  var out=[];for(var t=s0;t<end;t+=g){var k=Math.floor(t/g);out.push({t0:t,t1:t+g,events:map[k]||[]});}return out;}
function mgen(){if(!MLOADED)return;var b=mBounds();MSTART=b[0];MEND=b[1];var g=MR.gran;
  var cnt=Math.ceil((MEND-Math.floor(MSTART/g)*g)/g);
  if(cnt>1600){document.getElementById('m-selinfo').innerHTML='<span style="color:var(--err)">⚠ '+cnt+' puntos: sube la granularidad o acorta el rango.</span>';document.getElementById('mainChart').innerHTML='';document.getElementById('mainAxis').innerHTML='';return;}
  var evs=MEVENTS.slice().sort(function(a,b){return a.ts-b.ts;});
  MBUCKETS=bucketize(evs,MSTART,MEND,g);SELB=null;renderMain();renderMDerived();}
function mScope(){if(SELB!=null&&MBUCKETS[SELB])return MBUCKETS[SELB].events;var all=[];for(var i=0;i<MBUCKETS.length;i++)all=all.concat(MBUCKETS[i].events);return all;}
function mfBucket(bk){return MR.gran>=DAYms?mfDate(bk.t0):(mfDate(bk.t0)+' '+mfTime(bk.t0)+'–'+mfTime(bk.t1));}
function renderMain(){var counts=MBUCKETS.map(function(bk){return bk.events.length;});
  var mx=Math.max(1,Math.max.apply(null,counts)),peak=counts.indexOf(Math.max.apply(null,counts)),dense=MBUCKETS.length>90;
  var box=document.getElementById('mainChart');box.className='bars'+(dense?' dense':'');
  box.innerHTML=MBUCKETS.map(function(bk,i){var n=bk.events.length,cls=(i===SELB)?'sel':(i===peak&&n>0?'peak':'');
    return '<div class="b '+cls+'" style="height:'+Math.max(2,n/mx*100)+'%" onclick="mpick('+i+')"><span class="bl">'+mfBucket(bk)+' · '+n+'</span></div>';}).join('');
  var step=Math.max(1,Math.ceil(MBUCKETS.length/12));
  document.getElementById('mainAxis').innerHTML=MBUCKETS.map(function(bk,i){return '<span>'+((i%step===0)?(MR.gran>=DAYms?mfDate(bk.t0):mfTime(bk.t0)):'')+'</span>';}).join('');
  document.getElementById('peakLabel').textContent=MBUCKETS.length&&mx>0?('pico '+(MR.gran>=DAYms?mfDate(MBUCKETS[peak].t0):mfTime(MBUCKETS[peak].t0))+' · '+mx):'';}
function mpick(i){SELB=(SELB===i)?null:i;renderMain();renderMDerived();}
function mclear(){SELB=null;renderMain();renderMDerived();}
function renderMDerived(){
  var sc=mScope(),total=sc.length;
  var si=document.getElementById('m-selinfo');
  if(SELB!=null&&MBUCKETS[SELB])si.innerHTML='🔎 Punto: <b>'+mfBucket(MBUCKETS[SELB])+'</b> · '+total+' reportes <button class="fclr" onclick="mclear()">✕ ver todo el rango</button>';
  else si.innerHTML='Rango: <b>'+mfDT(MSTART)+' → '+mfDT(MEND)+'</b> · '+total+' reportes';
  var clean=0,cnt={};for(var i=0;i<sc.length;i++){var e=sc[i];if(!e.fails||!e.fails.length)clean++;(e.fails||[]).forEach(function(s){cnt[s]=(cnt[s]||0)+1;});}
  var wf=total-clean,cleanPct=total?Math.round(clean/total*100):0,failPct=total?100-cleanPct:0;
  var farr=Object.keys(cnt).map(function(s){return{s:s,n:cnt[s]};}).sort(function(a,b){return b.n-a.n;});
  var durs=sc.filter(function(e){return e.dur>0;}).map(function(e){return e.dur;}).sort(function(a,b){return a-b;});
  function q(p){if(!durs.length)return 0;return durs[Math.min(durs.length-1,Math.floor(p/100*durs.length))];}
  function fmtS(s){if(!s)return '—';var m=Math.floor(s/60);return(m?m+'m ':'')+(s%60)+'s';}
  var cost=sc.reduce(function(a,e){return a+(TCOST[e.tier]||0.025);},0);
  var paid=sc.filter(function(e){return e.tier!=='BASIC';}).length,paidPct=total?Math.round(paid/total*100):0;
  document.getElementById('kpis').innerHTML=[
    {c:'all',l:'Reportes',v:total,s:(SELB!=null?'en el punto':'en el rango')},
    {c:'ok',l:'Limpios (sin fallas)',v:clean,s:cleanPct+'% del ámbito'},
    {c:'err',l:'Con &ge;1 falla',v:wf,s:failPct+'% del ámbito'},
    {c:'top',l:'Fuente que más falla',v:farr.length?farr[0].s:'—',s:farr.length?(farr[0].n+' · '+(FNOTE[farr[0].s]||'')):'sin fallas'},
    {c:'lat',l:'Latencia p95',v:fmtS(q(95)),s:'p50 '+fmtS(q(50))},
    {c:'cost',l:'Costo CapSolver',v:'S/ '+cost.toFixed(2),s:'~S/ '+(total?(cost/total).toFixed(3):'0')+'/rep'},
    {c:'pay',l:'% Completo',v:paidPct+'%',s:paid+' de '+total}
  ].map(function(k){return '<div class="kpi '+k.c+'"><div class="kl"><span class="sq"></span>'+k.l+'</div><div class="kv">'+k.v+'</div><div class="ks">'+esc(k.s)+'</div></div>';}).join('');
  var C=301.6,seg=(C*cleanPct/100);
  document.getElementById('donut').innerHTML='<svg width="120" height="120" viewBox="0 0 120 120"><circle cx="60" cy="60" r="48" fill="none" style="stroke:rgba(185,28,28,.5)" stroke-width="15"/><circle cx="60" cy="60" r="48" fill="none" style="stroke:#15803D" stroke-width="15" stroke-dasharray="'+seg.toFixed(1)+' '+(C-seg).toFixed(1)+'" stroke-dashoffset="0" transform="rotate(-90 60 60)" stroke-linecap="round"/></svg><div class="ct"><div class="p">'+cleanPct+'%</div><div class="l">limpios</div></div>';
  document.getElementById('donutLegend').innerHTML='<div class="li"><span class="sw" style="background:#15803D"></span>Limpios <b>'+clean+'</b> ('+cleanPct+'%)</div><div class="li"><span class="sw" style="background:rgba(185,28,28,.6)"></span>Con fallas <b>'+wf+'</b> ('+failPct+'%)</div>';
  var fmax=farr.length?farr[0].n:1;
  document.getElementById('fails').innerHTML=farr.length?farr.slice(0,7).map(function(x){return '<div class="fbar"><span class="fn">'+esc(x.s)+'</span><div class="ft"><div class="ff" style="width:'+Math.max(12,x.n/fmax*100)+'%">'+x.n+'</div></div><span class="fnote">'+esc(FNOTE[x.s]||'')+'</span></div>';}).join(''):'<div class="fempty">Sin fuentes en error en el ámbito.</div>';
  // tasa de éxito por fuente
  var runs={},errs={};sc.forEach(function(e){(e.tier==='BASIC'?SRC_BASIC:SRC_PAID).forEach(function(s){runs[s]=(runs[s]||0)+1;});(e.fails||[]).forEach(function(s){errs[s]=(errs[s]||0)+1;});});
  var sarr=Object.keys(runs).map(function(s){var r=runs[s],er=errs[s]||0;return{s:s,r:r,e:er,pc:r?((r-er)/r*100):100};}).sort(function(a,b){return a.pc-b.pc;});
  document.getElementById('successRate').innerHTML=sarr.length?sarr.map(function(x){var lv=x.pc>=95?'hi':(x.pc>=80?'mid':'lo');return '<div class="sbar"><span class="fn">'+esc(x.s)+'</span><div class="ft"><div class="sf '+lv+'" style="width:'+Math.max(8,x.pc)+'%">'+x.pc.toFixed(0)+'%</div></div><span class="smeta">'+x.e+'/'+x.r+'</span></div>';}).join(''):'<div class="fempty" style="color:var(--faint)">Sin corridas en el ámbito.</div>';
  // tipo de reporte
  var tc={BASIC:0,PRO:0};sc.forEach(function(e){tc[e.tier==='BASIC'?'BASIC':'PRO']++;});var tt=total||1;
  function tw(x){return tc[x]/tt*100;}function tpc(x){return Math.round(tw(x));}
  function tseg(cls,x){return '<div class="'+cls+'" style="width:'+tw(x)+'%">'+(tw(x)>=13?tpc(x)+'%':'')+'</div>';}
  var tleg=[['BASIC','rgba(148,163,184,.55)'],['PRO','#1E3A8A']].map(function(a){return '<div class="li"><span class="sw" style="background:'+a[1]+'"></span><span class="bar">'+nivelTxt(a[0])+'</span><b>'+tc[a[0]]+'</b> · '+tpc(a[0])+'%</div>';}).join('');
  document.getElementById('tierBreak').innerHTML=(total?('<div class="tstack">'+tseg('s-b','BASIC')+tseg('s-p','PRO')+'</div>'):'')+'<div class="tleg">'+tleg+'</div>';
  // ranking usuarios
  var uc={};sc.forEach(function(e){var u=e.user||'—';uc[u]=(uc[u]||0)+1;});
  var uarr=Object.keys(uc).map(function(u){return{u:u,n:uc[u]};}).sort(function(a,b){return b.n-a.n;}).slice(0,8),umax=uarr.length?uarr[0].n:1;
  document.getElementById('userRank').innerHTML=uarr.length?uarr.map(function(x){var op=x.u.indexOf('operador')===0,sh=x.u.length>22?x.u.slice(0,20)+'…':x.u;return '<div class="rbar"><span class="fn" title="'+esc(x.u)+'">'+esc(sh)+'</span><div class="ft"><div class="ff'+(op?' op':'')+'" style="width:'+Math.max(14,x.n/umax*100)+'%">'+x.n+'</div></div><span class="rmeta">'+Math.round(x.n/total*100)+'%</span></div>';}).join(''):'<div class="fempty" style="color:var(--faint)">Sin registros.</div>';
  // heatmap día × hora
  var g=[];for(var d=0;d<7;d++){g[d]=[];for(var h=0;h<24;h++)g[d][h]=0;}
  sc.forEach(function(e){var dt=new Date(e.ts);g[dt.getDay()][dt.getHours()]++;});
  var hmx=1;for(var d2=0;d2<7;d2++)for(var h2=0;h2<24;h2++)hmx=Math.max(hmx,g[d2][h2]);
  var order=[[1,'Lun'],[2,'Mar'],[3,'Mié'],[4,'Jue'],[5,'Vie'],[6,'Sáb'],[0,'Dom']];
  var hh='<div class="hh"></div>';for(var hc=0;hc<24;hc++)hh+='<div class="hh">'+(hc%3===0?hc:'')+'</div>';
  var pk=0,pkL='';
  order.forEach(function(o){hh+='<div class="hlb">'+o[1]+'</div>';for(var c=0;c<24;c++){var n=g[o[0]][c];if(n>pk){pk=n;pkL=o[1]+' '+c+':00';}var it=n/hmx;hh+='<div class="hcell'+(n===hmx&&n>0?' pk':'')+'" title="'+o[1]+' '+c+':00 · '+n+'" style="background:rgba(30,58,138,'+(n?(0.12+it*0.72).toFixed(2):'0')+')"></div>';}});
  document.getElementById('heat').innerHTML=hh;
  document.getElementById('heatPeak').textContent=pk>0?('pico '+pkL+' · '+pk):'';
  document.getElementById('heatLeg').innerHTML='<span style="font-size:11px;color:var(--faint)">menos</span>'+[0,.25,.5,.75,1].map(function(it){return '<span class="hsw" style="background:rgba(30,58,138,'+(0.12+it*0.72).toFixed(2)+')"></span>';}).join('')+'<span style="font-size:11px;color:var(--faint)">más</span>';
  // conversión BASIC → pago
  var basics=sc.filter(function(e){return e.tier==='BASIC';}),conv=basics.filter(function(e){return e.conv;});
  var crate=basics.length?Math.round(conv.length/basics.length*100):0,cw=basics.length?Math.max(6,conv.length/basics.length*100):0;
  var avgD=conv.length?(conv.reduce(function(a,e){return a+(e.convDelay||0);},0)/conv.length/DAYms):0;
  document.getElementById('convBox').innerHTML='<div class="convtop"><div class="convpct">'+crate+'%</div><div class="convsub">de las consultas <b>Básico</b> (gratis) pasaron luego al Completo de la misma placa</div></div>'+
    '<div class="funnel"><div class="fstage"><span class="fst-l">Básico gratis</span><div class="fst-bar"><div class="fst-fill base" style="width:100%">'+basics.length+'</div></div></div><div class="fstage"><span class="fst-l">Convirtieron</span><div class="fst-bar"><div class="fst-fill conv" style="width:'+cw+'%">'+conv.length+'</div></div></div></div>'+
    (conv.length?('<div class="paidnote">Convierten en <b>~'+avgD.toFixed(1)+' días</b> prom.</div>'):'<div class="paidnote">Sin conversiones en el ámbito.</div>');
  // registros del ámbito
  var recs=sc.slice().sort(function(a,b){return b.ts-a.ts;}),cap=80;
  document.getElementById('recCount').textContent='· '+recs.length+' reporte(s)';
  var rb=document.getElementById('recBody');
  rb.innerHTML=recs.length?recs.slice(0,cap).map(function(e){var fl=(e.fails&&e.fails.length)?e.fails.map(function(s){return '<span class="fchip">'+esc(s)+'</span>';}).join(''):'<span class="cchip">limpio</span>';var m=Math.floor(e.dur/60);
    return '<tr><td><span class="meta" style="font-family:ui-monospace,monospace">'+mfDT(e.ts)+'</span></td><td><b style="font:700 12px ui-monospace,monospace">'+esc(e.placa)+'</b></td><td>'+otier(e.tier)+'</td><td>'+oorigen(e.origin)+'</td><td>'+pestado(e.estado)+'</td><td>'+fl+'</td><td><span style="font:600 12px ui-monospace,monospace;color:#0C6F64">'+(e.dur?((m?m+'m ':'')+(e.dur%60)+'s'):'—')+'</span></td></tr>';}).join(''):'<tr><td colspan="7" style="color:#64748B;padding:20px;text-align:center">Sin reportes en el ámbito.</td></tr>';
  document.getElementById('recNote').innerHTML=recs.length>cap?'<span style="margin-left:auto">mostrando '+cap+' de '+recs.length+' (más recientes)</span>':'';
}
showTab('hist');loadEngine();loadHistory();loadAutoSources();loadMemory();loadRelay();setInterval(loadEngine,3000);setInterval(loadHistory,6000);setInterval(loadRelay,5000);
</script></body></html>`;

// Historial de usuarios: borra los snapshots de más de 30 días (al arrancar y cada 6 h).
void purgeExpiredSnapshots();
setInterval(() => { void purgeExpiredSnapshots(); }, 6 * 3600_000).unref();
