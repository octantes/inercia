# inercia - for agents

A native web game engine and its editor: vanilla ES modules, no dependencies, no build step. This file holds what no single file can say: how to work here, the layout, how the loop and the systems fit together, and why.

Everything else is written once, in its own place:
- **A file's contract, behaviour and invariants** - its header. Read it before changing the file; change it with the file.
- **How-to and house style** - `CONTRIBUTING.md`: the file template, the house style, layout and names, adding a factory, exposing a live option, testing, the workflow.
- **What a factory takes and exposes** - its manifest (`create*.manifest`), which is data: list it rather than guess.

## Working here
- `npm test` runs the node tier; `npm run test:browser` runs headless chromium over the browser cases. Both must pass before a commit.
- After editing, run `node tests/unit/aligner.mjs <files>`: it fixes the house style (comment columns, empty lines, manifest rows). What it cannot fix, `tests/unit/tmplate.test.mjs` fails on: the header, a comment above every function, lowercase comments without a trailing period, no comment past column 125, no code line past 165, the layout, the names, the import direction.
- A public method or function that returns a value ends its one-line comment with ` -> shape`. After changing a header, a manifest or a method, run `node tests/unit/docgen.mjs`: it rewrites `docs.json`, the reference the docs page (`index.html#docs`) reads, and a test fails while it is stale.
- `npm run serve` serves the repo at port 8000 (`serve.mjs`, Node built-ins only).
- A long function gets headings: a one-line comment over each block, saying what the block is for.
- Commits: subject line only, lazy lowercase style ("initial git repository setup"), no conventional prefixes, no body, no trailers. Branch `main`.
- The engine never names a game. No game's content, names or rules go into `control/`, `systems/`, `services/` or this file.

## The editor
- `editor/` is inercia's editor: an infinite canvas to author a game's project files with, while the game runs in it. `editor/AGENTS.md` is its contract; read it before working there.
- **It is opt in.** The editor imports the engine; no engine file imports or names the editor (a test holds it). A game that does not use it loads none of it, and a deploy leaves the folder out.
- **It is a tool, not engine code.** The file template and the house style in `CONTRIBUTING.md` hold there too (no final newline, comment columns, line widths; run the aligner). The engine's layout, file names, manifests and docs page do not.
- What the editor needs from the engine is added to the engine as something any tool could use: a manifest field, a method, a trace. Never a special case for the editor.
- `npm run editor -- <game folder>` registers a game and opens its studio; `npm run editor` starts every registered one. Installed, the same command is `npx inercia`.
- `npm test` and `npm run test:browser` run both, the engine's and the editor's.

## Principles
- **Built for the web, not ported to it** - harness what only the web has (rAF, visibility and bfcache, WebGPU compute and storage, workers, SharedArrayBuffer, Web Audio, IndexedDB, WebCodecs) instead of hiding it.
- **Forward, not compatible** - when a better web-native way appears, the engine moves to it and changes or drops the old api outright: no deprecation layer, no shim keeping old calls working, no fallback kept for older browsers. A game that needs things to keep working pins the engine to a version and stays on it.
- **The engine stays a substrate** - game-logic agnostic and reusable. Game code lives outside it: the landing page at the root (`index.html`) is game side and outside every engine rule.
- **Robustness and known invariants over speed** - simplicity preferred, complexity scrutinized.
- **No silent failure** - bad input is refused at the edge with a clear `TypeError`; a failure the engine survives is reported, never swallowed. An error swallowed on purpose is allowed only where the file's invariants say why.
- **Disposal is final** - a disposed api never restarts a loop, uploads, plays, registers or posts again, and work still in flight (loads, registrations, storage reads, pointer-lock requests) cleans up after itself when it lands. The one deliberate exception: the clock's `step()` still advances time after dispose, for deterministic use.

