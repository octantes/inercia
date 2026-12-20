# Working on inercia

The inercia engine documents itself: **the files are the documentation**, a test holds them all to one shape, and the docs page is generated from them. Contributing is mostly keeping that true.

- **Zero dependencies, no build step** - every file is a native ES module that runs as written. Node built-ins only for the server and the tests.
- **One factory shape** - anything that holds state is `create*(options) -> api`, returned through `finishApi`, with a complete manifest. There is no second way to make a system.
- **Time is a contract** - simulation code reads time and chance only through `ctx`. Never `Math.random`, never `Date.now` inside a tick.
- **The engine never knows a game** - no game content, names or rules in `control/`, `systems/` or `services/`. The landing page is game side and lives at the root.
- **No silent failure** - bad input throws a clear `TypeError` at the edge; a failure the engine survives is reported, never swallowed; disposal is final; a page that logs a warning fails the browser tier.

## Setup and testing

Clone the repo, then serve and test it - there is nothing to install, the server and the tests are node built-ins only:

```
node serve.mjs           # http://localhost:8000 opens the landing page, and /#docs the docs
npm test                 # node:test, one file per module, every factory against its manifest
npm run test:browser     # headless chromium over the devtools protocol, zero dependencies
```

The browser tier finds Chromium on its own (`CHROME_PATH` overrides it) and skips without one; SwiftShader backs WebGL2 and WebGPU. Its suites are `tests/chrome/*.browser.mjs`: the renderer, the web APIs, and the landing page with its docs.

A rendering case is `tests/cases/<name>.js`, run through `tests/chrome/stage.html?case=<name>`; it checks pixels with `renderer.readPixels()`, since headless screenshots miss WebGPU canvases. The driver, `tests/chrome/driver.mjs`, ships as `inercia/testing/driver.mjs` for a game's own browser tests.

**A behaviour change lands with the test that proves it.** Read stable values only - never a frame mid-transition.

## The file template

**`control/clock.js` is the baseline.** Every engine file, `index.js` and `serve.mjs` open the same way:

```js
// clock is the time substrate; emits ticks with timing data, knows nothing outside of it
// owns scheduling, fixed timesteps, interpolation blend, and time metrics

// CONTRACT: createClock(options) -> { onTick, now, start, stop, pause, resume, step, stats, ... }

// INVARIANTS
// accumulator >= 0 and < stepTime after a frame
// a disposed clock never starts again and takes no new listeners
```

- **`<name> is ...`** - the file says what it is, by its own name, on line 1.
- **`owns ...`** - what it is responsible for, and by omission what it is not.
- **One `CONTRACT` line** - the file's one factory, or its one family of functions, and what it gives back. A file never holds two factories: a second factory is a second file.
- **`RETURNS` lines** - one for each object the contract hands back that has a shape of its own: a sprite handle, an emitter, a body.
- **A blank line** closes each block: what it is and owns, the contract, the returns. A long contract or return goes on under itself on `//   ` lines.
- **`INVARIANTS`** - the rules that always hold, one per line. Write the ones a reader would otherwise have to discover by breaking them.

Below the header, **every function has a one-line comment directly above it**, named arrow functions too. Comments start lowercase and end without a period; object keys get short aligned comments. Inside bodies, comments stay sparse.

**A public method or function that returns a value names it** after ` -> ` at the end of that comment: `// aim at a 3d point -> [x, y, z]`, `// load a texture -> Promise<texture>`. An inline `api` method puts it on its key's comment; a function family can name its returns in the `CONTRACT` instead. Parameters are never written twice: the docs read them from the declaration.

**Errors are part of the shape.** A factory that can fail without throwing makes a `reporter` and hands it to `finishApi`; its manifest lists every code it reports, and a test checks them. A `catch` that swallows on purpose needs an invariant saying why.

