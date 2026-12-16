import { rank } from './historial-lista';

export interface PedidoFila { id: string; placa: string; tier: string | null; origin: string | null; estado: string; created_at: string }
export interface CopiaFila { id: string; pedido_id: string | null; placa: string; tier: string; created_at: string; expires_at: string; gen: string | null }

export interface ConsultaAdmin {
  id: string;
  placa: string;
  completo: boolean;
  fecha: string;
  /** De dónde salió: pedido pagado/gratis, cupo o paquete, reintento de fuentes, o reporte que ya existía. */
  origen: 'web' | 'cupo' | 'actualizacion' | 'reintento' | 'existente';
  estado: 'entregado' | 'en_proceso' | 'error';
  /** Hasta cuándo lo ve el usuario en "Mis reportes"; null = no lo tiene (venció o no se guardó). */
  disponibleHasta: string | null;
}

/**
 * Une los pedidos de un usuario (registro permanente) con sus copias de "Mis reportes" (30 días). Una copia
 * sin pedido es una placa que ya tenía reporte; si repite la entrega de un pedido, no se lista dos veces.
 */
export function unirConsultas(pedidos: PedidoFila[], copias: CopiaFila[]): ConsultaAdmin[] {
  const porPedido = new Map(copias.filter((c) => c.pedido_id).map((c) => [c.pedido_id as string, c]));
  const deMotor = copias.filter((c) => c.pedido_id && c.gen);
  const sueltas = copias.filter((c) => !c.pedido_id
    && !deMotor.some((m) => m.placa === c.placa && m.gen === c.gen && rank(m.tier) >= rank(c.tier)));
  const filas: ConsultaAdmin[] = pedidos.map((p) => {
    const origen = String(p.origin ?? '').toLowerCase();
    return {
      id: p.id,
      placa: p.placa,
      completo: (p.tier ?? 'PRO') !== 'BASIC',
      fecha: p.created_at,
      origen: origen === 'cupo' || origen === 'reintento' || origen === 'actualizacion' ? origen : 'web',
      estado: p.estado === 'error' ? 'error' : p.estado === 'listo' || p.estado === 'entregado' ? 'entregado' : 'en_proceso',
      disponibleHasta: porPedido.get(p.id)?.expires_at ?? null,
    };
  });
  // Copia de un pedido que no vino en la lista (p. ej. fuera del tope): se muestra igual.
  const vistos = new Set(pedidos.map((p) => p.id));
  for (const c of [...sueltas, ...copias.filter((x) => x.pedido_id && !vistos.has(x.pedido_id))]) {
    filas.push({ id: c.id, placa: c.placa, completo: c.tier !== 'BASIC', fecha: c.created_at, origen: c.pedido_id ? 'web' : 'existente', estado: 'entregado', disponibleHasta: c.expires_at });
  }
  return filas.sort((a, b) => Date.parse(b.fecha) - Date.parse(a.fecha));
}
