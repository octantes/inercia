// kinds in a real browser: the characters tab, a character's board (its tuner, its rig's, its behaviours, the game as it),
//   values tuned by dragging while the game runs, and their networks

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

test("a character file is a card in its rail tab, opens as a generated page, and its feel is tuned live by dragging", { timeout: 120000 }, async () => {
  const game = fs.mkdtempSync(path.join(os.tmpdir(), "editor-character-"));
  fs.cpSync(FIXTURE, game, { recursive: true });

  const charFile = path.join(game, "project", "characters", "player.json");
  fs.mkdirSync(path.dirname(charFile), { recursive: true });
  fs.writeFileSync(charFile, JSON.stringify({ version: 1, kind: "character", controller: { maxSpeed: 4 } }, null, 2) + "\n");

  const studio = await startEditor({ game });
  const browser = await launchBrowser();

  try {
    const page = await browser.newPage({ width: 1400, height: 900 });
    const F = `document.getElementById('board-frame').contentDocument`;
    const C = `${F}?.querySelector('scv-inercia-instance')?.shadowRoot`;
    const read = () => JSON.parse(fs.readFileSync(charFile, "utf8"));

    // the rail tab lists the character
    await page.goto(studio.url + "/#studio/characters");
    await page.waitFor(`[...document.querySelectorAll('.board-card .board-title')].some((e) => e.textContent === 'player')`);
    await page.waitFor(`/characters\\s*1/.test(document.querySelector('#rail-tabs [data-tab=characters]')?.textContent || '')`);

    const card = await page.evaluate(`(() => {
      const c = document.querySelector('.board-card[data-id="instance/characters/player"]');
      return { thumb: !!c?.querySelector('.board-thumb img')?.src.startsWith('data:image/svg'), sub: c?.querySelector('.board-sub')?.textContent };
    })()`);
    assert.deepEqual(card, { thumb: true, sub: "character · 4 m/s" }, "a card like the shelf's, with the body as its thumbnail");

    // the card opens a generated instance page with the character component
    await page.waitFor(`(() => {
      const c = document.querySelector('.board-card[data-id="instance/characters/player"]');
      if (!c) return false;
      c.click();
      return true;
    })()`, { timeout: 15000 });
    await page.waitFor(`${C}?.querySelector('[data-x-key=maxSpeed]')?.textContent.includes('4')`, { timeout: 20000 });
    assert.equal(await page.evaluate(`${C}.querySelector('[data-x-key=accel]').hasAttribute('data-x-off')`), true,
      "a value the file leaves out shows as the engine default");

    // play, and catch what the game frame is told
    // the game runs in the play tool beside the tuner, with this character
    const P = `${F}.querySelector('scv-inercia-play').shadowRoot`;
    await page.evaluate(`${P}.querySelector('[data-x-toggle]').click()`);
    await page.waitFor(`/[?]editor/.test(${P}.querySelector('iframe')?.contentWindow?.location.href)
      && ${P}.querySelector('iframe').contentDocument.readyState === 'complete' && /running/.test(${P}.querySelector('[data-x-note]').textContent)`);
    assert.match(await page.evaluate(`${P}.querySelector('iframe').contentWindow.location.search`), /character=player/);
    await page.evaluate(`(() => {
      const w = ${P}.querySelector('iframe').contentWindow;
      w.__live = [];
      w.addEventListener('message', (e) => { if (e.data?.editor === 'live') w.__live.push(e.data); });
      return 1;
    })()`);

    // drag maxSpeed to the right: the file and the game both take the new value
    const r = JSON.parse(await page.evaluate(`(() => {
      const f = document.getElementById('board-frame').getBoundingClientRect(), b = ${C}.querySelector('[data-x-key=maxSpeed]').getBoundingClientRect();
      return JSON.stringify({ x: f.left + b.left + b.width / 2, y: f.top + b.top + b.height / 2 });
    })()`));
    await page.call("Input.dispatchMouseEvent", { type: "mousePressed", x: r.x, y: r.y, button: "left", clickCount: 1, buttons: 1 });

    for (let i = 1; i <= 5; i++) await page.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: r.x + 20 * i, y: r.y, button: "left", buttons: 1 });

    await page.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: r.x + 100, y: r.y, button: "left", clickCount: 1, buttons: 0 });
    await until(() => read().controller.maxSpeed > 4, "the file to take the dragged value");

    const told = await page.evaluate(`${P}.querySelector('iframe').contentWindow.__live.at(-1)?.data?.controller?.maxSpeed`);
    assert.equal(told, read().controller.maxSpeed, "the game is told the value the file holds");

    // an edit from elsewhere shows up on the page
    fs.writeFileSync(charFile, JSON.stringify({ version: 1, kind: "character", controller: { maxSpeed: 7.5 } }, null, 2) + "\n");
    await page.waitFor(`${C}.querySelector('[data-x-key=maxSpeed] span').textContent === '7.5 m/s'`, { timeout: 15000 });

    // the network button dives into the factory network generated from the same file
    fs.writeFileSync(charFile,
      JSON.stringify({ version: 1, kind: "character", controller: { maxSpeed: 7.5 }, refs: { input: "input", collision: "collision" } }, null, 2) + "\n");
    await page.evaluate(`${C}.querySelector('[data-x-network]').click()`);
    await page.waitFor(`location.hash === '#board/instance/characters/player/network' && ${F}?.querySelectorAll('scv-patchbay > scv-logic').length === 3`,
      { timeout: 20000 });
    const net = JSON.parse(await page.evaluate(`JSON.stringify([...${F}.querySelectorAll('scv-patchbay > scv-logic')].map((n) => [n.dataset.type,
      n.getAttribute('value'), n.getAttribute('data-scv-emits') || '', n.getAttribute('data-scv-receives') || '']))`));
    assert.deepEqual(net,
      [["factory-shared", "input", "net_input", ""], ["factory-shared", "collision", "net_collision", ""],
      ["factory-charctl", "createCharacterController", "", "net_input net_collision"]]);
    if (process.env.SHOT) {
      await new Promise((r) => setTimeout(r, 800));
      const { data } = await page.call("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(process.env.SHOT, Buffer.from(data, "base64"));
    }

    // the card opens the network too
    await page.evaluate(`location.hash = '#studio/characters'`);
    await page.waitFor(`document.querySelector('.board-card[data-id="instance/characters/player"] [data-action=network]')`);
    await page.waitFor(`(() => {
      const c = document.querySelector('.board-card[data-id="instance/characters/player"] [data-action=network]');
      if (!c) return false;
      c.click();
      return true;
    })()`, { timeout: 15000 });
    await page.waitFor(`location.hash === '#board/instance/characters/player/network' && ${F}?.querySelectorAll('scv-patchbay > scv-logic').length === 3`,
      { timeout: 20000 });

    // a character extending a base shows the inherited values as inherited
    fs.writeFileSync(path.join(game, "project", "characters", "walker.json"), JSON.stringify({ version: 1, kind: "character", controller: { accel: 12 } }) + "\n");
    fs.writeFileSync(charFile, JSON.stringify({ version: 1, kind: "character", extends: "walker", controller: { maxSpeed: 5 } }, null, 2) + "\n");
    await page.evaluate(`location.hash = '#board/instance/characters/player'`);
    await page.waitFor(`${C}?.querySelector('[data-x-key=accel]')?.getAttribute('data-x-inherited') === 'walker'
      && ${C}.querySelector('[data-x-key=maxSpeed] span').textContent === '5 m/s'`, { timeout: 20000 });

    // the instance page is never saved as a board
    assert.equal(fs.existsSync(path.join(game, "project", "boards", "instance")), false);
    const index = path.join(game, "project", "boards.json");
    assert.ok(!fs.existsSync(index) || !JSON.parse(fs.readFileSync(index, "utf8")).boards.some((b) => b.id.startsWith("instance/")));

    // the fixture game has no level file
    assert.deepEqual(page.errors.filter((e) => !/404|Failed to load resource/.test(e)), []);
  } finally {
    await browser.close();
    await studio.close();
    fs.rmSync(game, { recursive: true, force: true });
  }
});

