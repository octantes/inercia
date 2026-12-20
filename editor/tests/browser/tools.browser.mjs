// the authoring tools in a real browser: placing lights, props and cameras by hand, the world form,
// the error surface, two pages on one board, and the studio shell

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "inercia/testing/driver.mjs";
import { startEditor } from "../../server/server.mjs";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixture-game");

// a fresh game folder with a 4 m room and a player camera
function makeGame() {
  const game = fs.mkdtempSync(path.join(os.tmpdir(), "editor-tools-"));
  fs.cpSync(FIXTURE, game, { recursive: true });

  const levels = path.join(game, "project", "levels");
  fs.mkdirSync(levels, { recursive: true });
  fs.writeFileSync(path.join(levels, "main.json"),
    JSON.stringify({ version: 1, rooms: [{ id: "room-1", points: [[-2, -2], [2, -2], [2, 2], [-2, 2]], doors: [], ceiling: true }] }));
  fs.writeFileSync(path.join(levels, "main.cameras.json"),
    JSON.stringify({ version: 1, cameras: [{ id: "player", position: [0, 1.62, 1], yaw: 0, pitch: 0, fov: 60 }] }));
  return game;
}

// a project file from disk, parsed
const read = (game, rel) => JSON.parse(fs.readFileSync(path.join(game, "project", rel), "utf8"));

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

