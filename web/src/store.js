// Almacén local-first: todo vive en memoria + IndexedDB del dispositivo.
// En modo nube, cada cambio entra a una cola y se sube a Supabase (tabla gym_records);
// los cambios de otros dispositivos se descargan por updated_at. Último cambio gana por registro.

export const KINDS = ['profiles', 'exercises', 'preferences', 'routines', 'days', 'routineExercises',
  'sessions', 'workoutExercises', 'sets', 'measurements', 'photos', 'exerciseMedia', 'memberships'];
const TABLE = 'gym_records';
const BUCKET = 'gym-photos';
const PAGE = 1000;

function openDB(name) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('records', { keyPath: 'key' });
      db.createObjectStore('meta');
      db.createObjectStore('blobs');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
const done = (tx) => new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error); });
const request = (req) => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
// iOS cierra a veces la conexión con IndexedDB mientras la app está en segundo plano o el teléfono bloqueado
// («Connection to Indexed Database server lost»). No es un problema de los datos: se reabre la base y se reintenta.
const connectionLost = (error) => ['InvalidStateError', 'UnknownError', 'TransactionInactiveError'].includes(error?.name)
  || /connection|closing|closed/i.test(String(error?.message ?? ''));
// El servidor respondió que ese archivo no (p. ej. demasiado grande): reintentar no lo arregla.
// Sin respuesta (sin señal), con un fallo pasajero (5xx, 408, 429) o de sesión/permiso sí se reintenta.
const rejected = (error) => {
  const status = Number(error?.status ?? error?.statusCode);
  if (!(status >= 400 && status < 500) || [401, 403, 408, 429].includes(status)) return false;
  return !/row-level security|unauthorized|jwt/i.test(String(error?.message ?? ''));
};
const cancelled = () => Object.assign(new Error('Sincronización cancelada.'), { cancelled: true });
const parts = (key) => { const i = key.indexOf('/'); return [key.slice(0, i), key.slice(i + 1)]; };

export const newId = () => crypto.randomUUID().toUpperCase();

export class Store {
  constructor() {
    this.maps = Object.fromEntries(KINDS.map((k) => [k, new Map()]));
    this.listeners = new Set();
    this.version = 0;
    this.dirty = new Map();
    this.outbox = new Set();
    // Nº de cambio local por registro: al terminar de enviar se sabe si lo enviado sigue siendo lo último.
    this.changes = new Map();
    // Archivos pendientes de subir o borrar en la nube (fotos tomadas sin conexión).
    this.files = new Map();
    this.sync = { state: 'idle', pending: 0, error: null, lastSync: null };
    this.batchDepth = 0;
    this.urlCache = new Map();
    this.indexes = new Map();
    this.revision = 0;
    // Cambia al abrir o cerrar: una sincronización que quedó a medias de otra cuenta no toca la actual.
    this.epoch = 0;
  }

  async open({ mode, client = null, user = null }) {
    this.epoch += 1;
    this.mode = mode; this.client = client; this.user = user;
    this.dbName = mode === 'cloud' ? `gymef-${user.id}` : 'gymef-local';
    this.db = null;
    this.closed = false;
    this.dirty.clear(); this.changes.clear();
    for (const url of this.urlCache.values()) URL.revokeObjectURL(url);
    this.urlCache.clear();
    const rows = await this.idb((db) => request(db.transaction('records').objectStore('records').getAll()));
    const [outbox, lastPulled, files] = await this.idb((db) => {
      const meta = db.transaction('meta').objectStore('meta');
      return Promise.all([request(meta.get('outbox')), request(meta.get('lastPulled')), request(meta.get('files'))]);
    });
    this.outbox = new Set(outbox ?? []);
    this.lastPulled = lastPulled ?? null;
    this.files = new Map((files ?? []).map((f) => [f.id, f]));
    for (const map of Object.values(this.maps)) map.clear();
    const stale = [];
    for (const row of rows) {
      if (!row.deleted) { if (this.maps[row.kind]) this.maps[row.kind].set(row.id, row.data); }
      // Marcas de borrado que ya se enviaron (o llegaron de la nube): aquí ya no hacen falta.
      else if (!this.outbox.has(row.key)) stale.push(row.key);
    }
    if (stale.length) {
      this.idb((db) => {
        const tx = db.transaction('records', 'readwrite');
        for (const key of stale) tx.objectStore('records').delete(key);
        return done(tx);
      }).catch(() => {});
    }
    this.sync = { state: 'idle', pending: this.pendingCount(), error: null, lastSync: null };
    this.notify();
    if (!this.watching) {
      this.watching = true;
      // Al salir de la app se guarda lo pendiente; al volver se reintenta lo que no se pudo guardar.
      document.addEventListener('visibilitychange', () => this.persist().catch(() => {}));
      window.addEventListener('online', () => this.syncNow());
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') this.syncNow(); });
    }
    clearInterval(this.timer);
    if (mode === 'cloud') {
      this.timer = setInterval(() => this.syncNow(), 60000);
      // Sin esperar: la app abre con lo guardado en el teléfono y la nube se pone al día en segundo plano
      // (con mala señal, esperar aquí dejaba la app en «Cargando…»).
      this.syncNow();
    }
  }

