// CONTRACT: session -> { ready, origin, info, file(path), files(), status(), onStatus(fn), flush(), history(), commit(message), journal(), on(event, fn), broadcast(event, detail) }
// session is the page's one connection to the project: every component and node edits project files through it
// owns the file cache, the durable write queue, the event stream and reconnects

// INVARIANTS
// one session per page: the module is a singleton, so every importer shares it
// a write applies to the cache and every subscriber at once, then lands in localStorage before any network, so a closed page or a stopped server never loses it
// queued writes go out per path, newest bytes only, with the version they were based on; a 409 adopts the server's copy, records the conflict (the server keeps our bytes in .inercia/conflicts) and tells subscribers
// writes queued by an earlier page of this project are replayed on boot, before anything is read
// the event stream reconnects on its own; a new server instance (a restart) refetches every cached file and flushes the queue
// changes this page wrote come back on the stream tagged with its origin and are ignored; anyone else's reach subscribers with { origin }

const origin = Math.random().toString(36).slice(2, 10);
const cache = new Map();         // path -> { text, version, loaded: Promise }
const subscribers = new Map();   // path -> Set<fn(text, meta)>
const statusFns = new Set();
const eventFns = new Map();      // name -> Set<fn>
const state = { online: false, instance: null, flushing: false, pending: 0, conflicts: [], lastSaved: 0, error: null };
let pending = {};                // path -> { text, base, t }, loaded once the project is known
let key = null;                  // localStorage key, per project folder
let info = null;
let retry = 0;
let flushTimer = 0;

// the persisted queue
function load() {
  try { return JSON.parse(localStorage.getItem(key) || "{}"); } catch { return {}; }
}

// persist the queue; quota errors surface in status rather than throw
function persist() {
  try {
    if (Object.keys(pending).length) localStorage.setItem(key, JSON.stringify(pending));
    else localStorage.removeItem(key);
    state.error = null;
  } catch (e) {
    state.error = "could not keep unsaved edits locally: " + e.message;
  }
  state.pending = Object.keys(pending).length;
  announce();
}

// tell status listeners
function announce() {
  const s = status();
  for (const fn of statusFns) { try { fn(s); } catch (e) { console.warn("[inercia] status listener", e); } }
}

// tell event listeners
function fire(name, detail) {
  for (const fn of eventFns.get(name) ?? []) { try { fn(detail); } catch (e) { console.warn("[inercia] listener", e); } }
}

// tell a path's subscribers
function notify(path, meta) {
  const entry = cache.get(path);
  for (const fn of subscribers.get(path) ?? []) { try { fn(entry?.text ?? null, meta); } catch (e) { console.warn("[inercia] subscriber", e); } }
}

// fetch a file's current text and version from the server
async function fetchFile(path) {
  const res = await fetch("/api/file?path=" + encodeURIComponent(path), { cache: "no-store" });
  if (res.status === 404) return { text: null, version: null };
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? res.statusText);
  return { text: await res.text(), version: res.headers.get("x-editor-version") };
}

// load a path into the cache once; a queued local edit wins over the server's copy
function ensure(path) {
  let entry = cache.get(path);
  if (entry) return entry.loaded;
  entry = { text: null, version: null, loaded: null };
  cache.set(path, entry);
  entry.loaded = ready.then(() => fetchFile(path)).then((r) => {
    entry.version = r.version;
    entry.text = pending[path] ? pending[path].text : r.text;
    return entry;
  });
  return entry.loaded;
}

// schedule a flush
function schedule(ms = 250) {
  clearTimeout(flushTimer);
  flushTimer = setTimeout(flush, ms);
}

// send every queued write; resolves when the queue is empty or the server is unreachable
async function flush() {
  if (state.flushing) return schedule(100);
  state.flushing = true;
  announce();
  try {
    for (const path of Object.keys(pending)) {
      const job = pending[path];
      let res;
      try {
        res = await fetch("/api/file?path=" + encodeURIComponent(path), {
          method: job.text == null ? "DELETE" : "PUT",
          headers: { "x-editor-base": job.base == null ? "null" : job.base, "x-editor-origin": origin },
          body: job.text == null ? undefined : job.text,
        });
      } catch {
        setOnline(false);
        return schedule(Math.min(10000, 500 * 2 ** retry++));
      }
      retry = 0;
      setOnline(true);
      const answer = await res.json().catch(() => ({}));
      // a newer edit may have queued while this one was in flight; it stays queued against the new version
      const still = pending[path] === job;
      const entry = cache.get(path);
      if (res.ok) {
        if (entry) entry.version = answer.version;
        if (still) delete pending[path];
        else pending[path].base = answer.version;
        state.lastSaved = Date.now();
        fire("saved", { path, version: answer.version });
      } else if (res.status === 409) {
        state.conflicts.push({ path, savedAs: answer.savedAs, t: Date.now() });
        delete pending[path];
        const fresh = await fetchFile(path);
        if (entry) { entry.text = fresh.text; entry.version = fresh.version; }
        notify(path, { origin: "conflict", savedAs: answer.savedAs });
        fire("conflict", { path, savedAs: answer.savedAs });
      } else {
        // a refused path (bad name, too large) is dropped with its reason; retrying cannot help
        state.conflicts.push({ path, error: answer.error ?? res.statusText, t: Date.now() });
        delete pending[path];
      }
      persist();
    }
  } finally {
    state.flushing = false;
    announce();
  }
}

