import { html, render, useState, useEffect } from '../vendor/preact-htm.js';
import { store } from './store.js';
import * as data from './data.js';
import { useStore, useHash, DialogHost, Icon } from './ui.js';
import { Login, Onboarding, ProfilePicker } from './screens/start.js';
import { Home } from './screens/home.js';
import { SessionView, ExerciseView } from './screens/workout.js';
import { RoutinesList, RoutineDetail, DayDetail } from './screens/routines.js';
import { Library, ExerciseDetail } from './screens/exercises.js';
import { HistoryList, HistoryDetail } from './screens/history.js';
import { ProgressView, ExerciseProgress } from './screens/progress.js';
import { BodyView } from './screens/body.js';
import { MoreView } from './screens/more.js';
import { cloud, activeProfileID, rememberedAccount, rememberAccount, hasStoredSession } from './session.js';
import { applyAppearance } from './theme.js';
import { setSpanishNames } from './catalog.js';
import { warmOffline } from './media.js';

const TABS = [['', 'Inicio', 'home'], ['rutinas', 'Rutinas', 'routines'], ['progreso', 'Progreso', 'progress'], ['historial', 'Historial', 'history'], ['mas', 'Más', 'more']];
function TabBar({ current }) {
  return html`
    <div class="tabbar"><nav>
      ${TABS.map(([path, label, icon]) => html`
        <a href=${`#/${path}`} class=${current === path ? 'on' : ''} aria-current=${current === path ? 'page' : undefined}>
          <span class="ti"><${Icon} name=${icon} size=${24} /></span>${label}
        </a>`)}
    </nav></div>`;
}

function Router({ owner }) {
  const [screen, a] = useHash();
  const props = { owner, id: a };
  const view = {
    '': () => html`<${Home} ...${props} />`,
    entreno: () => (a ? html`<${ExerciseView} ...${props} />` : html`<${SessionView} ...${props} />`),
    rutinas: () => html`<${RoutinesList} ...${props} />`,
    rutina: () => html`<${RoutineDetail} ...${props} />`,
    dia: () => html`<${DayDetail} ...${props} />`,
    ejercicios: () => html`<${Library} ...${props} />`,
    ejercicio: () => html`<${ExerciseDetail} ...${props} />`,
    historial: () => (a ? html`<${HistoryDetail} ...${props} />` : html`<${HistoryList} ...${props} />`),
    progreso: () => (a ? html`<${ExerciseProgress} ...${props} />` : html`<${ProgressView} ...${props} />`),
    cuerpo: () => html`<${BodyView} ...${props} />`,
    mas: () => html`<${MoreView} ...${props} />`,
  }[screen ?? ''] ?? (() => html`<${Home} ...${props} />`);
  const showTabs = TABS.some(([p]) => p === (screen ?? '')) && !a;
  return html`${view()}${showTabs && html`<${TabBar} current=${screen ?? ''} />`}`;
}

function Main() {
  useStore();
  const [, set] = useState(0);
  useEffect(() => {
    const on = () => set((x) => x + 1);
    addEventListener('gymef-profile', on);
    return () => removeEventListener('gymef-profile', on);
  }, []);
  // Con internet, deja las fotos de los ejercicios guardadas en el teléfono para el gimnasio sin señal.
  const current = activeProfileID();
  useEffect(() => {
    if (!current) return undefined;
    const warm = () => warmOffline(current);
    const t = setTimeout(warm, 4000);
    addEventListener('online', warm);
    return () => { clearTimeout(t); removeEventListener('online', warm); };
  }, [current]);
  if (store.isEmpty()) {
    // Un teléfono nuevo sin conexión aún no ha descargado la cuenta: no ofrecer importar encima de datos existentes.
    if (store.mode === 'cloud' && !store.lastPulled) {
      return html`<div class="login"><div class="card center stack">
        <b>Descargando tus datos…</b>
        <p class="muted small" style="margin:0">${store.sync.state === 'syncing' ? 'Un momento.'
          : store.sync.state === 'error' ? `No se pudo descargar: ${store.sync.error}`
          : 'No hay conexión. Conéctate a internet para descargar tu cuenta la primera vez.'}</p>
        <button class="btn block" onClick=${() => store.syncNow()}>Reintentar</button>
      </div></div>`;
    }
    return html`<${Onboarding} />`;
  }
  const owner = activeProfileID();
  if (!owner || !data.profile(owner)) return html`<${ProfilePicker} />`;
  applyAppearance(data.profile(owner).appearance, { celebrate: data.birthdaysToday().length > 0 });
  setSpanishNames(data.profile(owner).appearance?.names === 'es');
  return html`<${Router} owner=${owner} key=${owner} />`;
}

