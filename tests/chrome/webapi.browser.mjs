import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { useBrowser, noBrowser } from "./session.mjs";

describe("the web layer in chromium", { skip: noBrowser }, () => {
  const session = useBrowser();

  test("compute agrees between webgpu and cpu, overlays anchor, and the worker registers", async (t) => {
    const { page, result } = await session.runCase("webapi", {});
    assert.equal(result.ok, true, result.error);

    const d = result.data;
    const snap = JSON.stringify(d);
    assert.equal(d.length, 1000);
    assert.ok(d.maxDiff < 1e-3, "gpu and cpu agree: " + snap);
    assert.deepEqual(d.sample, [9, 5.5, 1502.5]);

    if (d.gpuBackend === "webgpu") assert.equal(d.gpuRuns, 1, snap);
    else t.diagnostic("compute fell back to the cpu: " + snap);

    assert.equal(d.placed, 1);
    assert.equal(d.transform, "translate(400px, 200px) translate(-50%, -50%)");
    assert.equal(d.swState, "ready", snap);
    assert.ok(d.swScope.endsWith("/"), snap);
    assert.deepEqual(page.errors, []);
    assert.deepEqual(page.warnings, []);
  });

  test("once a controlled load has run, a page boots with the network off", async () => {
    const { page } = await session.runCase("offline");
    await page.waitFor("navigator.serviceWorker.controller !== null");

    const url = session.server.url + "/tests/chrome/stage.html?case=offline";
    await page.goto(url);
    await page.waitFor("window.__result");
    await page.call("Network.enable");
    await page.call("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await page.goto(url);

    const result = await page.waitFor("window.__result");
    assert.equal(result.ok, true, result.error);
    assert.equal(result.data.online, false);
    assert.equal(result.data.controlled, true, "the cached page and modules booted through the worker");
    await page.call("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await page.evaluate("navigator.serviceWorker.getRegistrations().then((rs) => Promise.all(rs.map((r) => r.unregister())))");
  });

  test("two tabs find each other, the url keeps a place, and the tab behind pauses its loop", async () => {
    const { page: a, result: ra } = await session.runCase("twotabs", { place: "1,1.5" });
    const { page: b, result: rb } = await session.runCase("twotabs");
    assert.equal(ra.ok && rb.ok, true, ra.error ?? rb.error);
    await a.waitFor(`__tabs.tabs.peers.includes(${JSON.stringify(rb.data.id)})`);
    assert.equal(await b.evaluate(`__tabs.tabs.peers.includes(${JSON.stringify(ra.data.id)})`), true);
    assert.equal(await a.evaluate("__tabs.tabs.leader === [__tabs.tabs.id, ...__tabs.tabs.peers].sort()[0]"), true);
    await a.waitFor("location.search.includes('at=')");
    assert.deepEqual(await a.evaluate("__tabs.url.get('at')"), [1, 1.5]);
    assert.equal(await a.evaluate("__tabs.lifecycle.state"), "hidden", "the tab behind is hidden");
    assert.equal(await a.evaluate("__tabs.orchestrator.stats().clock.paused"), true, "and its loop is paused");
    assert.ok(["active", "passive"].includes(await b.evaluate("__tabs.lifecycle.state")), "the tab in front runs");

    for (const page of [a, b]) assert.deepEqual(page.errors, []);
  });
});