test("a rig file opens as its own page; its vec3s tune axis by axis, and its network shows the character it follows", { timeout: 120000 }, async () => {
  const game = fs.mkdtempSync(path.join(os.tmpdir(), "editor-rig-"));
  fs.cpSync(FIXTURE, game, { recursive: true });
  fs.mkdirSync(path.join(game, "project", "characters"), { recursive: true });
  fs.mkdirSync(path.join(game, "project", "rigs"), { recursive: true });
  fs.writeFileSync(path.join(game, "project", "characters", "player.json"), JSON.stringify({ kind: "character", controller: {} }));

  const rigFile = path.join(game, "project", "rigs", "main.json");
  fs.writeFileSync(rigFile,
    JSON.stringify({ version: 1, kind: "rig", target: "player", rig: { offset3rd: [0, 2, 4] }, refs: { camera: "camera", input: "input", collision: "collision" } },
    null, 2) + "\n");
  const studio = await startEditor({ game });

  const browser = await launchBrowser();

  try {
    const page = await browser.newPage({ width: 1400, height: 900 });
    const F = `document.getElementById('board-frame').contentDocument`;
    const C = `${F}?.querySelector('scv-inercia-instance')?.shadowRoot`;
    const read = () => JSON.parse(fs.readFileSync(rigFile, "utf8"));

    await page.goto(studio.url + "/#board/instance/rigs/main");
    await page.waitFor(`${C}?.querySelector('[data-x-key="offset3rd.1"]')?.textContent.includes('2')`, { timeout: 20000 });
    assert.equal(await page.evaluate(`${C}.querySelector('[data-x-key=eyeHeight] span').textContent`), "auto", "an eye height left to the body reads auto");

    // drag the boom's height: only that axis moves, the file keeps a full vec3
    const r = JSON.parse(await page.evaluate(`(() => {
      const f = document.getElementById('board-frame').getBoundingClientRect(), b = ${C}.querySelector('[data-x-key="offset3rd.1"]').getBoundingClientRect();
      return JSON.stringify({ x: f.left + b.left + b.width / 2, y: f.top + b.top + b.height / 2 });
    })()`));
    await page.call("Input.dispatchMouseEvent", { type: "mousePressed", x: r.x, y: r.y, button: "left", clickCount: 1, buttons: 1 });

    for (let i = 1; i <= 5; i++) await page.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: r.x + 20 * i, y: r.y, button: "left", buttons: 1 });

    await page.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: r.x + 100, y: r.y, button: "left", clickCount: 1, buttons: 0 });
    await until(() => read().rig.offset3rd[1] > 2, "the boom's height to grow in the file");

    const o = read().rig.offset3rd;
    assert.equal(o.length, 3); assert.equal(o[0], 0); assert.equal(o[2], 4);
    assert.equal(o[1], 2 + 25 * 0.1, "the drag moves by the option's step, one step per 4 px: 100 px is 25 steps of 0.1");
    assert.deepEqual(JSON.parse(await page.evaluate(`JSON.stringify([...${C}.querySelectorAll('[data-x-feel] h4')].map((h) => h.textContent))`)),
      ["first person", "third person", "boom"], "rows grouped by the manifest's groups");

    // the network: the character it follows as an owned node, three shared ones, all into the rig
    await page.evaluate(`${C}.querySelector('[data-x-network]').click()`);
    await page.waitFor(`${F}?.querySelectorAll('scv-patchbay > scv-logic').length === 5`, { timeout: 20000 });

    const net = JSON.parse(await page.evaluate(`JSON.stringify([...${F}.querySelectorAll('scv-patchbay > scv-logic')].map((n) => [n.dataset.type,
      n.getAttribute('value')]))`));
    assert.deepEqual(net,
      [["factory-charctl", "player"], ["factory-shared", "camera"], ["factory-shared", "input"], ["factory-shared", "collision"],
      ["factory-camrig", "createCameraRig"]]);
    assert.equal(await page.evaluate(`${F}.querySelector('[data-type=factory-camrig]').getAttribute('data-scv-receives')`),
      "net_characters_player net_camera net_input net_collision");
    assert.deepEqual(page.errors.filter((e) => !/404|Failed to load resource/.test(e)), []);
  } finally {
    await browser.close();
    await studio.close();
    fs.rmSync(game, { recursive: true, force: true });
  }
});

