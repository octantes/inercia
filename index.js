// index is the engine's one entry: what it exports is the public api, and nothing else is
// owns no code; every name comes from the file that defines it

// CONTRACT: import { ... } from "inercia" -> every public factory and function of the engine, by name

// INVARIANTS
// every factory and function a game calls is exported here, under the name its file gives it
// internal by design: the renderer backends and their helpers, vec3Arg
// a service worker imports installCache as inercia/services/webapi/swcache.js
// nothing here is renamed, wrapped or defaulted

export { createClock } from "./control/clock.js";
export { createKernel } from "./control/kernel.js";
export { createRandom, seedFrom, freshSeed } from "./control/random.js";
export { defineFactory, finishApi, bindSignal, validateManifest, reporter, manifestOf, relayStats } from "./control/factory.js";
export * from "./services/maths/vector.js";
export * from "./services/maths/quatern.js";
export * from "./services/maths/matrix.js";
export * from "./services/maths/frustum.js";
export { lineCorners, screenThickness } from "./services/render/ribbon.js";
export { cutGaps, validateRooms, compileRooms, segmentOnEdge, sanitizeLevel } from "./services/world/layout.js";
export { createRig } from "./services/render/figure.js";
export { rigBasis } from "./services/render/basis.js";
export { createCamera } from "./systems/camera.js";
export { createInput } from "./systems/input.js";
export { createScene } from "./systems/scene.js";
export { createLighting } from "./systems/lights.js";
export { createRenderer } from "./services/render/render.js";
export { createRendererFor } from "./services/render/startup.js";
export { createAssets } from "./services/world/assets.js";
export { createGltf } from "./services/world/gltfldr.js";
export { createCollision } from "./services/physcs/collidr.js";
export { createPhysics } from "./systems/physics.js";
export { createAudio } from "./services/audio/audio.js";
export { createHud } from "./services/screen/hudview.js";
export { createAnimation } from "./systems/animate.js";
export { createProceduralMotion } from "./services/world/procmtn.js";
export { createCharacterController } from "./systems/charctl.js";
export { createCameraRig } from "./systems/camrig.js";
export { createAudioDirector } from "./services/audio/audiodr.js";
export { createDomOverlay } from "./services/screen/domui.js";
export { createReplay } from "./services/devtls/replay.js";
export { createTimePhase } from "./systems/dayclck.js";
export { createSceneLoader } from "./services/world/scenldr.js";
export { createLevelBuilder, nodeColliderMode } from "./services/world/levels.js";
export { createParticles } from "./systems/prtcls.js";
export { createAtlas } from "./services/render/atlas.js";
export { createSprites } from "./services/render/sprites.js";
export { createText } from "./services/render/labels.js";
export { createPost, POST_EFFECTS } from "./services/render/postfx.js";
export { createPanels } from "./services/screen/panels.js";
export { createVerbs } from "./services/world/verbs.js";
export { createTargeting } from "./systems/target.js";
export { createPlanView } from "./services/screen/mapview.js";
export { createStandees } from "./systems/standee.js";
export { createLifecycle } from "./services/webapi/lifecyc.js";
export { createOffline } from "./services/webapi/offline.js";
export { createUrlState } from "./services/webapi/urlstat.js";
export { createBroadcast } from "./services/webapi/brdcast.js";
export { createDropzone } from "./services/webapi/dropzn.js";
export { createCompute } from "./services/render/compute.js";
export { createLineBatch } from "./services/render/lnbatch.js";
export { createDebugDraw } from "./services/devtls/dbgdraw.js";
export { createTriggers } from "./systems/trigger.js";
export { createBehaviours } from "./systems/behavr.js";
export { createTimelines } from "./systems/timeln.js";
export { createSkeletons } from "./systems/skeletn.js";
export { createEvents } from "./services/state/events.js";
export { createSky } from "./services/render/skybox.js";
export { createCapture } from "./services/devtls/capture.js";
export { createStorage } from "./services/state/storage.js";
export { createLocalStorageBackend } from "./services/state/local.js";
export { createIndexedDBBackend } from "./services/state/indexdb.js";
export { createMemoryBackend } from "./services/state/memory.js";
export { createSaveLoad } from "./services/state/slots.js";
export { createStore } from "./services/state/store.js";
export { createActionMap } from "./systems/actions.js";
export { createProfiler } from "./systems/profilr.js";
export { createOrchestrator } from "./control/orchstr.js";
export { createMonitor } from "./control/monitor.js";
export { buildBVH } from "./services/physcs/bvhtree.js";
export { skinMatrices } from "./services/render/skinmat.js";
export { rayTriangle, closestPointTriangle, closestSegmentSegment, closestSegmentTriangle, sweepSphereTriangle, triangleNormal } from "./services/physcs/trimath.js";
export { triangulate, clipConvex, mergeWalls, wallMesh, floorMesh, joinMeshes } from "./services/world/surface.js";