## Layout
- The engine is four folders, never deeper than a folder inside them; `tests/unit/tmplate.test.mjs` holds the layout. A fifth, `assets/`, belongs to the landing page, not the engine: its fonts, images and link preview.
  - `control/` - the architecture, named like a processor's control unit: `clock` (time), `kernel` (dispatch), `orchstr` (composition), `monitor` (inspection), `factory` (the factory shape, reports and the relay), `random` (the seeded stream).
  - `systems/` - every factory that ticks, that is whose manifest declares a kernel registration (`system`): `input`, `camera`, `scene`, `lights`, `actions`, `target`, `physics`, `charctl`, `camrig`, `trigger`, `animate`, `dayclck`, `prtcls`, `standee`, `behavr`, `timeln`, `skeletn`, `profilr`. Nothing that ticks lives anywhere else.
  - `services/` - everything a game calls, one folder per domain:
    - `maths/` vector, quatern, matrix, frustum: the math everything is written in
    - `render/` render, startup, postfx, compute, skybox, sprites, labels, lnbatch, atlas, figure, basis, ribbon, skinmat
    - `bcknds/` the renderer backends canvas, webgl2 and webgpu, their common module, the shader sources glslsrc and wgslsrc
    - `physcs/` collidr, trimath, bvhtree
    - `world/` levels, scenldr, gltfldr, assets, procmtn, layout, surface, verbs
    - `audio/` audio, audiodr
    - `screen/` hudview, panels, mapview, domui
    - `state/` events, store, storage and its backends (local, indexdb, memory), slots
    - `webapi/` brdcast, offline, swcache, dropzn, lifecyc, urlstat
    - `devtls/` dbgdraw, capture, replay
  - `tests/` - `unit/` (node tests, one per module, plus helpers, recipes and the aligner), `chrome/` (the browser tier and its driver), `cases/` (the pages the browser tier runs).
- Imports point down only: control imports control; services import control and services; systems import anything below them. A service never imports a system.
- Games import from `index.js`, which re-exports every public factory, so files are free to move between folders.
- Names: file names are 5 to 7 characters and folder names 4 to 6, lowercase, no separators, in the spirit of DOS 8.3 filenames. A shortened word is shortened the same way everywhere (`CONTRIBUTING.md` lists them). A factory's manifest `name` is its file name; exported functions keep readable names (`createCameraRig`).

## Factory shape · `control/factory.js`
- Every module that holds state is a factory: `create*(options) -> api`, built as a named `api` object and returned through `finishApi(api, options.signal)`. One file holds one factory, or one family of plain functions.
- Every factory carries a frozen `create*.manifest`, attached by `defineFactory`: `{ name, tier, summary, options, methods, values, events, reports, system }`.
  - `tier` is where it lives: `control`, `system` or `service`.
  - `options` maps each option to `{ kind, doc, type?, default?, of?, live?, setting?, min?, max?, step?, unit?, values?, group? }`. `value` is plain data, `capability` is another factory's api (`of` names it), `hook` is a function.
  - `live: true` marks a value option the running api takes through `setOptions`; every live option carries a range and a step, for the tools that build controls. `setting: true` on a live option marks it as a player setting.
  - `events` lists what it announces: the types it emits on an events capability (`trigger:enter`), and `change` when it offers `onChange`.
  - `reports` lists the diagnostic codes it can raise; a factory that reports has `onReport` among its methods and `reports` among its values.
  - `methods` and `values` list the api members exactly; `system` is the default kernel registration `{ phase, order }`.
  - Manifests describe and never steer: nothing in the engine reads a manifest to decide what to do.
- Every api has `stats()` (plain json-safe data), an idempotent `dispose()` and a live `disposed` flag; every factory accepts `options.signal`, and aborting it disposes the api (an already-aborted signal disposes at creation).
- Everything with a `tick` also has an `id` (`options.id`, defaulting to its name), so any of them can be handed to the orchestrator as a system.
- Public methods take `null` as "no options" (`opts ??= {}`), check vectors through `vec3Arg(value, label)`, and validate anything they store before keeping it, so one bad call never poisons later ones.
- Hooks are allowed everywhere and declared in the manifest; an authoring layer maps them to named references before saving.
- The proofs: `tests/unit/factory.test.mjs` checks every factory against its manifest, on live instances built from `tests/unit/recipes.mjs` (a new factory needs a recipe); `harden.test.mjs` calls every factory with `null`; `apifuzz.test.mjs` throws junk at every service and fails on a crash from deep inside.

