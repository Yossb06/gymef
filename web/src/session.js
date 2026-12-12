// Cliente de Supabase (si config.js lo define), cuenta recordada en este dispositivo y perfil activo.
import { store } from './store.js';

const config = window.GYMEF_CONFIG ?? {};

// Con mala señal una petición puede quedarse colgada minutos: se corta sola para poder reintentar después.
// Los archivos (fotos y videos) tienen más margen que los datos.
const LIMITS = [['/storage/v1/', 300000], ['/auth/v1/', 10000]];
const DEFAULT_LIMIT = 20000;
function timedFetch(input, init = {}) {
  const url = String(input?.url ?? input);
  const limit = LIMITS.find(([part]) => url.includes(part))?.[1] ?? DEFAULT_LIMIT;
  const control = new AbortController();
  const timer = setTimeout(() => control.abort(), limit);
  if (init.signal) {
    if (init.signal.aborted) control.abort();
    else init.signal.addEventListener('abort', () => control.abort(), { once: true });
  }
  return fetch(input, { ...init, signal: control.signal }).finally(() => clearTimeout(timer));
}

export const cloud = config.supabaseUrl && config.supabaseAnonKey && window.supabase
  ? window.supabase.createClient(config.supabaseUrl, config.supabaseAnonKey, {
    auth: { persistSession: true, autoRefreshToken: true },
    global: { fetch: timedFetch },
  })
  : null;

// ---------- Cuenta recordada ----------
// La sesión de Supabase caduca cada hora y renovarla necesita internet. En el gimnasio sin señal la app debe abrir
// igual con lo guardado en el teléfono: por eso se recuerda aquí qué cuenta usa este dispositivo. Solo se olvida
// al cerrar sesión de verdad (o si el servidor la rechaza).
const ACCOUNT_KEY = 'gymef.account';
// Donde supabase-js guarda su sesión (clave por defecto: sb-<proyecto>-auth-token).
const TOKEN_KEY = config.supabaseUrl ? (() => {
  try { return `sb-${new URL(config.supabaseUrl).hostname.split('.')[0]}-auth-token`; } catch { return null; }
})() : null;
const read = (key) => { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } };

/** ¿Sigue guardada en este dispositivo la sesión de Supabase (aunque esté caducada)? */
export const hasStoredSession = () => !!(TOKEN_KEY && read(TOKEN_KEY)?.refresh_token);
/** Cuenta de este dispositivo ({ id, email }) sin usar internet, o null si nadie ha iniciado sesión. */
export function rememberedAccount() {
  if (!cloud || !hasStoredSession()) return null;
  const user = read(TOKEN_KEY)?.user ?? read(ACCOUNT_KEY);
  return user?.id ? { id: user.id, email: user.email ?? '' } : null;
}
export function rememberAccount(user) {
  try { user ? localStorage.setItem(ACCOUNT_KEY, JSON.stringify({ id: user.id, email: user.email ?? '' })) : localStorage.removeItem(ACCOUNT_KEY); } catch {}
}

// ---------- Perfil activo ----------
const PROFILE_KEY = () => `gymef.activeProfile.${store.user?.id ?? 'local'}`;
export const activeProfileID = () => { try { return localStorage.getItem(PROFILE_KEY()); } catch { return null; } };
export function selectProfile(id) {
  try { id ? localStorage.setItem(PROFILE_KEY(), id) : localStorage.removeItem(PROFILE_KEY()); } catch {}
  window.dispatchEvent(new Event('gymef-profile'));
}
