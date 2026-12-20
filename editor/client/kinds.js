// kinds is what the editor knows about each kind of instance file: its factory, and the part holding its options
// owns resolving extends chains and checking an instance against its factory's manifest

// CONTRACT: resolve(kind, name, read) -> Promise<{ data, chain, problems }>;
//   checkInstance(kind, path, data, manifest) -> [{ level, from, text }]; KINDS -> [{ id, kind, factory, part, links? }]

// INVARIANTS
// an instance file is project/<kind id>/<name>.json
// extends names another file of the same kind, whose parts it overrides key by key
// a chain longer than 8, a cycle or a missing base is a problem; resolving stops there with what it has
// the manifest is the judge: a key in the factory's part must be one of its value options
// a key in refs must be one of its capability options, naming an instance by string
// a link is a top-level key naming an instance of another kind: { target: "characters" }
// with exists() given, what a link names must exist
// a number or vec3 is checked where the manifest says that type
// an unknown key is an error, a mismatched kind a warning
// nothing here writes; the game resolves the same way

export const KINDS = [
  { id: "characters", kind: "character", factory: "createCharacterController", part: "controller" },
  { id: "rigs", kind: "rig", factory: "createCameraRig", part: "rig", links: { target: "characters" } },
];

const MAX_CHAIN = 8;

// an instance with its extends chain applied, its own keys winning -> Promise<{ data, chain, problems }>
export async function resolve(kind, name, read) {
  const problems = [], chain = [];

  let data = null;

  for (let at = name; at != null;) {
    if (chain.includes(at)) { problems.push(`${kind.id}/${name}.json: extends loops through "${at}"`); break; }
    if (chain.length >= MAX_CHAIN) { problems.push(`${kind.id}/${name}.json: extends chain longer than ${MAX_CHAIN}`); break; }

    chain.push(at);

    let own;

    try { own = JSON.parse(await read(`${kind.id}/${at}.json`)); } catch { own = null; }
    if (!own) { if (at !== name) problems.push(`${kind.id}/${chain.at(-2)}.json: extends "${at}", which does not exist`); break; }

    data = data ? merge(own, data) : own;
    at = typeof own.extends === "string" && own.extends ? own.extends : null;
  }

  return { data, chain, problems };
}

// a base overridden by a file: top-level keys replaced, object parts merged one level deep
function merge(base, over) {
  const out = { ...base, ...over };
  for (const [k, v] of Object.entries(over)) if (v && typeof v === "object" && !Array.isArray(v) && base[k] && typeof base[k] === "object") out[k] = { ...base[k],
    ...v };
  return out;
}

// problems in one instance file, read against its factory's manifest -> [{ level, from, text }]
export function checkInstance(kind, path, data, manifest, exists) {
  const out = [];

  // one problem line
  const say = (level, text) => out.push({ level, from: "project", text: `${path}: ${text}` });

  if (!data || typeof data !== "object") return out;
  if (data.kind != null && data.kind !== kind.kind) say("warning", `kind is "${data.kind}", expected "${kind.kind}"`);
  if (data.extends != null && typeof data.extends !== "string") say("error", "extends must name another " + kind.kind);

  const options = manifest?.options ?? {};
  const part = data[kind.part];

  if (part != null && (typeof part !== "object" || Array.isArray(part))) say("error", `${kind.part} must be an object`);
  else for (const [k, v] of Object.entries(part ?? {})) {
    const o = options[k];
    if (!o || o.kind !== "value") say("error", `${kind.part}.${k} is not an option of ${kind.factory}`);
    else if (o.type === "number" && (typeof v !== "number" || !Number.isFinite(v)) && !(v === null && o.live)) say("error", `${kind.part}.${k} must be a number`);
    else if (o.type === "vec3" && (!Array.isArray(v) || v.length !== 3 || !v.every(Number.isFinite))) say("error", `${kind.part}.${k} must be three numbers`);
  }

  const refs = data.refs;

  if (refs != null && (typeof refs !== "object" || Array.isArray(refs))) say("error", "refs must be an object");
  else for (const [k, v] of Object.entries(refs ?? {})) {
    const o = options[k];
    if (!o || o.kind !== "capability") say("error", `refs.${k} is not a capability of ${kind.factory}`);
    else if (typeof v !== "string" || !v) say("error", `refs.${k} must name an instance`);
  }

  for (const [key, other] of Object.entries(kind.links ?? {})) {
    const v = data[key];
    if (v == null) continue;
    if (typeof v !== "string" || !v) say("error", `${key} must name a ${KINDS.find((k) => k.id === other)?.kind ?? other}`);
    else if (exists && !exists(other, v)) say("error", `${key} "${v}" is not in ${other}/`);
  }

  return out;
}