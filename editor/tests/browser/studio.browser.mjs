// the studio end to end in a real browser: board, room editor, play, value node, commits,
//   and nothing lost across a server outage or a reload

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "inercia/testing/driver.mjs";
import { startEditor } from "../../server/server.mjs";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixture-game");

// a fresh game folder in git, with one room in its level
function makeGame() {
  const game = fs.mkdtempSync(path.join(os.tmpdir(), "editor-game-"));
  fs.cpSync(FIXTURE, game, { recursive: true });
  fs.mkdirSync(path.join(game, "project", "levels"), { recursive: true });
  fs.writeFileSync(path.join(game, "project", "levels", "main.json"),
    JSON.stringify({ version: 1, wallHeight: 3, rooms: [{ id: "room-1", zone: "hall", points: [[-2, -2], [2, -2], [2, 2], [-2, 2]], doors: [], ceiling: true }] },
    null, 2));
  for (const args of [["init", "-q"], ["config", "user.email", "editor@test"], ["config", "user.name", "editor test"]]) execFileSync("git", args, { cwd: game });

  return game;
}

// read a level file from disk
const levelOn = (game) => JSON.parse(fs.readFileSync(path.join(game, "project", "levels", "main.json"), "utf8"));

// wait for a node-side condition
async function until(fn, what, limit = 8000) {
  const start = Date.now();
  for (;;) {
    let v;
    try { v = await fn(); } catch {}
    if (v) return v;
    if (Date.now() - start > limit) throw new Error("timed out waiting for " + what);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("the studio edits a project durably and plays it", { timeout: 120000 }, async () => {
  const game = makeGame();

  let studio = await startEditor({ game });

  const port = studio.port;
  const browser = await launchBrowser();

  try {
    const page = await browser.newPage({ width: 1400, height: 900 });

    // a real click at canvas coordinates inside a component's shadow
    const mouse = async (type, x, y, extra = {}) => page.call("Input.dispatchMouseEvent",
      { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1, ...extra });
    const click = async (x, y, extra) => { await mouse("mousePressed", x, y, extra); await mouse("mouseReleased", x, y, extra); };
    const ready = () => page.waitFor("document.documentElement.dataset.xEditor === 'ready'");
    const shadow = (tag, sel) => `document.querySelector('${tag}').shadowRoot.querySelector('${sel}')`;

    await page.goto(studio.url + "/board");
    await ready();
    await page.evaluate(`(() => {
      const add = (tag, x, y) => editor.pb.import('<scv-item><' + tag + ' data-scv-id="x"></' + tag + '></scv-item>', { at: { x, y } });
      add('scv-inercia-rooms', 40, 40); add('scv-inercia-status', 640, 40); add('scv-inercia-play', 640, 300);
    })()`);
    await page.waitFor(`${shadow("scv-inercia-rooms", "[data-x-foot]")}?.textContent.startsWith('1 room')`);

    const rect = await page.evaluate(`(() => { const r = ${shadow("scv-inercia-rooms",
      "canvas")}.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; })()`);

    // the editor frames the 4 m room: centre (0,0), scale = min(560 / 8, 400 / 8) = 50 px per metre
    const px = (x, z) => [rect[0] + (280 + x * 50) * rect[2] / 560, rect[1] + (200 + z * 50) * rect[3] / 400];

    // draw a second room beside the first: draw tool, four corners, close on the first
    await page.evaluate(`${shadow("scv-inercia-rooms", '[data-x-tool="draw"]')}.click()`);
    for (const [x, z] of [[2, -1], [4, -1], [4, 1], [2, 1], [2, -1]]) await click(...px(x, z));
    await until(() => levelOn(game).rooms.length === 2, "the drawn room on disk");
    const drawn = levelOn(game).rooms[1];
    assert.deepEqual(drawn.points, [[2, -1], [4, -1], [4, 1], [2, 1]]);
    assert.equal(drawn.id, "room-2");

    // a door: shift-click the shared wall
    // the selected (new) room takes it, and merged walls keep the gap open from both sides
    await click(...px(2, 0), { modifiers: 8 });
    await until(() => levelOn(game).rooms[1].doors.length === 1, "the door on disk");
    assert.deepEqual(levelOn(game).rooms[1].doors[0], { edge: 3, t: 0.5, width: 1 });

    // drag a corner of the new room out by a metre
    await click(...px(0, 3));                   // deselect onto empty floor
    await click(...px(3, 0));                   // select room 2
    await mouse("mousePressed", ...px(4, 1));
    await mouse("mouseMoved", ...px(4.5, 1.5));
    await mouse("mouseMoved", ...px(5, 2));
    await mouse("mouseReleased", ...px(5, 2));
    await until(() => JSON.stringify(levelOn(game).rooms[1].points[2]) === "[5,2]", "the dragged corner on disk");

    // the board itself is saved with the three tools on it
    await until(() => {
      const b = fs.readFileSync(path.join(game, "project", "boards", "main.html"), "utf8");
      return b.includes("scv-inercia-rooms") && b.includes("scv-inercia-play");
    }, "the board on disk");
    assert.ok(!fs.readFileSync(path.join(game, "project", "boards", "main.html"), "utf8").includes("data-x-editor"), "the board carries no editor head");

    // play: the game reads the project from disk
    await page.evaluate(`${shadow("scv-inercia-play", "[data-x-toggle]")}.click()`);
    await page.waitFor(`${shadow("scv-inercia-play", "iframe")}?.contentDocument?.title === 'rooms:2'`);

    // the server goes away; an edit made meanwhile is kept and lands when it returns
    await studio.close();
    await page.evaluate(`${shadow("scv-inercia-rooms", "[data-x-delete]")}.click()`);
    await page.waitFor(`${shadow("scv-inercia-status", "[data-x-line]")}.textContent.startsWith('offline')`);
    assert.equal(levelOn(game).rooms.length, 2, "nothing reached the disk while it was down");
    assert.ok(await page.evaluate(`Object.keys(localStorage).some((k) => k.startsWith('editor:pending:'))`), "the edit is kept in the page");
    studio = await startEditor({ game, port });

    await until(() => levelOn(game).rooms.length === 1, "the queued edit on disk after the restart", 20000);

    // and the game, following, reloads into it
    await page.waitFor(`${shadow("scv-inercia-play", "iframe")}?.contentDocument?.title === 'rooms:1'`, { timeout: 20000 });

    // an outside edit (a text editor, git) reaches the open editor
    const outside = levelOn(game);
    outside.rooms.push({ id: "room-9", zone: "yard", points: [[-6, -2], [-3, -2], [-3, 2], [-6, 2]], doors: [], ceiling: false });
    fs.writeFileSync(path.join(game, "project", "levels", "main.json"), JSON.stringify(outside, null, 2));
    await page.waitFor(`${shadow("scv-inercia-rooms", "[data-x-foot]")}.textContent.startsWith('2 rooms')`);

    // the value node reads and writes one key of a project file
    fs.writeFileSync(path.join(game, "project", "settings.json"), JSON.stringify({ player: { speed: 3 } }));

    const seen = await page.evaluate(`(async () => {
      const { bind } = await import('editor/nodes/value.js');
      const out = [];
      const ctx = { value: 'settings.json#player.speed', mem: {}, output: (v) => out.push(v), flashError: (a, b) => out.push('error ' + a) };
      bind(ctx);
      for (let i = 0; i < 100 && !out.length; i++) await new Promise((r) => setTimeout(r, 20));
      await ctx.mem.set('5');
      await editor.session.flush();
      return out;
    })()`);
    assert.deepEqual(seen, [3]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(game, "project", "settings.json"), "utf8")), { player: { speed: 5 } });

    // commit from the board
    await until(async () => (await (await fetch(studio.url + "/api/history")).json()).changes.length > 0, "uncommitted changes");
    await page.evaluate(`(() => { const i = ${shadow("scv-inercia-status",
      "[data-x-message]")}; i.value = 'two rooms and a door'; i.dispatchEvent(new Event('input', { bubbles: true, composed: true })); })()`);
    await page.waitFor(`!${shadow("scv-inercia-status", "[data-x-commit]")}.disabled`);
    await page.evaluate(`${shadow("scv-inercia-status", "[data-x-commit]")}.click()`);
    await until(() => execFileSync("git", ["log", "--format=%s"],
      { cwd: game, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).includes("two rooms and a door"), "the commit");
    assert.ok(execFileSync("git", ["ls-files"], { cwd: game, encoding: "utf8" }).includes("project/boards/main.html"), "the board is committed with the project");

    // a reload restores the board from the project, components and all
    await page.goto(studio.url + "/board");
    await ready();
    await page.waitFor(`${shadow("scv-inercia-rooms", "[data-x-foot]")}?.textContent.startsWith('2 rooms')`);
    assert.equal(await page.evaluate(`document.querySelectorAll('scv-patchbay > scv-item').length`), 3);
    assert.deepEqual(page.errors.filter((e) => !/404|Failed to load resource|ERR_CONNECTION_REFUSED/.test(e)), []);
  } finally {
    await browser.close();
    await studio.close();
  }
});