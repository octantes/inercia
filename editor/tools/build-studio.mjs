// build-studio is how the editor's studio stays scavenger's studio: the pinned index.html with the fewest changes
// owns every change made to scavenger's studio, and the library entries for the editor's own tools

// CONTRACT: node tools/build-studio.mjs -> writes client/studio.html and client/library.js; --check -> fails if stale

// INVARIANTS
// every change is an exact replacement that must match once, or the count given
// a scavenger update that moves its target fails the build, never ships a half-changed studio
// the build changes only what a host cannot: title, brand, no landing page, /scavenger/ paths, the host loaded first
// how the studio behaves is client/studio-host.js, through scavenger's studio-host contract
// everything else (styles, shelf, drafts, trash, dialogs, exports, keys) is scavenger's, untouched

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CATALOG } from "../client/catalog.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const VENDOR = path.join(ROOT, "vendor", "scavenger");

let html = fs.readFileSync(path.join(VENDOR, "index.html"), "utf8");

// replace text that must occur exactly n times
function swap(from, to, n = 1) {
  const count = html.split(from).length - 1;
  if (count !== n) throw new Error(`build-studio: expected ${n} of ${JSON.stringify(from.slice(0, 80))}, found ${count}`);
  html = html.split(from).join(to);
}

// cut from one marker up to (not including) another
function cut(from, to) {
  const a = html.indexOf(from), b = html.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`build-studio: markers not found: ${JSON.stringify(from.slice(0, 60))} .. ${JSON.stringify(to.slice(0, 60))}`);
  html = html.slice(0, a) + html.slice(b);
}

// the page and the brand
swap("<title>scav ~ substrate for a portable web</title>", "<title>inercia</title>");
swap('<span class="brand-mark">s<span class="br">&lt;</span>av<span class="br">&gt;</span></span>',
  '<span class="brand-mark"><span class="br">&lt;</span>inercia<span class="br">&gt;</span></span>', 2);
swap('<a class="brand" href="#" title="back to the showcase">', '<a class="brand" href="#studio/drafts" title="inercia">');

// no landing page: its markup, its script, and the route that showed it
cut('<div class="screen">', '<div class="view studio"');
const blank = html.indexOf('<script type="application/octet-stream" id="blank-board">');
const showcase = html.indexOf("<script>", blank + 10);
const showcaseEnd = html.indexOf("</script>", showcase) + "</script>".length;
if (blank < 0 || showcase < 0 || !html.slice(showcase, showcaseEnd).includes("function fitScreen")) throw new Error("build-studio: the showcase script moved");
html = html.slice(0, showcase) + html.slice(showcaseEnd);

// scavenger's own files from the pinned copy
// the editor's behaviour arrives through client/studio-host.js, loaded ahead of the studio's script
swap('<script src="examples/catalog.js"></script>',
  '<script src="/scavenger/examples/catalog.js"></script>\n<script src="/editor/library.js"></script>\n<script src="/editor/studio-host.js"></script>');
swap("</head>", '<link rel="stylesheet" href="/editor/studio-host.css">\n</head>');
swap("fetch('examples/' + entry.file)", "fetch('/scavenger/examples/' + entry.file)");
swap('href="bookmarklet.js"', 'href="/scavenger/bookmarklet.js"');

// the landing script fetched the bookmarklet for the studio's dialog; the studio now fetches it itself
swap("  (window.scvBookmarkletText || Promise.resolve('')).then(src => {",
  "  (window.scvBookmarkletText ||= fetch('/scavenger/bookmarklet.js').then(r => r.text()).catch(() => '')).then(src => {");
swap("$('bm-link').setAttribute('href', 'bookmarklet.js');", "$('bm-link').setAttribute('href', '/scavenger/bookmarklet.js');");
swap('href="quests.mjs"', 'href="/scavenger/quests.mjs"');
swap("url('assets/noise.webp')", "url('/scavenger/assets/noise.webp')");

// the kinds and the assets are project files, not boards: rail sections of their own, and a host tab's about line
// shown where the library shows its note
// host tabs carry a section ("authoring", "assets"): a heading starts each, in the order the tabs come
swap("    $('rail-tabs').append(...hostTabs.map(t => {\n",
  "    $('rail-tabs').append(...hostTabs.flatMap((t, i) => [...(t.section && t.section !== hostTabs[i - 1]?.section ? [Object.assign(document.createElement('h4'), "
    + "{ textContent: t.section })] : []), (() => {\n");
swap("      return a;\n    }));\n  }\n", "      return a;\n    })()]));\n  }\n");
swap("      $('shelf-title').textContent = own.label || own.id;\n",
  "      $('shelf-title').textContent = own.label || own.id;\n"
    + "      if (own.about) { $('library-note').hidden = false; $('library-note').textContent = own.about; }\n");

const CHECK = process.argv.includes("--check"), stale = [];

// write a generated file, or with --check note it when it differs
function emit(name, text) {
  const file = path.join(ROOT, "client", name);
  if (!CHECK) fs.writeFileSync(file, text);
  else if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text) stale.push(name);
}

const pinned = fs.readFileSync(path.join(VENDOR, "VERSION"), "utf8").split("\n")[0].split(" ").slice(0, 2).join(" ");
emit("studio.html", `<!-- generated by tools/build-studio.mjs from scavenger's index.html (${pinned}) - do not hand edit -->\n` + html);

// library entries for the editor's tools: the source to drop, and a static preview built like scavenger's
const entries = [];

for (const tool of CATALOG) {
  const text = fs.readFileSync(path.join(ROOT, "client", tool.source), "utf8");
  if (tool.node) {
    const script = /<script type="scv\/node"[^>]*>[\s\S]*?<\/script>/.exec(text)[0];
    entries.push({ id: "inercia-" + tool.node, group: "nodes", section: "inercia", name: tool.node, title: tool.title, sub: "inercia · " + tool.about,
      family: "nodes:" + tool.node, file: "inercia", source: `<!DOCTYPE html>\n<meta charset="utf-8">\n<title>${tool.node}</title>\n${script}\n`,
      preview: { kind: "node", name: tool.node, icon: (/\bicon:\s*'([^']*)'/.exec(script) ?? [])[1] ?? "", color: "" } });
  } else {
    const template = /<template data-scv-comp="[^"]+">[\s\S]*?<\/template>/.exec(text)[0];
    const name = tool.tag.slice(4);
    const css = [...template.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join("\n");
    const markup = template.replace(/^<template[^>]*>/, "").replace(/<\/template>$/, "")
      .replace(/<style>[\s\S]*?<\/style>/g, "").replace(/<script>[\s\S]*?<\/script>/g, "").trim();
    entries.push({ id: "inercia-" + name, group: "components", section: "inercia", name, title: tool.title, sub: "inercia · " + tool.about,
      family: "components:" + name, file: "inercia", source: `<!DOCTYPE html>\n<meta charset="utf-8">\n<title>${name}</title>\n${template}\n`,
      preview: { kind: "component", css, html: markup } });
  }
}

emit("library.js",
  "// generated by tools/build-studio.mjs from client/catalog.js - do not hand edit\nwindow.editorCatalog = " + JSON.stringify(entries, null, 2) + ";\n");
if (!CHECK) console.log(`studio.html and library.js built: ${entries.length} editor tools`);
else if (stale.length) { console.error(`stale: ${stale.join(", ")} - run node tools/build-studio.mjs`); process.exitCode = 1; }