test("lights, props, cameras, world and errors author the project by hand", { timeout: 120000 }, async () => {
  const game = makeGame();
  const studio = await startEditor({ game });
  const browser = await launchBrowser();

  try {
    const page = await browser.newPage({ width: 2100, height: 1100 });

    // a real mouse event at a screen point
    const mouse = (type, x, y, extra = {}) => page.call("Input.dispatchMouseEvent",
      { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1, ...extra });

    // a real double click
    const dbl = async (x, y) => { for (const n of [1, 2]) {
      await mouse("mousePressed", x, y, { clickCount: n });
      await mouse("mouseReleased", x, y, { clickCount: n });
    } };

    // a real drag
    const drag = async (from, to) => {
      await mouse("mousePressed", ...from);
      await mouse("mouseMoved", (from[0] + to[0]) / 2, (from[1] + to[1]) / 2);
      await mouse("mouseMoved", ...to);
      await mouse("mouseReleased", ...to);
    };
    const shadow = (tag, sel) => `document.querySelector('${tag}').shadowRoot.querySelector('${sel}')`;

    await page.goto(studio.url + "/board");
    await page.waitFor("document.documentElement.dataset.xEditor === 'ready'");
    await page.evaluate(`(() => {
      const add = (tag, x, y) => editor.pb.import('<scv-item><' + tag + ' data-scv-id="x"></' + tag + '></scv-item>', { at: { x, y } });
      add('scv-inercia-lights', 20, 20); add('scv-inercia-props', 700, 20); add('scv-inercia-cameras', 20, 480);
      add('scv-inercia-world', 700, 480); add('scv-inercia-errors', 1020, 480); add('scv-inercia-play', 1380, 20); add('scv-inercia-triggers', 1380, 480);
    })()`);
    await page.waitFor(`${shadow("scv-inercia-cameras", "[data-x-foot]")}?.textContent.startsWith('1 cameras')`);

    // plan to screen for a tool: its view frames the 4 m room,
    //   so 460 / 8 = 57.5 and 360 / 8 = 45 px per metre, the smaller wins
    const mapper = async (tag) => {
      const r = await page.evaluate(`(() => { const b = ${shadow(tag, "canvas")}.getBoundingClientRect(); return [b.left, b.top, b.width, b.height]; })()`);
      return (x, z) => [r[0] + (230 + x * 45) * r[2] / 460, r[1] + (180 + z * 45) * r[3] / 360];
    };

    // lights: double-click adds a point light, a drag moves it, the inspector turns it into a spot
    const lights = await mapper("scv-inercia-lights");

    await dbl(...lights(1, 1));
    await until(() => read(game, "levels/main.lights.json").lights.length === 1, "the new light on disk");
    assert.deepEqual(read(game, "levels/main.lights.json").lights[0].position, [1, 2.6, 1]);
    await drag(lights(1, 1), lights(-1, 0.5));
    await until(() => read(game, "levels/main.lights.json").lights[0].position[0] === -1, "the moved light on disk");
    assert.deepEqual(read(game, "levels/main.lights.json").lights[0].position, [-1, 2.6, 0.5]);
    await page.evaluate(`(() => { const s = ${shadow("scv-inercia-lights",
      "[data-x-inspector] select")}; s.value = 'spot'; s.dispatchEvent(new Event('change')); })()`);
    await until(() => read(game, "levels/main.lights.json").lights[0].type === "spot", "the spot on disk");

    // props: add one and resize it through the inspector
    const props = await mapper("scv-inercia-props");
    await dbl(...props(-1, -1));
    await until(() => read(game, "levels/main.props.json")?.props.length === 1, "the new prop on disk");
    await page.evaluate(`(() => { const i = ${shadow("scv-inercia-props",
      "[data-x-inspector] input[type=number]")}; i.value = '2'; i.dispatchEvent(new Event('change')); })()`);
    await until(() => read(game, "levels/main.props.json").props[0].size[0] === 2, "the wider prop on disk");

    // triggers: add one, a box from the floor up, and make it taller
    const zones = await mapper("scv-inercia-triggers");

    await dbl(...zones(1, 1));
    await until(() => read(game, "levels/main.triggers.json")?.triggers[0]?.id === "trigger-1", "the new trigger on disk");
    assert.deepEqual(read(game, "levels/main.triggers.json").triggers[0].size, [1.5, 2, 1.5]);
    await page.evaluate(`(() => { const i = [...${shadow("scv-inercia-triggers",
      "[data-x-inspector]")}.querySelectorAll('input[type=number]')][1]; i.value = '3'; i.dispatchEvent(new Event('change')); })()`);
    await until(() => read(game, "levels/main.triggers.json").triggers[0].size[1] === 3, "the taller trigger on disk");

    // cameras: add one, aim it by its handle, then play from it
    const cameras = await mapper("scv-inercia-cameras");
    await dbl(...cameras(1, -1));
    await until(() => read(game, "levels/main.cameras.json").cameras.length === 2, "the new camera on disk");

    // the handle sits 34 px ahead (yaw 0 faces up); dragging it to the camera's left turns it 90 degrees left
    const [hx, hy] = cameras(1, -1);
    const scale = (await page.evaluate(`${shadow("scv-inercia-cameras", "canvas")}.getBoundingClientRect().width`)) / 460;
    await drag([hx, hy - 34 * scale], [hx - 60 * scale, hy]);
    await until(() => read(game, "levels/main.cameras.json").cameras[1].yaw === 90, "the aimed camera on disk");
    await page.evaluate(`[...${shadow("scv-inercia-cameras",
      "[data-x-inspector]")}.querySelectorAll('button')].find((b) => b.textContent === 'play from here').click()`);
    await page.waitFor(`${shadow("scv-inercia-play", "iframe")}?.contentWindow?.location.search.includes('camera=camera-1')`);

    // errors: the game's warning arrives through the probe, a broken file shows as a project error
    await page.waitFor(`${shadow("scv-inercia-errors", "[data-x-list]")}.textContent.includes('fixture loaded 1 rooms from camera-1')`);
    fs.writeFileSync(path.join(game, "project", "broken.json"), "{ nope");
    await page.waitFor(`${shadow("scv-inercia-errors", "[data-x-list]")}.textContent.includes('broken.json: not json')`);
    assert.match(await page.evaluate(`${shadow("scv-inercia-errors", "[data-x-count]")}.textContent`), /^1 error/);

    // a character file that doesn't fit its factory's manifest, and a missing base
    fs.mkdirSync(path.join(game, "project", "characters"), { recursive: true });
    fs.writeFileSync(path.join(game, "project", "characters", "odd.json"), JSON.stringify({ kind: "character", extends: "ghost", controller: { maxSped: 3 } }));
    await page.waitFor(`${shadow("scv-inercia-errors",
      "[data-x-list]")}.textContent.includes('controller.maxSped is not an option of createCharacterController')
        && ${shadow("scv-inercia-errors", "[data-x-list]")}.textContent.includes('extends "ghost", which does not exist')`);

    // a behaviour whose node the engine doesn't have, checked by inercia's own behavr check
    fs.mkdirSync(path.join(game, "project", "behaviours"), { recursive: true });
    fs.writeFileSync(path.join(game, "project", "behaviours", "odd.json"), JSON.stringify({ kind: "behaviour", nodes: [{ id: "a", type: "teleport" }], wires: [] }));
    await page.waitFor(`${shadow("scv-inercia-errors", "[data-x-list]")}.textContent.includes('behaviours/odd.json: node "a" has an unknown type "teleport"')`);

    // world: a slider writes world.json when released
    await page.evaluate(`(() => {
      const i = [...document.querySelector('scv-inercia-world').shadowRoot.querySelectorAll('[data-x-k]')].find((n) => n.dataset.xK === 'sun.elevation');
      i.value = '30';
      i.dispatchEvent(new Event('input'));
      i.dispatchEvent(new Event('change'));
    })()`);
    await until(() => read(game, "world.json").sun.elevation === 30, "the world on disk");
    assert.equal(read(game, "world.json").sun.azimuth, 210, "untouched settings keep their defaults");
    assert.deepEqual(page.errors.filter((e) => !/404|Failed to load resource/.test(e)), []);
  } finally {
    await browser.close();
    await studio.close();
  }
});

