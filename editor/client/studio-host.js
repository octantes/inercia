// studio-host is the editor's side of scavenger's studio-host contract: everything it changes in the studio
// owns the studio's storage calls, board ids, the board page the editor boots, generated pages and the rail's tabs

// CONTRACT: window.scvStudioHost (classic script, before scavenger's studio script) -> boards and library kept in the
//   project, boards opened on this origin with the editor booted, tabs and projects for the rail

// INVARIANTS
// the shelf lists top-level boards; a child board is reached through its window, or at #board/<id>
// nothing is kept in the browser: boards and library come from the server, read fresh on every ask
// a board record's blob is lazy until opened, so the shelf never loads their html
// a put sends html only when it changed: a real Blob, or another board's html on a duplicate
// board ids are readable slugs of the title, unique on the shelf, and name the file for good
// a board page gets the editor's head and an editor-board meta right after <head>, replacing any older copy
// the rail lists every registered project; this one is active, the others link to their own port
// an instance page (instance/<kind>/<id>) is generated from patchbay.html every time, never stored or shelved
// a kind with a tab lists its files as cards, and a card opens the instance page
// the first card makes a new one under a free name; nothing opens until a card is clicked
// a card's name renames it on click
// an instance's network page is generated and read-only: its factory node, and a reference node per shared instance
// factory node types live inline in that page, never in the library

