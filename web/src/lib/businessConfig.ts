// El número de WhatsApp del negocio sale de la configuración que guarda la API (la misma que usa el panel
// y el bot). site.ts trae el mismo valor como respaldo para cuando la API no responde.
import { siteConfig } from '../config/site';
import { API_BASE } from '../services/catalog.api';

const INTERNATIONAL_RE = /^51\d{9}$/;

/** "51960665634" -> "960 665 634" */
export function displayOfInternational(international: string): string {
  const local = international.replace(/^51/, '');
  return local.replace(/^(\d{3})(\d{3})(\d{3})$/, '$1 $2 $3');
}

/** Aplica el número de la API sobre siteConfig. Los enlaces se arman al hacer clic, así que usan el valor nuevo. */
export function applyBusinessConfig(config: { whatsappInternational?: unknown }): boolean {
  const international = String(config?.whatsappInternational ?? '');
  if (!INTERNATIONAL_RE.test(international)) return false;
  siteConfig.whatsappInternational = international;
  siteConfig.whatsappDisplay = displayOfInternational(international);
  return true;
}

export async function loadBusinessConfig(): Promise<void> {
  try {
    const res = await fetch(`${API_BASE}/api/config`, { cache: 'no-store' });
    if (res.ok) applyBusinessConfig(await res.json());
  } catch {
    // Sin conexión con la API se queda el número de site.ts
  }
}