## The loop
- Time reaches systems only through the tick: clock > orchestrator > kernel > `ctx`. Nothing else is wired to the clock.
- The clock emits `catchUpSteps` and `blend` each frame; the kernel runs the update phase `catchUpSteps` times, then the presentation and render phases once.
- Phases, in order:
  - **input** normalizes external state
  - **update** advances the simulation by one fixed step
  - **presentation** interpolates, read-only on simulation state
  - **render** draws
- Interpolation belongs to the game and camera layer: the loop provides `blend`, and they blend previous and current state.
- Because these are apart, the simulation can pause while presentation stays alive, change speed (`timeScale`) on its own, or the whole engine can stop.
- Errors: an engine-internal error pauses the clock; a system error is reported and the system skipped, unless it is fatal.
- Everything runs headless: `requestFrame`, `now` and `step()` drive the clock in tests.
- Systems order:
  - input: `input` 0, `actions` 10, then a game's look systems
  - update: `beginFrame` hooks -1000, `dayclck` -10, `animate` 4, `charctl` 5, `physics` 8, `skeletn` 9, `scene` 10, `standee` 12, `camrig` 15, `camera` and `lights` 20, `trigger` 25, `target` 26, `behavr` 27, `timeln` 28, `prtcls` 30
  - presentation: interpolation, at each capability's `interpolateOrder`
  - render: the game's render function at 0, `profilr` at 1000

## Determinism · `control/orchstr.js`, `control/random.js`
- Every dispatch `ctx` carries `ctx.random`, one seeded stream (mulberry32) owned by the orchestrator; simulation code draws from it, never from `Math.random`, and reads time only from `ctx`, never from `Date.now`.
- `createOrchestrator({ seed })` defaults to seed 1; `deterministic: false` seeds from platform entropy.
- `strict` (on when deterministic) warns once per source when update-phase code calls `Math.random` or `Date.now`. It never changes a value, and restores the globals when the phase exits, even after a fatal error.
- Streams save and restore exactly (`state` / `setState`); `fork(label)` derives an independent stream without advancing the parent.
- Wall-clock reads stay legitimate outside the simulation: assets, storage timestamps, profiler timing.
- A fixed step, deterministic input, `ctx.random` and no hidden state make replay possible.

## Rendering and the web
- WebGL2 is the baseline; WebGPU and a 2D canvas are backends behind the same renderer abstraction, never a rewrite.
- Scope: 3D, first and third person. The camera is its own system, not tied to a player, and supports any point of view.
- HTML stays dumb: a full-screen canvas, no borders, gaps, padding or margins. DPR scaling belongs to the renderer: ResizeObserver first, window resize as the fallback.
- `serve.mjs`: port 8000 or `node serve.mjs <port>`; `startServer({ port: 0 })` for harnesses.
  - It refuses dotfiles, `node_modules`, and `tests/` unless `allowTests`.
  - `mounts: { name: dir }` serves another folder under one first path segment, with the same fencing: a game serves itself at `/` and the engine at `/inercia/`.
  - A folder path (`/`, `/game/`) serves that folder's `index.html`.
  - `routes(req, res, url)` runs before the files and claims a request by returning (a promise of) true, so a tool can add an api on the same origin; a throw answers 500.
  - Pages are cross-origin isolated by default (COOP/COEP); `isolated: false` drops it for pages that embed outside content.
