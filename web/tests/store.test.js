// Pruebas del almacén y la sincronización con una nube simulada en memoria (no toca Supabase ni los datos reales).
// Abrir web/tests/index.html con el servidor local (python3 -I Scripts/serve-web.py) para ejecutarlas.
import { Store } from '../src/store.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Promesa que se resuelve a mano: simula una petición que sigue «en el aire». */
function gate() { let open; const wait = new Promise((r) => { open = r; }); return { wait, open }; }

/** Imita lo que usa la app de supabase-js: tabla gym_records (con el disparador «último cambio gana»), sesión y archivos. */
function fakeCloud() {
  const rows = new Map();
  const files = new Map();
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const cloud = {
    rows, files,
    session: { user: { id: 'x' } },
    down: false, // true = sin señal: las peticiones fallan sin respuesta del servidor
    calls: { upsert: 0, select: 0, upload: 0, remove: 0 },
    holdUpsert: null, holdSelect: null, afterSelect: null,
    stamp() { clock += 1000; return new Date(clock).toISOString(); },
    /** Escribe filas como lo haría otro teléfono: todas las de una petición comparten updated_at. */
    write(list, at = cloud.stamp()) {
      for (const r of list) {
        const key = `${r.kind}/${r.id}`;
        const old = rows.get(key);
        if (old && (old.data?._u ?? 0) > (r.data?._u ?? 0)) continue;
        rows.set(key, { kind: r.kind, id: r.id, data: r.data, deleted: !!r.deleted, updated_at: at });
      }
    },
    auth: { getSession: async () => ({ data: { session: cloud.session }, error: null }) },
    from() {
      return {
        async upsert(list) {
          cloud.calls.upsert += 1;
          if (cloud.holdUpsert) await cloud.holdUpsert.wait;
          if (cloud.down) return { error: { message: 'Failed to fetch' } };
          cloud.write(list);
          return { error: null };
        },
        select() {
          const query = { from: '', order() { return query; }, gte(_field, value) { query.from = value; return query; },
            async range(first, last) {
              cloud.calls.select += 1;
              if (cloud.holdSelect) await cloud.holdSelect.wait;
              if (cloud.down) return { data: null, error: { message: 'Failed to fetch' } };
              const since = Date.parse(query.from);
              const data = [...rows.values()].filter((r) => Date.parse(r.updated_at) >= since)
                .sort((a, b) => a.updated_at.localeCompare(b.updated_at) || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id))
                .slice(first, last + 1).map((r) => ({ ...r }));
              cloud.afterSelect?.(data);
              return { data, error: null };
            } };
          return query;
        },
      };
    },
    storage: { from() {
      return {
        async upload(path, blob) {
          cloud.calls.upload += 1;
          if (cloud.down) return { error: { message: 'Failed to fetch' } };
          if (blob.size > 1000) return { error: { message: 'Payload too large', status: 400, statusCode: '413' } };
          files.set(path, blob); return { error: null };
        },
        async download(path) {
          if (cloud.down) return { data: null, error: { message: 'Failed to fetch' } };
          return files.has(path) ? { data: files.get(path), error: null } : { data: null, error: { message: 'Object not found', status: 400 } };
        },
        async remove(paths) {
          cloud.calls.remove += 1;
          if (cloud.down) return { error: { message: 'Failed to fetch' } };
          for (const p of paths) files.delete(p);
          return { error: null };
        },
      };
    } },
  };
  return cloud;
}

