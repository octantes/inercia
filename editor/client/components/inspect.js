// CONTRACT: mount({ root, host, emit, signal }) -> void
// inspect is the inercia-inspect component's logic: the one selected node of the behaviour board it sits on
// owns showing that node's type, its values as fields and its ports with what each carries; the node is the truth

// INVARIANTS
// a field change writes the node's one line of text (textOf), the same text typed on the node; the behaviour bar saves it
// a value whose spec names something ("event", "light", "store key", "graph") offers what the project has: events every
// engine factory declares and every on or emit node uses, lights of every level, keys every get or set node uses
// a compare's to offers trigger ids when its path is trigger or name, and characters ({self} first) when it is entity
// a use node shows the ports of the behaviour it runs, each with no doc; text that does not read shows as a problem
// it reads the selection from the board (the patchbay's selection()) a few times a second, and never changes it

import { session } from "editor/session.js";
import { nodeTypes, textOf, valuesOf, portsOf, suggestions } from "editor/behaviours.js";

// every project file the pickers read, parsed
async function projectFiles() {
  const res = await fetch("/api/files", { cache: "no-store" }).then((r) => r.json()).catch(() => ({ files: [] }));
  const paths = (res.files ?? []).map((f) => f.path ?? f).filter((p) => /^(behaviours\/[\w-]+|levels\/[\w-]+\.(lights|triggers)|characters\/[\w-]+)\.json$/.test(p));
  return new Map(await Promise.all(paths.map(async (p) => [p, await session.file(p).json(null)])));
}

// wire the component's shadow
export function mount({ root, host, signal }) {
  const body = root.querySelector("[data-x-body]"), what = root.querySelector("[data-x-what]");

  let types = null, names = null, files = new Map(), current = null, shownText = null;

  // the board's single selected behaviour node, or null
  const selected = () => {
    const pb = document.querySelector("scv-patchbay");
    const sel = pb?.selection?.() ?? [];
    return sel.length === 1 && sel[0].localName === "scv-logic" && /^bh-/.test(sel[0].dataset.type ?? "") ? sel[0] : null;
  };

  // one element with its properties and children
  const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };

  // the list of options a value takes
  const optionsFor = (type, key, spec, values) => {
    if (spec.values) return spec.values;
    if (spec.names && names?.[spec.names]) return names[spec.names];

    if (type === "compare" && key === "to") {
      if (/^(trigger|name)$/.test(values.path ?? "")) return names?.trigger ?? [];
      if (values.path === "entity") return ["{self}", ...(names?.character ?? [])];
    }

    return [];
  };

  // the ports of a node, with docs -> [[side, name, doc]]
  const portsFor = (node, type, desc) => {
    if (type.startsWith("use--")) {
      const ports = portsOf(files.get("behaviours/" + type.slice(5) + ".json") ?? {});
      return [...ports.inputs.map((p) => ["in", p, ""]), ...ports.outputs.map((p) => ["out", p, ""])];
    }
    return [...desc.inputs.map((p) => ["in", p, desc.docs?.[p] ?? ""]), ...desc.outputs.map((p) => ["out", p, desc.docs?.[p] ?? ""])];
  };

  // draw the node: its type, a field per value, its ports
  const draw = (node) => {
    current = node;
    shownText = node?.getAttribute("value") ?? "";

    if (!node) {
      what.textContent = "select a node";
      body.replaceChildren(el("div", { className: "doc", textContent: "click a node on the board to see its values and what its ports carry" }));
      return;
    }

    const type = node.dataset.type.slice(3), use = type.startsWith("use--");
    const desc = types?.[use ? "use" : type];
    what.textContent = (node.dataset.xNode ?? "new") + " · " + (use ? "uses " + type.slice(5) : type);

    if (!desc) { body.replaceChildren(el("div", { className: "doc", textContent: types ? "a node type the engine has not" : "loading the engine" })); return; }

    const parts = [el("div",
      { className: "doc", textContent: use ? "runs " + type.slice(5) + " inside this one; its ports are that behaviour's input and output nodes" : desc.doc })];
    const read = use ? { values: {} } : valuesOf(type, shownText, desc);

    if (read.problem) { const p = el("div", { textContent: read.problem }); p.dataset.xProblem = ""; parts.push(p); }

    const values = { ...read.values };

    for (const [key, spec] of use ? [] : Object.entries(desc.values ?? {})) {
      const id = "inspect-" + key;
      const options = optionsFor(type, key, spec, values);
      const now = values[key] ?? spec.default;

      let input;

      if (spec.kind === "boolean") input = el("input", { type: "checkbox", checked: now !== false });
      else if (spec.values) input = el("select", {}, ...spec.values.map((v) => el("option", { value: v, textContent: v, selected: v === now })));
      else {
        input = el("input", { type: spec.kind === "number" ? "number" : "text", value: now == null ? "" : typeof now === "string" ? now : JSON.stringify(now),
          spellcheck: false });
        if (options.length) { input.setAttribute("list", id); parts.push(el("datalist", { id }, ...options.map((o) => el("option", { value: o })))); }
      }

      input.dataset.xKey = key;

      // the field's value as the node takes it
      const valueOf = () => {
        if (spec.kind === "boolean") return input.checked;
        if (spec.kind === "number") return input.value === "" ? spec.default : Number(input.value);
        if (spec.kind === "any") { try { return JSON.parse(input.value); } catch { return input.value; } }
        return input.value;
      };

      input.addEventListener("change", () => {
        values[key] = valueOf();
        const text = textOf(type, values);
        shownText = text;
        node.setAttribute("value", text);
        if (type === "compare" && key === "path") draw(node);
      });
      input.addEventListener("keydown", (e) => e.stopPropagation());
      input.addEventListener("pointerdown", (e) => e.stopPropagation());
      parts.push(el("label", {}, el("b", { textContent: key }), input, el("small", { textContent: spec.doc ?? "" })));
    }

    const ports = portsFor(node, type, desc);

    if (ports.length) {
      parts.push(el("h5", { textContent: "ports" }));
      parts.push(el("ul", {}, ...ports.map(([side, name, doc]) => {
        const li = el("li", {}, el("b", { textContent: (side === "in" ? "→ " : "← ") + name }), doc ? " " : "", doc ? el("small", { textContent: doc }) : "");
        li.dataset.xSide = side;
        li.dataset.xPort = name;
        return li;
      })));
    }

    body.replaceChildren(...parts);
  };

  // what the board shows now, drawn again only when it changed
  const look = () => {
    const node = selected();
    if (node !== current || (node && node.getAttribute("value") !== shownText && !root.activeElement)) draw(node);
  };

  Promise.all([import("inercia"), projectFiles()]).then(([engine, f]) => {
    types = nodeTypes(engine);
    files = f;

    const manifests = Object.values(engine).map((v) => (typeof v === "function" ? v.manifest : null)).filter(Boolean);
    names = suggestions(files, manifests);

    draw(current);

    current = undefined;

    look();
  }, (e) => { what.textContent = "no engine: " + e.message; });

  const timer = setInterval(look, 200);
  signal.addEventListener("abort", () => clearInterval(timer));
}