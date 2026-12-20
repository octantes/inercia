// CONTRACT: startEditor({ game, project?, port?, host?, name?, projects? }) -> Promise<{
//   url, port, project, boards, close }>
// server is the editor's backbone: it serves the studio page, the engine, the game and the project api from one origin
// owns the studio page assembly, the http api over the project, change events and git history

// INVARIANTS
// / is the studio: scavenger's own studio (shelf of boards, library, board view),
//   built into client/studio.html by tools/build-studio.mjs, keeping boards and library in the project
// a board is always served running the pinned runtime (runtime.mjs swaps its frozen runtime scripts)
// its next save writes the upgrade to disk
// /board/<id> is one board page on its own (/board is the first board on the shelf):
//   boards/<id>.html, or a blank patchbay, with the editor's head parts injected
// the editor's head parts carry data-x-editor (scavenger never reads, routes or strips data-x-*):
//   they are stripped from every saved board and injected fresh on every serve, so a board always boots the current editor
// /inercia/ serves the engine, /editor/ the studio client, /game/ the game folder (its project included),
//   /scavenger/ the pinned scavenger files (patchbay, examples, bookmarklet, quests)
// file writes go through project.write with the client's base version
// a stale base answers 409 with the current version and where the refused bytes were kept
// /api/projects lists every project of the one editor setup (projects.mjs) for the rail's switcher:
//   [{ name, port, boards, current }]; a studio started alone lists only itself
// /api/info names the project with an id stable across restarts (its folder's hash),
//   so a page's unsaved queue is kept per project
// /api/events is a server-sent event stream: "hello" with this run's instance id first,
//   then "change" { path, version, origin } for every write, removal and outside edit
// .inercia/ (journal, conflicts, temp files) ignores itself in git; commits and history cover the project folder only
// the studio page is not cross-origin isolated, so harvested and remote content on the board keeps loading
// a game page asked for with ?editor (the play tool does) gets the editor's probe injected ahead of its scripts
// without it the game is served untouched

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startServer } from "inercia/serve";
import { openProject, cleanPath, ConflictError } from "./project.mjs";
import { openBoards, boardId } from "./boards.mjs";
import { withRuntime } from "./runtime.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT = path.join(HERE, "..", "client");
const VENDOR = path.join(HERE, "..", "vendor", "scavenger");
const ENGINE = path.dirname(fileURLToPath(import.meta.resolve("inercia")));
const MAX_BODY = 64 * 1024 * 1024;

// what a project file is served as, by extension; anything else is bytes
const TYPES = {
  json: "application/json", html: "text/html; charset=utf-8", txt: "text/plain; charset=utf-8", md: "text/plain; charset=utf-8",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", svg: "image/svg+xml", avif: "image/avif", bmp: "image/bmp",
  wav: "audio/wav", ogg: "audio/ogg", mp3: "audio/mpeg", flac: "audio/flac", m4a: "audio/mp4", aac: "audio/aac", opus: "audio/opus",
};

// what the editor adds to a board's head: the import map, then the boot module
export const HEAD = [
  `<script type="importmap" data-x-editor>{ "imports": { "inercia": "/inercia/index.js", "inercia/": "/inercia/", "editor/": "/editor/" } }</script>`,
  `<script type="module" src="/editor/boot.js" data-x-editor></script>`,
].join("\n");

// a board's html without the editor's head parts
export function stripEditor(html) {
  return html
    .replace(/<(script|style)\b[^>]*\bdata-x-editor\b[^>]*>[\s\S]*?<\/\1>\s*/gi, "")
    .replace(/<(link|meta)\b[^>]*\bdata-x-editor\b[^>]*>\s*/gi, "");
}

// a board's html with the editor's head parts placed right after <head>, ahead of every script
// a board id rides along as a meta
export function injectEditor(html, id = null) {
  const clean = stripEditor(html);
  const at = clean.search(/<head[^>]*>/i);
  if (at < 0) throw new Error("the board has no <head>");
  const end = clean.indexOf(">", at) + 1;
  const meta = id ? `<meta name="editor-board" content="${boardId(id)}" data-x-editor>\n` : "";
  return clean.slice(0, end) + meta + HEAD + "\n" + clean.slice(end);
}

// read a request body up to the limit
function body(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];

    let size = 0;

    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error("body too large"), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// answer with json
function json(res, status, value) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(value));
}

// run git in a folder; resolves { ok, out, err }
function git(dir, args) {
  return new Promise((resolve) => {
    execFile("git", ["-C", dir, ...args], { maxBuffer: 8 * 1024 * 1024 },
      (error, out, err) => resolve({ ok: !error, out: String(out), err: String(err || error?.message || "") }));
  });
}

// the base version a request names: a header value, "null" for absent, "*" or nothing for any
function baseOf(req) {
  const b = req.headers["x-editor-base"];
  if (b == null || b === "*") return "*";
  return b === "null" ? null : String(b);
}

