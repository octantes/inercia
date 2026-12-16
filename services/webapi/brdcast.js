// brdcast is the same-origin tab service; tabs of one game share messages, know each other, and agree on one leader
// owns one BroadcastChannel, this tab's id, and the peer set

// CONTRACT: createBroadcast(options) -> { id, post, on, peers, leader, isLeader, stats, onReport, reports, dispose,
//   disposed }

// INVARIANTS
// a listener that throws is isolated, so the others still run, and reported as callback with the message type
// saying bye on close may fail once the channel is gone; that is not a failure worth reporting
// messages are { type, data, from }; post never delivers to its own tab
// a new tab says hello, every peer answers here, and dispose says bye, so peers holds the other live tabs
// a tab that dies without bye stays in peers until a heartbeat (when given) times it out after three silent beats
// leader is the lowest id among this tab and its peers; every tab computes the same leader from the same peer set
// post after dispose sends nothing
// on(type, callback) receives (data, from); "*" receives every message; a throwing callback never breaks the rest
// onPeers fires { peers, leader } after each join and leave

import { defineFactory, finishApi, reporter } from "../../control/factory.js";

const CONTROL = new Set(["hello", "here", "bye", "beat"]);

// create a tab channel
export function createBroadcast(options) {

  options ??= {};

  const report = reporter("brdcast");
  const name = options.name ?? "inercia";
  const Channel = options.Channel ?? globalThis.BroadcastChannel;
  if (typeof Channel !== "function") throw new TypeError("BroadcastChannel is unavailable");

  const id = options.id ?? Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  const channel = new Channel(name);

  // handlers, the peers heard and the traffic
  const handlers = new Map();
  const peers = new Map();                       // id -> last heard ms
  const now = options.now ?? (() => Date.now());

  let sent = 0, received = 0;
  let timer = null;
  let closed = false;

  // send a raw message
  function send(type, data) {
    channel.postMessage({ type, data, from: id });
    sent += 1;
  }

  // the lowest id among this tab and its peers
  function leader() {
    let best = id;
    for (const peer of peers.keys()) if (peer < best) best = peer;
    return best;
  }

  // tell peer listeners about a membership change
  function changed() {
    const event = { peers: [...peers.keys()].sort(), leader: leader() };
    for (const callback of [...(handlers.get("peers") ?? [])]) {
      try { callback(event); } catch (error) { report.error("callback", error, { type: "peers" }); }
    }
  }

  // route one incoming message
  function onMessage(event) {
    const message = event?.data;
    if (!message || typeof message.type !== "string" || message.from === id) return;

    received += 1;

    const known = peers.has(message.from);

    if (message.type === "bye") {
      if (peers.delete(message.from)) changed();
      return;
    }

    peers.set(message.from, now());

    if (message.type === "hello") send("here");
    if (!known) changed();
    if (CONTROL.has(message.type)) return;

    // listeners are copied first, so one that subscribes or unsubscribes mid-dispatch changes only the next message
    for (const callback of [...(handlers.get(message.type) ?? [])]) {
      try { callback(message.data, message.from); } catch (error) { report.error("callback", error, { type: message.type }); }
    }

    for (const callback of [...(handlers.get("*") ?? [])]) {
      try { callback(message); } catch (error) { report.error("callback", error, { type: "*" }); }
    }
  }

  if (typeof channel.addEventListener === "function") channel.addEventListener("message", onMessage);
  else channel.onmessage = onMessage;

  // drop peers silent for three beats
  function sweep() {
    send("beat");
    const limit = now() - options.heartbeat * 3;

    let dropped = false;
    for (const [peer, heard] of peers) if (heard < limit) { peers.delete(peer); dropped = true; }
    if (dropped) changed();
  }

  if (options.heartbeat > 0) timer = setInterval(sweep, options.heartbeat);

  // post a message to every other tab
  function post(type, data) {
    if (typeof type !== "string" || type === "" || CONTROL.has(type) || type === "peers") throw new TypeError("type must be a non-reserved string");
    if (closed) return;
    send(type, data);
  }

  // listen for a message type, "*" for all, or "peers" for membership; returns an unsubscribe -> () => void
  function on(type, callback) {
    if (typeof callback !== "function") throw new TypeError("on needs a function");
    if (!handlers.has(type)) handlers.set(type, new Set());
    handlers.get(type).add(callback);
    return () => handlers.get(type)?.delete(callback);
  }

  // report traffic and membership
  function stats() {
    return { id, peers: peers.size, leader: leader(), sent, received };
  }

  // say bye and close the channel
  function dispose() {
    closed = true;

    if (timer) clearInterval(timer);
    try { send("bye"); } catch {}
    if (typeof channel.removeEventListener === "function") channel.removeEventListener("message", onMessage);
    else channel.onmessage = null;

    channel.close?.();
    handlers.clear();
    peers.clear();
  }

  send("hello");

  const api = {
    id,                                               // this tab's id
    post,                                             // message every other tab
    on,                                               // listen by type
    get peers() { return [...peers.keys()].sort(); }, // other live tabs
    get leader() { return leader(); },                // the agreed leader id
    get isLeader() { return leader() === id; },       // whether this tab leads
    stats,                                            // traffic and membership
    dispose,                                          // leave the channel
  };

  return finishApi(api, options.signal, undefined, report);

}

defineFactory(createBroadcast, {
  name:    "brdcast",
  tier:    "service",
  summary: "messages, presence and one agreed leader across same-origin tabs",
  options: {
    name: {
      kind: "value",
      type: "string",
      default: "inercia",
      doc: "channel name"
    },
    id: {
      kind: "value",
      type: "string",
      doc: "this tab's id; random when absent"
    },
    heartbeat: {
      kind: "value",
      type: "number",
      doc: "beat interval in ms that times out silent peers"
    },
    Channel: {
      kind: "value",
      type: "function",
      doc: "channel constructor; default BroadcastChannel"
    },
    now: {
      kind: "hook",
      doc: "() -> ms clock for peer timeouts"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    },
  },
  methods: [
    "onReport",
    "post",
    "on",
    "stats",
    "dispose"
  ],
  values: [
    "reports",
    "id",
    "peers",
    "leader",
    "isLeader",
    "disposed"
  ],
  reports: [
    "callback"
  ]
});