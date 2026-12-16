import { test } from "node:test";
import assert from "node:assert/strict";
import { createLifecycle } from "../../services/webapi/lifecyc.js";
import { createOffline } from "../../services/webapi/offline.js";
import { createUrlState } from "../../services/webapi/urlstat.js";
import { createBroadcast } from "../../services/webapi/brdcast.js";
import { createDropzone } from "../../services/webapi/dropzn.js";
import { createCompute } from "../../services/render/compute.js";
import { installCache } from "../../services/webapi/swcache.js";

// an event with fields
const event = (type, fields = {}) => Object.assign(new Event(type), fields);

test("lifecycle folds page events into one state and pauses only what it paused", () => {
  const view = new EventTarget();
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible", hasFocus: () => true });
  const log = [];
  const orchestrator = { pause: () => log.push("pause"), resume: () => log.push("resume"), dispose: () => log.push("dispose") };
  const seen = [];
  const life = createLifecycle({ window: view, document: doc, navigator: { onLine: true }, orchestrator, onTerminate: () => log.push("terminate") });
  life.onChange((e) => seen.push(e.state));
  assert.equal(life.state, "active");
  view.dispatchEvent(event("blur"));
  assert.equal(life.state, "passive");
  doc.visibilityState = "hidden";
  doc.dispatchEvent(event("visibilitychange"));
  doc.dispatchEvent(event("freeze"));
  doc.dispatchEvent(event("resume"));
  doc.visibilityState = "visible";
  doc.dispatchEvent(event("visibilitychange"));
  view.dispatchEvent(event("focus"));
  view.dispatchEvent(event("offline"));
  assert.equal(life.online, false);
  view.dispatchEvent(event("pagehide", { persisted: true }));
  view.dispatchEvent(event("pageshow", { persisted: true }));
  view.dispatchEvent(event("pagehide", { persisted: false }));
  assert.deepEqual(seen, ["passive", "hidden", "frozen", "hidden", "passive", "active", "active", "frozen", "active", "terminated"]);
  assert.deepEqual(log, ["pause", "resume", "pause", "resume", "terminate", "dispose"]);
  life.dispose();
});

test("offline registers the worker as a module and holds one install prompt", async () => {
  const view = Object.assign(new EventTarget(), { matchMedia: () => ({ matches: false }) });
  const calls = [];
  const sw = Object.assign(new EventTarget(),
    { controller: null, register: async (url, opts) => { calls.push([url, opts.type]); return { scope: "/", update: async () => calls.push("update") }; } });
  const offline = createOffline({ window: view, serviceWorker: sw });

  assert.equal(offline.state, "registering");
  assert.equal((await offline.ready).scope, "/");
  assert.equal(offline.state, "ready");
  assert.deepEqual(calls, [["./sw.js", "module"]]);
  assert.equal(await offline.install(), "unavailable");

  let prevented = false;

  view.dispatchEvent(Object.assign(new Event("beforeinstallprompt"),
    { preventDefault: () => { prevented = true; }, prompt: async () => {}, userChoice: Promise.resolve({ outcome: "accepted" }) }));
  assert.equal(prevented, true);
  assert.equal(offline.installable, true);
  assert.equal(await offline.install(), "accepted");
  assert.equal(offline.installable, false);
  sw.dispatchEvent(event("controllerchange"));
  sw.dispatchEvent(event("controllerchange"));
  assert.equal(offline.state, "updated", "the second controller is an update");
  view.dispatchEvent(event("appinstalled"));
  assert.equal(offline.installed, true);
  await offline.update();
  assert.ok(calls.includes("update"));

  const none = createOffline({ window: null, serviceWorker: null });
  assert.equal(none.state, "unsupported");
  assert.equal(await none.ready, null);

  const failing = createOffline({ window: null, serviceWorker: { register: async () => { throw new Error("no"); } } });
  assert.equal(await failing.ready, null);
  assert.equal(failing.state, "failed");
});

test("url state types its keys, omits defaults, coalesces writes and follows history", async () => {
  const writes = [];
  const view = Object.assign(new EventTarget(), {
    location: { search: "?level=3&seat=1,2,x&debug=1&other=keep", pathname: "/play", hash: "#top" },
    history: { state: null, replaceState: (s, t, url) => writes.push(["replace", url]), pushState: (s, t, url) => writes.push(["push", url]) },
  });
  const url = createUrlState({ window: view, defaults: { level: 1, seat: [0, 0], debug: false, name: "" } });
  assert.deepEqual(url.values, { level: 3, seat: [0, 0], debug: true, name: "" }, "a malformed array reads as its default");

  const seen = [];
  url.onChange((e) => seen.push(e.source));
  url.set({ level: 4 });
  url.set({ seat: [1.5, -2] }, { push: true });
  url.set({ debug: false });
  assert.equal(writes.length, 0, "writes wait for the microtask");
  await Promise.resolve();
  assert.deepEqual(writes, [["push", "/play?level=4&seat=1.5%2C-2&other=keep#top"]]);
  assert.throws(() => url.set({ nope: 1 }), RangeError);

  view.location.search = "?level=9";
  view.dispatchEvent(event("popstate"));
  assert.equal(url.get("level"), 9);
  assert.deepEqual(seen, ["set", "set", "set", "history"]);
  url.dispose();
});

