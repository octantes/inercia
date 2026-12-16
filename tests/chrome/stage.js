// browser stage: runs the case named by ?case= and publishes its outcome on window.__result

const params = new URLSearchParams(location.search);
const name = params.get("case");
const canvas = document.getElementById("stage");

// run one case module and record ok/data or the error
async function run() {
  if (!name || !/^[a-z0-9-]+$/.test(name)) throw new Error("bad case name: " + name);
  const mod = await import("../cases/" + name + ".js");
  return mod.default({ canvas, params });
}

run().then(
  (data) => { window.__result = { ok: true, data: data ?? null }; },
  (error) => { window.__result = { ok: false, error: String(error?.stack ?? error) }; },
);