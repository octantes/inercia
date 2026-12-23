// the editor's tools follow pure-renderers' guidelines for components:
//   colour by role, square, one shared base, and no markup written as strings

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const client = fileURLToPath(new URL("../client/", import.meta.url));

// every tool template, by name
const templates = readdirSync(client + "components").filter((f) => f.endsWith(".html"));

// every hand-written client script, relative to the client folder
const scripts = readdirSync(client, { recursive: true }).filter((f) => /\.m?js$/.test(f) && !/^(library|studio)\b/.test(f));

// the style block of a template
const styleOf = (file) => /<style>([\s\S]*?)<\/style>/.exec(readFileSync(client + "components/" + file, "utf8"))?.[1] ?? "";

test("every tool imports the shared base first and colours only through the roles", () => {
  const scavenger = /var\(--(border|text-[a-z]+|background-[a-z]+|corner-[a-z]+|fs-[a-z]|font-mono|input|output|danger|success)\b/;

  for (const file of templates) {
    const css = styleOf(file);
    assert.match(css.trim(), /^@import "\/editor\/components\/base\.css";/, file + " starts from the base");
    assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(/i, file + " names a colour instead of a role");
    assert.doesNotMatch(css, scavenger, file + " reads a scavenger token instead of a role");
    assert.doesNotMatch(css, /border-radius|box-shadow/, file + " is square and flat");
  }
});

test("no client script writes markup as a string or paint as an inline style", () => {
  for (const file of scripts) {
    const text = readFileSync(client + file, "utf8");
    assert.doesNotMatch(text, /\.innerHTML\s*=|insertAdjacentHTML/, file + " builds dom from a string");
    assert.doesNotMatch(text, /\.style\.(cssText|color|background\w*|outline|border\w*)\s*=/, file + " paints inline");
  }
});

test("the roles the tools read are all defined", () => {
  const roles = readFileSync(client + "roles.css", "utf8");
  const used = new Set([...templates.map(styleOf), readFileSync(client + "components/base.css", "utf8")].join("\n").match(/--pure-[a-z-]+/g));
  for (const role of used) assert.match(roles, new RegExp(role + ":"), role + " is defined in roles.css");
});