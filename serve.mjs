// serve is the static dev server: node built-ins only, the same server for `node serve.mjs [port]` and for test harnesses
// owns content types, path safety, mounts, the route hook, and the cross-origin isolation headers

// CONTRACT: startServer({ root?, port?, host?, allowTests?, mounts?, routes?, isolated? }) -> Promise<{ port, url, close }>

// INVARIANTS
// nothing outside the root or a mount is served: a climbing path, a dotfile, node_modules, tests answer 403
// the check holds on real paths: a symlink leading outside the root answers 403, one staying inside is served
// mounts serve other folders under one first path segment: a game at /, the engine at /inercia/, as deployed
// routes(req, res, url) runs first and claims a request by returning true, so a tool can add an api
// isolated (default true) sends the cross-origin isolation headers; a page embedding outside content turns it off
// port 0 picks a free port; host null listens everywhere
// run directly it listens on localhost only; HOST (HOST=0.0.0.0 for the local network) opens it wider, on purpose

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));

// map extensions to content types to prevent run refusals
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".wasm": "application/wasm",
  ".gltf": "model/gltf+json",
  ".glb": "model/gltf-binary",
  ".bin": "application/octet-stream",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".woff2": "font/woff2",
};

export { MIME };

// whether a repo-relative path may be served
function servable(relative, allowTests) {
  const parts = relative.split(/[\\/]/).filter(Boolean);
  if (parts.some((part) => part.startsWith("."))) return false;
  if (parts[0] === "node_modules") return false;
  if (parts[0] === "tests" && !allowTests) return false;
  return true;
}

const realRoots = new Map();

// the real path of a root or mount, looked up once
async function realRootOf(root) {
  if (!realRoots.has(root)) realRoots.set(root, await fs.promises.realpath(root).catch(() => root));
  return realRoots.get(root);
}

// build the request handler for a root, its mounts and an optional route hook
function handler(home, allowTests, mounts, routes, isolated) {
  return async (req, res) => {
    if (routes) {
      try {
        if (await routes(req, res, new URL(req.url, "http://localhost"))) return;
      } catch (e) {
        if (!res.headersSent) { res.statusCode = 500; res.end(String(e?.message ?? e)); }
        return;
      }
    }

    let filePath, relative, root = home;

    try {
      const url = new URL(req.url, "http://localhost");
      relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");

      // a mounted first segment serves the rest of the path from the mount's folder
      const first = relative.split("/")[0];

      if (Object.hasOwn(mounts, first)) {
        root = mounts[first];
        relative = relative.slice(first.length + 1);
      }

      // a folder path (the root, a mount, or any "dir/") serves the folder's index.html
      if (relative === "" || relative.endsWith("/")) relative += "index.html";
      filePath = path.resolve(root, relative);
    } catch {
      res.statusCode = 400;
      res.end("Bad request");
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.statusCode = 405;
      res.end("Method not allowed");
      return;
    }

    if ((filePath !== root && !filePath.startsWith(root + path.sep)) || !servable(relative, allowTests)) {
      res.statusCode = 403;
      res.end("Forbidden");
      return;
    }

    // the lexical check passed; the real path must pass too, so a symlink cannot lead out of the root
    let real;

    try { real = await fs.promises.realpath(filePath); } catch { res.statusCode = 404; res.end("Not found"); return; }

    const realRoot = await realRootOf(root);

    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
      res.statusCode = 403;
      res.end("Forbidden");
      return;
    }

    if (isolated) {
      res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
      res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    }

    res.setHeader("Cache-Control", "no-store");
    fs.readFile(real, (err, data) => {
      if (err) {
        res.statusCode = 404;
        res.end("Not found");
        return;
      }

      res.setHeader("Content-Type", MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream");
      res.end(req.method === "HEAD" ? undefined : data);
    });
  };
}

// start a server; port 0 picks a free one, host null listens everywhere; resolves { port, url, close }
export function startServer({ root = ROOT, port = 0, host = "127.0.0.1", allowTests = false, mounts = {}, routes = null, isolated = true } = {}) {
  if (routes != null && typeof routes !== "function") throw new TypeError("routes must be a function");

  const resolved = Object.fromEntries(Object.entries(mounts).map(([name, dir]) => {
    if (!/^[\w.-]+$/.test(name) || name.startsWith(".")) throw new TypeError("a mount is one plain path segment: " + name);
    return [name, path.resolve(dir)];
  }));

  return new Promise((resolve, reject) => {
    const server = http.createServer(handler(path.resolve(root), allowTests, resolved, routes, isolated));
    server.once("error", reject);
    server.listen(port, host ?? undefined, () => {
      const actual = server.address().port;
      resolve({
        port: actual,
        url: "http://127.0.0.1:" + actual,
        close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(() => done()); }),
      });
    });
  });
}

// run as a script: serve the repo on the given port
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2] ?? process.env.PORT ?? 8000);
  startServer({ port, host: process.env.HOST ?? "127.0.0.1" }).then(
    (s) => console.log(`Serving ${ROOT} on http://localhost:${s.port}`),
    (e) => {
      console.error(e.code === "EADDRINUSE" ? `Port ${port} in use` : e.message);
      process.exit(1);
    },
  );
}