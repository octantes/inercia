// registers the engine's service worker through createOffline; reports whether it controls the page, and online

import { createOffline } from "../../services/webapi/offline.js";

// register, wait for the worker, report
export default async function () {
  const offline = createOffline({ script: "/tests/chrome/worker.js", scope: "/tests/chrome/" });
  const registered = await offline.ready;
  return { registered: !!registered, controlled: !!navigator.serviceWorker.controller, online: navigator.onLine };
}