// the window tool in a real browser: a board of its own floating on another, saved as its own file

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

test("a window holds a child board: own file, moves and resizes on the canvas, comes back, dives, never takes the keyboard", { timeout: 150000 }, async () => {
  const game = fs.mkdtempSync(path.join(os.tmpdir(), "editor-window-"));
  fs.cpSync(FIXTURE, game, { recursive: true });

  const studio = await startEditor({ game });
  const browser = await launchBrowser();

  try {
    const page = await browser.newPage({ width: 1400, height: 1100 });
    const F = `document.getElementById('board-frame').contentDocument`;
    const W = `${F}.querySelector('scv-inercia-window')`;
    const CF = `${W}.shadowRoot.querySelector('iframe').contentDocument`;
    const file = (id) => fs.readFileSync(path.join(game, "project", "boards", id + ".html"), "utf8");
    const index = () => JSON.parse(fs.readFileSync(path.join(game, "project", "boards.json"), "utf8")).boards;

    await page.goto(studio.url + "/");
    await page.evaluate(`document.getElementById('new-board').click()`);
    await page.waitFor(`${F}?.documentElement?.dataset.xEditor === 'ready'`, { timeout: 20000 });

    const parent = await page.evaluate(`document.getElementById('board-frame').contentWindow.editor.board.id`);

    await page.evaluate(`document.getElementById('board-library').click()`);
    await page.waitFor(`document.querySelector('#drawer-grid .lib-card[data-id="inercia-inercia-window"]')`);
    await page.evaluate(`document.querySelector('#drawer-grid .lib-card[data-id="inercia-inercia-window"]').click()`);
    await page.evaluate(`document.getElementById('board-library').click()`);

    const id = await page.waitFor(`${W}?.dataset.xBoard`);
    assert.equal(id, parent + "--child-1");
    await page.waitFor(`${CF}?.documentElement?.dataset.xEditor === 'ready'`, { timeout: 20000 });
    assert.deepEqual(index().find((b) => b.id === id).parent, parent, "the child names its parent");

    // the loading child gave the keyboard back to the outer board
    await page.waitFor(`${F}.activeElement?.localName === 'scv-patchbay'`);

    // a patch inside the child is saved to the child's file, not the parent's
    await page.evaluate(`(() => {
      const d = ${CF}, pb = d.querySelector('scv-patchbay');
      const mk = (t, x) => {
        const n = d.createElement('scv-logic'); n.dataset.type = t; n.style.left = x + 'px'; n.style.top = '60px'; pb.append(n);
        return n;
      };
      const a = mk('clock', 60), b = mk('accumulator', 260); setTimeout(() => pb.wire(a, b), 100); return 1; })()`);
    await until(() => file(id).includes('data-type="accumulator"') && file(id).includes("data-scv-receives"), "the child's patch in its file");
    await until(() => /<scv-inercia-window[^>]*data-x-board="/.test(file(parent)), "the window in the parent's file");
    assert.ok(!file(parent).includes('<scv-logic data-type="accumulator"'), "the parent holds the window, not the child's patch");

    // moving by the bar and resizing by the grip, in canvas units
    const geo = await page.evaluate(`(() => {
      const w = ${W}, fr = document.getElementById('board-frame').getBoundingClientRect();
      const b = w.shadowRoot.querySelector('.bar').getBoundingClientRect(),
        g = w.shadowRoot.querySelector('.grip').getBoundingClientRect();
      return { bar: [fr.x + b.x + 30, fr.y + b.y + 8], grip: [fr.x + g.x + 7, fr.y + g.y + 7],
        left: parseFloat(w.closest('scv-item').style.left), top: parseFloat(w.closest('scv-item').style.top) };
    })()`);
    // press, move in steps and release the left button
    const dragBy = async ([x, y], dx, dy) => {
      await page.call("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1, buttons: 1 });
      for (let i = 1; i <= 5; i++) await page.call("Input.dispatchMouseEvent",
        { type: "mouseMoved", x: x + dx * i / 5, y: y + dy * i / 5, button: "left", buttons: 1 });
      await page.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: x + dx, y: y + dy, button: "left", clickCount: 1 });
    };
    await dragBy(geo.bar, 120, 60);
    await dragBy([geo.grip[0] + 120, geo.grip[1] + 60], 100, 80);

    const after = await page.evaluate(`(() => {
      const w = ${W};
      return [parseFloat(w.closest('scv-item').style.left), parseFloat(w.closest('scv-item').style.top), w.dataset.xSize];
    })()`);
    assert.deepEqual(after, [geo.left + 120, geo.top + 60, "740 500"]);

    // the move is one undo step on the board
    await page.evaluate(`${F}.querySelector('scv-patchbay').undo()`);
    assert.deepEqual(await page.evaluate(`[parseFloat(${W}.closest('scv-item').style.left), parseFloat(${W}.closest('scv-item').style.top)]`), [geo.left, geo.top]);

    // leaving right after an edit asks nothing; the shelf lists only the parent
    await page.evaluate(`location.hash = '#studio/drafts'`);
    await page.waitFor(`!document.getElementById('studio-view').hidden && document.querySelectorAll('#board-grid .board-card').length === 1`);
    assert.equal(await page.evaluate(`!!document.querySelector('dialog.studio-dialog[open]')`), false);

    // back on the board, the window opens the same child, patch running
    await page.evaluate(`document.getElementById('board-frame').__stale = true; location.hash = '#board/${parent}'`);
    await page.waitFor(`!document.getElementById('board-frame').__stale`);
    await page.waitFor(`${CF}?.documentElement?.dataset.xEditor === 'ready' && ${CF}.querySelectorAll('scv-logic').length === 2`, { timeout: 20000 });
    assert.equal(await page.evaluate(`${W}.dataset.xBoard`), id);

    // ports: window-in and window-out nodes inside the child become wireable ports on the window; values cross both ways
    await page.evaluate(`(() => {
      const d = ${CF}, pb = d.querySelector('scv-patchbay');
      const mk = (t, x, y, v) => {
        const n = d.createElement('scv-logic'); n.dataset.type = t; if (v) n.setAttribute('value', v); n.style.left = x + 'px';
        n.style.top = y + 'px'; pb.append(n);
        return n;
      };
      const i = mk('window-in', 60, 200, 'tick'), acc = mk('accumulator', 220, 200), o = mk('window-out', 380, 200, 'count');
      setTimeout(() => { pb.wire(i, acc); pb.wire(acc, o); }, 100);
      return 1;
    })()`);

    const port = (key) => `[...${W}.children].find((c) => c.dataset.xPort === '${key}')`;
    await page.waitFor(`${port("in:tick")} && ${port("out:count")}`);
    await page.evaluate(`(() => { const pb = ${F}.querySelector('scv-patchbay'), d = ${F};
      const clock = d.createElement('scv-logic'); clock.dataset.type = 'clock'; clock.style.left = '40px'; clock.style.top = '40px'; pb.append(clock);
      const it = d.createElement('scv-item'); it.style.left = '40px'; it.style.top = '200px'; it.innerHTML = '<b data-scv-id="sink">sink</b>'; pb.append(it);
      window.__got = []; it.firstElementChild.addEventListener('scv-receive', (e) => window.__got.push(e.detail));
      setTimeout(() => { pb.wire(clock, ${port("in:tick")}); pb.wire(${port("out:count")}, it.firstElementChild); }, 100); return 1; })()`);
    await page.waitFor(`window.__got.filter((v) => typeof v === 'number').length >= 2`, { timeout: 8000 });

    const got = await page.evaluate(`window.__got.filter((v) => typeof v === 'number')`);
    assert.ok(got[1] > got[0], "counts come back out of the window: " + JSON.stringify(got));
    await until(() => /data-x-port="in:tick"[^>]*data-scv-receives|data-scv-receives="[^"]*"[^>]*data-x-port="in:tick"/.test(file(parent)),
      "the wired port saved in the parent");

    // after leaving and reopening the board, the saved ports and their wiring carry values again
    await page.evaluate(`location.hash = '#studio/drafts'`);
    await page.waitFor(`!document.getElementById('studio-view').hidden`);
    await page.evaluate(`document.getElementById('board-frame').__stale = true; location.hash = '#board/${parent}'`);
    await page.waitFor(`!document.getElementById('board-frame').__stale`);
    await page.waitFor(`${CF}?.documentElement?.dataset.xEditor === 'ready' && ${F}.querySelector('[data-scv-id=sink]')`, { timeout: 20000 });
    await page.evaluate(`(() => {
      window.__again = [];
      ${F}.querySelector('[data-scv-id=sink]').addEventListener('scv-receive', (e) => window.__again.push(e.detail));
      return 1;
    })()`);
    await page.waitFor(`window.__again.filter((v) => typeof v === 'number').length >= 2`, { timeout: 8000 });

    // renaming a wired port's node renames the port in place, wiring kept, values still flowing
    await page.evaluate(`${CF}.querySelector('scv-logic[data-type="window-out"]').setAttribute('value', 'total')`);
    await page.waitFor(`${port("out:total")}?.hasAttribute('data-scv-emits') && !${port("out:count")} && ${port("out:total")}.textContent === 'total'`);
    await page.evaluate(`(() => {
      window.__renamed = [];
      ${F}.querySelector('[data-scv-id=sink]').addEventListener('scv-receive', (e) => window.__renamed.push(e.detail));
      return 1;
    })()`);
    await page.waitFor(`window.__renamed.filter((v) => typeof v === 'number').length >= 1`, { timeout: 8000 });

    // a new port node gets a port of its own, unwired
    await page.evaluate(`(() => {
      const d = ${CF}, n = d.createElement('scv-logic');
      n.dataset.type = 'window-out';
      n.setAttribute('value', 'extra');
      n.style.left = '380px';
      n.style.top = '320px';
      d.querySelector('scv-patchbay').append(n);
      return 1;
    })()`);
    await page.waitFor(`${port("out:extra")} && !${port("out:extra")}.hasAttribute('data-scv-emits')`);

    // deleting a wired port's node keeps the port, marked missing
    await page.evaluate(`${CF}.querySelector('scv-logic[data-type="window-in"]').remove()`);
    await page.waitFor(`${port("in:tick")}?.hasAttribute('data-x-missing') && ${port("in:tick")}.hasAttribute('data-scv-receives')`);

    // dive opens the child in the studio
    await page.evaluate(`${W}.shadowRoot.querySelector('[data-x-dive]').click()`);
    await page.waitFor(`${F}?.querySelector('meta[name=editor-board]')?.content === '${id}' && ${F}.documentElement?.dataset.xEditor === 'ready'`,
      { timeout: 20000 });

    // purging the parent takes the child with it
    await fetch(studio.url + "/api/boards?ids=" + parent, { method: "DELETE" });
    assert.ok(!fs.existsSync(path.join(game, "project", "boards", id + ".html")));
    assert.deepEqual(page.errors.filter((e) => !/404|Failed to load resource/.test(e)), []);
  } finally {
    await browser.close();
    await studio.close();
  }
});