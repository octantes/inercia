// the project store and the server api: versions, conflicts, atomic writes, the board's head, events and git

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { openProject, cleanPath, versionOf, ConflictError } from "../server/project.mjs";
import { startEditor, stripEditor, injectEditor, HEAD } from "../server/server.mjs";

// a fresh temp folder
function temp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "editor-"));
}

test("project paths are relative, slash separated and free of dot segments", () => {
  assert.equal(cleanPath("levels/main.json"), "levels/main.json");
  for (const bad of ["", "/etc/passwd", "../x", "a/../b", ".git/config", "a//b", "a\\b", "C:/x", ".inercia/journal.jsonl"]) {
    assert.throws(() => cleanPath(bad), TypeError, bad);
  }
});

test("writes check the base version, keep refused bytes and journal every change", () => {
  const project = openProject(temp());
  const a = project.write("levels/main.json", "{\"rooms\":[]}", { base: null });
  assert.equal(a.version, versionOf(Buffer.from("{\"rooms\":[]}")));
  assert.throws(() => project.write("levels/main.json", "x", { base: null }), ConflictError, "creating over an existing file");

  let conflict;

  try { project.write("levels/main.json", "stale edit", { base: "0000000000000000" }); } catch (e) { conflict = e; }

  assert.ok(conflict instanceof ConflictError);
  assert.equal(conflict.current, a.version);
  assert.equal(fs.readFileSync(path.join(project.dir, conflict.savedAs), "utf8"), "stale edit", "the refused edit is kept");

  const b = project.write("levels/main.json", "{\"rooms\":[1]}", { base: a.version, origin: "tab1" });
  assert.equal(project.read("levels/main.json").version, b.version);
  assert.equal(project.write("levels/main.json", "{\"rooms\":[1]}", { base: b.version }).changed, false, "same bytes change nothing");
  project.remove("levels/main.json", { base: b.version });
  assert.equal(project.read("levels/main.json"), null);

  const journal = project.journal();
  assert.deepEqual(journal.map((e) => e.version), [null, b.version, a.version]);
  assert.equal(journal[1].origin, "tab1");
  assert.deepEqual(fs.readdirSync(path.join(project.dir, ".inercia", "tmp")), [], "no temp files left behind");
  assert.deepEqual(project.list(), [], "dot folders are not listed");
  project.close();
});

