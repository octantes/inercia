// one of two tabs: they find each other over broadcast, keep a value in the url, and the hidden one pauses its loop

import { createBroadcast } from "../../services/webapi/brdcast.js";
import { createUrlState } from "../../services/webapi/urlstat.js";
import { createLifecycle } from "../../services/webapi/lifecyc.js";
import { createOrchestrator } from "../../control/orchstr.js";

// start the tab's services and leave them on the window for the test to read
export default async function ({ params }) {
  const tabs = createBroadcast({ name: "chrome-tabs" });
  const url = createUrlState({ defaults: { at: [0, 0] } });

  if (params.get("place")) url.set({ at: params.get("place").split(",").map(Number) });

  const orchestrator = createOrchestrator({ update: () => {}, render: () => {} });
  const lifecycle = createLifecycle({ orchestrator });
  orchestrator.start();
  window.__tabs = { tabs, url, lifecycle, orchestrator };

  return { id: tabs.id };
}