- Packaging: the package `inercia` exports `.` (`index.js`), `./serve` (`serve.mjs`), and `./testing/driver.mjs` with the `pngread.mjs` it needs (the headless chromium driver, for other packages' browser tests). It ships `control`, `systems`, `services`, `index.js`, `serve.mjs`, those two driver files and the editor (`editor/` without its tests and build tools, behind `./editor` and the `inercia` command); never the landing page, its `assets/` or the tests.
- A game imports `"inercia"` through an import map pointing at `/inercia/index.js`: its dev server mounts the engine there, and a deploy puts a tagged copy at the same url. Service workers get no import map, so a game's `sw.js` imports `/inercia/services/webapi/swcache.js` by url.
- The browser tier drives headless chromium over the devtools protocol (`tests/chrome/driver.mjs`, zero dependencies; `CHROME_PATH` overrides discovery; suites skip when no browser exists). SwiftShader backs both WebGL2 and WebGPU.
  - `tests/chrome/stage.html?case=<name>` runs `tests/cases/<name>.js` and publishes `window.__result`. Cases check pixels through `renderer.readPixels()`, because headless screenshots leave out WebGPU canvases.
  - A page must log no errors and no warnings: WebGPU validation failures arrive only as console warnings, so a silently invalid pipeline fails the suite.
  - The cases are the end-to-end coverage: backends, shadows and culled casters, context loss and restore, the webgpu fallback, offline boot through a worker, two tabs over the broadcast channel, compute, overlays.

## Architecture diagram

```mermaid
graph TD
  Game[game] -.->|world bag| Orchestrator
  subgraph Control
    Clock
    Kernel
    Orchestrator[orchstr]
    Monitor
    Factory[factory, reports, relay]
    Random
  end
  subgraph Systems
    Input
    Camera
    Scene
    Lights
    Actions
    Target
    Physics
    Charctl
    Camrig
    Trigger
    Animate
    Dayclck
    Prtcls
    Standee
    Behavr
    Timeln
    Skeletn
    Profilr
  end
  subgraph Services
    Render[render, startup, postfx, skybox, sprites, labels, lnbatch, atlas, compute]
    Figure[figure, basis, ribbon, skinmat]
    Bcknds[canvas, webgl2, webgpu, glslsrc, wgslsrc]
    Physcs[collidr, trimath, bvhtree]
    Maths[vector, quatern, matrix, frustum]
    World[levels, scenldr, gltfldr, assets, procmtn, layout, surface, verbs]
    Screen[hudview, panels, mapview, domui]
    State[events, store, storage, slots]
    Webapi[lifecyc, offline, swcache, urlstat, brdcast, dropzn]
    Audio[audio, audiodr]
    Devtls[dbgdraw, capture, replay]
  end

  Clock -->|ticks| Orchestrator
  Orchestrator -->|dispatch| Kernel
  Orchestrator -->|sources| Monitor
  Kernel -->|input| Input
  Kernel -->|input| Actions
  Kernel -->|update| Physics
  Kernel -->|update| Charctl
  Kernel -->|update| Scene
  Kernel -->|update| Camrig
  Kernel -->|update| Target
  Kernel -->|update| Behavr
  Behavr --> State
  Kernel -->|update| Timeln
  Behavr --> Timeln
  Timeln --> State
  Kernel -->|update| Skeletn
  Kernel -->|render| Profilr
  Profilr --> Monitor
  Actions --> Input
  Charctl --> Physcs
  Physics --> Physcs
  Camrig --> Charctl
  Target --> Physcs
  World --> Physcs
  Standee --> Figure
  Standee --> Render
  Prtcls --> Render
  Render --> Bcknds
  Screen --> Camera
  Webapi -->|pause| Orchestrator
  State -.->|reports| Monitor
```

## Where it stands
- **1.0** is the shape in the repo, built in this order:
  1. one factory shape
  2. the chromium test tier
  3. normal worlds: mesh colliders, capsule character, level builder
  4. the physics solver
  5. rendering completeness: instancing, ortho, sprites with atlas and mattes, particles, render targets and post, world text, skinning and gltf animation
  6. interaction: action contexts, panels, verbs, targeting, plan view, standees
  7. the web layer: lifecycle, offline and install, url state, broadcast channel, drag and drop, webgpu compute, gamepad bindings, overlay anchoring
- **Authoring** - factories return api objects and carry manifests on purpose: a tool outside the engine can list every system, build it from data, wire capabilities by name, and tune live options while the game runs. An authoring layer works over the same factories and kernel; it is never a separate runtime.
- **After 1.0** - workers and deeper web capabilities, and what authoring tools built on the manifests ask of the engine.
- **Deferred** - system lifecycle hooks (init, dispose); a variable-timestep physics mode; animation blend trees (skinned meshes, keyframe clips and kinematic skeletons with ik are in, and standees drive `services/render/figure.js` layers with procedural motion); workers and SharedArrayBuffer simulation (`serve.mjs` is already cross-origin isolated); WebCodecs capture.