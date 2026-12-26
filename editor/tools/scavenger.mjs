// scavenger is how the editor's copy of scavenger stays a published release
// owns vendor/scavenger/: a version fetched from the npm registry, checked, copied as published, and its VERSION

// CONTRACT: node tools/scavenger.mjs <version> -> vendor/scavenger/ holds that release, rebuilt; --latest -> the newest one

// INVARIANTS
// the package is checked against the registry's sha512 before a byte of it is used
// the copy is only the files the editor serves, byte for byte as published
// VERSION names the release, its integrity and a sha256 per copied file; tests/vendor.test.mjs holds the copy to it
// nothing is installed: the registry over https, the tarball through node's zlib
// a pull that fails anywhere leaves the old copy as it was

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const VENDOR = path.join(ROOT, "vendor", "scavenger");
const PACKAGE = "@octantes/scavenger";
const REGISTRY = "https://registry.npmjs.org/" + PACKAGE.replace("/", "%2f");
const FILES = ["index.html", "patchbay.html", "bookmarklet.js", "quests.mjs", "LICENSE", "docs/studio-host.md", "assets/noise.webp"];

// whether a path inside the package is one the editor serves
const served = (name) => FILES.includes(name) || name.startsWith("examples/");

// a registry document as json -> object
async function registry(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`scavenger: ${url} answered ${res.status}`);
  return res.json();
}

// the files of a gzipped tarball, without the package/ prefix -> Map<name, { data, mode }>
function untar(gz) {
  const tar = zlib.gunzipSync(gz), files = new Map();

  let at = 0, longName = null;

  while (at + 512 <= tar.length && tar[at] !== 0) {
    // a header field as text, up to its first nul
    const field = (from, to) => tar.subarray(at + from, at + to).toString("utf8").replace(/\0.*$/s, "");
    const size = parseInt(field(124, 136).trim() || "0", 8), type = field(156, 157) || "0";
    const body = tar.subarray(at + 512, at + 512 + size);
    const prefix = field(345, 500), name = longName ?? (prefix ? prefix + "/" : "") + field(0, 100);

    // a pax header carries the next entry's long path
    if (type === "x") longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString("utf8"))?.[1] ?? null;
    else {
      if (type === "0") files.set(name.replace(/^package\//, ""), { data: body, mode: parseInt(field(100, 108).trim() || "644", 8) });
      longName = null;
    }

    at += 512 + Math.ceil(size / 512) * 512;
  }

  return files;
}

// the sha256 of bytes, as hex -> string
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

// fetch a release, check it, and swap it in for the old copy
async function pull(version) {
  const meta = await registry(REGISTRY + "/" + version);
  const [algo, expected] = meta.dist.integrity.split("-");
  const gz = Buffer.from(await (await fetch(meta.dist.tarball)).arrayBuffer());
  const actual = crypto.createHash(algo).update(gz).digest("base64");

  if (algo !== "sha512" || actual !== expected) throw new Error(`scavenger: ${PACKAGE}@${version} does not match the registry's integrity`);

  const files = [...untar(gz)].filter(([name]) => served(name)).sort(([a], [b]) => a.localeCompare(b));
  const missing = FILES.filter((f) => !files.some(([name]) => name === f));

  if (missing.length) throw new Error(`scavenger: ${PACKAGE}@${version} has no ${missing.join(", ")}`);

  // write the new copy beside the old one, then swap them
  const next = VENDOR + ".next", old = VENDOR + ".old";
  fs.rmSync(next, { recursive: true, force: true });

  for (const [name, { data, mode }] of files) {
    const to = path.join(next, name);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, data, { mode: mode & 0o111 ? 0o755 : 0o644 });
  }

  const rows = files.map(([name, { data }]) => sha256(data) + "  " + name);
  fs.writeFileSync(path.join(next, "VERSION"), [`scavenger ${version} ${meta.dist.integrity}`, ...rows].join("\n"));
  fs.rmSync(old, { recursive: true, force: true });
  if (fs.existsSync(VENDOR)) fs.renameSync(VENDOR, old);
  fs.renameSync(next, VENDOR);

  // a release the studio build can't take goes back out, and the old copy with its studio stays
  try { execFileSync(process.execPath, [path.join(ROOT, "tools", "build-studio.mjs")], { stdio: "inherit" }); } catch (error) {
    fs.rmSync(VENDOR, { recursive: true, force: true });
    if (fs.existsSync(old)) fs.renameSync(old, VENDOR);
    throw new Error(`scavenger: the studio does not build from ${version}, the old copy is back`, { cause: error });
  }

  fs.rmSync(old, { recursive: true, force: true });
  console.log(`scavenger ${version}: ${files.length} files in vendor/scavenger/`);
}

// the pinned release against the newest one
async function latest() {
  const pinned = fs.readFileSync(path.join(VENDOR, "VERSION"), "utf8").split("\n")[0].split(" ")[1];
  const newest = (await registry(REGISTRY))["dist-tags"].latest;
  if (newest === pinned) console.log(`scavenger ${pinned} is the newest release`);
  else console.log(`scavenger ${pinned} is pinned, ${newest} is out: node tools/scavenger.mjs ${newest}`);
}

const arg = process.argv[2];

// a failure is one line: what failed, and the network's reason when there is one
try {
  if (arg === "--latest") await latest();
  else if (/^\d+\.\d+\.\d+$/.test(arg ?? "")) await pull(arg);
  else { console.error("usage: node tools/scavenger.mjs <version> | --latest"); process.exitCode = 1; }
} catch (error) {
  console.error(error.message + (error.cause?.code ? ` (${error.cause.code})` : ""));
  process.exitCode = 1;
}