// the tools' headers in a real browser: one height for every bar, and its text optically centred on it
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser, findChrome } from "inercia/testing/driver.mjs";
import { startEditor } from "../../server/server.mjs";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixture-game");
const TOOLS = ["asset", "attached", "behaviour", "errors", "inspect", "instance", "lights", "play", "rooms", "store", "timeline", "window"];

test("every tool's bar is one height, and each line of text in it centres its lowercase band on the bar", { skip: !findChrome() && "no chromium",
  timeout: 60000 }, async () => {
  const game = fs.mkdtempSync(path.join(os.tmpdir(), "editor-look-"));
  fs.cpSync(FIXTURE, game, { recursive: true });
  const studio = await startEditor({ game });
  const browser = await launchBrowser();

  try {
    const page = await browser.newPage({ width: 1600, height: 1000 });
    await page.goto(studio.url + "/board");
    await page.waitFor("document.documentElement.dataset.xEditor === 'ready'");
    await page.evaluate(`${JSON.stringify(TOOLS)}.forEach((n, i) =>
      editor.pb.import('<scv-item><scv-inercia-' + n + ' data-scv-id="t' + i + '"></scv-inercia-' + n + '></scv-item>', { at: { x: 40, y: 40 + i * 60 } }))`);
    await page.waitFor(`${JSON.stringify(TOOLS)}.every((n) => document.querySelector('scv-inercia-' + n)?.shadowRoot?.querySelector('.bar'))`);

    // trimmed (ex to alphabetic), a piece's box is its lowercase band: its middle against the bar's content middle
    const off = await page.evaluate(`${JSON.stringify(TOOLS)}.flatMap((n) => {
      const bar = document.querySelector('scv-inercia-' + n).shadowRoot.querySelector('.bar'), r = bar.getBoundingClientRect(), s = getComputedStyle(bar);
      const mid = r.top + parseFloat(s.borderTopWidth) + (r.height - parseFloat(s.borderTopWidth) - parseFloat(s.borderBottomWidth)) / 2;
      const scale = r.height / bar.offsetHeight;
      const pieces = [...bar.querySelectorAll(':scope > b, :scope > span, :scope > label > span')]
        .filter((e) => e.textContent.trim() && e.getBoundingClientRect().height);
      return [...(bar.offsetHeight === 33 ? [] : [n + ' bar is ' + bar.offsetHeight + 'px']),
        ...pieces.filter((e) => { const q = e.getBoundingClientRect(), t = getComputedStyle(e);
          const trimmed = t.textBoxTrim === 'trim-both' && t.textBoxEdge === 'ex alphabetic';
          return !trimmed || Math.abs((q.top + q.height / 2 - mid) / scale) > 0.75; })
          .map((e) => n + ': "' + e.textContent.trim() + '" is not trimmed to its band and centred')];
    })`);
    assert.deepEqual(off, []);
  } finally {
    await browser.close();
    await studio.close();
    fs.rmSync(game, { recursive: true, force: true });
  }
});