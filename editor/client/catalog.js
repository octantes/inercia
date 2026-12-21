// catalog is the list of the editor's tools: what boot registers on every board and the library offers
// owns tool names, their one-line descriptions and their authoring files

// CONTRACT: CATALOG -> [{ source, tag?, node?, title, about }]; SOURCES -> [source]

// INVARIANTS
// every tool is one authoring file under client/; a component entry names its tag, a node entry its node type
// the order here is the library's order: the authoring loop from world to play, then checks and history

export const CATALOG = [
  { source: "components/world.html", tag: "scv-inercia-world", title: "world", about: "sun, ambient light and background for every level" },
  { source: "components/rooms.html", tag: "scv-inercia-rooms", title: "rooms", about: "floor plan: draw rooms, doors, corners" },
  { source: "components/props.html", tag: "scv-inercia-props", title: "props", about: "solid boxes on the plan: size, colour, turn" },
  { source: "components/triggers.html", tag: "scv-inercia-triggers", title: "triggers", about: "volumes on the plan that fire events when something enters" },
  { source: "components/placed.html", tag: "scv-inercia-placed", title: "characters",
    about: "characters placed in a level: who, where, facing; each its own copy of its behaviours" },
  { source: "components/lights.html", tag: "scv-inercia-lights", title: "lights", about: "point and spot lights: colour, reach, cone" },
  { source: "components/cameras.html", tag: "scv-inercia-cameras", title: "cameras", about: "viewpoints; the one named player is the start" },
  { source: "components/instance.html", tag: "scv-inercia-instance", title: "instance",
    about: "one instance file's live values (a character's feel, a rig's framing), tuned while playing" },
  { source: "components/attached.html", tag: "scv-inercia-attached", title: "attached",
    about: "the behaviours one character or level runs: open, attach, detach, make new" },
  { source: "components/inspect.html", tag: "scv-inercia-inspect", title: "inspect",
    about: "the selected node of a behaviour board: its values with pickers, what its ports carry" },
  { source: "components/behaviour.html", tag: "scv-inercia-behaviour", title: "behaviour",
    about: "the bar of a behaviour board: its nodes and wires kept as behaviours/<name>.json" },
  { source: "components/timeline.html", tag: "scv-inercia-timeline", title: "timeline",
    about: "one timeline: values eased over seconds and cued events, scrubbed and played in the game" },
  { source: "components/store.html", tag: "scv-inercia-store", title: "store", about: "the running game's store, live: every key, set from here to test" },
  { source: "components/asset.html", tag: "scv-inercia-asset", title: "asset", about: "one asset of the project: seen or heard, where it came from, what uses it" },
  { source: "components/play.html", tag: "scv-inercia-play", title: "play", about: "the game from the project, reloading on change" },
  { source: "components/window.html", tag: "scv-inercia-window", title: "window", about: "a board of its own floating here: one behaviour or concern per window" },
  { source: "components/errors.html", tag: "scv-inercia-errors", title: "errors", about: "game errors, project checks and conflicts" },
  { source: "components/status.html", tag: "scv-inercia-status", title: "status", about: "saving, uncommitted files, commits" },
  { source: "nodes/window-in.html", node: "window-in", title: "window in", about: "a named input of this board, a port on the window holding it" },
  { source: "nodes/window-out.html", node: "window-out", title: "window out", about: "a named output of this board, a port on the window holding it" },
  { source: "nodes/value.html", node: "project-value", title: "value node", about: "one key of a project json file, as a wire" },
];

export const SOURCES = CATALOG.map((t) => t.source);