test("broadcast tabs see each other, agree on a leader and route messages", async () => {
  const name = "test-" + Math.random();
  const a = createBroadcast({ name, id: "b" });
  const b = createBroadcast({ name, id: "a" });
  const got = [];
  a.on("move", (data, from) => got.push([data, from]));

  const all = [];
  a.on("*", (m) => all.push(m.type));

  const membership = [];
  b.on("peers", (e) => membership.push(e.peers.join(",")));
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(a.peers, ["a"]);
  assert.deepEqual(b.peers, ["b"]);
  assert.equal(a.leader, "a");
  assert.equal(b.isLeader, true);
  b.post("move", { x: 1 });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(got, [[{ x: 1 }, "a"]]);
  assert.deepEqual(all, ["move"], "control messages stay internal");
  assert.throws(() => b.post("hello"), TypeError);
  b.dispose();
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(a.peers, []);
  assert.equal(a.isLeader, true);
  assert.deepEqual(membership, ["b"]);
  a.dispose();
});

test("dropzone wraps accepted files and keeps the browser from navigating", async () => {
  const target = Object.assign(new EventTarget(), { dataset: {} });
  const drops = [];
  const zone = createDropzone({ target, accept: ["glb", ".PNG"], onDrop: (entries, meta) => drops.push([entries.map((e) => e.extension), meta.source]) });

  let prevented = 0;

  const drag = (type, extra = {}) => target.dispatchEvent(Object.assign(new Event(type), { preventDefault: () => { prevented += 1; } }, extra));
  drag("dragenter");
  drag("dragenter");
  drag("dragleave");
  assert.equal(zone.dragging, true, "nested enter and leave keep the flag");
  assert.equal(target.dataset.dragging, "true");

  const file = (name, body) => new File([body], name);

  drag("dragover", { dataTransfer: {} });
  drag("drop", { dataTransfer: { files: [file("a.glb", "x"), file("b.txt", "y"), file("C.png", "z")] } });
  assert.equal(zone.dragging, false);
  assert.equal(target.dataset.dragging, undefined);
  assert.deepEqual(drops, [[["glb", "png"], "drop"]]);
  assert.equal(prevented, 4);
  assert.equal(zone.stats().rejected, 1);

  let text = null;
  zone.onDrop(async (entries) => { text = await entries[0].text(); });
  target.dispatchEvent(Object.assign(new Event("paste"), { clipboardData: { files: [file("n.glb", "hello")] } }));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(text, "hello");
  zone.dispose();
});

test("compute runs kernels on the cpu with the same contract the gpu uses", async () => {
  const compute = createCompute({ gpu: undefined });
  assert.equal(await compute.ready, "cpu");

  const saxpy = compute.kernel({ inputs: ["x", "y"], wgsl: "fn kernel(i: u32) { out[i] = params.values.x * x[i] + y[i]; }",
    cpu: (i, { x, y }, out, v) => { out[i] = v[0] * x[i] + y[i]; } });
  const out = await saxpy.run({ x: new Float32Array([1, 2, 3]), y: new Float32Array([10, 20, 30]) }, 3, [2]);

  assert.deepEqual([...out], [12, 24, 36]);
  assert.equal((await saxpy.run({ x: new Float32Array(0), y: new Float32Array(0) }, 0)).length, 0);
  await assert.rejects(saxpy.run({ x: [1] }, 1), TypeError);
  assert.throws(() => compute.kernel({ inputs: ["out"], wgsl: "", cpu: () => {} }), TypeError);
  assert.throws(() => createCompute({ prefer: "fast" }), TypeError);
  await assert.rejects(createCompute({ prefer: "webgpu", gpu: undefined }).ready, /unavailable/);
  saxpy.dispose();
  await assert.rejects(saxpy.run({}, 1), /disposed/);
  assert.equal(compute.stats().kernels, 0);
});

test("the service worker cache goes network first and answers from cache offline", async () => {
  const handlers = {};
  const store = new Map();
  const cache = { addAll: async (list) => list.forEach((u) => store.set(u, "pre")), put: async (req, res) => store.set(req.url, res) };
  const scope = {
    location: { origin: "http://x" },
    addEventListener: (type, fn) => { handlers[type] = fn; },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
    caches: { open: async () => cache, keys: async () => ["inercia-0", "inercia-2", "other"],
      delete: async (k) => store.set("deleted:" + k, true), match: async (req) => store.get(req.url) ?? undefined },
  };
  const { name } = installCache(scope, { version: "2" });
  assert.equal(name, "inercia-2");

  let waited = [];

  const lifecycle = { waitUntil: (p) => waited.push(p) };
  handlers.install(lifecycle);
  handlers.activate(lifecycle);
  await Promise.all(waited);
  assert.ok(store.get("./") && store.get("deleted:inercia-0") && !store.has("deleted:other") && !store.has("deleted:inercia-2"));

  const realFetch = globalThis.fetch;

  try {
    let online = true;
    globalThis.fetch = async () => { if (!online) throw new TypeError("offline"); return { ok: true, clone: () => "copy" }; };

    // drive one fetch event and return its response promise
    const fetchEvent = (url,
      method = "GET") => { let answer = null; handlers.fetch({ request: { url, method, mode: "cors" },
      respondWith: (p) => { answer = p; }, waitUntil: (p) => waited.push(p) }); return answer; };
    assert.equal(fetchEvent("http://other/a.js"), null, "cross origin is untouched");
    assert.equal(fetchEvent("http://x/a.js", "POST"), null);
    await fetchEvent("http://x/a.js");
    await Promise.all(waited);
    assert.equal(store.get("http://x/a.js"), "copy");

    online = false;

    assert.equal(await fetchEvent("http://x/a.js"), "copy");
    await assert.rejects(fetchEvent("http://x/missing.js"), /offline/);
  } finally {
    globalThis.fetch = realFetch;
  }
});