test("a new character comes with its rig; its board tunes both, lists its behaviours, makes new ones, and a rename follows it everywhere", { timeout: 150000 },
  async () => {
  const game = fs.mkdtempSync(path.join(os.tmpdir(), "editor-environment-"));
  fs.cpSync(FIXTURE, game, { recursive: true });
  const at = (p) => path.join(game, "project", p);
  const json = (p) => JSON.parse(fs.readFileSync(at(p), "utf8"));
  const studio = await startEditor({ game });
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ width: 1600, height: 900 });
    const F = `document.getElementById('board-frame').contentDocument`;
    const A = `${F}?.querySelector('scv-inercia-attached')?.shadowRoot`;

    // only characters are a tab: rigs and behaviours live on a character's board
    await page.goto(studio.url + "/#studio/characters");
    await page.waitFor(`!!document.querySelector('#rail-tabs [data-tab=characters]')`);
    assert.equal(await page.evaluate(`!!document.querySelector('#rail-tabs [data-tab=rigs], #rail-tabs [data-tab=behaviours]')`), false);

    // a click on the new card: a character and a rig following it, both under its free name, a card for it, nothing opened
    await page.waitFor(`(() => { const c = document.querySelector('.board-card[data-id="new/characters"]'); if (!c) return false; c.click(); return true; })()`);
    await page.waitFor(`!!document.querySelector('.board-card[data-id="instance/characters/character-1"]')`, { timeout: 20000 });
    assert.equal(await page.evaluate(`location.hash`), "#studio/characters", "making one never opens it");

    // its card opens its board
    await page.waitFor(`(() => {
      const c = document.querySelector('.board-card[data-id="instance/characters/character-1"]');
      if (!c) return false;
      c.click();
      return true;
    })()`, { timeout: 15000 });
    await page.waitFor(`location.hash === '#board/instance/characters/character-1' && ${F}?.querySelectorAll('scv-inercia-instance').length === 2 && !!${A}`,
      { timeout: 20000 });
    assert.deepEqual(json("characters/character-1.json"), { version: 1, kind: "character", controller: {}, rig: "character-1", behaviours: [] });
    assert.deepEqual(json("rigs/character-1.json"), { version: 1, kind: "rig", target: "character-1", rig: {} });

    const kinds = await page.evaluate(`[...${F}.querySelectorAll('scv-inercia-instance')].map((e) => e.dataset.xKind + '/' + e.dataset.xName).join(' ')`);
    assert.equal(kinds, "characters/character-1 rigs/character-1");

    const play = await page.evaluate(`(() => { const p = ${F}.querySelector('scv-inercia-play'); return p.dataset.xCharacter + ' ' + p.dataset.xRig; })()`);
    assert.equal(play, "character-1 character-1", "the game runs as this character, through its rig");

    const R = `[...${F}.querySelectorAll('scv-inercia-instance')][1].shadowRoot`;
    await page.waitFor(`${R}?.querySelector('[data-x-owner]')?.textContent === ' own rig'`);

    // new on its behaviours: an empty behaviour on its list, the board stays; its name opens it, naming who runs it
    await page.waitFor(`${A}?.querySelector('[data-x-note]')?.textContent === 'none yet'`);
    await page.evaluate(`${A}.querySelector('[data-x-new]').click()`);
    await page.waitFor(`!!${A}?.querySelector('li[data-x-name="behaviour-1"]')`, { timeout: 20000 });
    assert.equal(await page.evaluate(`location.hash`), "#board/instance/characters/character-1", "making one never opens it");
    await page.evaluate(`${A}.querySelector('li[data-x-name="behaviour-1"] b').click()`);
    await page.waitFor(`location.hash === '#board/instance/behaviours/behaviour-1'`, { timeout: 20000 });
    assert.deepEqual(json("characters/character-1.json").behaviours, ["behaviour-1"]);
    assert.deepEqual(json("behaviours/behaviour-1.json"), { version: 1, kind: "behaviour", nodes: [], wires: [] });

    const B = `${F}?.querySelector('scv-inercia-behaviour')?.shadowRoot`;
    await page.waitFor(`${B}?.querySelector('[data-x-users]')?.textContent === 'run by character-1'`, { timeout: 20000 });

    // back on the character: the list holds it, × takes it off and the file stays
    await page.evaluate(`location.hash = '#board/instance/characters/character-1'`);
    await page.waitFor(`!!${A}?.querySelector('li[data-x-name="behaviour-1"]')`, { timeout: 20000 });
    await page.evaluate(`${A}.querySelector('li[data-x-name="behaviour-1"] button').click()`);
    await until(() => json("characters/character-1.json").behaviours.length === 0, "behaviour-1 off the list");
    assert.ok(fs.existsSync(at("behaviours/behaviour-1.json")));

    // attach puts an existing one back
    await page.evaluate(`(() => { const s = ${A}.querySelector('[data-x-attach]'); s.value = 'behaviour-1'; s.dispatchEvent(new Event('change')); return 1; })()`);
    await until(() => json("characters/character-1.json").behaviours.join() === "behaviour-1", "behaviour-1 attached again");

    // renaming a character from its card
    const renameCard = async (from, to) => {
      await page.evaluate(`location.hash = '#studio/characters'`);
      await page.waitFor(`(() => {
        const t = document.querySelector('.board-card[data-id="instance/characters/${from}"] .board-title');
        if (!t) return false;
        t.click();
        const i = t.querySelector('input');
        i.value = '${to}';
        i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
        return true;
      })()`);
      await page.waitFor(`!!document.querySelector('.board-card[data-id="instance/characters/${to}"]')
        && !document.querySelector('.board-card[data-id="instance/characters/${from}"]')`, { timeout: 20000 });
    };

    // its own rig, named after it, follows it: no name drifts
    await renameCard("character-1", "hero");
    await until(() => !fs.existsSync(at("rigs/character-1.json")), "the old rig gone");
    assert.deepEqual(json("rigs/hero.json"), { version: 1, kind: "rig", target: "hero", rig: {} });
    assert.equal(json("characters/hero.json").rig, "hero");
    assert.ok(!fs.existsSync(at("characters/character-1.json")));
    assert.equal(await page.evaluate(`location.hash`), "#studio/characters", "renaming never opens the board");

    // a rig another character runs through too is shared: its board says so, and it keeps its name on a rename
    fs.writeFileSync(at("characters/twin.json"), JSON.stringify({ version: 1, kind: "character", controller: {}, rig: "hero" }));
    await page.evaluate(`location.hash = '#board/instance/characters/hero'`);
    await page.waitFor(`${R}?.querySelector('[data-x-owner]')?.textContent === ' shared rig · also twin'`, { timeout: 20000 });
    await renameCard("hero", "lead");
    assert.ok(fs.existsSync(at("rigs/hero.json")), "a shared rig keeps its name");
    assert.equal(json("characters/lead.json").rig, "hero");
    assert.equal(json("rigs/hero.json").target, "lead");
  } finally {
    await browser.close();
    await studio.close();
    fs.rmSync(game, { recursive: true, force: true });
  }
});