export async function run() {
  const fails = []; let n = 0;
  const eq = (a, b, msg) => { n++; if (JSON.stringify(a) !== JSON.stringify(b)) fails.push(`${msg}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`); };
  const ok = (c, msg) => { n++; if (!c) fails.push(msg); };

  const tag = `T${Date.now().toString(36)}`;
  const databases = new Set();
  const stores = [];
  let counter = 0;
  const account = () => ({ id: `${tag}-${++counter}`, email: 'pruebas@example.com' });
  /** Un «teléfono»: mismo código, pero con su propia base local aunque comparta cuenta con otro. */
  function device(name) {
    const s = new Store();
    let base;
    Object.defineProperty(s, 'dbName', { get: () => base && `${base}-${name}`, set: (v) => { base = v; } });
    const open = s.open.bind(s);
    s.open = async (options) => { await open(options); databases.add(s.dbName); };
    stores.push(s);
    return s;
  }
  const idle = async (s) => {
    for (let i = 0; i < 500; i++) { if (!s.syncing && !s.syncAgain && !s.flushing) return; await sleep(10); }
    throw new Error('la sincronización no terminó');
  };
  const sync = async (s) => { await idle(s); await s.syncNow(); await idle(s); };
  const until = async (test) => { for (let i = 0; i < 500 && !test(); i++) await sleep(10); return test(); };

  try {
    // ---- Abrir no espera a la nube (el fallo de «Cargando…» con mala señal)
    {
      const cloud = fakeCloud(); const user = account();
      const a = device('a');
      await a.open({ mode: 'cloud', client: cloud, user });
      a.put('profiles', { id: 'P1', name: 'Fran' });
      await sync(a);
      await a.close();
      cloud.auth.getSession = () => new Promise(() => {}); // la red nunca responde
      const opened = await Promise.race([a.open({ mode: 'cloud', client: cloud, user }).then(() => true), sleep(1500).then(() => false)]);
      ok(opened, 'abrir no debe esperar a la nube');
      eq(a.get('profiles', 'P1')?.name, 'Fran', 'los datos locales están disponibles al abrir sin red');
      await a.close();
    }

    // ---- Dos teléfonos: subir, bajar, último cambio gana y borrados
    {
      const cloud = fakeCloud(); const user = account();
      const a = device('a'); const b = device('b');
      await a.open({ mode: 'cloud', client: cloud, user });
      await b.open({ mode: 'cloud', client: cloud, user });
      a.put('profiles', { id: 'P1', name: 'Fran' });
      a.put('sets', { id: 'S1', reps: 8 });
      await sync(a); await sync(b);
      eq(b.get('profiles', 'P1')?.name, 'Fran', 'el otro teléfono recibe el perfil');
      eq(a.sync.pending, 0, 'sin pendientes tras sincronizar');
      eq(a.sync.state, 'idle', 'estado en reposo tras sincronizar');
      b.update('sets', 'S1', { reps: 9 });
      await sync(b); await sync(a);
      eq(a.get('sets', 'S1')?.reps, 9, 'la edición llega al primer teléfono');
      a.remove('sets', 'S1');
      await sync(a); await sync(b);
      eq(b.get('sets', 'S1'), null, 'el borrado llega al otro teléfono');
      eq(cloud.rows.get('sets/S1')?.deleted, true, 'la nube guarda la marca de borrado');
      // Reabrir: lo borrado no vuelve y lo demás sigue ahí.
      await b.close();
      await b.open({ mode: 'cloud', client: cloud, user });
      await sync(b);
      eq(b.get('sets', 'S1'), null, 'lo borrado no reaparece al reabrir');
      eq(b.get('profiles', 'P1')?.name, 'Fran', 'lo guardado sigue tras reabrir');
      await a.close(); await b.close();
    }

    // ---- Borrar o editar mientras el envío está en el aire
    {
      const cloud = fakeCloud(); const user = account();
      const a = device('a');
      await a.open({ mode: 'cloud', client: cloud, user });
      await idle(a);
      a.put('sets', { id: 'S1', reps: 8 });
      a.put('sets', { id: 'S2', reps: 5 });
      cloud.holdUpsert = gate();
      const running = a.syncNow();
      await until(() => cloud.calls.upsert === 1);
      a.remove('sets', 'S1'); // «Deshacer» justo mientras se envía
      a.update('sets', 'S2', { reps: 6 });
      cloud.holdUpsert.open(); cloud.holdUpsert = null;
      await running; await sync(a);
      eq(cloud.rows.get('sets/S1')?.deleted, true, 'la serie borrada durante el envío queda borrada en la nube');
      eq(a.get('sets', 'S1'), null, 'la serie borrada durante el envío no reaparece');
      eq(cloud.rows.get('sets/S2')?.data.reps, 6, 'la edición hecha durante el envío también se sube');
      eq(a.sync.pending, 0, 'nada queda pendiente');
      const b = device('b');
      await b.open({ mode: 'cloud', client: cloud, user });
      await sync(b);
      eq(b.get('sets', 'S1'), null, 'otro teléfono no recibe la serie borrada');
      await a.close(); await b.close();
    }

    // ---- Descarga grande: más de 1000 filas, muchas con la misma hora, y un cambio a mitad de la descarga
    {
      const cloud = fakeCloud(); const user = account();
      const make = (from, count) => Array.from({ length: count }, (_, i) => ({ kind: 'sets', id: `S${String(from + i).padStart(5, '0')}`, data: { id: `S${String(from + i).padStart(5, '0')}`, _u: 1 } }));
      cloud.write(make(0, 400)); cloud.write(make(400, 400));
      cloud.write(make(800, 1300)); // una importación: 1300 filas con la misma marca de tiempo
      cloud.write(make(2100, 400)); cloud.write(make(2500, 150));
      let pages = 0;
      cloud.afterSelect = () => {
        pages += 1;
        // Tras la primera página, otro teléfono edita una fila ya descargada: pasa al final y desplaza las páginas.
        if (pages === 1) cloud.write([{ kind: 'sets', id: 'S00003', data: { id: 'S00003', _u: 2, reps: 12 } }]);
      };
      const a = device('a');
      await a.open({ mode: 'cloud', client: cloud, user });
      await sync(a);
      eq(a.all('sets').length, 2650, 'se descargan todas las filas aunque cambien durante la descarga');
      eq(a.get('sets', 'S00003')?.reps, 12, 'y el cambio hecho a mitad de la descarga también llega');
      ok(pages >= 3, 'la descarga fue por páginas');
      // Con todo al día, sincronizar de nuevo no vuelve a tocar los datos (no se recalcula el progreso).
      const revision = a.revision;
      await sync(a);
      eq(a.revision, revision, 'sincronizar sin cambios no invalida los cálculos');
      await a.close();
    }

    // ---- Sin sesión vigente no se envía nada y nada se pierde
    {
      const cloud = fakeCloud(); const user = account();
      const a = device('a');
      await a.open({ mode: 'cloud', client: cloud, user });
      await idle(a);
      const before = { ...cloud.calls };
      cloud.session = null;
      a.put('sets', { id: 'S1', reps: 8 });
      await sync(a);
      eq(cloud.calls.upsert, before.upsert, 'sin sesión no se envían datos');
      eq(a.sync.state, 'offline', 'sin sesión el estado es «sin conexión», no error');
      eq(a.sync.pending, 1, 'el cambio queda pendiente');
      cloud.session = { user };
      await sync(a);
      eq(cloud.rows.get('sets/S1')?.data.reps, 8, 'al recuperar la sesión se sube lo pendiente');
      // Sin señal: queda pendiente también tras cerrar y reabrir.
      cloud.down = true;
      a.put('sets', { id: 'S2', reps: 3 });
      await sync(a);
      await a.close();
      await a.open({ mode: 'cloud', client: cloud, user });
      await idle(a);
      eq(a.get('sets', 'S2')?.reps, 3, 'lo registrado sin señal sigue tras reabrir');
      eq(a.sync.pending, 1, 'y sigue pendiente de subir');
      cloud.down = false;
      await sync(a);
      eq(cloud.rows.get('sets/S2')?.data.reps, 3, 'al volver la señal se sube');
      await a.close();
    }

    // ---- Cambiar de cuenta a mitad de una sincronización no mezcla datos
    {
      const cloud1 = fakeCloud(); const user1 = account();
      const cloud2 = fakeCloud(); const user2 = account();
      cloud1.write([{ kind: 'profiles', id: 'P1', data: { id: 'P1', name: 'Cuenta uno', _u: 1 } }]);
      const a = device('a');
      cloud1.holdSelect = gate();
      await a.open({ mode: 'cloud', client: cloud1, user: user1 });
      await until(() => cloud1.calls.select === 1);
      await a.close();
      await a.open({ mode: 'cloud', client: cloud2, user: user2 });
      a.put('profiles', { id: 'P2', name: 'Cuenta dos' });
      cloud1.holdSelect.open(); cloud1.holdSelect = null;
      await sleep(50); await sync(a);
      eq(a.all('profiles').map((p) => p.name), ['Cuenta dos'], 'la descarga de la cuenta anterior no entra en la nueva');
      eq([...cloud1.rows.keys()], ['profiles/P1'], 'ni los datos de la nueva suben a la anterior');
      eq(cloud2.rows.get('profiles/P2')?.data.name, 'Cuenta dos', 'la cuenta nueva sincroniza con su nube');
      await a.close();
    }

    // ---- Fotos sin conexión: se guardan en el teléfono y suben después
    {
      const cloud = fakeCloud(); const user = account();
      const a = device('a');
      await a.open({ mode: 'cloud', client: cloud, user });
      await idle(a);
      const photo = new Blob(['foto'], { type: 'image/jpeg' });
      await a.saveBlob('F1', photo);
      await idle(a);
      ok(cloud.files.has(`${user.id}/F1.jpg`), 'con señal la foto sube enseguida');
      eq(a.sync.pending, 0, 'y no queda pendiente');
      cloud.down = true;
      let failed = false;
      try { await a.saveBlob('F2', photo); } catch { failed = true; }
      ok(!failed, 'sin señal guardar una foto no falla');
      ok(!!(await a.blobURL('F2')), 'la foto sin subir se ve en el teléfono');
      eq(a.sync.pending, 1, 'la foto cuenta como pendiente');
      await a.close();
      await a.open({ mode: 'cloud', client: cloud, user });
      await idle(a);
      eq(a.sync.pending, 1, 'la foto sigue pendiente tras reabrir');
      cloud.down = false;
      await sync(a);
      ok(cloud.files.has(`${user.id}/F2.jpg`), 'al volver la señal la foto sube');
      eq(a.sync.pending, 0, 'y deja de estar pendiente');
      // Borrar sin señal: desaparece del teléfono y se borra de la nube después.
      cloud.down = true;
      await a.deleteBlob('F1');
      ok(cloud.files.has(`${user.id}/F1.jpg`), 'sin señal la nube aún la tiene');
      cloud.down = false;
      await sync(a);
      ok(!cloud.files.has(`${user.id}/F1.jpg`), 'al volver la señal se borra de la nube');
      // Rechazada por la nube (pesa demasiado): no queda en cola para siempre y se conserva en el teléfono.
      await a.saveBlob('F3', new Blob([new Uint8Array(2000)]));
      await idle(a);
      eq(a.sync.pending, 0, 'un archivo que la nube rechaza no se reintenta sin fin');
      ok(!!(await a.blobURL('F3')), 'pero sigue viéndose en este teléfono');
      // Sin sesión vigente los archivos esperan (no se envían como anónimos).
      cloud.session = null;
      await a.saveBlob('F4', photo);
      await idle(a);
      ok(!cloud.files.has(`${user.id}/F4.jpg`) && a.sync.pending === 1, 'sin sesión la foto espera en cola');
      cloud.session = { user };
      await sync(a);
      ok(cloud.files.has(`${user.id}/F4.jpg`), 'y sube al recuperar la sesión');
      await a.close();
    }

    // ---- Modo local: guardar, borrar y reabrir sin nube
    {
      const a = device('local');
      await a.open({ mode: 'local' });
      a.put('profiles', { id: 'P1', name: 'Eve' });
      a.put('sets', { id: 'S1', reps: 4 });
      a.remove('sets', 'S1');
      await a.close();
      await a.open({ mode: 'local' });
      eq(a.get('profiles', 'P1')?.name, 'Eve', 'modo local conserva los datos');
      eq(a.get('sets', 'S1'), null, 'modo local borra de verdad');
      eq(a.sync.pending, 0, 'modo local no acumula pendientes');
      a.remove('profiles', 'P1');
      await a.close();
    }
  } catch (error) {
    fails.push(`excepción: ${error?.stack ?? error}`);
  } finally {
    for (const s of stores) await s.close().catch(() => {});
    for (const name of databases) indexedDB.deleteDatabase(name);
  }
  return { tests: n, failures: fails };
}