// record whether the server answers
function setOnline(on) {
  if (state.online === on) return;
  state.online = on;
  announce();
}

// a handle on one project file
function file(path) {
  if (typeof path !== "string" || !path) throw new TypeError("a project file needs a path");
  return {
    path,
    // the file's text, or null when it does not exist
    async text() { return (await ensure(path)).text; },
    // the file parsed as json, or fallback when absent or unparsable
    async json(fallback = null) {
      const text = await this.text();
      if (text == null) return fallback;
      try { return JSON.parse(text); } catch { return fallback; }
    },
    // the version the cache holds
    get version() { return cache.get(path)?.version ?? null; },
    // replace the file; strings are written as is, anything else as indented json; null removes it
    async write(value) {
      const entry = await ensure(path);
      const text = value == null ? null : typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n";
      if (text === entry.text) return;
      entry.text = text;
      const base = pending[path] ? pending[path].base : entry.version;
      pending[path] = { text, base, t: Date.now() };
      persist();
      notify(path, { origin });
      schedule();
    },
    // listen for changes from anywhere; returns an unsubscribe
    subscribe(fn) {
      if (!subscribers.has(path)) subscribers.set(path, new Set());
      subscribers.get(path).add(fn);
      ensure(path).then((entry) => fn(entry.text, { origin: "load" }), (e) => console.warn("[inercia] load " + path, e));
      return () => subscribers.get(path)?.delete(fn);
    },
  };
}

// a snapshot of the session's state
function status() {
  return { ...state, conflicts: [...state.conflicts], origin };
}

// connect the event stream, reconnecting on its own
function connect() {
  const events = new EventSource("/api/events");
  events.addEventListener("hello", (e) => {
    const { instance } = JSON.parse(e.data);
    const restarted = state.instance && state.instance !== instance;
    state.instance = instance;
    setOnline(true);
    if (restarted) refreshAll();
    if (Object.keys(pending).length) schedule(0);
    fire("hello", { instance, restarted });
  });
  events.addEventListener("change", async (e) => {
    const change = JSON.parse(e.data);
    fire("change", change);
    if (change.origin === origin) return;
    const entry = cache.get(change.path);
    if (!entry || entry.version === change.version) return;
    // our own queued edit on this path will meet the change at flush time and keep both
    if (pending[change.path]) return;
    const fresh = await fetchFile(change.path);
    entry.text = fresh.text;
    entry.version = fresh.version;
    notify(change.path, { origin: change.origin });
  });
  events.onerror = () => setOnline(false);
}

// refetch every cached file after a restart; subscribers hear about the ones that changed
async function refreshAll() {
  for (const [path, entry] of cache) {
    const fresh = await fetchFile(path).catch(() => null);
    if (!fresh || fresh.version === entry.version) continue;
    entry.version = fresh.version;
    if (!pending[path]) { entry.text = fresh.text; notify(path, { origin: "restart" }); }
  }
}

// subscribe to session events: hello, change, saved, conflict
function on(name, fn) {
  if (!eventFns.has(name)) eventFns.set(name, new Set());
  eventFns.get(name).add(fn);
  return () => eventFns.get(name)?.delete(fn);
}

// the server's json answer for a path
async function api(path, options) {
  const res = await fetch(path, { cache: "no-store", ...options });
  const answer = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(answer.error ?? res.statusText);
  return answer;
}

// the server's info, then the queue this project left behind, then the stream
// ask until the server answers: a page opened while it is down waits instead of failing
async function reach() {
  for (let wait = 500; ; wait = Math.min(wait * 2, 5000)) {
    try { return await api("/api/info"); } catch { setOnline(false); await new Promise((r) => setTimeout(r, wait)); }
  }
}

const ready = reach().then((i) => {
  info = i;
  key = "editor:pending:" + i.id;
  pending = load();
  state.pending = Object.keys(pending).length;
  state.instance = i.instance;
  setOnline(true);
  connect();
  if (state.pending) schedule(0);
  return i;
});

export const session = {
  ready,                                                              // resolves with the server's info once connected
  origin,                                                             // this page's id on the change stream
  get info() { return info; },                                        // { id, instance, project, game, board }
  file,                                                               // a handle on one project file
  files: () => api("/api/files"),                                     // every project file with its version
  status,                                                             // the session's state right now
  onStatus(fn) { statusFns.add(fn); fn(status()); return () => statusFns.delete(fn); }, // listen for state changes
  flush,                                                              // send queued writes now
  history: () => api("/api/history"),                                 // git commits and uncommitted changes
  commit: (message) => api("/api/commit", { method: "POST", body: JSON.stringify({ message }) }).then((r) => { fire("committed", r); return r; }), // commit the project folder
  journal: (n = 50) => api("/api/journal?n=" + n),                    // the latest saves
  on,                                                                 // listen for hello, change, saved, conflict, committed, and broadcasts
  broadcast: (name, detail) => fire(name, detail),                    // tell every tool on this page (play listens for "look")
  // clear recorded conflicts once seen
  clearConflicts() { state.conflicts.length = 0; announce(); },
};