test("two pages on one board follow each other, and the shell leaves the board alone on backslash", { timeout: 120000 }, async () => {
  const game = makeGame();
  const studio = await startEditor({ game });
  const browser = await launchBrowser();

  try {
    const a = await browser.newPage({ width: 1200, height: 800 });
    const b = await browser.newPage({ width: 1200, height: 800 });
    const ready = "document.documentElement.dataset.xEditor === 'ready'";
    await a.goto(studio.url + "/board"); await a.waitFor(ready);
    await b.goto(studio.url + "/board"); await b.waitFor(ready);

    const items = (p) => p.evaluate(`[...document.querySelectorAll('scv-patchbay > scv-item')].map((i) => i.firstElementChild.localName + '@'
      + i.style.left).join(',')`);

    // a places a tool; b, with nothing unsaved, follows
    await a.evaluate(`editor.pb.import('<scv-item><scv-inercia-status data-scv-id="x"></scv-inercia-status></scv-item>', { at: { x: 100, y: 100 } })`);
    await b.waitFor(`document.querySelector('scv-patchbay > scv-item > scv-inercia-status')`);

    // b moves it; a follows, and a's other tools keep running untouched
    await a.evaluate(`editor.pb.import('<scv-item><scv-inercia-errors data-scv-id="x"></scv-inercia-errors></scv-item>', { at: { x: 500, y: 100 } })`);
    await b.waitFor(`document.querySelector('scv-patchbay > scv-item > scv-inercia-errors')`);

    const before = await a.evaluate(`(document.querySelector('scv-inercia-errors').__mark = 'kept', 1)`);
    assert.equal(before, 1);
    await b.evaluate(`document.querySelector('scv-inercia-status').parentElement.style.left = '300px'`);
    await a.waitFor(`document.querySelector('scv-inercia-status')?.parentElement.style.left === '300px'`);
    assert.equal(await a.evaluate(`document.querySelector('scv-inercia-errors').__mark`), "kept", "an unchanged tool is not rebuilt");
    assert.equal(await items(a), await items(b));

    // b removes one; a follows
    await b.evaluate(`document.querySelector('scv-inercia-errors').parentElement.remove()`);
    await a.waitFor(`!document.querySelector('scv-inercia-errors')`);

    // the studio is scavenger's: a new board from the shelf becomes a project file, an editor tool comes from the drawer,
    // a rename reaches boards.json, the trash keeps the file, and backslash from inside the board leaves it alone on screen
    const studioPage = await browser.newPage({ width: 1400, height: 900 });
    const frameReady = `document.getElementById('board-frame').contentDocument?.documentElement?.dataset.xEditor === 'ready'`;
    await studioPage.goto(studio.url + "/");
    await studioPage.waitFor(`document.querySelectorAll('#board-grid .board-card').length === 1 && !document.getElementById('studio-view').hidden`);
    assert.equal(await studioPage.evaluate(`document.querySelector('.brand-mark').textContent`), "<inercia>");
    await studioPage.waitFor(`document.querySelector('#rail-host .project.active .count')?.textContent === '1'`);
    await studioPage.evaluate(`document.getElementById('new-board').click()`);
    await studioPage.waitFor(frameReady, { timeout: 20000 });

    const id = await studioPage.evaluate(`document.getElementById('board-frame').contentWindow.editor.board.id`);
    assert.equal(id, "untitled-board");
    await until(() => fs.existsSync(path.join(game, "project", "boards", id + ".html")), "the new board's file");
    await studioPage.evaluate(`document.getElementById('board-library').click()`);
    await studioPage.waitFor(`document.querySelector('#drawer-grid .lib-card[data-id="inercia-inercia-errors"]')`);
    await studioPage.evaluate(`document.querySelector('#drawer-grid .lib-card[data-id="inercia-inercia-errors"]').click()`);
    await studioPage.waitFor(`document.getElementById('board-frame').contentDocument.querySelector('scv-patchbay > scv-item > scv-inercia-errors')`);
    await until(() => fs.readFileSync(path.join(game, "project", "boards", id + ".html"), "utf8").includes("scv-inercia-errors"),
      "the placed tool saved by the editor");
    await studioPage.waitFor(`document.getElementById('board-save-label').textContent === 'saved'`);

    // board only, from inside the board
    await studioPage.evaluate(`document.getElementById('board-frame').focus()`);

    const key = async () => {
      for (const type of ["keyDown", "keyUp"]) await studioPage.call("Input.dispatchKeyEvent",
        { type, key: "\\", code: "Backslash", text: type === "keyDown" ? "\\" : undefined, windowsVirtualKeyCode: 220 });
    };
    await key();
    await studioPage.waitFor(`document.getElementById('board-view').classList.contains('board-only')`);
    await key();
    await studioPage.waitFor(`!document.getElementById('board-view').classList.contains('board-only')`);

    // back to the shelf: two boards, rename one, trash it
    await studioPage.evaluate(`location.hash = '#studio/drafts'`);
    await studioPage.waitFor(`document.querySelectorAll('#board-grid .board-card').length === 2`);

    const boards = () => JSON.parse(fs.readFileSync(path.join(game, "project", "boards.json"), "utf8")).boards;
    assert.deepEqual(boards().map((b) => b.id).sort(), ["main", id]);

    const putTitle = await studioPage.evaluate(`(async () => {
      const r = await fetch('/api/boards/${id}');
      const b = await r.json();
      delete b.html;
      b.title = 'level two';
      await fetch('/api/boards/${id}', { method: 'PUT', body: JSON.stringify(b) });
      return true;
    })()`);
    assert.ok(putTitle);
    assert.equal(boards().find((b) => b.id === id).title, "level two");
    await studioPage.evaluate(`location.hash = '#studio/trash'; location.hash = '#studio/drafts'`);
    await studioPage.waitFor(`[...document.querySelectorAll('#board-grid .board-title')].some((t) => t.textContent === 'level two')`);

    const card = `[...document.querySelectorAll('#board-grid .board-card')].find((c) => c.querySelector('.board-title').textContent === 'level two')`;
    await studioPage.evaluate(`${card}.querySelector('.board-actions .btn.danger').click()`);
    await until(() => boards().find((b) => b.id === id)?.deletedAt, "the board in the trash");
    assert.ok(fs.existsSync(path.join(game, "project", "boards", id + ".html")), "the trash keeps the file");
    assert.deepEqual(studioPage.errors.filter((e) => !/404|Failed to load resource/.test(e)), []);
  } finally {
    await browser.close();
    await studio.close();
  }
});