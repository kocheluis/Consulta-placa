'use client';

import { useState } from 'react';
import { Badge } from '@/components/ui/Badge';
import { Icon } from '@/components/ui/Icon';
import type { ConsultaAdmin } from '@/lib/admin-historial-lista';

const ORIGEN: Record<ConsultaAdmin['origen'], string> = {
  web: 'Pedido en la web',
  cupo: 'Cupo o paquete',
  actualizacion: 'Actualización (cupo)',
  reintento: 'Reintento de fuentes',
  existente: 'Ya tenía reporte',
};
const fecha = (iso: string): string =>
  new Date(iso).toLocaleString('es-PE', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const dia = (iso: string): string => new Date(iso).toLocaleDateString('es-PE', { day: '2-digit', month: 'short' });

function disponible(c: ConsultaAdmin): string {
  if (c.estado === 'error') return 'Falló: no se entregó';
  if (c.estado === 'en_proceso') return 'En proceso';
  return c.disponibleHasta ? `En su panel hasta el ${dia(c.disponibleHasta)}` : 'Ya no está en su panel';
}

/** Consultas de una cuenta. Se cargan al abrir (no se piden para todas las cuentas de la lista). */
export function HistorialUsuario({ userId }: { userId: string }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<{ items: ConsultaAdmin[]; recortado: boolean } | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const cargar = async () => {
    setErr(null);
    try {
      const r = await fetch(`/api/admin/historial?userId=${encodeURIComponent(userId)}`, { cache: 'no-store' });
      const j = (await r.json().catch(() => ({}))) as { items?: ConsultaAdmin[]; recortado?: boolean; error?: string };
      if (!r.ok || !j.items) { setErr(j.error ?? 'No se pudo cargar el historial.'); return; }
      setData({ items: j.items, recortado: !!j.recortado });
    } catch {
      setErr('Error de red.');
    }
  };
  const toggle = () => {
    if (!open) void cargar();
    setOpen(!open);
  };
  const enPanel = data?.items.filter((c) => c.disponibleHasta).length ?? 0;

  return (
    <div className="mt-3 border-t border-border pt-3">
      <button type="button" onClick={toggle} aria-expanded={open}
        className="inline-flex cursor-pointer items-center gap-1.5 text-sm font-semibold text-primary hover:underline">
        <Icon name={open ? 'expand_less' : 'expand_more'} className="text-[18px]" />
        Historial de consultas
      </button>

      {open && (
        <div className="mt-2">
          {err ? (
            <p className="text-sm text-danger" role="alert">{err}</p>
          ) : !data ? (
            <p className="text-sm text-muted">Cargando…</p>
          ) : data.items.length === 0 ? (
            <p className="text-sm text-muted">Esta cuenta aún no ha hecho consultas.</p>
          ) : (
            <>
              <p className="mb-2 text-[13px] text-muted">
                {data.items.length} {data.items.length === 1 ? 'consulta' : 'consultas'} · {enPanel} en su panel ahora
                {data.recortado && ' · se muestran las más recientes'}
              </p>
              <ul className="max-h-[360px] divide-y divide-border overflow-y-auto rounded-lg border border-border">
                {data.items.map((c) => (
                  <li key={c.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                    <span className="font-mono text-sm font-bold tracking-wide text-foreground">{c.placa}</span>
                    <Badge tone={c.completo ? 'brand' : 'neutral'} size="sm" icon={null}>{c.completo ? 'Completo' : 'Básico'}</Badge>
                    <span className="text-[13px] text-muted">{fecha(c.fecha)} · {ORIGEN[c.origen]}</span>
                    <span className={`text-[13px] sm:ml-auto ${c.estado === 'error' ? 'text-danger' : c.disponibleHasta ? 'text-teal-700' : 'text-muted'}`}>
                      {disponible(c)}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}