function App() {
  const [phase, setPhase] = useState('loading');
  const [error, setError] = useState(null);
  useEffect(() => {
    let current = null; // cuenta con la que está abierto el almacén
    // Abrir y cerrar van en fila: un cambio de sesión nunca se cruza con otro a medias.
    let queue = Promise.resolve();
    const serial = (work) => { queue = queue.then(work).catch(setError); };
    async function openFor(user) {
      if (current === user.id) { store.syncNow(); return; }
      if (current) await store.close();
      current = user.id;
      setPhase('loading');
      await store.open({ mode: 'cloud', client: cloud, user });
      setPhase('ready');
    }
    async function signedOut() {
      if (current) { await store.close(); current = null; }
      rememberAccount(null);
      setPhase('login');
    }
    serial(async () => {
      if (!cloud) { await store.open({ mode: 'local' }); setPhase('ready'); return; }
      // Primero lo guardado en el teléfono: la app abre al instante, también sin señal y con la sesión caducada
      // (Supabase la renueva cada hora y, sin internet, tardaba cerca de un minuto en rendirse y pedía la contraseña).
      const known = rememberedAccount();
      if (known) await openFor(known); else setPhase('login');
      cloud.auth.onAuthStateChange((_event, session) => {
        // Aquí dentro no se espera al cliente de Supabase (bloquearía su candado interno): el trabajo va a la fila.
        serial(async () => {
          if (session?.user) { rememberAccount(session.user); await openFor(session.user); }
          // Sin sesión pero con su llave aún guardada: no se pudo renovar por falta de internet; se sigue trabajando
          // con lo del teléfono. Si la llave ya no está, se cerró la sesión (o el servidor la rechazó).
          else if (!hasStoredSession()) await signedOut();
        });
      });
    });
  }, []);
  if (error) return html`<div class="login"><div class="card center"><h3>No se pudo abrir el almacenamiento.</h3><p class="muted">${String(error.message ?? error)}</p><p class="muted small">Tus datos no se han borrado. Recarga la página.</p>
    <button class="btn block" style="margin-top:12px" onClick=${() => location.reload()}>Recargar</button></div></div>`;
  if (phase === 'loading') return html`<div class="login"><p class="center muted">Cargando…</p></div>`;
  if (phase === 'login') return html`<${Login} />`;
  return html`<${Main} />`;
}

render(html`<${App} /><${DialogHost} />`, document.getElementById('app'));

// iPhone «Agitar para deshacer»: después de escribir en un campo, mover el teléfono abre «Deshacer texto escrito».
// Al salir del campo se vuelve a poner su valor por código, lo que vacía esa memoria de deshacer del navegador.
// (Peso, repeticiones y cardio ya no usan el teclado del teléfono: tienen el teclado propio de la app.)
document.addEventListener('focusout', (e) => {
  const el = e.target;
  const text = el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && ['text', 'search'].includes(el.type));
  if (!text) return;
  const { value } = el;
  el.value = `${value} `;
  el.value = value;
}, true);

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('./sw.js').then((reg) => {
    // La app instalada puede quedar abierta días: busca versión nueva cada vez que vuelve a primer plano.
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
  }).catch(() => {});
}
