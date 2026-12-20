// projects is the one editor setup: every game you author, each served by its own studio, all started together
// owns the registry file, project names and ports, and starting every registered studio

// CONTRACT: registryPath(env?) -> file; readRegistry(file) -> [{ name, game, project?, port }];
//   addProject(file, { game, project?, port? }) -> entry; removeProject(file, name) -> boolean;
//   startAll({ file, host }) -> { servers, close() }

// INVARIANTS
// the registry is a plain file: { version, projects: [{ name, game, project?, port }] }
// it sits at $INERCIA_HOME/projects.json, else $XDG_CONFIG_HOME/inercia, else ~/.config/inercia
// each project keeps its own port for good, so its origin and the page state kept there never change
// ports count up from 8100
// names are the game folder's name, made unique with -2, -3...
// a game already registered is found again, not added twice
// a project whose folder is gone or port is taken is skipped with a warning; the others still start
// a missing or unreadable registry reads as empty

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startEditor } from "./server.mjs";

const FIRST_PORT = 8100;

// where the registry lives -> path
export function registryPath(env = process.env) {
  const home = env.INERCIA_HOME || path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "inercia");
  return path.join(home, "projects.json");
}

// every registered project -> [{ name, game, project?, port }]
export function readRegistry(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")).projects ?? []; } catch { return []; }
}

// write the registry atomically
function writeRegistry(file, projects) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, projects }, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

// register a game (or find it registered), returning its entry -> entry
export function addProject(file, { game, project, port } = {}) {
  if (typeof game !== "string") throw new TypeError("addProject needs the game folder");

  const projects = readRegistry(file);
  const gameDir = path.resolve(game), projectDir = project ? path.resolve(project) : undefined;
  const known = projects.find((p) => p.game === gameDir && p.project === projectDir);

  if (known) {
    if (port && known.port !== port) { known.port = port; writeRegistry(file, projects); }
    return known;
  }

  const base = path.basename(gameDir).toLowerCase().replace(/[^a-z0-9-]+/g, "-") || "game";

  let name = base;

  for (let n = 2; projects.some((p) => p.name === name); n++) name = base + "-" + n;

  const used = new Set(projects.map((p) => p.port));

  let free = port ?? FIRST_PORT;
  while (!port && used.has(free)) free++;

  const entry = { name, game: gameDir, ...(projectDir ? { project: projectDir } : {}), port: free };
  projects.push(entry);
  writeRegistry(file, projects);

  return entry;
}

// unregister a project by name (its files are untouched) -> boolean
export function removeProject(file, name) {
  const projects = readRegistry(file);
  const kept = projects.filter((p) => p.name !== name);
  if (kept.length === projects.length) return false;
  writeRegistry(file, kept);
  return true;
}

// start a studio for every registered project; each lists all of them for the switcher -> Promise<{ servers, close }>
export async function startAll({ file = registryPath(), host = "127.0.0.1", log = console } = {}) {
  const servers = [];

  // the switcher's view: every running project, with its board count
  const projects = () => servers.map((s) => ({ name: s.name, port: s.port, boards: s.boards.list().filter((b) => !b.deletedAt && !b.parent).length }));

  for (const entry of readRegistry(file)) {
    if (!fs.existsSync(entry.game)) { log.warn(`inercia: ${entry.name}: ${entry.game} is gone, skipped`); continue; }
    try {
      const s = await startEditor({ game: entry.game, project: entry.project, port: entry.port, host, name: entry.name, projects });
      servers.push(Object.assign(s, { name: entry.name }));
    } catch (e) {
      log.warn(`inercia: ${entry.name}: ${e.code === "EADDRINUSE" ? `port ${entry.port} in use` : e.message}, skipped`);
    }
  }

  return { servers, close: () => Promise.all(servers.map((s) => s.close())) };
}