// start the studio for a game folder
export async function startEditor({ game, project, port = 0, host = "127.0.0.1", name, projects } = {}) {
  if (typeof game !== "string") throw new TypeError("startEditor needs the game folder");

  const gameDir = path.resolve(game);
  const store = openProject(project ? path.resolve(project) : path.join(gameDir, "project"));
  fs.writeFileSync(path.join(store.dir, ".inercia", ".gitignore"), "*\n");

  const instance = crypto.randomBytes(6).toString("hex");
  const id = crypto.createHash("sha256").update(store.dir).digest("hex").slice(0, 12);
  const streams = new Set();
  const unwatch = store.watch((change) => {
    const line = `event: change\ndata: ${JSON.stringify(change)}\n\n`;
    for (const res of streams) res.write(line);
  });
  const ping = setInterval(() => { for (const res of streams) res.write(": ping\n\n"); }, 15000);
  const blank = fs.readFileSync(path.join(VENDOR, "patchbay.html"), "utf8");
  const boards = openBoards(store);
  const title = name ?? path.basename(gameDir);

  let ownPort = 0;

  // every project of the setup, this one marked
  const siblings = () => (projects ? projects()
    : [{ name: title, port: ownPort, boards: boards.list().filter((b) => !b.deletedAt && !b.parent).length }]).map((p) => ({ ...p, current: p.port === ownPort }));
  const projectUrl = "/game/" + path.relative(gameDir, store.dir).split(path.sep).join("/") + "/";

  // a board page on its own (outside the studio): the saved board or a blank one, booting the editor
  function boardPage(res, id) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    const saved = boards.get(id)?.html;
    res.end(injectEditor(saved ? withRuntime(saved, blank) : blank, id));
  }

  // the api and the studio page; anything else falls through to the static mounts
  async function routes(req, res, url) {
    const p = url.pathname;

    if (p === "/" || p === "/index.html") {
      if (req.method !== "GET" && req.method !== "HEAD") return false;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(fs.readFileSync(path.join(CLIENT, "studio.html")));
      return true;
    }

    if (p === "/board" || p.startsWith("/board/")) {
      if (req.method !== "GET" && req.method !== "HEAD") return false;
      let id;
      try { id = p === "/board" ? boards.first()?.id ?? "main" : boardId(decodeURIComponent(p.slice("/board/".length))); } catch { return false; }
      boardPage(res, id);
      return true;
    }

    if (p.startsWith("/game/") && url.searchParams.has("editor") && (p.endsWith("/") || p.endsWith(".html")) && (req.method === "GET" || req.method === "HEAD")) {
      // a game page opened by the play tool gets the probe first, so its errors reach the board
      // the file on disk is untouched
      let rel;

      try { rel = cleanPath(decodeURIComponent(p.slice("/game/".length)) + (p.endsWith("/") ? "index.html" : "")); } catch { return false; }

      let html;

      try { html = fs.readFileSync(path.join(gameDir, ...rel.split("/")), "utf8"); } catch { return false; }

      const at = html.search(/<head[^>]*>/i), end = at < 0 ? 0 : html.indexOf(">", at) + 1;

      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(html.slice(0, end) + `<script src="/editor/probe.js" data-x-editor></script>` + html.slice(end));

      return true;
    }

    if (!p.startsWith("/api/")) return false;

    try {
      if (p === "/api/info" && req.method === "GET") {
        json(res, 200, { id, instance, name: title, project: projectUrl, game: "/game/", head: HEAD });
      } else if (p === "/api/files" && req.method === "GET") {
        json(res, 200, { instance, files: store.list() });
      } else if (p === "/api/file") {
        const file = cleanPath(url.searchParams.get("path") ?? "");
        const origin = req.headers["x-editor-origin"] ?? null;

        if (req.method === "GET") {
          const r = store.read(file);
          if (!r) { json(res, 404, { path: file, version: null }); return true; }
          res.setHeader("X-Editor-Version", r.version);
          res.setHeader("Cache-Control", "no-store");
          res.setHeader("Content-Type", TYPES[path.extname(file).slice(1).toLowerCase()] ?? "application/octet-stream");
          res.end(r.bytes);
        } else if (req.method === "PUT") {
          json(res, 200, store.write(file, await body(req), { base: baseOf(req), origin }));
        } else if (req.method === "DELETE") {
          json(res, 200, store.remove(file, { base: baseOf(req), origin }));
        } else {
          json(res, 405, { error: "method not allowed" });
        }
      } else if (p === "/api/board" && req.method === "PUT") {
        const html = stripEditor((await body(req)).toString("utf8"));
        if (!/<scv-patchbay[\s>]/i.test(html)) { json(res, 400, { error: "a board is a patchbay file" }); return true; }
        json(res, 200, boards.saveHtml(boardId(url.searchParams.get("id") ?? "main"), html, req.headers["x-editor-origin"] ?? null));
      } else if (p === "/api/projects" && req.method === "GET") {
        json(res, 200, { projects: siblings() });
      } else if (p === "/api/boards" && req.method === "GET") {
        json(res, 200, { boards: boards.list() });
      } else if (p === "/api/boards" && req.method === "DELETE") {
        boards.purge((url.searchParams.get("ids") ?? "").split(",").filter(Boolean));
        json(res, 200, { ok: true });
      } else if (p.startsWith("/api/boards/")) {
        const bid = boardId(decodeURIComponent(p.slice("/api/boards/".length)));
        if (req.method === "GET") {
          const b = boards.get(bid);
          if (!b) json(res, 404, { error: "no board " + bid }); else json(res, 200, { ...b, html: b.html && withRuntime(b.html, blank) });
        } else if (req.method === "PUT") {
          const { html, ...meta } = JSON.parse((await body(req)).toString("utf8"));
          const clean = html == null ? null : stripEditor(String(html));
          if (clean != null && !/<scv-patchbay[\s>]/i.test(clean)) { json(res, 400, { error: "a board is a patchbay file" }); return true; }
          json(res, 200, boards.put(bid, meta, clean, req.headers["x-editor-origin"] ?? null));
        } else json(res, 405, { error: "method not allowed" });
      } else if (p === "/api/library" && req.method === "GET") {
        json(res, 200, { entries: boards.library() });
      } else if (p === "/api/library" && req.method === "PUT") {
        json(res, 200, boards.putLibrary(JSON.parse((await body(req)).toString("utf8"))));
      } else if (p === "/api/library" && req.method === "DELETE") {
        boards.deleteLibrary((url.searchParams.get("ids") ?? "").split(",").filter(Boolean));
        json(res, 200, { ok: true });
      } else if (p === "/api/events" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
        res.write(`event: hello\ndata: ${JSON.stringify({ instance })}\n\n`);
        streams.add(res);
        req.on("close", () => streams.delete(res));
      } else if (p === "/api/journal" && req.method === "GET") {
        json(res, 200, { entries: store.journal(Number(url.searchParams.get("n") ?? 50)) });
      } else if (p === "/api/history" && req.method === "GET") {
        const inside = await git(store.dir, ["rev-parse", "--is-inside-work-tree"]);
        if (!inside.ok) { json(res, 200, { git: false, commits: [], changes: [] }); return true; }

        const log = await git(store.dir, ["log", "-n", String(Number(url.searchParams.get("n") ?? 20)), "--format=%H%x09%ct%x09%s", "--", "."]);
        const status = await git(store.dir, ["status", "--porcelain=v1", "--untracked-files=all", "--", "."]);

        json(res, 200, {
          git: true,
          commits: log.out.trim().split("\n").filter(Boolean).map((l) => {
            const [hash, t, subject] = l.split("\t");
            return { hash, t: Number(t) * 1000, subject };
          }),
          changes: status.out.split("\n").filter(Boolean).map((l) => ({ state: l.slice(0, 2).trim(), path: l.slice(3) })),
        });
      } else if (p === "/api/commit" && req.method === "POST") {
        const { message } = JSON.parse((await body(req)).toString("utf8") || "{}");
        if (typeof message !== "string" || !message.trim()) { json(res, 400, { error: "a commit needs a message" }); return true; }

        const add = await git(store.dir, ["add", "-A", "--", "."]);
        if (!add.ok) { json(res, 409, { error: add.err.trim() || "not a git repository" }); return true; }

        const commit = await git(store.dir, ["commit", "-m", message.trim(), "--", "."]);
        if (!commit.ok) { json(res, 409, { error: (commit.out + commit.err).trim() }); return true; }

        const head = await git(store.dir, ["rev-parse", "HEAD"]);
        json(res, 200, { hash: head.out.trim() });
      } else {
        json(res, 404, { error: "no such api: " + req.method + " " + p });
      }
    } catch (e) {
      if (e instanceof ConflictError) json(res, 409, { error: e.message, path: e.path, current: e.current, savedAs: e.savedAs });
      else if (e instanceof TypeError) json(res, 400, { error: e.message });
      else json(res, e.status ?? 500, { error: e.message });
    }

    return true;
  }

  const server = await startServer({
    root: CLIENT, port, host, isolated: false, routes,
    mounts: { inercia: ENGINE, editor: CLIENT, game: gameDir, scavenger: VENDOR },
  });
  ownPort = server.port;

  return {
    url: server.url,
    port: server.port,
    project: store,
    boards,
    instance,

    // stop streaming, watching and serving
    close: async () => {
      clearInterval(ping);
      unwatch();
      store.close();
      for (const res of streams) res.end();
      streams.clear();
      await server.close();
    },
  };
}