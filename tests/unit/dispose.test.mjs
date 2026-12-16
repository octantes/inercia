// every service that listens on a window, document, target or channel removes each listener on dispose

import test from "node:test";
import assert from "node:assert/strict";
import * as eye from "../../index.js";

// a fake event target that records live listeners, with the few browser properties the services read
function fake(name, live) {
  const props = {
    addEventListener(type, fn, o) { live.add(name + ":" + type + ":" + (fn.__id ??= Math.random())); },
    removeEventListener(type, fn) { live.delete(name + ":" + type + ":" + fn?.__id); },
    dispatchEvent() { return true; },
    dataset: {}, style: {}, classList: { add() {}, remove() {}, toggle() {} },
    location: { href: "http://x/?a=1", search: "?a=1", hash: "", pathname: "/", origin: "http://x" },
    history: { replaceState() {}, pushState() {}, state: null },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    visibilityState: "visible", hidden: false, pointerLockElement: null, activeElement: null,
    clientWidth: 100, clientHeight: 100, width: 100, height: 100,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    register: () => Promise.resolve({ scope: "/", update() {} }), controller: null,
    requestAnimationFrame: (cb) => setTimeout(cb, 1), cancelAnimationFrame: clearTimeout,
    setTimeout, clearTimeout, setInterval, clearInterval,
    appendChild(c) { return c; }, removeChild(c) { return c; }, append() {}, remove() {}, contains: () => false,
    getGamepads: () => [], focus() {}, blur() {},
  };
  return props;
}

// build a service against fakes, dispose it, and assert no listener survives
async function check(label, build) {
  const live = new Set();
  const targets = { window: fake("window", live), document: fake("document", live), target: fake("target", live), sw: fake("sw", live) };
  targets.window.document = targets.document; targets.window.navigator = { serviceWorker: targets.sw, getGamepads: () => [] };
  targets.document.defaultView = targets.window; targets.target.ownerDocument = targets.document;

  let inst;

  inst = await build(targets);

  assert.ok(live.size > 0, label + " listens to something");
  await inst.dispose();
  assert.deepEqual([...live].map((k) => k.split(":").slice(0, 2).join(":")), [], label + " leaves no listener behind");
}

test("disposing input, lifecycle, offline, urlstate, dropzone and broadcast removes every listener", async () => {
  await check("input", (t) => eye.createInput({ target: t.target, window: t.window, document: t.document }));
  await check("lifecycle", (t) => eye.createLifecycle({ window: t.window, document: t.document }));
  await check("offline", (t) => eye.createOffline({ window: t.window, serviceWorker: t.sw }));
  await check("urlstate", (t) => eye.createUrlState({ window: t.window, defaults: { a: 0 } }));
  await check("dropzone", (t) => eye.createDropzone({ target: t.target }));
  await check("broadcast",
    (t) => eye.createBroadcast({ Channel: class {
      constructor() { this.t = t.target; }
      addEventListener(...a) { this.t.addEventListener(...a); }
      removeEventListener(...a) { this.t.removeEventListener(...a); }
      postMessage() {}
      close() {}
    } }));
});