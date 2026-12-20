// a level in a real browser: the levels tab, a new level, its board
//   (the plan tools on its own files, its behaviours, the game in it) and a rename moving its files

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "inercia/testing/driver.mjs";
import { startEditor } from "../../server/server.mjs";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixture-game");

// wait for a node-side condition
async function until(fn, what, limit = 15000) {
  const start = Date.now();
  for (;;) {
    let v;
    try { v = await fn(); } catch {}
    if (v) return v;
    if (Date.now() - start > limit) throw new Error("timed out waiting for " + what);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("a level is a card; a new one opens its board on its own files, runs its behaviours, and moves whole when renamed", { timeout: 150000 }, async () => {
  const game = fs.mkdtempSync(path.join(os.tmpdir(), "editor-level-"));
  fs.cpSync(FIXTURE, game, { recursive: true });

  const at = (p) => path.join(game, "project", p);
  const json = (p) => JSON.parse(fs.readFileSync(at(p), "utf8"));
  fs.mkdirSync(at("levels"), { recursive: true });
  fs.writeFileSync(at("levels/main.json"),
    JSON.stringify({ version: 1, wallHeight: 3, rooms: [{ id: "r", zone: "room", points: [[-4, -4], [4, -4], [4, 4], [-4, 4]], doors: [], ceiling: false }] }));
  fs.writeFileSync(at("levels/main.lights.json"), JSON.stringify({ version: 1, lights: [] }));

  const studio = await startEditor({ game });
  const browser = await launchBrowser();

  try {
    const page = await browser.newPage({ width: 1600, height: 900 });
    const F = `document.getElementById('board-frame').contentDocument`;
    const A = `${F}?.querySelector('scv-inercia-attached')?.shadowRoot`;
    const slot = (tag) => `${F}?.querySelector('scv-inercia-${tag}')?.shadowRoot?.querySelector('[data-scv-slot="file"]')?.value`;

    // the tab lists levels, never the files beside them
    await page.goto(studio.url + "/#studio/levels");
    await page.waitFor(`document.querySelector('.board-card[data-id="instance/levels/main"] .board-sub')?.textContent === 'level · 1 room'`);
    assert.equal(await page.evaluate(`document.querySelectorAll('.board-card[data-id^="instance/levels/"]').length`), 1);

    // a click on the new card: an empty level and a card for it, nothing opened; its card opens its board, every plan
    // tool on that level's files
    await page.waitFor(`(() => { const c = document.querySelector('.board-card[data-id="new/levels"]'); if (!c) return false; c.click(); return true; })()`,
      { timeout: 15000 });
    await page.waitFor(`!!document.querySelector('.board-card[data-id="instance/levels/level-1"]')`, { timeout: 20000 });
    assert.equal(await page.evaluate(`location.hash`), "#studio/levels", "making one never opens it");
    await page.waitFor(`(() => {
      const c = document.querySelector('.board-card[data-id="instance/levels/level-1"]');
      if (!c) return false;
      c.click();
      return true;
    })()`, { timeout: 15000 });
    await page.waitFor(`location.hash === '#board/instance/levels/level-1' && ${slot("rooms")} === 'levels/level-1.json' && !!${A}`, { timeout: 20000 });
    assert.deepEqual(json("levels/level-1.json"), { version: 1, wallHeight: 3, rooms: [], behaviours: [] });

    const slots = `[${["props", "triggers", "lights", "cameras", "placed"].map(slot).join(", ")}].join(' ')`;
    await page.waitFor(`${slots} === 'levels/level-1.props.json levels/level-1.triggers.json levels/level-1.lights.json '
      + 'levels/level-1.cameras.json levels/level-1.characters.json'`, { timeout: 20000 });

    // characters placed in it: the tool follows the file, and its picker offers the project's characters
    fs.mkdirSync(at("characters"), { recursive: true });
    fs.writeFileSync(at("characters/guard.json"), JSON.stringify({ version: 1, kind: "character", controller: {} }));
    fs.writeFileSync(at("levels/level-1.characters.json"),
      JSON.stringify({ version: 1, characters: [{ id: "guard-1", character: "guard", position: [1, 0, 1], yaw: 0 }] }));
    const PL = `${F}.querySelector('scv-inercia-placed').shadowRoot`;
    await page.waitFor(`${PL}.querySelector('[data-x-foot]').textContent.startsWith('1 characters in levels/level-1.characters.json')`, { timeout: 15000 });
    assert.equal(await page.evaluate(`${F}.querySelector('scv-inercia-play').dataset.xLevel`), "level-1", "the game plays this level");

    // its behaviours: new makes one the level runs, and stays; its name opens it
    await page.waitFor(`${A}?.querySelector('[data-x-note]')?.textContent === 'none yet'`);
    await page.evaluate(`${A}.querySelector('[data-x-new]').click()`);
    await page.waitFor(`!!${A}?.querySelector('li[data-x-name="behaviour-1"]')`, { timeout: 20000 });
    assert.equal(await page.evaluate(`location.hash`), "#board/instance/levels/level-1", "making one never opens it");
    await page.evaluate(`${A}.querySelector('li[data-x-name="behaviour-1"] b').click()`);
    await page.waitFor(`location.hash === '#board/instance/behaviours/behaviour-1'`, { timeout: 20000 });
    assert.deepEqual(json("levels/level-1.json").behaviours, ["behaviour-1"]);

    const B = `${F}?.querySelector('scv-inercia-behaviour')?.shadowRoot`;
    await page.waitFor(`${B}?.querySelector('[data-x-users]')?.textContent === 'run by level level-1'`, { timeout: 20000 });

    // renaming the character follows it into the level
    await page.evaluate(`location.hash = '#studio/characters'`);
    await page.waitFor(`(() => {
      const t = document.querySelector('.board-card[data-id="instance/characters/guard"] .board-title');
      if (!t) return false;
      t.click();
      const i = t.querySelector('input');
      i.value = 'warden';
      i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      return true;
    })()`);
    await until(() => json("levels/level-1.characters.json").characters[0].character === "warden", "the placed one names the new name");

    // renamed from its card, the level moves with the files beside it
    fs.writeFileSync(at("levels/level-1.lights.json"), JSON.stringify({ version: 1, lights: [{ id: "lamp", type: "point", position: [0, 2, 0] }] }));
    await page.evaluate(`location.hash = '#studio/levels'`);
    await page.waitFor(`(() => {
      const t = document.querySelector('.board-card[data-id="instance/levels/level-1"] .board-title');
      if (!t) return false;
      t.click();
      const i = t.querySelector('input');
      i.value = 'hall';
      i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      return true;
    })()`);
    await page.waitFor(`!!document.querySelector('.board-card[data-id="instance/levels/hall"]')
      && !document.querySelector('.board-card[data-id="instance/levels/level-1"]')`, { timeout: 20000 });
    await until(() => !fs.existsSync(at("levels/level-1.lights.json")), "the old lights file gone");
    assert.deepEqual(json("levels/hall.json").behaviours, ["behaviour-1"]);
    assert.equal(json("levels/hall.lights.json").lights[0].id, "lamp");
    assert.equal(json("levels/hall.characters.json").characters[0].character, "warden");
    assert.ok(fs.existsSync(at("levels/main.lights.json")), "another level's files stay");
  } finally {
    await browser.close();
    await studio.close();
    fs.rmSync(game, { recursive: true, force: true });
  }
});