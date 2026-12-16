import { safeFetch } from './http.js';

/**
 * Ajustes de la consola que la WEB necesita conocer. La web no puede leer la consola (vive en el VPS detrás de
 * Cloudflare Access), así que el motor los publica en un archivo PRIVADO de Supabase Storage.
 * `horasMemoria`: período de la Memoria = horas en que repetir una placa no le descuenta al cliente
 * (lo lee apps/web/lib/plazo-cupo.ts).
 */
const BUCKET = 'ajustes';
const ARCHIVO = 'motor.json';

export async function publicarAjustesWeb(ajustes: { horasMemoria: number }): Promise<void> {
  const url = process.env.SUPABASE_URL?.replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return; // cola local (dev): no hay web que avisar
  const headers = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  const subir = () => safeFetch(`${url}/storage/v1/object/${BUCKET}/${ARCHIVO}`, {
    method: 'POST', headers: { ...headers, 'x-upsert': 'true', 'cache-control': 'no-cache' }, body: JSON.stringify(ajustes),
  });
  let r = await subir();
  if (!r.ok) {
    // Primera vez: el bucket aún no existe. Si ya existía, este POST falla sin efecto y el reintento da el error real.
    await safeFetch(`${url}/storage/v1/bucket`, { method: 'POST', headers, body: JSON.stringify({ id: BUCKET, name: BUCKET, public: false }) });
    r = await subir();
  }
  if (!r.ok) throw new Error(`storage ${r.status}: ${(await r.text()).slice(0, 160)}`);
}
