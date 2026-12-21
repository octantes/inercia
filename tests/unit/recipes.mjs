// every engine factory with a minimal fake-backed construction, shared by the shape suite

import * as engine from "../../index.js";
import { makeWebGLCanvas, makeScheduler, makeAudioContext, makeElement, makeCaptureCanvas } from "./helpers.mjs";

// build construction recipes; each make(extra) merges extra options such as signal
export function factoryRecipes() {
  const renderer = () => engine.createRenderer({ canvas: makeWebGLCanvas(), backend: "webgl2" });
  const scene = () => engine.createScene();
  const input = () => engine.createInput({ target: null });
  const camera = () => engine.createCamera({});
  const storage = () => engine.createStorage({ backend: engine.createMemoryBackend() });
  const hudCanvas = () => ({ style: {},
    getContext: () => ({ setTransform() {}, clearRect() {}, fillText() {}, fillRect() {}, font: "", fillStyle: "", textAlign: "", textBaseline: "" }) });
  const s = makeScheduler();

  return {
    createClock: (extra) => engine.createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now, ...extra }),
    createKernel: (extra) => engine.createKernel({ ...extra }),
    createOrchestrator: (extra) => engine.createOrchestrator({ update() {}, render() {},
      requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now, ...extra }),
    createRandom: (extra) => engine.createRandom({ seed: 1, ...extra }),
    createRig: (extra) => engine.createRig({ ...extra }),
    createCamera: (extra) => engine.createCamera({ ...extra }),
    createInput: (extra) => engine.createInput({ target: null, ...extra }),
    createScene: (extra) => engine.createScene({ ...extra }),
    createLighting: (extra) => engine.createLighting({ ...extra }),
    createRenderer: (extra) => engine.createRenderer({ canvas: makeWebGLCanvas(), backend: "webgl2", ...extra }),
    createAssets: (extra) => engine.createAssets({ renderer: renderer(), fetch: async () => ({ ok: false }), ...extra }),
    createGltf: (extra) => engine.createGltf({ renderer: renderer(), ...extra }),
    createCollision: (extra) => engine.createCollision({ scene: scene(), ...extra }),
    createPhysics: (extra) => engine.createPhysics({ ...extra }),
    createAudio: (extra) => engine.createAudio({ context: makeAudioContext().ctx, ...extra }),
    createHud: (extra) => engine.createHud({ canvas: hudCanvas(), ...extra }),
    createAnimation: (extra) => engine.createAnimation({ scene: scene(), ...extra }),
    createProceduralMotion: (extra) => engine.createProceduralMotion({ ...extra }),
    createCharacterController: (extra) => engine.createCharacterController({ input: input(), ...extra }),
    createCameraRig: (extra) => engine.createCameraRig({ camera: camera(), target: { position: [0, 0, 0] }, ...extra }),
    createAudioDirector: (extra) => engine.createAudioDirector({ ...extra }),
    createDomOverlay: (extra) => engine.createDomOverlay({ parent: makeElement(), ...extra }),
    createReplay: (extra) => engine.createReplay({ ...extra }),
    createTimePhase: (extra) => engine.createTimePhase({ ...extra }),
    createSceneLoader: (extra) => engine.createSceneLoader({ scene: scene(), ...extra }),
    createLevelBuilder: (extra) => engine.createLevelBuilder({ scene: scene(), renderer: renderer(), ...extra }),
    createParticles: (extra) => engine.createParticles({ renderer: renderer(), ...extra }),
    createAtlas: (extra) => engine.createAtlas({ renderer: renderer(), size: 16, ...extra }),
    createSprites: (extra) => engine.createSprites({ renderer: renderer(), capacity: 4, ...extra }),
    createText: (extra) => engine.createText({ renderer: renderer(), atlasSize: 16,
      rasterize: () => ({ data: new Uint8Array(16), width: 2, height: 2, advance: 2 }), ...extra }),
    createPost: (extra) => engine.createPost({ renderer: renderer(), ...extra }),
    createPanels: (extra) => engine.createPanels({ ...extra }),
    createVerbs: (extra) => engine.createVerbs({ ...extra }),
    createTargeting: (extra) => engine.createTargeting({ scene: scene(), ...extra }),
    createPlanView: (extra) => engine.createPlanView({ canvas: hudCanvas(), ...extra }),
    createStandees: (extra) => engine.createStandees({ renderer: renderer(), ...extra }),
    createLifecycle: (extra) => engine.createLifecycle({ window: new EventTarget(),
      document: Object.assign(new EventTarget(), { visibilityState: "visible" }), ...extra }),
    createOffline: (extra) => engine.createOffline({ window: null, serviceWorker: null, ...extra }),
    createUrlState: (extra) => engine.createUrlState({ window: Object.assign(new EventTarget(),
      { location: { search: "", pathname: "/", hash: "" }, history: { replaceState() {}, pushState() {} } }),
      defaults: { level: 1 }, ...extra }),
    createBroadcast: (extra) => engine.createBroadcast({ name: "recipe-" + Math.random(), ...extra }),
    createDropzone: (extra) => engine.createDropzone({ target: new EventTarget(), ...extra }),
    createCompute: (extra) => engine.createCompute({ prefer: "cpu", ...extra }),
    createLineBatch: (extra) => engine.createLineBatch({ renderer: renderer(), ...extra }),
    createDebugDraw: (extra) => engine.createDebugDraw({ renderer: renderer(), ...extra }),
    createTriggers: (extra) => engine.createTriggers({ scene: scene(), ...extra }),
    createBehaviours: (extra) => engine.createBehaviours({ ...extra }),
    createTimelines: (extra) => engine.createTimelines({ ...extra }),
    createSkeletons: (extra) => engine.createSkeletons({ ...extra }),
    createEvents: (extra) => engine.createEvents({ ...extra }),
    createSky: (extra) => engine.createSky({ renderer: renderer(), ...extra }),
    createCapture: (extra) => engine.createCapture({ canvas: makeCaptureCanvas(), ...extra }),
    createStorage: (extra) => engine.createStorage({ backend: engine.createMemoryBackend(), ...extra }),
    createSaveLoad: (extra) => engine.createSaveLoad({ storage: storage(), ...extra }),
    createStore: (extra) => engine.createStore({ ...extra }),
    createActionMap: (extra) => engine.createActionMap({ input: input(), ...extra }),
    createProfiler: (extra) => engine.createProfiler({ ...extra }),
    createMonitor: (extra) => engine.createMonitor({ ...extra }),
  };
}

// every create* export of the engine barrel that is a factory with a manifest-bearing shape
export function engineFactories() {
  return Object.entries(engine).filter(([name, value]) => /^create[A-Z]/.test(name)
    && typeof value === "function" && !/Backend$/.test(name) && name !== "createRendererFor");
}