  async close() {
    await this.persist().catch(() => {});
    this.closed = true;
    this.epoch += 1;
    clearInterval(this.timer); clearTimeout(this.retryTimer); clearTimeout(this.saveTimer); clearTimeout(this.pushTimer);
    this.db?.close(); this.db = null;
  }

  /** Conexión con IndexedDB; si iOS la cerró, abre otra. */
  database() {
    if (this.db) return Promise.resolve(this.db);
    const epoch = this.epoch;
    if (this.opening?.epoch !== epoch) {
      const opening = openDB(this.dbName).then((db) => {
        // Si mientras abría se cerró el almacén o cambió la cuenta, esta conexión ya no es la buena.
        if (epoch !== this.epoch) { db.close(); throw cancelled(); }
        db.onclose = () => { if (this.db === db) this.db = null; };
        db.onversionchange = () => db.close();
        this.db = db;
        return db;
      }).finally(() => { if (this.opening === opening) this.opening = null; });
      opening.epoch = epoch;
      this.opening = opening;
    }
    return this.opening;
  }
  /** Ejecuta `work(db)`; si la conexión se perdió (app en segundo plano), la reabre y reintenta una vez. */
  async idb(work) {
    const epoch = this.epoch;
    try { return await work(await this.database()); } catch (error) {
      if (!connectionLost(error) || this.closed || epoch !== this.epoch) throw error;
      try { this.db?.close(); } catch {}
      this.db = null;
      return work(await this.database());
    }
  }
  putMeta(key, value) {
    return this.idb((db) => {
      const tx = db.transaction('meta', 'readwrite');
      tx.objectStore('meta').put(value, key);
      return done(tx);
    });
  }

  // ---------- Lectura ----------
  all(kind) { return [...this.maps[kind].values()]; }
  get(kind, id) { return id ? this.maps[kind].get(id) ?? null : null; }
  /** Registros agrupados por un campo; se recalcula tras cualquier escritura (también dentro de batch). */
  by(kind, field, value) {
    const name = `${kind}.${field}`;
    let cached = this.indexes.get(name);
    if (!cached || cached.revision !== this.revision) {
      const map = new Map();
      for (const r of this.maps[kind].values()) {
        if (!map.has(r[field])) map.set(r[field], []);
        map.get(r[field]).push(r);
      }
      cached = { revision: this.revision, map };
      this.indexes.set(name, cached);
    }
    return cached.map.get(value) ?? [];
  }
  isEmpty() { return this.maps.profiles.size === 0; }

  subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  /**
   * Avisa a la interfaz. `data`: cambió algún registro (se recalculan índices, progreso y récords);
   * con false solo cambió el estado de la sincronización, que no debe tirar esos cálculos cada minuto.
   */
  notify(data = true) {
    if (data) this.revision += 1;
    if (this.batchDepth) { this.pendingNotify = true; return; }
    this.version += 1;
    for (const fn of this.listeners) fn(this.version);
  }

