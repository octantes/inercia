<p align="center"><a href="https://octantes.github.io/inercia/"><img src="https://raw.githubusercontent.com/octantes/inercia/main/assets/mark.png" width="192" alt="inercia"></a></p>

<p align="center"><a href="https://octantes.github.io/inercia/">landing</a> · <a href="https://octantes.github.io/inercia/#docs">docs</a> · <a href="https://www.npmjs.com/package/inercia">npm</a> · <a href="#setup">setup</a> · <a href="#architecture">architecture</a> · <a href="#license--credits">license</a></p>

# inercia ~ a native web game engine

***The web is not an export target. It is a platform.***

Most game engines are made for native platforms first, and reach the browser through an export. What a game on the web can do, and an exported one can't, gets left out along the way:

- Install it like an app, and play it offline
- Share a link that opens the game exactly where you were
- Open a second tab as a map or inventory, talking to the game in real time
- Drop a file on the page to load it: a level, a model, a save, a mod
- Leave with the back button and come back to the game as you left it
- Record a clip from any camera, straight from the game
- Build the UI in plain HTML and CSS, pinned to the world

**The inercia engine is built to make those things possible, and friendly to a game developer.**

It is vanilla JavaScript that runs as written: no build step, no dependencies, no bundler between the code you read and the code the browser runs. A game made with it is a page, and a page is something anyone can open.

## Setup

```
npm install inercia
```

Then import what you need - this draws a lit triangle on a `<canvas id="view">`:

```js
import { createRendererFor, createCamera, createScene, createLighting, createOrchestrator } from "inercia";

const { renderer } = await createRendererFor({ canvas: document.getElementById("view"), fallback: true });

const camera = createCamera({ position: [0, 0, 3], fov: 60 });
const scene = createScene();
const lighting = createLighting();

lighting.setAmbient([1, 1, 1], 0.4);
lighting.setDirectional([0, -1, -1], [1, 1, 1], 1);

const triangle = renderer.createMesh({
  positions: new Float32Array([-1, -1, 0, 1, -1, 0, 0, 1, 0]),
  normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
});

scene.createEntity({ id: "triangle", mesh: triangle, material: renderer.createMaterial({ color: [0.6, 0.42, 0.6, 1] }) });

createOrchestrator({
  world: { camera, scene, lighting },
  update: () => {},
  render: () => renderer.render(scene.buildDrawList(camera), camera, lighting.getRenderData()),
}).start();
```

Without a bundler, the engine runs as is, through an import map.

### The editor

inercia comes with its editor: an infinite canvas where a game's levels, characters, behaviours and assets are authored as plain files in its `project/` folder, while the game runs beside them. It is opt in - the engine never loads it, and a game that does not use it ships none of it:

```
npx inercia path/to/game
```

To work on the engine itself, the full guide is in **[contributing](CONTRIBUTING.md)**.

## Architecture

The engine is three folders, plus its tests, and a dependency only ever points down. Games import everything from `index.js`.

| Layer       | What it holds                                                                                   |
|-------------|-------------------------------------------------------------------------------------------------|
| `control/`  | The core that keeps time, decides what runs when, and defines the shape every piece is built on |
| `services/` | Everything a game can call, one folder per domain                                               |
| `systems/`  | Every factory that ticks to a clock, and nothing else                                           |

Internal file names are short on purpose, in the spirit of the old DOS 8.3 convention: every name fits in eight characters, a word is shortened the same way everywhere, and a factory's manifest is named after its file.

The exported functions keep readable names - `createCameraRig`, not `createCamrig`.

## The Clock - Time is a contract

**The simulation runs in fixed steps, and nothing else is wired to the clock.**

Time reaches the game only through the tick, and every tick carries one seeded source of chance. The same seed and the same inputs give the same game on every machine - which is what makes replays, saves and tests mean something.

Drawing, input and the simulation are kept apart, so the game can pause while its menus stay alive, run faster or slower, or stop entirely. If game code calls `Math.random` or `Date.now` directly, the engine warns.

## Factories - One shape for everything

**Every piece of the engine can be created as many times as you need.**

A camera, a physics world, a save slot: each is a factory - a function that takes options and returns a fresh API that shares no state with any other. Two cameras for split screen, a second physics world for a preview, a whole game running inside another on a clock of its own: each instance owns its state and is disposed on its own. There is no second way to make a system.

Each factory also carries a manifest describing what it takes, what it gives back and what can change while it runs. One shape means one way to learn, stop, measure and test anything in the engine.

Because every piece describes itself, you can build your own editor on top of the engine: one that lists every system, creates them from data, connects them by name and tunes the game while it runs - without the engine knowing the editor exists.

## Stats - Everything is inspectable

**The engine can always tell you what it is doing, and what went wrong.**

Every piece measures itself, every failure is reported in one format with its source and its reason, and nothing is swallowed. All of it meets in one place, as plain data: enough to build a debug panel without wiring a single control by hand.

**Settings come for free.** The options a player would change are marked in their manifests with a range and a unit, so a settings menu builds itself, and a game's own knobs join the same list in one call.

## Read the docs

**Every file documents itself, and [the docs](https://octantes.github.io/inercia/#docs) present it.**

Each file opens by saying what it is and what it owns, then gives its contract and the invariants it keeps (the rules that hold no matter what), and every factory declares its options and methods in a manifest. The docs are read from both, file by file, and a test fails while they disagree with the code, so they cannot drift.

Start with [setup](https://octantes.github.io/inercia/#docs/setup) to put the engine on a page, or with `control/clock.js` in the source: it is the template every other file follows, and the heart of the loop.

## License & Credits

Use it however you like, including commercially and in closed-source projects. **Linking this repo is much appreciated,** the [Apache License 2.0](LICENSE) is here for protection, not restriction.

`inercia` - built by [@octantes](https://github.com/octantes)