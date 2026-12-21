// timelines in a real browser: the rail tab, a timeline's page, played in the game only once its needs are made true,
//   scrubbed from the ruler, and edited on its lanes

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

test("a timeline is a card, opens beside the game, plays there only with its needs met, and scrubs and edits live", { timeout: 120000 }, async () => {
  const game = fs.mkdtempSync(path.join(os.tmpdir(), "editor-timeline-"));
  fs.cpSync(FIXTURE, game, { recursive: true });

  const file = path.join(game, "project", "timelines", "dusk.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, kind: "timeline", length: 2, loop: false, needs: [{ key: "act", op: "==", to: 2 }], tracks: [
    { id: "fog", target: "store.fog", clips: [{ at: 0, length: 2, keys: [{ t: 0, value: 0 }, { t: 2, value: 1 }] }] },
  ] }, null, 2) + "\n");

  const studio = await startEditor({ game });
  const browser = await launchBrowser();

  try {
    const page = await browser.newPage({ width: 1600, height: 1000 });
    const F = `document.getElementById('board-frame').contentDocument`;
    const T = `${F}?.querySelector('scv-inercia-timeline')?.shadowRoot`;
    const P = `${F}.querySelector('scv-inercia-play').shadowRoot`;
    const G = `${P}.querySelector('iframe').contentWindow`;
    const read = () => JSON.parse(fs.readFileSync(file, "utf8"));

    // the rail tab lists it as a card
    await page.goto(studio.url + "/#studio/timelines");
    await page.waitFor(`document.querySelector('.board-card[data-id="instance/timelines/dusk"] .board-sub')?.textContent === 'timeline · 2 s'`);

    // the card opens its page: the timeline tool with its one track
    await page.evaluate(`document.querySelector('.board-card[data-id="instance/timelines/dusk"]').click()`);
    await page.waitFor(`${T}?.querySelectorAll('[data-x-tracks] .row').length === 1`, { timeout: 20000 });

    // asked with no game running, the tool says so
    await page.evaluate(`${T}.querySelector('[data-x-play]').click()`);
    await page.waitFor(`/press play/.test(${T}.querySelector('[data-x-note]').textContent)`);

    // with the game running, play makes the need true in the game's store and plays
    await page.evaluate(`${P}.querySelector('[data-x-toggle]').click()`);
    await page.waitFor(`${G}?.fixture?.timelines && ${G}.document.readyState === 'complete'`, { timeout: 20000 });
    await page.waitFor(`${T}.querySelector('#x-targets option[value="fixture.glow"]')`, { timeout: 10000 });
    assert.equal(await page.evaluate(`${G}.fixture.store.get('act') === undefined && !${G}.fixture.timelines.playing('dusk')`), true,
      "nothing has played on its own");
    await page.evaluate(`${T}.querySelector('[data-x-play]').click()`);
    await page.waitFor(`${G}.fixture.store.get('act') === 2 && ${G}.fixture.store.get('fog') > 0`, { timeout: 10000 });
    await page.waitFor(`/playing in the game/.test(${T}.querySelector('[data-x-note]').textContent)`);

    // the store inspector beside them shows the game's store live, and sets a value in it
    const S = `${F}.querySelector('scv-inercia-store').shadowRoot`;
    const row = (key) => `[...${S}.querySelectorAll('li')].find((li) => li.textContent.startsWith('${key}'))`;
    await page.waitFor(`${row("act")}?.querySelector('input').value === '2'`, { timeout: 10000 });
    await page.evaluate(`(() => { const s = ${S}; s.querySelector('[data-x-key]').value = 'mood'; s.querySelector('[data-x-value]').value = '[1, 2]';
      s.querySelector('[data-x-set]').click(); })()`);
    await page.waitFor(`JSON.stringify(${G}.fixture.store.get('mood')) === '[1,2]'`, { timeout: 10000 });
    await page.waitFor(`${row("mood")}?.hasAttribute('data-x-fresh')`);
    await page.waitFor(`${G}.fixture.store.get('fog') === 1 && !${G}.fixture.timelines.playing('dusk')`, { timeout: 10000 });

    // scrubbing the ruler seeks the game: half way along, half the fog
    const at = async (sel, fx, fy = 0.5) => JSON.parse(await page.evaluate(`(() => {
      const f = document.getElementById('board-frame').getBoundingClientRect(), b = ${T}.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();
      return JSON.stringify({ x: f.left + b.left + b.width * ${fx}, y: f.top + b.top + b.height * ${fy} });
    })()`));
    const view = await page.evaluate(`Number(getComputedStyle(${T}.querySelector('.box')).getPropertyValue('--view'))`);
    const mid = await at("[data-x-ruler]", 1 / view);
    await page.call("Input.dispatchMouseEvent", { type: "mousePressed", x: mid.x, y: mid.y, button: "left", clickCount: 1, buttons: 1 });
    await page.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: mid.x, y: mid.y, button: "left", clickCount: 1, buttons: 0 });
    await page.waitFor(`Math.abs(${G}.fixture.store.get('fog') - 0.5) < 0.06`, { timeout: 10000 });

    // dragging the clip's last key earlier writes the file once, and the game hears it live
    const key = await at(".clip .key:last-child", 0.5);
    await page.call("Input.dispatchMouseEvent", { type: "mousePressed", x: key.x, y: key.y, button: "left", clickCount: 1, buttons: 1 });

    for (let i = 1; i <= 4; i++) await page.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: key.x - 40 * i, y: key.y, button: "left", buttons: 1 });

    await page.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: key.x - 160, y: key.y, button: "left", clickCount: 1, buttons: 0 });
    await until(() => read().tracks[0].clips[0].keys[1].t < 2, "the file to take the dragged key");

    const t = read().tracks[0].clips[0].keys[1].t;
    assert.equal(Math.round(t * 10), t * 10, "a dragged key lands on a tenth");

    // a new event track, and a cue added on its lane by double-click
    await page.evaluate(`${T}.querySelector('[data-x-cues]').click()`);
    await until(() => read().tracks.length === 2, "the event track");

    const lane = await at("[data-x-tracks] .row:nth-child(2) .lane", 0.25);
    await page.call("Input.dispatchMouseEvent", { type: "mousePressed", x: lane.x, y: lane.y, button: "left", clickCount: 1, buttons: 1 });
    await page.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: lane.x, y: lane.y, button: "left", clickCount: 1, buttons: 0 });
    await page.call("Input.dispatchMouseEvent", { type: "mousePressed", x: lane.x, y: lane.y, button: "left", clickCount: 2, buttons: 1 });
    await page.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: lane.x, y: lane.y, button: "left", clickCount: 2, buttons: 0 });
    await until(() => read().tracks[1].cues?.length === 1, "the cue");
    assert.equal(read().tracks[1].cues[0].event, "cue");

    // an outside edit shows on the page
    const edited = read();
    edited.length = 3;
    fs.writeFileSync(file, JSON.stringify(edited, null, 2) + "\n");
    await page.waitFor(`${T}.querySelector('[data-x-length]').value === '3'`, { timeout: 15000 });
  } finally {
    await browser.close();
    await studio.close();
  }
});