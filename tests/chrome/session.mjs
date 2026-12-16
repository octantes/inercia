// one server and one browser per browser suite; runCase drives the stage page

import { before, after } from "node:test";
import { launchBrowser, findChrome } from "./driver.mjs";

// the skip reason for browser suites when no chromium-family binary exists, else false
export const noBrowser = findChrome() ? false : "no chromium-family browser found; set CHROME_PATH";
import { startServer } from "../../serve.mjs";

// start the server and browser before a suite and tear both down after; call inside a describe
export function useBrowser() {
  const session = {};

  before(async () => {
    session.server = await startServer({ allowTests: true });
    session.browser = await launchBrowser();
  });
  after(async () => {
    await session.browser?.close();
    await session.server?.close();
  });

  // open a fresh page on a stage case and wait for its result
  session.runCase = async (name, query = {}, { timeout = 20000 } = {}) => {
    const page = await session.browser.newPage();
    const search = new URLSearchParams({ case: name, ...query });
    await page.goto(session.server.url + "/tests/chrome/stage.html?" + search);
    const result = await page.waitFor("window.__result", { timeout });
    return { page, result };
  };

  // open a fresh page on any served path
  session.open = async (path) => {
    const page = await session.browser.newPage();
    await page.goto(session.server.url + path);
    return page;
  };
  return session;
}

// fraction of sampled pixels in a screenshot region that pass a predicate
export function coverage(shot, predicate, { x0 = 0, y0 = 0, x1 = shot.width, y1 = shot.height, step = 8 } = {}) {
  let hit = 0, total = 0;

  for (let y = y0; y < y1; y += step) {
    for (let x = x0; x < x1; x += step) {
      total += 1;
      if (predicate(shot.at(x, y))) hit += 1;
    }
  }

  return total ? hit / total : 0;
}