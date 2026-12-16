import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { useBrowser, noBrowser } from "./session.mjs";

describe("the landing page in chromium", { skip: noBrowser }, () => {
  const session = useBrowser();

  test("the showcase states the thesis over one setup frame, and nothing is logged", async () => {
    const page = await session.open("/");
    await page.waitFor("document.querySelector('.screen.ready') !== null");

    assert.equal(await page.evaluate("document.querySelector('h1').textContent"), "The Web is a Games Platform");
    assert.equal(await page.evaluate("document.querySelectorAll('canvas').length"), 1);
    assert.equal(await page.evaluate("document.querySelector('.stage .caption').textContent"), "npm install inercia - WebGL2, WebGPU, Canvas2D");
    assert.deepEqual(page.errors, []);
    assert.deepEqual(page.warnings, []);
  });

  test("the engine draws the setup frame's pyramid", async () => {
    const page = await session.open("/");
    await page.waitFor("document.querySelector('.screen.ready') !== null");
    await new Promise((resolve) => setTimeout(resolve, 1500));              // the engine boots and draws

    const box = await page.evaluate("JSON.stringify(document.getElementById('cover-triangle').getBoundingClientRect())").then(JSON.parse);
    const shot = await page.screenshot();

    let lit = 0;

    // count the glass's bright edges over the frame, every second pixel
    for (let y = Math.ceil(box.y); y < box.y + box.height; y += 2) {
      for (let x = Math.ceil(box.x); x < box.x + box.width; x += 2) {
        const [r, g, b] = shot.at(x, y);
        if (r + g + b > 200) lit++;
      }
    }

    assert.ok(lit > 30, "the pyramid's edges stand out from the dark: " + lit);
  });

  test("where neither webgl2 nor webgpu exists, a still of the scene stands in for the canvas, framed where the pyramid would be", async () => {
    const page = await session.browser.newPage();
    await page.call("Page.addScriptToEvaluateOnNewDocument", { source: `
      const get = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, options) { return /webgl|webgpu/.test(type) ? null : get.call(this, type, options); };
      Object.defineProperty(navigator, "gpu", { get: () => undefined });` });
    await page.goto(session.server.url + "/");
    await page.waitFor("document.querySelector('#cover-still img')?.complete === true");

    const frame = await page.evaluate(`JSON.stringify({
      canvas: getComputedStyle(document.getElementById('cover-triangle')).display,
      still: document.querySelector('#cover-still img').getBoundingClientRect(),
      above: document.getElementById('launch-docs').getBoundingClientRect().bottom,
      below: document.querySelector('.caption').getBoundingClientRect().top,
    })`).then(JSON.parse);

    assert.equal(frame.canvas, "none");
    assert.ok(frame.still.width > 0 && frame.still.top < frame.below && frame.still.bottom > frame.above, "the still covers the slot");
    assert.deepEqual(page.errors, []);
  });

  test("a drag turns the pyramid by hand, and a hand that stops before letting go leaves it still", async () => {
    const page = await session.open("/");
    await page.waitFor("document.querySelector('.screen.ready') !== null");
    await new Promise((resolve) => setTimeout(resolve, 1500));

    const box = await page.evaluate("JSON.stringify(document.getElementById('cover-triangle').getBoundingClientRect())").then(JSON.parse);
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    const buttons = (type) => (type === "mouseReleased" ? 0 : 1);

    // each event carries its own time, so the hand's speed does not hang on how fast the headless browser draws
    const start = Date.now() / 1000;
    const mouse = (type, dx, ms) => page.call("Input.dispatchMouseEvent", {
      type, x: x + dx, y, button: "left", buttons: buttons(type), clickCount: 1, timestamp: start + ms / 1000,
    });
    const yaw = async () => Number(await page.evaluate("document.getElementById('cover-triangle').dataset.yaw"));

    // drag, then read the turn twice while the pyramid is left alone
    const before = await yaw();

    await mouse("mousePressed", 0, 0);

    for (let dx = 20; dx <= 160; dx += 20) await mouse("mouseMoved", dx, dx);

    await mouse("mouseReleased", 160, 160 + 200);             // the hand stops a while, then lets go
    await new Promise((resolve) => setTimeout(resolve, 300));

    const held = await yaw();

    await new Promise((resolve) => setTimeout(resolve, 400));

    assert.ok(Math.abs(held - before - 1.6) < 0.3, "160 px of drag turned it about 1.6 rad: " + before + " to " + held);
    assert.equal(await yaw(), held, "left alone, it holds still before turning on its own again");
    assert.deepEqual(page.errors, []);
  });

  test("a flick keeps the pyramid turning with the speed the hand gave it", async () => {
    const page = await session.open("/");
    await page.waitFor("document.querySelector('.screen.ready') !== null");
    await new Promise((resolve) => setTimeout(resolve, 1500));

    const box = await page.evaluate("JSON.stringify(document.getElementById('cover-triangle').getBoundingClientRect())").then(JSON.parse);
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    const buttons = (type) => (type === "mouseReleased" ? 0 : 1);

    // each event carries its own time, so the hand's speed does not hang on how fast the headless browser draws
    const start = Date.now() / 1000;
    const mouse = (type, dx, ms) => page.call("Input.dispatchMouseEvent", {
      type, x: x + dx, y, button: "left", buttons: buttons(type), clickCount: 1, timestamp: start + ms / 1000,
    });
    const yaw = async () => Number(await page.evaluate("document.getElementById('cover-triangle').dataset.yaw"));

    // a quick drag let go while still moving, then the turn read twice
    await mouse("mousePressed", 0, 0);

    for (let dx = 20; dx <= 160; dx += 20) await mouse("mouseMoved", dx, dx);   // 20 px every 20 ms

    await mouse("mouseReleased", 160, 165);
    await new Promise((resolve) => setTimeout(resolve, 200));

    const first = await yaw();

    await new Promise((resolve) => setTimeout(resolve, 400));

    const second = await yaw();
    assert.ok(second - first > 0.5, "let go while moving, it keeps turning the same way: " + first + " to " + second);
    assert.deepEqual(page.errors, []);
  });

  test("at #prism the light under a flat edge fades without ghost copies of the line", async () => {
    const page = await session.browser.newPage({ width: 1280, height: 800 });
    await page.goto(session.server.url + "/#prism");
    await page.waitFor("document.getElementById('cover-triangle').dataset.yaw !== undefined");
    await new Promise((resolve) => setTimeout(resolve, 1000));

    // turn it square to the view and tip it forward, so the base's front edge lies flat across the screen
    const buttons = (type) => (type === "mouseReleased" ? 0 : 1);
    const mouse = (type, x, y) => page.call("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: buttons(type), clickCount: 1 });
    await mouse("mousePressed", 640, 400);
    for (let i = 1; i <= 10; i++) await mouse("mouseMoved", 640 - 5 * i, 400 + 3 * i);
    await mouse("mouseReleased", 590, 430);
    await new Promise((resolve) => setTimeout(resolve, 600));

    // brightness down a column from the edge: once past the line it only falls, give or take vapor and dither
    const shot = await page.screenshot();
    const column = [];

    // each row averaged over 16 pixels, one period of the ordered dither, so its pattern does not read as a climb
    const at = (y) => { let sum = 0; for (let x = 632; x < 648; x++) sum += shot.at(x, y).slice(0, 3).reduce((a, b) => a + b) / 3; return sum / 16; };
    for (let y = 628; y < 688; y++) column.push(at(y));
    const edge = column.indexOf(Math.max(...column));
    assert.ok(column[edge] > 120 && edge < 30, "the edge lies in the column, near its top: " + column.map(Math.round).join(" "));

    let low = column[edge], climb = 0;
    for (const v of column.slice(edge + 2)) { climb = Math.max(climb, v - low); low = Math.min(low, v); }

    assert.ok(climb < 8, "no ghost line below the edge, brightness climbs back by " + climb.toFixed(1) + ": " + column.map(Math.round).join(" "));
    assert.deepEqual(page.errors, []);
  });

  test("on a phone screen nothing spills sideways", async () => {
    const page = await session.browser.newPage({ width: 390, height: 760 });
    await page.goto(session.server.url + "/");
    await page.waitFor("document.querySelector('.screen.ready') !== null");
    assert.equal(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
    assert.deepEqual(page.errors, []);
    assert.deepEqual(page.warnings, []);
  });

  test("the docs open on their overview, list every domain, link a capability to its factory, and find a method", async () => {
    const page = await session.open("/");
    await page.waitFor("document.querySelector('.screen.ready') !== null");
    await page.evaluate("document.getElementById('launch-docs').click()");
    await page.waitFor("document.querySelectorAll('#docs-list .tab .count').length === 12");

    assert.equal(await page.evaluate("document.querySelector('.screen').hidden"), true, "the showcase steps aside");
    assert.equal(await page.evaluate("document.getElementById('docs-title').textContent"), "True Independence");
    assert.match(await page.evaluate("document.getElementById('docs-files').textContent"), /\d+ files in \d+ domains/, "it counts what it holds");
    assert.match(await page.evaluate("document.querySelector('[data-version]').textContent"), /^\d+\.\d+\.\d+$/, "it names the version");
    await page.evaluate("location.hash = '#docs/systems/camrig'");
    await page.waitFor("document.getElementById('doc-camrig') !== null");

    const link = await page.evaluate("document.querySelector('#doc-camrig .doc-graph a.node-box')?.getAttribute('href')");
    assert.equal(link, "#docs/systems/camera", "the camera capability leads to the camera's own section");
    await page.evaluate("(() => { const s = document.getElementById('docs-search'); s.value = 'lookat'; s.dispatchEvent(new Event('input')); return 1; })()");
    assert.match(await page.evaluate("document.getElementById('docs-files').textContent"), /camera\.lookAt\(target, up = \[0, 1, 0\]\)/);

    // a method has its own address, marked when opened, and a link to the line it is written on
    await page.evaluate("location.hash = '#docs/systems/camera/lookAt'");
    await page.waitFor("document.getElementById('doc-camera-lookAt')?.classList.contains('hit') === true");
    await page.waitFor("/#L\\d+$/.test(document.querySelector('a.doc-line[data-call=lookAt]').href)");
    await page.evaluate("location.hash = '#docs/setup'");
    await page.waitFor("document.getElementById('docs-title').textContent === 'Setup'");
    await page.evaluate("location.hash = ''");
    await page.waitFor("!document.querySelector('.screen').hidden");
    assert.deepEqual(page.errors, []);
    assert.deepEqual(page.warnings, []);
  });

  test("on a phone screen the docs fill the screen above the showcase", async () => {
    const page = await session.browser.newPage({ width: 390, height: 760 });
    await page.goto(session.server.url + "/#docs/control");
    await page.waitFor("document.querySelectorAll('.doc-file').length > 0");

    const hit = await page.evaluate("document.elementFromPoint(195, 200)?.closest('#docs-view') !== null");
    assert.equal(hit, true, "the docs view is what a tap lands on");

    // the bar shows up to three tabs around the open one, and an arrow opens the next
    const shown = "[...document.querySelectorAll('#docs-list .tab')].filter((t) => !t.hidden).length";
    assert.ok(await page.evaluate(shown) <= 3, "the bar shows at most three tabs");
    await page.evaluate("document.querySelector('.rail-arrow[data-step=\"1\"]').click()");
    await page.waitFor("location.hash === '#docs/systems'");
    assert.deepEqual(page.errors, []);
  });
});