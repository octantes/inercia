// zero-dependency chromium driver over the devtools protocol for the browser tier
// a browser never outlives its test process: it is killed on close, on exit, and on signals

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodePng } from "./pngread.mjs";

const CANDIDATES = [
  process.env.CHROME_PATH,
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/brave",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
];

const live = new Set();   // browser processes still running

// kill every live browser; used on process exit and signals
function killAll() {
  for (const proc of live) {
    try { proc.kill("SIGKILL"); } catch {}
  }
  live.clear();
}

process.on("exit", killAll);

for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { killAll(); process.exit(130); });

// the first chromium-family binary found, or null
export function findChrome() {
  return CANDIDATES.find((p) => p && existsSync(p)) ?? null;
}

// launch headless chromium and connect; resolves { newPage, close, version }
export async function launchBrowser({ timeout = 15000, args = [] } = {}) {
  const binary = findChrome();
  if (!binary) throw new Error("no chromium-family browser found; set CHROME_PATH");

  const profile = mkdtempSync(path.join(tmpdir(), "inercia-chrome-"));
  const proc = spawn(binary, [
    "--headless=new",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-extensions",
    "--remote-debugging-port=0",
    "--user-data-dir=" + profile,
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
    "--enable-unsafe-webgpu",
    "--enable-features=Vulkan",
    "--use-vulkan=swiftshader",
    "--use-webgpu-adapter=swiftshader",
    "--disable-vulkan-surface",
    "--window-size=1280,720",
    ...args,
    "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  live.add(proc);

  const wsUrl = await new Promise((resolve, reject) => {
    let buffer = "";

    const timer = setTimeout(() => reject(new Error("chromium did not report a devtools endpoint")), timeout);

    proc.stderr.on("data", (chunk) => {
      buffer += chunk;
      const m = buffer.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    proc.once("exit", (code) => { clearTimeout(timer); reject(new Error("chromium exited early with " + code)); });
  });
  const socket = new WebSocket(wsUrl);

  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("devtools socket failed")), { once: true });
  });

  let nextId = 1;

  const pending = new Map();
  const listeners = new Set();

  socket.addEventListener("message", (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message + (msg.error.data ? ": " + msg.error.data : "")));
      else resolve(msg.result);
    } else if (msg.method) {
      for (const fn of listeners) fn(msg);
    }
  });

  // send one protocol command, optionally to a session
  function send(method, params = {}, sessionId) {
    const id = nextId++;
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
  }

  const { product } = await send("Browser.getVersion");

  // open a page target attached in flat session mode
  async function newPage({ width = 1280, height = 720 } = {}) {
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const call = (method, params) => send(method, params, sessionId);
    const consoleLines = [];
    const errors = [];
    const warnings = [];

    // collect console output and uncaught exceptions for this session
    const listen = (msg) => {
      if (msg.sessionId !== sessionId) return;
      if (msg.method === "Runtime.consoleAPICalled") {
        const text = msg.params.args.map((a) => a.value ?? a.description ?? "").join(" ");
        consoleLines.push({ type: msg.params.type, text });
        if (msg.params.type === "error") errors.push(text);
      } else if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params.exceptionDetails;
        errors.push((d.exception?.description ?? d.text ?? "exception").split("\n")[0]);
      } else if (msg.method === "Log.entryAdded") {
        consoleLines.push({ type: "log:" + msg.params.entry.level, text: msg.params.entry.text });
        if (msg.params.entry.level === "error") errors.push(msg.params.entry.text);

        // readback stalls are the test's own doing, not the page's
        if (msg.params.entry.level === "warning" && !/GPU stall due to ReadPixels/.test(msg.params.entry.text)) warnings.push(msg.params.entry.text.split("\n")[0]);
      }
    };
    listeners.add(listen);
    await call("Page.enable");
    await call("Runtime.enable");
    await call("Log.enable");
    await call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });

    // evaluate an expression in the page and return its value
    async function evaluate(expression, { awaitPromise = true } = {}) {
      const res = await call("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
      if (res.exceptionDetails) throw new Error("page threw: " + (res.exceptionDetails.exception?.description ?? res.exceptionDetails.text));
      return res.result.value;
    }

    // poll an expression until it is truthy
    async function waitFor(expression, { timeout: limit = 15000, interval = 50 } = {}) {
      const start = Date.now();
      for (;;) {
        const value = await evaluate(expression).catch(() => undefined);
        if (value) return value;
        if (Date.now() - start > limit) throw new Error("timed out waiting for: " + expression + (errors.length ? " | page errors: " + errors.join(" ; ") : ""));
        await new Promise((r) => setTimeout(r, interval));
      }
    }

    // navigate and wait for the load event
    async function goto(url) {
      const loaded = new Promise((resolve) => {
        const onLoad = (msg) => { if (msg.sessionId === sessionId && msg.method === "Page.loadEventFired") { listeners.delete(onLoad); resolve(); } };
        listeners.add(onLoad);
      });
      const res = await call("Page.navigate", { url });
      if (res.errorText) throw new Error("navigation failed: " + res.errorText);

      await loaded;
    }

    // capture the viewport and decode it to rgba pixels
    async function screenshot() {
      const { data } = await call("Page.captureScreenshot", { format: "png" });
      return decodePng(Buffer.from(data, "base64"));
    }

    return { call, evaluate, waitFor, goto, screenshot, console: consoleLines, errors, warnings, close: () => send("Target.closeTarget", { targetId }) };
  }

  // close the browser, kill the process and remove the profile
  async function close() {
    try { await Promise.race([send("Browser.close"), new Promise((r) => setTimeout(r, 2000))]); } catch {}
    try { socket.close(); } catch {}
    try { proc.kill("SIGKILL"); } catch {}
    live.delete(proc);
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  }

  return { newPage, close, version: product };
}