test("the editor's head parts are injected ahead of every script and stripped from saved boards", () => {
  const board = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>x</title><script id="scv-runtime">1</script></head>`
    + `<body><scv-patchbay></scv-patchbay></body></html>`;
  const served = injectEditor(board);
  assert.ok(served.indexOf(HEAD) < served.indexOf("scv-runtime"), "the import map comes before any script");
  assert.equal(injectEditor(served).split("data-x-editor").length, served.split("data-x-editor").length, "injecting twice adds nothing");

  // a save writes boolean attributes as data-x-editor=""
  const saved = served.replace(/data-x-editor/g, 'data-x-editor=""');
  assert.equal(stripEditor(saved), board);
});

test("the server serves the studio, the api, events and git history over one origin", async () => {
  const game = temp();
  fs.writeFileSync(path.join(game, "index.html"), "<!doctype html><title>game</title>");
  execFileSync("git", ["init", "-q"], { cwd: game });
  execFileSync("git", ["config", "user.email", "editor@test"], { cwd: game });
  execFileSync("git", ["config", "user.name", "editor test"], { cwd: game });

  const studio = await startEditor({ game });
  const events = [];
  const abort = new AbortController();

  try {
    const page = await (await fetch(studio.url + "/board")).text();
    const shell = await (await fetch(studio.url + "/")).text();
    assert.ok(shell.includes('id="studio-view"') && shell.includes("/editor/library.js") && !shell.includes('class="screen"'),
      "scavenger's studio at /, without its landing page");
    assert.ok(page.includes("<scv-patchbay") && page.includes("/editor/boot.js"), "a blank board booting the editor");
    assert.equal((await fetch(studio.url + "/game/index.html")).status, 200);
    assert.equal((await fetch(studio.url + "/inercia/index.js")).status, 200);
    assert.equal((await fetch(studio.url + "/game/project/.inercia/journal.jsonl")).status, 403, "the journal is not served");

    // the event stream: hello, then changes
    const stream = await fetch(studio.url + "/api/events", { signal: abort.signal });
    const reader = stream.body.getReader();
    const decoder = new TextDecoder();

    (async () => {
      let buf = "";
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;

          buf += decoder.decode(value);

          let i;

          while ((i = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const ev = /event: (\w+)/.exec(block)?.[1], data = /data: (.*)/.exec(block)?.[1];
            if (ev) events.push({ ev, data: JSON.parse(data) });
          }
        }
      } catch {}
    })();

    const put = await fetch(studio.url + "/api/file?path=levels/main.json",
      { method: "PUT", headers: { "x-editor-base": "null", "x-editor-origin": "t1" }, body: "{}" });
    assert.equal(put.status, 200);
    const { version } = await put.json();
    const got = await fetch(studio.url + "/api/file?path=levels/main.json");
    assert.equal(got.headers.get("x-editor-version"), version);
    assert.equal(await got.text(), "{}");

    const stale = await fetch(studio.url + "/api/file?path=levels/main.json", { method: "PUT", headers: { "x-editor-base": "null" }, body: "{\"x\":1}" });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).current, version);
    assert.equal((await fetch(studio.url + "/api/file?path=../escape")).status, 400);
    assert.equal((await fetch(studio.url + "/api/file?path=nope.json")).status, 404);

    // a board save drops the editor's parts, and the next page load boots from it
    const board = `<html><head>${HEAD}<title>b</title></head><body><scv-patchbay><scv-item>mine</scv-item></scv-patchbay></body></html>`;
    assert.equal((await fetch(studio.url + "/api/board", { method: "PUT", body: board })).status, 200);
    assert.ok(!fs.readFileSync(path.join(game, "project", "boards", "main.html"), "utf8").includes("data-x-editor"));
    assert.ok((await (await fetch(studio.url + "/board")).text()).includes("<scv-item>mine</scv-item>"));
    assert.equal((await fetch(studio.url + "/api/board", { method: "PUT", body: "<html>nope</html>" })).status, 400);

    // an outside edit reaches the stream too
    fs.writeFileSync(path.join(game, "project", "levels", "main.json"), "{\"outside\":true}");
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(events[0].ev, "hello");
    assert.ok(events.some((e) => e.ev === "change" && e.data.origin === "t1" && e.data.version === version));
    assert.ok(events.some((e) => e.ev === "change" && e.data.origin === "disk" && e.data.path === "levels/main.json"));

    // git: changes, a commit, history
    let history = await (await fetch(studio.url + "/api/history")).json();
    assert.equal(history.git, true);
    assert.deepEqual(history.changes.map((c) => c.path).sort(), ["project/boards.json", "project/boards/main.html", "project/levels/main.json"]);
    assert.equal((await fetch(studio.url + "/api/commit", { method: "POST", body: JSON.stringify({ message: "" }) })).status, 400);

    const commit = await (await fetch(studio.url + "/api/commit", { method: "POST", body: JSON.stringify({ message: "first level" }) })).json();
    assert.match(commit.hash, /^[0-9a-f]{40}$/);

    history = await (await fetch(studio.url + "/api/history")).json();
    assert.equal(history.commits[0].subject, "first level");
    assert.deepEqual(history.changes, [], "the journal and temp files are not part of the project in git");
    assert.ok(!execFileSync("git", ["ls-files"], { cwd: game, encoding: "utf8" }).includes("index.html"), "only the project folder was committed");
  } finally {
    abort.abort();
    await studio.close();
  }
});

test("boards: a shelf of patchbay files in the project, a legacy board moved in, trash and purge", async () => {
  const game = temp();
  fs.mkdirSync(path.join(game, "project"), { recursive: true });
  fs.writeFileSync(path.join(game, "project", "board.html"), "<html><head></head><body><scv-patchbay><scv-item>old</scv-item></scv-patchbay></body></html>");

  const studio = await startEditor({ game });

  try {
    assert.ok(!fs.existsSync(path.join(game, "project", "board.html")), "the legacy board moved");
    let list = (await (await fetch(studio.url + "/api/boards")).json()).boards;
    assert.deepEqual(list.map((b) => [b.id, b.title, b.hasFile]), [["main", "main", true]]);
    assert.ok((await (await fetch(studio.url + "/board")).text()).includes("<scv-item>old</scv-item>"), "/board opens the first board");
    const page = await (await fetch(studio.url + "/board/main")).text();
    assert.ok(page.includes('<meta name="editor-board" content="main"'), "the board page knows which board it is");

    const put = (id, body) => fetch(studio.url + "/api/boards/" + id, { method: "PUT", body: JSON.stringify(body) });
    assert.equal((await put("level-2",
      { title: "level 2", thumb: "data:image/png;base64,AA", html: `<html><head>${HEAD}</head><body><scv-patchbay></scv-patchbay></body></html>` })).status, 200);
    assert.equal((await put("Bad Id", { title: "x" })).status, 400);
    assert.equal((await put("nope", { title: "x", html: "<p>not a board</p>" })).status, 400);

    const two = await (await fetch(studio.url + "/api/boards/level-2")).json();
    assert.equal(two.title, "level 2");
    assert.equal(two.thumb, "data:image/png;base64,AA");
    assert.ok(!two.html.includes("data-x-editor"), "saved boards carry no editor head");
    assert.ok(fs.existsSync(path.join(game, "project", "boards", "level-2.html")));

    // trash keeps the file; purge removes file, thumbnail and entry
    await put("level-2", { ...two, html: undefined, deletedAt: new Date().toISOString() });
    assert.ok(fs.existsSync(path.join(game, "project", "boards", "level-2.html")), "trash keeps the file");
    await fetch(studio.url + "/api/boards?ids=level-2", { method: "DELETE" });
    list = (await (await fetch(studio.url + "/api/boards")).json()).boards;
    assert.deepEqual(list.map((b) => b.id), ["main"]);
    assert.ok(!fs.existsSync(path.join(game, "project", "boards", "level-2.html")));

    // the library is project data
    await fetch(studio.url + "/api/library",
      { method: "PUT", body: JSON.stringify({ id: "lib-1", title: "mine", source: "<template data-scv-comp=\"mine\"></template>" }) });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(game, "project", "library.json"), "utf8")).entries.map((e) => e.id), ["lib-1"]);
    await fetch(studio.url + "/api/library?ids=lib-1", { method: "DELETE" });
    assert.deepEqual((await (await fetch(studio.url + "/api/library")).json()).entries, []);
  } finally {
    await studio.close();
  }
});

test("projects: one registry, every game on its own stable port, each studio lists them all", async () => {
  const { addProject, readRegistry, removeProject, startAll, registryPath } = await import("../server/projects.mjs");
  const home = temp(), file = registryPath({ INERCIA_HOME: home });
  assert.equal(file, path.join(home, "projects.json"));

  const a = temp(), b = path.join(temp(), "my game");
  fs.mkdirSync(b);

  const ea = addProject(file, { game: a, port: 47100 });
  const eb = addProject(file, { game: b });
  assert.equal(addProject(file, { game: a }).name, ea.name, "a known game is found again");
  assert.equal(eb.name, "my-game");
  assert.notEqual(eb.port, ea.port);
  assert.equal(readRegistry(file).length, 2);

  // a vanished folder is skipped, not fatal
  const gone = temp(); addProject(file, { game: gone }); fs.rmSync(gone, { recursive: true });

  // ports may be taken on this machine, so run on free ones by rewriting the registry
  const reg = JSON.parse(fs.readFileSync(file, "utf8")); reg.projects.forEach((p) => (p.port = 0)); fs.writeFileSync(file, JSON.stringify(reg));
  const warned = [];
  const all = await startAll({ file, log: { warn: (m) => warned.push(m) } });

  try {
    assert.equal(all.servers.length, 2);
    assert.equal(warned.length, 1);
    const listed = (await (await fetch(all.servers[1].url + "/api/projects")).json()).projects;
    assert.deepEqual(listed.map((p) => [p.name, p.current]), [[ea.name, false], ["my-game", true]]);
    assert.equal((await (await fetch(all.servers[1].url + "/api/info")).json()).name, "my-game");
  } finally {
    await all.close();
  }

  assert.ok(removeProject(file, "my-game"));
  assert.equal(readRegistry(file).length, 2);
});