  // ---------- Escritura ----------
  put(kind, record) {
    const data = { ...record, _u: Date.now() };
    this.maps[kind].set(data.id, data);
    this.stage(kind, data.id, data, false);
    return data;
  }
  update(kind, id, changes) {
    const current = this.get(kind, id);
    if (!current) throw new Error('El elemento ya no existe.');
    return this.put(kind, { ...current, ...changes });
  }
  remove(kind, id) {
    if (!this.maps[kind].delete(id)) return;
    this.stage(kind, id, { id, _u: Date.now() }, true);
  }
  /** Agrupa varias escrituras: una sola notificación y un solo guardado. */
  batch(fn) {
    this.batchDepth += 1;
    try { return fn(); } finally {
      this.batchDepth -= 1;
      if (!this.batchDepth && this.pendingNotify) { this.pendingNotify = false; this.notify(false); }
    }
  }
  stage(kind, id, data, deleted) {
    const key = `${kind}/${id}`;
    this.dirty.set(key, { key, kind, id, data, deleted });
    if (this.mode === 'cloud') {
      this.outbox.add(key);
      this.changes.set(key, (this.changes.get(key) ?? 0) + 1);
    }
    this.sync.pending = this.pendingCount();
    this.notify();
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.persist().catch(() => {}), 0);
  }
  async persist() {
    if (!this.dirty.size || this.closed) return;
    const entries = [...this.dirty.values()];
    const epoch = this.epoch;
    this.dirty.clear();
    try {
      await this.idb((db) => {
        const tx = db.transaction(['records', 'meta'], 'readwrite');
        const records = tx.objectStore('records');
        // Sin nube no hay a quién avisar de un borrado: el registro simplemente se quita.
        for (const e of entries) { if (e.deleted && this.mode !== 'cloud') records.delete(e.key); else records.put(e); }
        tx.objectStore('meta').put([...this.outbox], 'outbox');
        return done(tx);
      });
    } catch (error) {
      if (epoch !== this.epoch) throw error;
      // No se pierde nada: lo que no se guardó vuelve a la cola (salvo que ya haya un cambio más nuevo) y se reintenta.
      for (const e of entries) if (!this.dirty.has(e.key)) this.dirty.set(e.key, e);
      clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => this.persist().catch(() => {}), 3000);
      console.warn('No se pudo guardar en este dispositivo; se reintentará.', error);
      throw error;
    }
    this.syncSoon();
  }

  // ---------- Sincronización ----------
  pendingCount() { return this.outbox.size + this.files.size; }
  setSync(changes) { this.sync = { ...this.sync, ...changes, pending: this.pendingCount() }; this.notify(false); }
  syncSoon() {
    if (this.mode !== 'cloud') return;
    clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => this.syncNow(), 800);
  }
  /** Corta una sincronización que quedó a medias si el almacén se cerró o cambió de cuenta. */
  guard(epoch) { if (epoch !== this.epoch) throw cancelled(); }

  async syncNow() {
    if (this.mode !== 'cloud' || this.closed) return;
    // Si llega otra petición mientras sincroniza, se repite al terminar (para no dejar cambios esperando un minuto).
    if (this.syncing) { this.syncAgain = true; return; }
    if (!navigator.onLine) { this.setSync({ state: 'offline' }); return; }
    const epoch = this.epoch;
    this.syncing = true;
    this.syncAgain = false;
    this.setSync({ state: 'syncing', error: null });
    try {
      await this.persist();
      this.guard(epoch);
      // Sin sesión vigente (caducó y no se pudo renovar) no se envía nada: las peticiones saldrían como anónimas.
      const { data } = await this.client.auth.getSession();
      this.guard(epoch);
      if (!data?.session) throw Object.assign(new Error('No se pudo renovar la sesión. Se reintentará sola.'), { paused: true });
      await this.push(epoch);
      await this.pull(epoch);
      this.setSync({ state: 'idle', lastSync: Date.now() });
      // Los archivos van aparte y sin esperar: un video lento no debe frenar la subida de las series.
      this.flushFiles();
    } catch (error) {
      if (epoch === this.epoch) this.setSync({ state: error.paused || !navigator.onLine ? 'offline' : 'error', error: error.message ?? String(error) });
    } finally {
      this.syncing = false;
      if (this.syncAgain) { this.syncAgain = false; this.syncSoon(); }
    }
  }

  async push(epoch) {
    const keys = [...this.outbox];
    for (let i = 0; i < keys.length; i += 400) {
      const chunk = keys.slice(i, i + 400);
      // Foto de este instante: lo que existe se envía desde memoria (siempre la versión más nueva, aunque aún no
      // esté guardada aquí); lo borrado, con su marca (aún sin guardar o ya en el dispositivo).
      const seen = new Map(chunk.map((key) => [key, this.changes.get(key) ?? 0]));
      const rows = [];
      const gone = [];
      for (const key of chunk) {
        const [kind, id] = parts(key);
        const local = this.maps[kind]?.get(id);
        if (local) rows.push({ key, kind, id, data: local, deleted: false });
        else if (this.dirty.get(key)?.deleted) rows.push(this.dirty.get(key));
        else gone.push(key);
      }
      if (gone.length) {
        const stored = await this.idb((db) => {
          const records = db.transaction('records').objectStore('records');
          return Promise.all(gone.map((key) => request(records.get(key))));
        });
        this.guard(epoch);
        for (const row of stored) if (row?.deleted) rows.push(row);
      }
      if (rows.length) {
        const { error } = await this.client.from(TABLE).upsert(rows.map((r) => ({
          user_id: this.user.id, kind: r.kind, id: r.id, data: r.data, deleted: r.deleted,
        })), { onConflict: 'user_id,kind,id' });
        if (error) throw error;
      }
      this.guard(epoch);
      // Solo sale de la cola lo que no cambió mientras se enviaba. (Antes, una serie borrada o deshecha justo
      // durante el envío perdía su marca de borrado y volvía a aparecer al sincronizar.)
      for (const key of chunk) {
        if ((this.changes.get(key) ?? 0) === seen.get(key)) { this.outbox.delete(key); this.changes.delete(key); }
      }
    }
    await this.putMeta('outbox', [...this.outbox]);
  }

  async pull(epoch) {
    // Margen de 2 min para no perder filas confirmadas con marcas de tiempo cercanas.
    let cursor = this.lastPulled ? new Date(new Date(this.lastPulled).getTime() - 120000).toISOString() : '1970-01-01T00:00:00Z';
    let offset = 0;
    let newest = this.lastPulled;
    let changed = false;
    for (;;) {
      const { data, error } = await this.client.from(TABLE).select('kind,id,data,deleted,updated_at')
        .gte('updated_at', cursor)
        .order('updated_at', { ascending: true }).order('kind', { ascending: true }).order('id', { ascending: true })
        .range(offset, offset + PAGE - 1);
      if (error) throw error;
      this.guard(epoch);
      const apply = [];
      for (const row of data) {
        if (!this.maps[row.kind]) continue;
        const key = `${row.kind}/${row.id}`;
        const local = this.maps[row.kind].get(row.id);
        if (!newest || row.updated_at > newest) newest = row.updated_at;
        if (this.outbox.has(key) && (local?._u ?? Infinity) >= (row.data?._u ?? 0)) continue;
        if (row.deleted) { if (!this.maps[row.kind].delete(row.id)) continue; } // ya no estaba aquí
        else if (!local || local._u !== row.data?._u) this.maps[row.kind].set(row.id, row.data);
        else continue; // ya está igual aquí
        changed = true;
        apply.push({ key, kind: row.kind, id: row.id, data: row.data, deleted: row.deleted });
      }
      if (apply.length) {
        await this.idb((db) => {
          const tx = db.transaction('records', 'readwrite');
          const records = tx.objectStore('records');
          // Lo borrado en otro dispositivo se quita sin más: la marca de borrado solo hace falta para enviarla.
          for (const r of apply) { if (r.deleted) records.delete(r.key); else records.put(r); }
          return done(tx);
        });
        this.guard(epoch);
      }
      if (data.length < PAGE) break;
      // Página siguiente: desde la marca de tiempo de la última fila; las que comparten esa marca se leen otra vez
      // (aplicar dos veces la misma fila no cambia nada). Así un cambio que otro teléfono hace durante una descarga
      // larga no desplaza las páginas ni deja filas sin bajar. Solo si una página entera comparte la misma marca
      // se avanza por posición dentro de ella.
      const last = data[data.length - 1].updated_at;
      if (last === cursor) offset += PAGE; else { cursor = last; offset = 0; }
    }
    // Una cuenta vacía también cuenta como descargada.
    newest ??= '1970-01-01T00:00:00.000Z';
    if (newest !== this.lastPulled) {
      this.lastPulled = newest;
      await this.putMeta('lastPulled', newest);
    }
    if (changed) this.notify();
  }

  // ---------- Archivos (fotos de progreso y medios de ejercicios) ----------
  // En la nube viven en el bucket privado de la cuenta; en este dispositivo se guarda una copia en IndexedDB
  // para mostrarlos sin conexión. `name` es la ruta dentro de la carpeta de la cuenta.
  // Guardar o borrar nunca depende de la señal: lo que no pudo llegar a la nube queda en `files` y se envía después.
  remotePath(name) { return `${this.user.id}/${name}`; }
  saveFiles() { return this.putMeta('files', [...this.files.values()]); }
  getBlob(id) { return this.idb((db) => request(db.transaction('blobs').objectStore('blobs').get(id))); }
  putBlob(id, blob) {
    return this.idb((db) => {
      const tx = db.transaction('blobs', 'readwrite');
      tx.objectStore('blobs').put(blob, id);
      return done(tx);
    });
  }
  dropBlob(id) {
    const url = this.urlCache.get(id);
    if (url) { URL.revokeObjectURL(url); this.urlCache.delete(id); }
    return this.idb((db) => {
      const tx = db.transaction('blobs', 'readwrite');
      tx.objectStore('blobs').delete(id);
      return done(tx);
    });
  }
  async queueFile(file) {
    this.files.set(file.id, file);
    await this.saveFiles();
    this.setSync({});
    this.flushFiles();
  }
  /** Guarda el archivo en este dispositivo y lo deja en cola para la nube: nunca depende de la señal. */
  async saveBlob(id, blob, { name = `${id}.jpg`, contentType = 'image/jpeg' } = {}) {
    await this.putBlob(id, blob);
    if (this.mode === 'cloud') await this.queueFile({ id, name, contentType, op: 'upload' });
  }
  /** Envía a la nube los archivos pendientes, uno a uno. Lo que falle por la señal se queda en cola para después. */
  async flushFiles() {
    if (this.mode !== 'cloud' || this.closed || !this.files.size || !navigator.onLine) return;
    // Si ya hay un envío en marcha, al terminar se revisa la cola otra vez (por si entró un archivo nuevo).
    if (this.flushing) { this.flushAgain = true; return; }
    const epoch = this.epoch;
    this.flushing = true;
    this.flushAgain = false;
    try {
      // Sin sesión vigente la petición saldría como anónima y la nube la rechazaría: mejor esperar.
      const { data } = await this.client.auth.getSession();
      this.guard(epoch);
      if (!data?.session) return;
      for (const file of [...this.files.values()]) {
        let error = null;
        const bucket = this.client.storage.from(BUCKET);
        if (file.op === 'remove') ({ error } = await bucket.remove([this.remotePath(file.name)]));
        else {
          const blob = await this.getBlob(file.id);
          this.guard(epoch);
          if (blob) ({ error } = await bucket.upload(this.remotePath(file.name), blob, { contentType: file.contentType, upsert: true }));
        }
        this.guard(epoch);
        if (error && !rejected(error)) break; // sin señal: se reintenta en la próxima sincronización
        if (error) console.warn('La nube rechazó un archivo; queda solo en este dispositivo.', file.name, error);
        // Si mientras subía se pidió otra cosa para el mismo archivo (p. ej. borrarlo), esa petición sigue en cola.
        if (this.files.get(file.id) === file) { this.files.delete(file.id); await this.saveFiles(); this.guard(epoch); }
      }
    } catch (error) {
      if (!error?.cancelled) console.warn('No se pudieron subir los archivos pendientes; se reintentará.', error);
    } finally {
      this.flushing = false;
      if (epoch === this.epoch) this.setSync({});
      if (this.flushAgain) this.flushFiles();
    }
  }
  async blobURL(id, { name = `${id}.jpg` } = {}) {
    if (this.urlCache.has(id)) return this.urlCache.get(id);
    let blob = await this.getBlob(id);
    if (!blob && this.mode === 'cloud') {
      const { data, error } = await this.client.storage.from(BUCKET).download(this.remotePath(name));
      if (error) throw error;
      blob = data;
      // La copia local es solo para ver sin conexión: si falla, la imagen se muestra igual.
      await this.putBlob(id, blob).catch(() => {});
    }
    if (!blob) return null;
    const url = URL.createObjectURL(blob);
    this.urlCache.set(id, url);
    return url;
  }
  /** Baja de la nube un archivo que aún no está en el dispositivo, sin mostrarlo (para tenerlo sin conexión). */
  async prefetchBlob(id, { name = `${id}.jpg` } = {}) {
    if (this.mode !== 'cloud') return;
    const stored = await this.idb((db) => request(db.transaction('blobs').objectStore('blobs').count(id)));
    if (stored) return;
    const { data, error } = await this.client.storage.from(BUCKET).download(this.remotePath(name));
    if (error) throw error;
    await this.putBlob(id, data);
  }
  async deleteBlob(id, { name = `${id}.jpg` } = {}) {
    await this.dropBlob(id);
    if (this.mode === 'cloud') await this.queueFile({ id, name, op: 'remove' });
  }
}

export const store = new Store();