(() => {
  // one json answer from the editor's server, or its error thrown
  const api = async (url, opts = {}) => {
    const res = await fetch(url, Object.assign({ cache: "no-store" }, opts));
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(out.error || res.statusText);
    return out;
  };

  // a board's html on demand
  const lazy = (id) => ({ type: "text/html", editor: id, text: async () => (await api("/api/boards/" + encodeURIComponent(id))).html || "" });

  // a shelf record from the server's board
  const recOf = (b) => {
    const r = Object.assign({}, b, { blob: b.html != null ? new Blob([b.html], { type: "text/html" }) : b.hasFile ? lazy(b.id) : null });
    delete r.html; delete r.hasFile;
    return r;
  };

  // the ids query of a bulk delete
  const ids = (list) => "?ids=" + list.map(encodeURIComponent).join(",");
  const info = api("/api/info").catch(() => ({}));

  // the kinds' rail tabs and cards
  // what each kind configures (factory, part, links) is editor/kinds.js, read when a page is generated
  const KINDS = [{
    id: "characters", label: "characters", create: { kind: "character", controller: {} },
    about: "characters are a body, the camera that follows it and the behaviours it runs - open one to author all three while it plays",
    thumb: (c) => bodyThumb(c),
    sub: (c) => "character" + (Number.isFinite(c?.controller?.maxSpeed) ? " · " + c.controller.maxSpeed + " m/s" : ""),
  }, {
    id: "levels", label: "levels", noun: "level", network: false, create: { wallHeight: 3, rooms: [], behaviours: [] },
    about: "levels are rooms, props, triggers, lights and cameras, and the behaviours they run - open one to build it while it plays",
    thumb: (l) => levelThumb(l),
    sub: (l) => { const n = Array.isArray(l?.rooms) ? l.rooms.length : 0; return "level · " + n + (n === 1 ? " room" : " rooms"); },
  }, {
    id: "rigs", label: "rigs", tab: false, create: { kind: "rig", rig: {} },
    about: "rigs are the cameras that follow a character - open one to tune its framing live while you play",
    thumb: (r) => rigThumb(r),
    sub: (r) => "rig" + (typeof r?.target === "string" ? " · follows " + r.target : ""),
  }, {
    id: "behaviours", label: "behaviours", tab: false, graph: true,
    about: "behaviours are the game's logic, wired as nodes - each a draft until set to run", create: { kind: "behaviour", nodes: [], wires: [] },
    thumb: (b) => graphThumb(b),
    sub: (b) => { const n = Array.isArray(b?.nodes) ? b.nodes.length : 0; return "behaviour · " + n + (n === 1 ? " node" : " nodes"); },
  }, {
    id: "timelines", label: "timelines", noun: "timeline", network: false, create: { kind: "timeline", length: 4, loop: false, needs: [], tracks: [] },
    about: "timelines are values eased over seconds and events cued in time, played when their needs hold - open one to scrub it in the game",
    thumb: (t) => timelineThumb(t),
    sub: (t) => "timeline · " + (Number.isFinite(t?.length) ? t.length + " s" : "?") + (t?.loop ? " · loops" : ""),
  }];

  // what the editor knows about a kind (kinds.js), by its folder
  const kindOf = async (id) => (await import("/editor/kinds.js")).KINDS.find((k) => k.id === id);

  // the instance ids of a kind, from the project's files
  const instancesOf = async (kind) => (await api("/api/files")).files.map((f) => f.path ?? f).filter((p) => typeof p === "string" && p.startsWith(kind.id + "/")
    && p.endsWith(".json")).map((p) => p.slice(kind.id.length + 1, -5)).filter((n) => /^[\w-]+$/.test(n)).sort();

  // a node definition script, inline in a generated patchbay
  const nodeDef = (def) => '<script type="scv/node" data-scv-node>defineNode(' + JSON.stringify(def).replace(/</g, "\\u003c") + ');</' + 'script>';
  const OWNED_ICON = '<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M7 3.5 10.5 7 7 10.5 3.5 7z"/><path d="M7 6v2M6 7h2"/></svg>';
  const SHARED_ICON = '<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M3.5 7h3l4-3.5M6.5 7l4 3.5"/></svg>';

  // a factory network as markup: the instance's factory node, shared instances as references, linked ones as owned
  const networkOf = async (kind, data) => {
    const engine = await import("/inercia/index.js");
    const all = (await import("/editor/kinds.js")).KINDS;
    const manifest = engine[kind.factory].manifest;
    const caps = Object.entries(manifest.options).filter(([, o]) => o.kind === "capability");
    const refs = caps.filter(([k]) => typeof data?.refs?.[k] === "string").map(([k]) => ({ name: data.refs[k], channel: "net_" + data.refs[k] }));
    const links = Object.entries(kind.links ?? {}).filter(([key]) => typeof data?.[key] === "string").map(([key, other]) => {
      const lk = all.find((k) => k.id === other);
      return { name: data[key], kind: lk, manifest: engine[lk.factory].manifest, channel: "net_" + other + "_" + data[key] };
    });
    const values = Object.entries(data?.[kind.part] ?? {}).map(([k, v]) => k + " " + (Array.isArray(v) ? v.join(" ") : v)).join(", ");
    const types = new Map([["factory-" + manifest.name,
      nodeDef({ name: "factory-" + manifest.name, label: kind.factory + " (owned here): " + manifest.summary + (values ? ". values: " + values : ""),
      icon: OWNED_ICON, color: "var(--output)" })]]);
    for (const l of links) if (!types.has("factory-" + l.manifest.name)) types.set("factory-" + l.manifest.name,
      nodeDef({ name: "factory-" + l.manifest.name, label: l.kind.factory + " (its own " + l.kind.kind + " file): " + l.manifest.summary, icon: OWNED_ICON,
      color: "var(--output)" }));
    types.set("factory-shared",
      nodeDef({ name: "factory-shared", label: "a shared instance, defined once for the whole game and referenced here by name", placeholder: "instance name",
      inputType: "text", icon: SHARED_ICON, color: "var(--input)" }));
    const sources = [...links.map((l) => ({ type: "factory-" + l.manifest.name, name: l.name, channel: l.channel })),
      ...refs.map((r) => ({ type: "factory-shared", name: r.name, channel: r.channel }))];
    const left = sources.map((n,
      i) => `<scv-logic data-type="${n.type}" value="${n.name}" style="left: 80px; top: ${80 + i * 120}px;" data-scv-emits="${n.channel}"></scv-logic>`).join("");
    const owned = `<scv-logic data-type="factory-${manifest.name}" value="${kind.factory}" style="left: 380px; top: ${80
      + Math.max(0, sources.length - 1) * 60}px;" data-scv-receives="${sources.map((n) => n.channel).join(" ")}"></scv-logic>`;
    return [...types.values()].join("") + left + owned;
  };

  // a behaviour board: the engine's node types inline, the file's nodes wired, the bar above and the game beside
  const behaviourRec = async (id, name) => {
    const blank = await (await fetch("/scavenger/patchbay.html", { cache: "no-store" })).text();
    const data = await fetch("/api/file?path=" + encodeURIComponent("behaviours/" + name + ".json"),
      { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const { toBoard, nodeTypes } = await import("/editor/behaviours.js");
    const types = nodeTypes(await import("/inercia/index.js"));
    const safe = name.replace(/[^\w-]/g, "");

    // every behaviour of the project, for the use node each one is
    const ids = (await api("/api/files")).files.map((f) => f.path ?? f).map((p) => /^behaviours\/([\w-]+)\.json$/.exec(p)?.[1]).filter(Boolean);
    const library = Object.fromEntries(await Promise.all(ids.map(async (b) => [b,
      await fetch("/api/file?path=" + encodeURIComponent("behaviours/" + b + ".json"),
      { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null)])));
    const bar = `<scv-item style="left: 40px; top: -120px;" data-scv-id="behaviour"><scv-inercia-behaviour data-x-name="${safe}"></scv-inercia-behaviour>`
      + `</scv-item>`;
    const play = `<scv-item style="left: 1100px; top: -120px;" data-scv-id="play"><scv-inercia-play></scv-inercia-play></scv-item>`;
    const inspect = `<scv-item style="left: 1100px; top: 420px;" data-scv-id="inspect"><scv-inercia-inspect></scv-inercia-inspect></scv-item>`;
    const html = blank.replace(/(<scv-patchbay\b[^>]*>)/i, "$1" + toBoard(data ?? { nodes: [], wires: [] }, types, library, safe) + bar + play + inspect);
    const now = Date.now();

    return { id, title: safe + " (behaviour)", kind: "board", blob: new Blob([html], { type: "text/html" }), created: now, updated: now };
  };

  // an asset's page: the asset tool on it
  const assetRec = async (id, rel) => {
    const blank = await (await fetch("/scavenger/patchbay.html", { cache: "no-store" })).text();
    const safe = rel.replace(/[^a-z0-9_.\/-]/gi, "");
    const item = `<scv-item style="left: 40px; top: 40px;" data-scv-id="asset"><scv-inercia-asset data-x-path="assets/${safe}"></scv-inercia-asset></scv-item>`;
    const html = blank.replace(/(<scv-patchbay\b[^>]*>)/i, "$1" + item);
    const now = Date.now();

    return { id, title: safe.split("/").pop() + " (" + safe.split("/")[0] + ")", kind: "board", blob: new Blob([html], { type: "text/html" }), created: now,
      updated: now };
  };

  // a timeline's board: the timeline tool over the game it plays in
  const timelineRec = async (id, name) => {
    const blank = await (await fetch("/scavenger/patchbay.html", { cache: "no-store" })).text();
    const items = `<scv-item style="left: 40px; top: 40px;" data-scv-id="timeline"><scv-inercia-timeline data-x-name="${name}"></scv-inercia-timeline></scv-item>`
      + `<scv-item style="left: 40px; top: 520px;" data-scv-id="play"><scv-inercia-play></scv-inercia-play></scv-item>`
      + `<scv-item style="left: 760px; top: 520px;" data-scv-id="store"><scv-inercia-store></scv-inercia-store></scv-item>`;
    const html = blank.replace(/(<scv-patchbay\b[^>]*>)/i, "$1" + items);
    const now = Date.now();

    return { id, title: name + " (timeline)", kind: "board", blob: new Blob([html], { type: "text/html" }), created: now, updated: now };
  };

  // a level's board: its plan tools on its own files, the behaviours it runs, and the game in it
  const levelRec = async (id, name) => {
    const blank = await (await fetch("/scavenger/patchbay.html", { cache: "no-store" })).text();

    // one item on the board
    const at = (x, y, sid, inner) => `<scv-item style="left: ${x}px; top: ${y}px;" data-scv-id="${sid}">${inner}</scv-item>`;

    // one plan tool on this level's files
    const tool = (tag) => `<scv-inercia-${tag} data-x-level="${name}"></scv-inercia-${tag}>`;
    const items = [
      at(40, 40, "rooms", tool("rooms")),
      at(640, 40, "play", `<scv-inercia-play data-x-level="${name}"></scv-inercia-play>`),
      at(40, 620, "props", tool("props")),
      at(720, 620, "triggers", tool("triggers")),
      at(40, 1100, "lights", tool("lights")),
      at(720, 1100, "cameras", tool("cameras")),
      at(1400, 620, "characters", tool("placed")),
      at(1400, 40, "behaviours", `<scv-inercia-attached data-x-file="levels/${name}.json"></scv-inercia-attached>`),
      at(1400, 1100, "store", "<scv-inercia-store></scv-inercia-store>"),
    ].join("");
    const html = blank.replace(/(<scv-patchbay\b[^>]*>)/i, "$1" + items);
    const now = Date.now();

    return { id, title: name + " (level)", kind: "board", blob: new Blob([html], { type: "text/html" }), created: now, updated: now };
  };

  // a character's board: its tuner, its rig's tuner, the behaviours it runs, and the game running as it
  const characterRec = async (id, name, blank) => {
    const own = await fetch("/api/file?path=" + encodeURIComponent("characters/" + name + ".json"),
      { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);

    // its rig: the one it names, else one following it
    let rig = typeof own?.rig === "string" ? own.rig.replace(/[^a-z0-9_-]/gi, "") : "";

    if (!rig) {
      const rigs = (await api("/api/files")).files.map((f) => f.path ?? f).filter((p) => /^rigs\/[\w-]+\.json$/.test(p));
      for (const p of rigs) {
        const r = await fetch("/api/file?path=" + encodeURIComponent(p), { cache: "no-store" }).then((x) => (x.ok ? x.json() : null)).catch(() => null);
        if (r?.target === name) { rig = p.slice(5, -5); break; }
      }
    }

    // who else runs through its rig: none makes it this character's own
    const others = [];

    if (rig) {
      const chars = (await api("/api/files")).files.map((f) => f.path
        ?? f).filter((p) => /^characters\/[\w-]+\.json$/.test(p)).map((p) => p.slice(11, -5)).filter((n) => n !== name);
      for (const n of chars) {
        const c = await fetch("/api/file?path=" + encodeURIComponent("characters/" + n + ".json"),
          { cache: "no-store" }).then((x) => (x.ok ? x.json() : null)).catch(() => null);
        if (c?.rig === rig) others.push(n);
      }
    }

    const owner = others.length ? "shared rig · also " + others.join(", ") : "own rig";

    // one item on the board
    const at = (x, y, sid, inner) => `<scv-item style="left: ${x}px; top: ${y}px;" data-scv-id="${sid}">${inner}</scv-item>`;
    const items = [
      at(40, 40, "character", `<scv-inercia-instance data-x-kind="characters" data-x-name="${name}"></scv-inercia-instance>`),
      rig ? at(360, 40, "rig", `<scv-inercia-instance data-x-kind="rigs" data-x-name="${rig}" data-x-owner="${owner}"></scv-inercia-instance>`) : "",
      at(680, 40, "behaviours", `<scv-inercia-attached data-x-file="characters/${name}.json"></scv-inercia-attached>`),
      at(1000, 40, "play", `<scv-inercia-play data-x-character="${name}"${rig ? ` data-x-rig="${rig}"` : ""}></scv-inercia-play>`),
      at(1700, 40, "store", "<scv-inercia-store></scv-inercia-store>"),
    ].join("");
    const html = blank.replace(/(<scv-patchbay\b[^>]*>)/i, "$1" + items);
    const now = Date.now();

    return { id, title: name + " (character)", kind: "board", blob: new Blob([html], { type: "text/html" }), created: now, updated: now };
  };

  // the generated record of an instance page, or of its network (instance/<kind>/<id>/network)
  const instanceRec = async (id) => {
    const [, kindId, name, view] = id.split("/");
    if (kindId === "behaviours") return name && !view ? behaviourRec(id, name) : undefined;
    if (kindId === "assets") return name && !view ? assetRec(id, decodeURIComponent(name).replaceAll("~", "/")) : undefined;
    if (kindId === "levels") return name && !view ? levelRec(id, name.replace(/[^a-z0-9_-]/gi, "")) : undefined;
    if (kindId === "timelines") return name && !view ? timelineRec(id, name.replace(/[^a-z0-9_-]/gi, "")) : undefined;

    const kind = await kindOf(kindId);
    if (!kind || !name || (view && view !== "network")) return undefined;

    const blank = await (await fetch("/scavenger/patchbay.html", { cache: "no-store" })).text();

    if (view === "network") {
      const data = await fetch("/api/file?path=" + encodeURIComponent(kindId + "/" + name + ".json"),
        { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      const html = blank.replace(/(<scv-patchbay\b[^>]*>)/i, "$1" + await networkOf(kind, data));
      const now = Date.now();
      return { id, title: name + " network (" + kindId + ")", kind: "board", blob: new Blob([html], { type: "text/html" }), created: now, updated: now };
    }

    const safe = name.replace(/[^a-z0-9_-]/gi, "");
    if (kindId === "characters") return characterRec(id, safe, blank);

    const item = `<scv-item style="left: 40px; top: 40px;" data-scv-id="instance"><scv-inercia-instance data-x-kind="${kind.id}" data-x-name="${safe}">`
      + `</scv-inercia-instance></scv-item>`;

    // the game beside it, running this instance: a character as itself, a rig with the character it follows
    const own = await fetch("/api/file?path=" + encodeURIComponent(kindId + "/" + name + ".json"),
      { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const as = kindId === "rigs" ? ` data-x-rig="${safe}"`
      + (typeof own?.target === "string" ? ` data-x-character="${own.target.replace(/[^a-z0-9_-]/gi, "")}"` : "") : ` data-x-character="${safe}"`;
    const play = `<scv-item style="left: 380px; top: 40px;" data-scv-id="play"><scv-inercia-play${as}></scv-inercia-play></scv-item>`;
    const html = blank.replace(/(<scv-patchbay\b[^>]*>)/i, "$1" + item + play);
    const now = Date.now();

    return { id, title: name + " (" + kindId + ")", kind: "board", blob: new Blob([html], { type: "text/html" }), created: now, updated: now };
  };

  // a thumbnail's svg as an image url, its {role} marks given the editor's role colours as they are now -> data url
  const svgUrl = (svg) => {
    const css = getComputedStyle(document.documentElement);

    // one role colour, a system colour behind it
    const role = (name, fallback) => css.getPropertyValue("--pure-" + name).trim() || fallback;
    const colours = { surface: role("surface", "Canvas"), input: role("input", "Highlight"), output: role("output", "Mark"), ink: role("ink", "CanvasText") };
    return "data:image/svg+xml," + encodeURIComponent(svg.replace(/\{(surface|input|output|ink)\}/g, (m, k) => colours[k]));
  };

  // one element with a class and its text -> element
  const el = (tag, className, textContent) => Object.assign(document.createElement(tag), className ? { className } : {}, textContent != null ? { textContent } : {});

  // a shelf card's face, as scavenger's own cards are built: a thumbnail, a title and a line under it -> { img, title, sub }
  const cardFace = (card, text = {}) => {
    const img = Object.assign(document.createElement("img"), { alt: "" }), title = el("div", "board-title", text.title), sub = el("div", "board-sub", text.sub);
    const thumb = el("div", "board-thumb"), meta = el("div", "board-meta");
    thumb.append(img); meta.append(title, sub);
    card.replaceChildren(thumb, meta);
    return { img, title, sub };
  };

  // the network button a kind's card carries: three linked dots -> button
  const networkButton = () => {
    const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("aria-hidden", "true");

    for (const [cx, cy] of [[6, 7], [6, 17], [18, 12]]) {
      const c = document.createElementNS(ns, "circle");
      c.setAttribute("cx", cx); c.setAttribute("cy", cy); c.setAttribute("r", 2);
      svg.append(c);
    }

    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", "M8 7.5l8 3.5M8 16.5l8-3.5");
    svg.append(path);

    const button = Object.assign(el("button", "btn"), { type: "button", title: "network" });
    button.dataset.action = "network"; button.setAttribute("aria-label", "network");
    button.append(svg);
    return button;
  };

  // a character's body as a card thumbnail: its capsule at its own height and radius, in the board placeholder's frame
  const bodyThumb = (c) => {
    const h = Number.isFinite(c?.controller?.height) ? c.controller.height : 1.75, r = Number.isFinite(c?.controller?.radius) ? c.controller.radius : 0.3;
    const k = 100 / 2.2, ph = h * k, pw = r * 2 * k, x = 120 - pw / 2, y = 128 - ph;

    return svgUrl(
        '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300" viewBox="0 0 240 150"><rect width="240" height="150" fill="{surface}"/>'
      + '<rect x="20.5" y="15.5" width="199" height="119" fill="none" stroke="{input}" stroke-opacity=".35"/>'
      + '<line x1="40" y1="128" x2="200" y2="128" stroke="{ink}" stroke-opacity=".25"/>'
      + '<rect x="' + x + '" y="' + y + '" width="' + pw + '" height="' + ph + '" rx="' + pw / 2 + '" fill="none" stroke="{output}" stroke-width="1.5"/></svg>');
  };

  // a rig as a card thumbnail, from the side: the body, the first-person eye, the boom to the third-person camera
  const rigThumb = (r) => {
    const k = 100 / 4.5, ground = 128, bodyX = 80, h = 1.75;
    const eye = Number.isFinite(r?.rig?.eyeHeight) ? r.rig.eyeHeight : h * 0.925;
    const o3 = Array.isArray(r?.rig?.offset3rd) ? r.rig.offset3rd : [0, 2, 4];
    const ey = ground - eye * k, cx = bodyX + o3[2] * k, cy = ey - o3[1] * k;

    return svgUrl(
        '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300" viewBox="0 0 240 150"><rect width="240" height="150" fill="{surface}"/>'
      + '<rect x="20.5" y="15.5" width="199" height="119" fill="none" stroke="{input}" stroke-opacity=".35"/>'
      + '<line x1="40" y1="128" x2="200" y2="128" stroke="{ink}" stroke-opacity=".25"/>'
      + '<rect x="' + (bodyX - 0.3 * k) + '" y="' + (ground - h * k) + '" width="' + 0.6 * k + '" height="' + h * k + '" rx="' + 0.3 * k + '" fill="none" '
      + 'stroke="{ink}" stroke-opacity=".45"/><line x1="' + bodyX + '" y1="' + ey + '" x2="' + cx + '" y2="' + cy + '" stroke="{output}" stroke-dasharray="3 3"/>'
      + '<circle cx="' + bodyX + '" cy="' + ey + '" r="2.5" fill="{input}"/>'
      + '<circle cx="' + cx + '" cy="' + cy + '" r="4" fill="none" stroke="{output}" stroke-width="1.5"/></svg>');
  };

  // a level's rooms, drawn from above
  const levelThumb = (l) => {
    const rooms = Array.isArray(l?.rooms) ? l.rooms.filter((r) => Array.isArray(r?.points) && r.points.length > 2) : [];
    const pts = rooms.flatMap((r) => r.points);
    const xs = pts.map((p) => p[0]), zs = pts.map((p) => p[1]);
    const [x0, x1, z0, z1] = pts.length ? [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)] : [0, 1, 0, 1];
    const k = Math.min(200 / Math.max(x1 - x0, 1e-3), 110 / Math.max(z1 - z0, 1e-3));
    const ox = 120 - ((x0 + x1) / 2) * k, oz = 75 - ((z0 + z1) / 2) * k;
    const paths = rooms.map((r) => '<path d="M' + r.points.map((p) => (ox + p[0] * k).toFixed(1) + " " + (oz + p[1] * k).toFixed(1)).join("L")
      + 'Z" fill="{input}" fill-opacity=".12" stroke="{input}" stroke-opacity=".7"/>').join("");

    return svgUrl(
        '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300" viewBox="0 0 240 150"><rect width="240" height="150" fill="{surface}"/>'
      + paths + "</svg>");
  };

  // a timeline as a card thumbnail: a row per track, its clips as bars and its cues as ticks, up to its length
  const timelineThumb = (t) => {
    const tracks = Array.isArray(t?.tracks) ? t.tracks.slice(0, 8) : [];
    const len = Math.max(0.5, Number.isFinite(t?.length) ? t.length : 1, ...tracks.flatMap((tr) => (tr.clips ?? []).map((c) => c.at + c.length)));
    const h = 110 / Math.max(4, tracks.length), x = (s) => 20 + (s / len) * 200;
    const marks = tracks.map((tr, i) => {
      const y = 20 + i * h;
      return (tr.clips ?? []).map((c) => `<rect x="${x(c.at)}" y="${y + 2}" width="${Math.max(2, x(c.at + c.length) - x(c.at))}" height="${h - 4}" rx="2"`
        + ` fill="{output}" fill-opacity=".45" stroke="{output}"/>`).join("")
        + (tr.cues ?? []).map((c) => `<line x1="${x(c.at)}" x2="${x(c.at)}" y1="${y + 2}" y2="${y + h - 2}" stroke="{input}" stroke-width="2"/>`).join("");
    }).join("");

    return svgUrl(
        '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300" viewBox="0 0 240 150"><rect width="240" height="150" fill="{surface}"/>'
      + `<line x1="${x(t?.length ?? 1)}" x2="${x(t?.length ?? 1)}" y1="14" y2="136" stroke="{ink}" stroke-opacity=".4"/>` + marks + "</svg>");
  };

  // a behaviour as a card thumbnail: its nodes where they sit on the board, its wires between them
  const graphThumb = (b) => {
    const nodes = Array.isArray(b?.nodes) ? b.nodes.filter((n) => Array.isArray(n.at)) : [];
    const xs = nodes.map((n) => n.at[0]), ys = nodes.map((n) => n.at[1]);
    const x0 = Math.min(0, ...xs), y0 = Math.min(0, ...ys), w = Math.max(400, ...xs.map((x) => x - x0 + 60)), h = Math.max(250, ...ys.map((y) => y - y0 + 60));
    const k = Math.min(200 / w, 110 / h), at = new Map(nodes.map((n) => [n.id, [20 + (n.at[0] - x0) * k + 6, 20 + (n.at[1] - y0) * k + 6]]));
    const lines = (Array.isArray(b?.wires) ? b.wires : []).filter((w2) => at.has(w2.from?.[0]) && at.has(w2.to?.[0]))
      .map((w2) => {
        const [a, c] = [at.get(w2.from[0]), at.get(w2.to[0])];
        return `<line x1="${a[0]}" y1="${a[1]}" x2="${c[0]}" y2="${c[1]}" stroke="{input}" stroke-opacity=".5"/>`;
      }).join("");
    const dots = [...at.values()].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="5" fill="none" stroke="{output}"/>`).join("");

    return svgUrl(
        '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300" viewBox="0 0 240 150"><rect width="240" height="150" fill="{surface}"/>'
      + lines + dots + "</svg>");
  };

  // make a new instance under a free default name -> its name; it opens only when its card is clicked
  const create = async (kind, names) => {
    const { freeName, writeFile } = await import("/editor/rename.js");
    const name = freeName(kind.noun ?? kind.create.kind, names);

    // a character comes with its own rig, following it
    if (kind.id === "characters") {
      const rigs = (await api("/api/files")).files.map((f) => f.path ?? f).filter((p) => /^rigs\/[\w-]+\.json$/.test(p)).map((p) => p.slice(5, -5));
      const rig = rigs.includes(name) ? freeName(name + "-rig", rigs) : name;
      await writeFile("rigs/" + rig + ".json", { version: 1, kind: "rig", target: name, rig: {} });
      await writeFile("characters/" + name + ".json", { version: 1, ...kind.create, rig, behaviours: [] });
    } else await writeFile(kind.id + "/" + name + ".json", { version: 1, ...kind.create });

    return name;
  };

  // rename an instance and every file naming it
  const rename = async (kind, from, to) => (await import("/editor/rename.js")).applyRename(kind.id, from, to);

  // the first card of a kind that can be made here: a click makes one under a free name, a card beside it, nothing opened
  const newCard = (kind, names, toast, redraw) => {
    const card = document.createElement("article");
    card.className = "board-card"; card.tabIndex = 0; card.dataset.id = "new/" + kind.id;
    card.setAttribute("role", "button"); card.setAttribute("aria-label", "new " + (kind.noun ?? kind.create.kind));
    cardFace(card).img.src = svgUrl(
        '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300" viewBox="0 0 240 150"><rect width="240" height="150" fill="{surface}"/>'
      + '<path d="M120 60v30M105 75h30" stroke="{input}" stroke-opacity=".6"/></svg>');
    card.querySelector(".board-title").textContent = "new " + (kind.noun ?? kind.create.kind);
    card.querySelector(".board-sub").textContent = "click to make one, then click its name to rename it";

    // make one, once
    const go = () => {
      if (card.dataset.busy) return;
      card.dataset.busy = "1";
      create(kind, names).then(redraw, (e) => { delete card.dataset.busy; toast?.(e.message, "error"); });
    };
    card.addEventListener("click", go);
    card.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });

    return card;
  };

  // a card's name becomes an input on click; enter or leaving it renames, escape keeps the name
  const renamable = (card, kind, name, names, toast, redraw) => {
    const title = card.querySelector(".board-title");
    title.title = "click to rename";
    title.style.cursor = "text";
    title.addEventListener("click", (e) => {
      e.stopPropagation();

      if (title.querySelector("input")) return;

      const input = Object.assign(document.createElement("input"), { value: name, spellcheck: false });
      input.className = "x-rename";
      title.replaceChildren(input);
      input.focus(); input.select();

      let done = false;

      // leave the input, renaming when asked and the name changed
      const finish = async (keep) => {
        if (done) return;

        done = true;

        const to = input.value.trim();
        if (keep || to === name) { title.textContent = name; return; }

        const { validName } = await import("/editor/rename.js");
        const wrong = kind.check ? kind.check(to, name) : validName(to) ? null : `"${to}" is not a name: lowercase letters, digits, - and _`;
        if (wrong) { toast?.(wrong, "error"); title.textContent = name; return; }
        if (names.includes(to)) { toast?.(to + " exists already", "error"); title.textContent = name; return; }

        title.textContent = to;

        try { await (kind.rename ? kind.rename(name, to) : rename(kind, name, to)); } catch (err) { toast?.(err.message, "error"); }

        redraw();
      };
      input.addEventListener("keydown", (k) => { k.stopPropagation(); if (k.key === "Enter") finish(false); if (k.key === "Escape") finish(true); });
      input.addEventListener("click", (c) => c.stopPropagation());
      input.addEventListener("blur", () => finish(false));
    });
  };

  // the asset sections, as client/assets.js has them (the tabs are listed before any module loads)
  const ASSET_SECTIONS = [
    { id: "images", label: "images", about: "images are the game's pictures: tiles, sprite parts, sheets - each with where it came from" },
    { id: "audio", label: "audio", about: "audio is the game's sound: music, effects, voices - each with where it came from" },
    { id: "other", label: "other", about: "every other asset the game keeps: fonts, data, anything without a section of its own" },
  ];

  // client/assets.js, loaded when first needed
  const assetsJs = () => import("/editor/assets.js");

  // a human size
  const bytesText = (n) => (n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " kB" : (n / 1048576).toFixed(1) + " MB");

  // a card thumbnail for an asset that is not a picture: its extension, and a wave for sound
  const fileThumb = (ext, sound) => svgUrl(
      '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300" viewBox="0 0 240 150"><rect width="240" height="150" fill="{surface}"/>'
    + (sound ? '<path d="M60 75h10l6-18 8 36 8-48 8 54 8-30 6 12 6-6h60" fill="none" stroke="{output}" stroke-opacity=".8"/>'
      : '<rect x="96" y="40" width="48" height="64" fill="none" stroke="{input}" stroke-opacity=".6"/>')
    + '<text x="120" y="130" text-anchor="middle" font-family="monospace" font-size="12" fill="{ink}">' + ext + "</text></svg>");

  // import dropped or picked files into the project, each into its section by extension, with its provenance -> [path]
  const importFiles = async (list) => {
    const { sectionOf, assetPath, provenanceOf } = await assetsJs();
    const { writeBytes, writeFile } = await import("/editor/rename.js");
    const taken = (await api("/api/files")).files.map((f) => f.path ?? f), made = [];

    for (const file of list) {
      const to = assetPath(sectionOf(file.name), file.name, taken);
      await writeBytes(to, await file.arrayBuffer());
      await writeFile(provenanceOf(to), { version: 1, kind: "provenance", source: "imported", from: file.name, at: new Date().toISOString() });
      taken.push(to); made.push(to);
    }

    return made;
  };

  // the first card of an asset tab: a click picks files, a drop imports them; nothing opens
  const importCard = (section, toast, redraw) => {
    const card = document.createElement("article");
    card.className = "board-card"; card.tabIndex = 0; card.dataset.id = "import/" + section.id;
    card.setAttribute("role", "button"); card.setAttribute("aria-label", "import " + section.id);

    const face = cardFace(card, { title: "import", sub: "click to pick files, or drop them here" });

    card.append(Object.assign(document.createElement("input"), { type: "file", multiple: true, hidden: true }));

    face.img.src = svgUrl(
        '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300" viewBox="0 0 240 150"><rect width="240" height="150" fill="{surface}"/>'
      + '<path d="M120 55v40M104 79l16 16 16-16M96 104h48" fill="none" stroke="{input}" stroke-opacity=".6"/></svg>');
    const input = card.querySelector("input");

    // bring files in, then say where they went
    const take = async (files) => {
      if (!files.length) return;

      try {
        const made = await importFiles([...files]);
        const away = made.filter((p) => !p.startsWith("assets/" + section.id + "/"));
        if (away.length) toast?.(away.map((p) => p.split("/").pop() + " went to " + p.split("/")[1]).join(", "));
      } catch (e) { toast?.(e.message, "error"); }

      redraw();
    };

    card.addEventListener("click", (e) => { if (e.target !== input) input.click(); });
    card.addEventListener("keydown", (e) => { if (e.key === "Enter") input.click(); });
    input.addEventListener("change", () => take(input.files));
    card.addEventListener("dragover", (e) => { if ([...e.dataTransfer.types].includes("Files")) {
      e.preventDefault();
      e.stopPropagation();
      card.classList.add("x-drop");
    } });
    card.addEventListener("dragleave", () => { card.classList.remove("x-drop"); });
    card.addEventListener("drop", (e) => {
      if (!e.dataTransfer.files.length) return;
      e.preventDefault();
      e.stopPropagation();
      card.classList.remove("x-drop");
      take(e.dataTransfer.files);
    });

    return card;
  };

  // an asset section's tab: an import card, then one card per asset, opened by a click, renamed from its name
  const assetTab = (section) => ({
    id: section.id, label: section.label, about: section.about, section: "assets",
    count: async () => {
      const { isAsset } = await assetsJs();
      return (await api("/api/files")).files.map((f) => f.path ?? f).filter((p) => isAsset(p) && p.startsWith("assets/" + section.id + "/")).length;
    },
    async render(grid, { seq, toast }) {
      const { isAsset } = await assetsJs();
      const files = (await api("/api/files")).files.filter((f) => isAsset(f.path ?? f) && (f.path ?? f).startsWith("assets/" + section.id + "/"));
      if (!seq()) return;
      const shown = location.hash;

      // draw the tab again after an import or a rename, while it is still the one shown
      const redraw = () => this.render(grid, { seq: () => location.hash === shown && grid.isConnected, toast });
      const prefix = "assets/" + section.id + "/";
      const names = files.map((f) => f.path.slice(prefix.length));
      const kind = {
        // an asset's name may hold folders; its extension stays
        check: (to, from) => (/^[a-z0-9][a-z0-9_.-]*(\/[a-z0-9][a-z0-9_.-]*)*$/.test(to)
          ? (to.split(".").pop() === from.split(".").pop() ? null : "keep the ." + from.split(".").pop())
          : `"${to}" is not a name: lowercase letters, digits, ., - and _, folders with /`),
        rename: async (from, to) => (await import("/editor/rename.js")).moveAsset(prefix + from, prefix + to),
      };
      grid.replaceChildren(importCard(section, toast, redraw), ...files.map((f, i) => {
        const n = names[i], ext = n.split(".").pop();
        const card = document.createElement("article");
        card.className = "board-card"; card.tabIndex = 0; card.dataset.id = "instance/assets/" + f.path.slice(7).replaceAll("/", "~");
        card.setAttribute("role", "button"); card.setAttribute("aria-label", "open " + n);

        // open the asset's page
        const open = () => { location.hash = "#board/instance/assets/" + encodeURIComponent(f.path.slice(7).replaceAll("/", "~")); };
        card.addEventListener("click", open);
        card.addEventListener("keydown", (e) => { if (e.key === "Enter") open(); });
        cardFace(card);

        const img = card.querySelector("img"), sub = card.querySelector(".board-sub");
        sub.textContent = ext + " · " + bytesText(f.size ?? 0);

        if (section.id === "images") {
          img.className = "x-pixels";
          img.addEventListener("load", () => {
            sub.textContent = ext + " · " + img.naturalWidth + "×" + img.naturalHeight + " · " + bytesText(f.size ?? 0);
          }, { once: true });
          img.src = "/api/file?path=" + encodeURIComponent(f.path) + "&v=" + (f.version ?? "");
        } else img.src = fileThumb(ext, section.id === "audio");

        card.querySelector(".board-title").textContent = n;
        renamable(card, kind, n, names, toast, redraw);

        return card;
      }));
    },
  });

  // a kind's tab: its instances as cards, shaped like the shelf's board cards
  const kindTab = (kind) => {
    return {
      id: kind.id, label: kind.label, about: kind.about,
      count: async () => (await instancesOf(kind).catch(() => [])).length,
      async render(grid, { seq, toast }) {
        const names = await instancesOf(kind).catch(() => []);
        const data = await Promise.all(names.map((n) => fetch("/api/file?path=" + encodeURIComponent(kind.id + "/" + n + ".json"),
          { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null)));
        if (!seq()) return;
        const shown = location.hash;

        // draw the tab again after a rename or a new one, while it is still the one shown
        const redraw = () => this.render(grid, { seq: () => location.hash === shown && grid.isConnected, toast });
        grid.replaceChildren(...(kind.create ? [newCard(kind, names, toast, redraw)] : []), ...names.map((n, i) => {
          const card = document.createElement("article");
          card.className = "board-card"; card.tabIndex = 0; card.dataset.id = "instance/" + kind.id + "/" + n;
          card.setAttribute("role", "button"); card.setAttribute("aria-label", "open " + n);

          // open the instance page
          const open = () => { location.hash = "#board/instance/" + kind.id + "/" + encodeURIComponent(n); };
          card.addEventListener("click", open);
          card.addEventListener("keydown", (e) => { if (e.key === "Enter") open(); });
          cardFace(card);

          const actions = el("div", "board-actions");
          actions.append(networkButton());
          card.append(actions);

          // the card's network button opens the factory network instead of the page
          if (kind.graph || kind.network === false) card.querySelector('[data-action="network"]').remove();
          else card.querySelector('[data-action="network"]').addEventListener("click", (e) => {
            e.stopPropagation();
            location.hash = "#board/instance/" + kind.id + "/" + encodeURIComponent(n) + "/network";
          });

          card.querySelector("img").src = kind.thumb(data[i]);
          card.querySelector(".board-title").textContent = n;
          renamable(card, kind, n, names, toast, redraw);
          card.querySelector(".board-sub").textContent = kind.sub(data[i]);

          return card;
        }));
      },
    };
  };

  info.then((i) => { if (i.name) document.title = i.name + " ~ inercia"; });

  // the rail's projects: name and board count, each linking to its own studio
  async function projects(el) {
    const { projects: list } = await api("/api/projects").catch(() => ({ projects: [] }));
    const head = document.createElement("h4");
    head.textContent = "projects";
    el.replaceChildren(head, ...list.map((p) => {
      const a = document.createElement("a"), name = document.createElement("span"), count = document.createElement("span");
      a.className = "tab project" + (p.current ? " active" : "");
      a.title = p.name;
      a.href = p.current ? "#studio/drafts" : location.protocol + "//" + location.hostname + ":" + p.port + "/";
      name.className = "name"; name.textContent = p.name;
      count.className = "count"; count.textContent = p.boards;
      a.append(name, count);

      return a;
    }));
  }

  window.scvStudioHost = {
    home: "studio",
    sandbox: null,
    catalog: window.editorCatalog || [],
    tabs: [...KINDS.filter((k) => k.tab !== false).map((k) => ({ ...kindTab(k), section: "authoring" })), ...ASSET_SECTIONS.map(assetTab)],
    boards: {
      // child boards live in their windows, not on the shelf
      all: async () => (await api("/api/boards")).boards.filter((b) => !b.parent).map(recOf),
      get: async (id) => {
        if (id.startsWith("instance/")) return instanceRec(id);
        try { return recOf(await api("/api/boards/" + encodeURIComponent(id))); } catch { return undefined; }
      },
      put: async (rec) => {
        if (rec.id.startsWith("instance/")) return; // generated from its file, never stored
        const b = rec.blob, html = !b ? undefined : b.editor === rec.id ? undefined : await b.text();
        const meta = Object.assign({}, rec);
        delete meta.blob;
        if (html != null) meta.html = html;
        await api("/api/boards/" + encodeURIComponent(rec.id), { method: "PUT", body: JSON.stringify(meta) });
      },
      purge: (list) => list.every((i) => i.startsWith("instance/")) ? undefined : api("/api/boards" + ids(list), { method: "DELETE" }),
    },
    library: {
      all: async () => (await api("/api/library")).entries,
      put: (entry) => api("/api/library", { method: "PUT", body: JSON.stringify(entry) }),
      delete: (list) => api("/api/library" + ids(list), { method: "DELETE" }),
    },

    // a readable id from the title, one the shelf does not use yet
    newId(title, list) {
      const base = String(title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "board";
      const used = new Set(list.map((b) => b.id));
      if (!used.has(base)) return base;
      for (let n = 2; ; n++) if (!used.has(base + "-" + n)) return base + "-" + n;
    },

    // the board page with the editor's head and its board id, older copies dropped
    async page(html, rec) {
      const head = (await info).head || "";
      const at = html.search(/<head[^>]*>/i);
      if (at < 0) return html;

      const end = html.indexOf(">", at) + 1;
      const rest = html.slice(end).replace(/<(script|style)\b[^>]*\bdata-x-editor\b[^>]*>[\s\S]*?<\/\1>\s*/gi,
        "").replace(/<(link|meta)\b[^>]*\bdata-x-editor\b[^>]*>\s*/gi, "");
      return html.slice(0, end) + '<meta name="editor-board" content="' + rec.id + '" data-x-editor>\n' + head + "\n" + rest;
    },

    // the projects section, refreshed whenever the studio comes back into focus
    rail(el) {
      projects(el);
      addEventListener("focus", () => projects(el));
    },
  };
})();