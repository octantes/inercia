// the browser tier's service worker: the engine's network-first cache, for the offline and web cases

import { installCache } from "../../services/webapi/swcache.js";

installCache(self, { version: "chrome", precache: ["./stage.html", "./stage.js"] });