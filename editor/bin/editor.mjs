#!/usr/bin/env node

// editor is the inercia command: it registers games and starts a studio for every registered one
// owns reading the command line and what it prints

// CONTRACT: inercia -> starts every registered studio;
//   inercia <game> [--project <folder>] [--port <n>] -> registers it first;
//   inercia --list -> prints the registry; inercia --forget <name> -> unregisters one

// INVARIANTS
// the project folder defaults to <game>/project
// each project keeps its port, and the studio's rail switches between them
// forgetting a project never touches its files

import { registryPath, readRegistry, addProject, removeProject, startAll } from "../server/projects.mjs";

const args = process.argv.slice(2);

// the value after a flag
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : undefined; };

// whether a bare flag is present
const has = (name) => { const i = args.indexOf(name); if (i >= 0) args.splice(i, 1); return i >= 0; };
const file = registryPath();
const forget = flag("--forget");
const project = flag("--project");
const port = flag("--port");
const list = has("--list");
const game = args[0];

if (forget) {
  console.log(removeProject(file, forget) ? `forgot ${forget}` : `no project named ${forget}`);
  process.exit(0);
}

if (game) {
  const entry = addProject(file, { game, project, port: port ? Number(port) : undefined });
  console.log(`registered ${entry.name} on port ${entry.port}`);
}

if (list) {
  for (const p of readRegistry(file)) console.log(`${p.name}\t:${p.port}\t${p.game}${p.project ? " (project " + p.project + ")" : ""}`);
  process.exit(0);
}

if (!readRegistry(file).length) {
  console.error("usage: inercia <game folder> [--project <folder>] [--port <n>] - registers the game and starts every studio\n       inercia            starts "
    + "every registered studio\n       inercia --list | --forget <name>");
  process.exit(1);
}

const { servers } = await startAll({ file, host: "127.0.0.1" });

if (!servers.length) process.exit(1);
for (const s of servers) console.log(`${s.name}\thttp://localhost:${s.port} (project ${s.project.dir})`);