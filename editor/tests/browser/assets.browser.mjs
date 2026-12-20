// assets in a real browser: the rail's sections, import by the picker, an asset's card and page, its provenance,
// a rename into a folder rewriting the files naming it, and delete

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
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

// a tiny rgba png, w by h, every pixel lirio
function png(w, h) {
  const crc = (buf) => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };

  // one chunk: length, type, data, crc
  const chunk = (type, data) => {
    const t = Buffer.from(type), len = Buffer.alloc(4), sum = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc(Buffer.concat([t, data])));
    return Buffer.concat([len, t, data, sum]);
  };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 6;
  const rows = Buffer.concat(Array.from({ length: h },
    () => Buffer.concat([Buffer.from([0]), ...Array.from({ length: w }, () => Buffer.from([0x98, 0x6c, 0x98, 255]))])));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

test("assets: imported into their sections with provenance, seen on their page, renamed with their users, deleted", { timeout: 150000 }, async () => {
  const game = fs.mkdtempSync(path.join(os.tmpdir(), "editor-assets-"));
  fs.cpSync(FIXTURE, game, { recursive: true });

  const at = (p) => path.join(game, "project", p);
  const json = (p) => JSON.parse(fs.readFileSync(at(p), "utf8"));
  fs.mkdirSync(at("levels"), { recursive: true });
  fs.writeFileSync(at("levels/main.json"), JSON.stringify({ version: 1, rooms: [{ id: "r", wallpaper: "assets/images/brick-wall.png", points: [] }] }));

  const studio = await startEditor({ game });
  const browser = await launchBrowser();

  try {
    const page = await browser.newPage({ width: 1400, height: 900 });
    const F = `document.getElementById('board-frame').contentDocument`;
    const A = `${F}?.querySelector('scv-inercia-asset')?.shadowRoot`;

    // the rail: authoring and assets, each its own section
    await page.goto(studio.url + "/#studio/images");
    await page.waitFor(`!!document.querySelector('.board-card[data-id="import/images"]')`);
    const rail = await page.evaluate(`[...document.querySelectorAll('#rail-tabs > *')].map((e) => e.tagName === 'H4' ? '#' + e.textContent
      : e.dataset.tab).join(' ')`);
    assert.equal(rail, "#authoring characters levels timelines #assets images audio other");

    // import through the picker: a picture into images, a sound into audio whatever tab it was picked on, nothing opened
    const pic = png(2, 3).toString("base64");

    await page.evaluate(`(() => {
      const bytes = Uint8Array.from(atob('${pic}'), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], 'Brick Wall.PNG', { type: 'image/png' }));
      dt.items.add(new File([new Uint8Array([1, 2, 3])], 'step.ogg', { type: 'audio/ogg' }));
      const input = document.querySelector('.board-card[data-id="import/images"] input');
      input.files = dt.files;
      input.dispatchEvent(new Event('change'));
      return 1;
    })()`);
    await page.waitFor(`document.querySelector('.board-card[data-id="instance/assets/images~brick-wall.png"] .board-sub')?.textContent === 'png · 2×3 · '
      + document.querySelector('.board-card[data-id="instance/assets/images~brick-wall.png"] .board-sub').textContent.split(' · ').pop()`, { timeout: 15000 });
    assert.ok(fs.existsSync(at("assets/audio/step.ogg")), "the sound went to its own section");
    assert.equal(json("assets/images/brick-wall.png.json").source, "imported");
    assert.equal(json("assets/images/brick-wall.png.json").from, "Brick Wall.PNG");
    assert.deepEqual(fs.readFileSync(at("assets/images/brick-wall.png")), png(2, 3), "the bytes as they were");
    assert.equal(await page.evaluate(`location.hash`), "#studio/images", "importing never opens anything");
    assert.equal(await page.evaluate(`document.querySelectorAll('.board-card[data-id^="instance/assets/"]').length`), 1, "a provenance file is never a card");

    // renamed from its card into a folder: its provenance moves with it, and the level naming it follows
    await page.evaluate(`(() => {
      const t = document.querySelector('.board-card[data-id="instance/assets/images~brick-wall.png"] .board-title');
      t.click();
      const i = t.querySelector('input');
      i.value = 'walls/brick.png';
      i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      return 1;
    })()`);
    await page.waitFor(`!!document.querySelector('.board-card[data-id="instance/assets/images~walls~brick.png"]')`, { timeout: 15000 });
    assert.ok(!fs.existsSync(at("assets/images/brick-wall.png")) && !fs.existsSync(at("assets/images/brick-wall.png.json")));
    assert.equal(json("assets/images/walls/brick.png.json").from, "Brick Wall.PNG");
    assert.equal(json("levels/main.json").rooms[0].wallpaper, "assets/images/walls/brick.png");

    // its page: the picture at a whole zoom, what names it, its provenance kept as fields
    await page.waitFor(`(() => {
      const c = document.querySelector('.board-card[data-id="instance/assets/images~walls~brick.png"]');
      if (!c) return false;
      c.click();
      return true;
    })()`, { timeout: 15000 });
    await page.waitFor(`/^2×3 · ×\\d+$/.test(${A}?.querySelector('[data-x-note]')?.textContent ?? '')
      && ${A}.querySelector('[data-x-users]').dataset.xCount === '1'`, { timeout: 20000 });
    assert.equal(await page.evaluate(`${A}.querySelector('[data-x-users] li').textContent`), "levels/main.json");
    assert.equal(await page.evaluate(`${A}.querySelector('[data-x-field=seed]').hidden`), true, "an imported one has no seed");

    const set = (k, v) => page.evaluate(`document.getElementById('board-frame').contentWindow.eval(${JSON.stringify(`(() => {
      const f = document.querySelector('scv-inercia-asset').shadowRoot.querySelector('[data-x-field=${k}]');
      f.value = ${JSON.stringify(v)};
      f.dispatchEvent(new Event('change'));
      return 1;
    })()`)})`);
    await set("source", "generated");
    await page.waitFor(`${A}.querySelector('[data-x-field=seed]').hidden === false`);
    await set("seed", "42");
    await set("models", "a, b");
    await until(() => json("assets/images/walls/brick.png.json").seed === "42" && json("assets/images/walls/brick.png.json").models.join() === "a,b",
      "the provenance written");
    assert.equal(json("assets/images/walls/brick.png.json").source, "generated");

    // delete: asked first, then the asset and its provenance gone, back on its section
    await page.evaluate(`document.getElementById('board-frame').contentWindow.confirm = () => true`);
    await page.evaluate(`${A}.querySelector('[data-x-delete]').click()`);
    await page.waitFor(`location.hash === '#studio/images'`, { timeout: 15000 });
    await until(() => !fs.existsSync(at("assets/images/walls/brick.png")) && !fs.existsSync(at("assets/images/walls/brick.png.json")), "both gone");

    // the audio tab holds the sound
    await page.evaluate(`location.hash = '#studio/audio'`);
    await page.waitFor(`document.querySelector('.board-card[data-id="instance/assets/audio~step.ogg"] .board-sub')?.textContent === 'ogg · 3 B'`);
  } finally {
    await browser.close();
    await studio.close();
    fs.rmSync(game, { recursive: true, force: true });
  }
});