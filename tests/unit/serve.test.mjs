import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startServer } from "../../serve.mjs";

// send a raw request path that fetch would normalize, and resolve its status
function rawStatus(server, path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: server.port, path }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject);
    req.end();
  });
}

// fetch a path and return status plus headers
async function get(server, path, init) {
  const res = await fetch(server.url + path, init);
  await res.arrayBuffer();
  return res;
}

test("the dev server isolates, types and fences what it serves", async () => {
  const server = await startServer();

  try {
    const index = await get(server, "/");
    assert.equal(index.status, 200);
    assert.match(index.headers.get("content-type"), /text\/html/);
    assert.equal(index.headers.get("cross-origin-opener-policy"), "same-origin");
    assert.equal(index.headers.get("cross-origin-embedder-policy"), "require-corp");
    assert.match((await get(server, "/index.js")).headers.get("content-type"), /javascript/);
    assert.equal((await get(server, "/.git/config")).status, 403);
    assert.equal((await get(server, "/tests/unit/helpers.mjs")).status, 403);
    assert.notEqual(await rawStatus(server, "/../../etc/passwd"), 200);
    assert.notEqual(await rawStatus(server, "/%2e%2e/%2e%2e/etc/passwd"), 200);
    assert.equal((await get(server, "/missing.js")).status, 404);
    assert.equal((await get(server, "/", { method: "POST" })).status, 405);
  } finally {
    await server.close();
  }

  const withTests = await startServer({ allowTests: true });

  try {
    assert.equal((await get(withTests, "/tests/unit/helpers.mjs")).status, 200);
  } finally {
    await withTests.close();
  }
});

test("a mount serves another folder under one path segment, fenced like the root", async () => {
  const { fileURLToPath } = await import("node:url");
  const here = fileURLToPath(new URL(".", import.meta.url));
  const server = await startServer({ root: here + "../chrome", mounts: { inercia: here + "../.." } });

  try {
    assert.equal((await get(server, "/stage.html")).status, 200, "the root still serves");

    const engine = await get(server, "/inercia/index.js");
    assert.equal(engine.status, 200);
    assert.match(engine.headers.get("content-type"), /javascript/);
    assert.equal((await get(server, "/inercia/.git/config")).status, 403);
    assert.equal((await get(server, "/inercia/tests/unit/helpers.mjs")).status, 403);
    assert.equal(await rawStatus(server, "/inercia/..%2f..%2f..%2fetc/passwd"), 403, "an encoded climb out of the mount");
  } finally {
    await server.close();
  }

  assert.throws(() => startServer({ mounts: { "a/b": here } }), TypeError);
});

test("routes claim requests before files, and isolation headers can be turned off", async () => {
  const { startServer } = await import("../../serve.mjs");
  const server = await startServer({
    isolated: false,
    routes: (req, res, url) => {
      if (url.pathname !== "/api/ping") return false;
      res.end(req.method + " pong");
      return true;
    },
  });

  try {
    const put = await fetch(server.url + "/api/ping", { method: "PUT", body: "x" });
    assert.equal(await put.text(), "PUT pong");
    const file = await fetch(server.url + "/index.html");
    assert.equal(file.status, 200);
    assert.equal(file.headers.get("cross-origin-embedder-policy"), null);
  } finally {
    await server.close();
  }

  assert.throws(() => startServer({ routes: "nope" }), TypeError);
});

test("a folder path serves its index.html, at the root and under a mount", async () => {
  const { startServer } = await import("../../serve.mjs");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "serve-"));
  fs.mkdirSync(path.join(dir, "sub"));
  fs.writeFileSync(path.join(dir, "index.html"), "top");
  fs.writeFileSync(path.join(dir, "sub", "index.html"), "sub");

  const server = await startServer({ mounts: { game: dir } });

  try {
    assert.equal(await (await fetch(server.url + "/game/")).text(), "top");
    assert.equal(await (await fetch(server.url + "/game/sub/")).text(), "sub");
    assert.equal((await fetch(server.url + "/")).status, 200);
  } finally {
    await server.close();
  }
});

test("a symlink leading out of the root is refused; one that stays inside is served", async () => {
  const { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const base = mkdtempSync(path.join(tmpdir(), "inercia-serve-"));
  const root = path.join(base, "root"), outside = path.join(base, "outside");
  mkdirSync(root); mkdirSync(outside); mkdirSync(path.join(root, "inside"));
  writeFileSync(path.join(outside, "secret.txt"), "secret");
  writeFileSync(path.join(root, "inside", "page.txt"), "page");
  symlinkSync(outside, path.join(root, "public-link"));
  symlinkSync(path.join(root, "inside"), path.join(root, "alias"));

  const server = await startServer({ root });

  try {
    assert.equal((await get(server, "/public-link/secret.txt")).status, 403);
    const ok = await get(server, "/alias/page.txt");
    assert.equal(ok.status, 200);
  } finally {
    await server.close();
    rmSync(base, { recursive: true, force: true });
  }
});