Manifests document the options: each carries its `doc`, and a live option its `min`, `max`, `step` and `unit`. `tests/unit/tmplate.test.mjs` enforces the template: one contract, an is-line naming its file, invariants that don't repeat, a comment on every function.

## The house style

The shape of the text is part of the documentation. `node tests/unit/aligner.mjs <files>` sets most of it (comment columns, manifest rows, blank lines, no final newline), and the template test fails any file it would change. The rest you write:

- A factory builds its api as a named object, every key with its comment, then returns it: `const api = { ... }; return finishApi(api, options.signal);`.
- No comment passes column 125: shorten it, or split it into lines that each stand alone. A long CONTRACT or RETURNS line goes on under itself on `//   ` lines.
- No line of code passes 165 characters: split it after a comma or before `&&`, `||`, `?` or `+`, the rest indented two spaces.

The docs page reads `docs.json`, which `tests/unit/docgen.mjs` builds from headers and manifests. After changing a header, a manifest or a method, run it; `tests/unit/docgen.test.mjs` fails while `docs.json` is stale or a return goes unnamed.

The only hand-written docs are in `index.html`: the overview and setup pages, and each domain's one-line lead (`LEADS`) and explainer (`<template data-explainer="<domain>">`). Write them in sentence case, name things as their owners do (WebGL2, glTF, npm), and never open a sentence with code.

## Layout and names

- **`editor/`** is the editor, a tool on top of the engine with its own rules (`editor/AGENTS.md`); the engine never imports it. The house style above holds there too, except for its vendored and generated files; what follows is about the engine.
- Three folders plus `tests/`, never deeper than a folder inside them: **`control/`** is the architecture, **`systems/`** every factory that ticks (a manifest with a `system` registration), **`services/`** everything else, one folder per domain. `assets/` belongs to the landing page, not the engine.
- Dependencies only point down: control imports control, services import control and services, systems import anything below them.
- File names are **five to seven characters**, domain folders **four to six**, lowercase, no separators.
- A shortened word is shortened the same way everywhere: `lvl` for level, `ldr` for loader, `dbg` for debug, `ctl` for controller. Once a short form exists, every name that holds the word uses it.
- A factory's manifest `name` is its file name, so a system has one name in the code, the manifest and any tool built on it.
- Exported functions keep readable names: `createCameraRig`, not `createCamrig`.

The docs page lists every domain and file with what it is and what it owns.

## Adding a factory

1. Write it in `systems/` if it ticks, otherwise in the domain folder it belongs to under `services/`, following the template.
2. Declare its manifest with `defineFactory`: every option with its kind and doc, the exact methods and values of the api, the events it announces, its default kernel registration if it is a system.
3. Export it from `index.js`.
4. Give it a recipe in `tests/unit/recipes.mjs`: the shape and hardening tests then build it, check it against its manifest, dispose it, abort it and hand it null options.
5. Give it its own `tests/unit/<name>.test.mjs` for its behaviour.
6. Run `node tests/unit/docgen.mjs`. If the factory changes how its domain fits together, update the domain's explainer in `index.html`; a new domain needs a lead and an explainer, and a renamed file comes out of any explainer naming it.

## Exposing a live option

A value a running game can change is a **live option**. To give a factory one:

1. In the manifest, mark the option `live: true` with what a control needs: `min`, `max` and `step` for a number, `values` for a closed set, nothing for a boolean; `unit` and `group` when they help. Add `setting: true` if a player would change it.
2. In the factory, add `getOptions()`, returning every live option's value, and `setOptions(partial)`, which applies what it can, reports the rest as `option`, and returns the keys it took. List both in the manifest's methods.

A test fails a live option without a range and a step. Nothing else is needed: the monitor finds it through the manifest, so it shows up in a game's settings with no wiring.

## Workflow

- Branch `main`. Commit messages are a subject line only: lowercase, no prefixes, no body, no trailers.
- Bugfixes are committed as they are found; a release comes when a set of features lands, carrying the fixes along.