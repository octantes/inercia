// shared test helpers; fake canvases used across suites

// create a fake canvas with 2d and webgl2 contexts for renderer tests
export function makeWebGLCanvas() {
  const contexts = {};
  return {
    width: 0,
    height: 0,
    style: {},
    getContext: (type) => {
      if (contexts[type]) return contexts[type];

      if (type === "2d") {
        contexts[type] = {
          fillStyle: "",
          fillRect: () => {},
          clearRect: () => {},
          setTransform: () => {},
        };
      } else if (type === "webgl2") {
        contexts[type] = {
          enable: () => {},
          clearColor: () => {},
          clear: () => {},
          depthMask: () => {},
          depthFunc: () => {},
          disable: () => {},
          enable: () => {},
          pixelStorei: () => {},
          viewport: () => {},
          createShader: () => ({}),
          shaderSource: () => {},
          compileShader: () => {},
          getShaderParameter: () => true,
          getShaderInfoLog: () => "",
          createProgram: () => ({}),
          attachShader: () => {},
          linkProgram: () => {},
          getProgramParameter: () => true,
          getProgramInfoLog: () => "",
          useProgram: () => {},
          createVertexArray: () => ({}),
          bindVertexArray: () => {},
          createBuffer: () => ({}),
          bindBuffer: () => {},
          createTexture: () => ({}),
          deleteTexture: () => {},
          bindTexture: () => {},
          activeTexture: () => {},
          texImage2D: () => {},
          texParameteri: () => {},
          bufferData: () => {},
          enableVertexAttribArray: () => {},
          vertexAttribPointer: () => {},
          disableVertexAttribArray: () => {},
          vertexAttrib3f: () => {},
          vertexAttrib2f: () => {},
          vertexAttrib4f: () => {},
          vertexAttribDivisor: () => {},
          drawArraysInstanced: () => {},
          drawElementsInstanced: () => {},
          bufferSubData: () => {},
          uniform1f: () => {},
          uniform2f: () => {},
          uniform3fv: () => {},
          createFramebuffer: () => ({}),
          bindFramebuffer: () => {},
          framebufferTexture2D: () => {},
          deleteFramebuffer: () => {},
          createRenderbuffer: () => ({}),
          bindRenderbuffer: () => {},
          renderbufferStorage: () => {},
          renderbufferStorageMultisample: () => {},
          blitFramebuffer: () => {},
          framebufferRenderbuffer: () => {},
          deleteRenderbuffer: () => {},
          checkFramebufferStatus: () => 36053,
          blendFunc: () => {},
          clearDepth: () => {},
          getUniformLocation: () => ({}),
          uniformMatrix4fv: () => {},
          uniform4fv: () => {},
          uniform1i: () => {},
          drawArrays: () => {},
          drawElements: () => {},
          deleteVertexArray: () => {},
          deleteBuffer: () => {},
          deleteProgram: () => {},
          deleteShader: () => {},
          getExtension: (name) => (name === "EXT_color_buffer_float" ? {} : null), // float targets, as browsers have
          COLOR_BUFFER_BIT: 1,
          DEPTH_BUFFER_BIT: 2,
          DEPTH_TEST: 3,
          CULL_FACE: 4,
          VERTEX_SHADER: 5,
          FRAGMENT_SHADER: 6,
          ARRAY_BUFFER: 7,
          ELEMENT_ARRAY_BUFFER: 8,
          STATIC_DRAW: 9,
          FLOAT: 10,
          TRIANGLES: 11,
          LINES: 12,
          TEXTURE_2D: 20,
          TEXTURE0: 21,
          RGBA: 22,
          UNSIGNED_BYTE: 23,
          LINEAR: 24,
          NEAREST: 25,
          REPEAT: 26,
          CLAMP_TO_EDGE: 27,
          TEXTURE_MIN_FILTER: 28,
          TEXTURE_MAG_FILTER: 29,
          TEXTURE_WRAP_S: 30,
          TEXTURE_WRAP_T: 31,
          LESS: 32,
          LEQUAL: 33,
          UNPACK_FLIP_Y_WEBGL: 34,
          UNSIGNED_SHORT: 12,
          UNSIGNED_INT: 13,
          LINK_STATUS: 14,
          COMPILE_STATUS: 15,
          DYNAMIC_DRAW: 35,
          RGBA32F: 36,
          FRAMEBUFFER: 37,
          COLOR_ATTACHMENT0: 38,
          DEPTH_ATTACHMENT: 39,
          RENDERBUFFER: 40,
          DEPTH_COMPONENT24: 41,
          FRAMEBUFFER_COMPLETE: 36053,
          TEXTURE1: 42,
          TEXTURE2: 43,
          TEXTURE3: 44,
          BLEND: 45,
          SRC_ALPHA: 46,
          ONE_MINUS_SRC_ALPHA: 47,
          ONE: 48,
        };
      } else {
        contexts[type] = null;
      }

      return contexts[type];
    },
  };
}

// create an in-memory frame scheduler for deterministic loop tests
export function makeScheduler() {
  const callbacks = new Map();
  const history = new Map();

  let time = 0;
  let nextId = 0;

  return {
    now: () => time,
    setNow: (v) => { time = v; },
    requestFrame: (cb) => { const id = nextId++; callbacks.set(id, cb); history.set(id, cb); return id; },
    cancelFrame: (id) => { callbacks.delete(id); },
    flush: (timestamp = time) => {
      const entry = callbacks.entries().next().value;
      if (!entry) return false;
      const [id, cb] = entry;
      callbacks.delete(id);
      cb(timestamp);
      return true;
    },
    flushStale: (id, timestamp = time) => { const cb = history.get(id); if (cb) cb(timestamp); },
    pending: () => callbacks.size,
  };
}

// create a minimal input stub returning one static snapshot
export function makeInput(held = [], pressed = [], released = []) {
  return {
    snapshot: () => ({ held, pressed, released, pointer: { buttons: 0, pressed: [], released: [] } }),
  };
}

// create a fake audio param
function makeParam(value = 0) {
  return { value };
}

// create a fake audio node with gain and position params
function makeNode() {
  return {
    gain: makeParam(1),
    positionX: makeParam(),
    positionY: makeParam(),
    positionZ: makeParam(),
    connect() {},
    disconnect() {},
  };
}

// create a fake AudioContext that records buffer sources
export function makeAudioContext() {
  const sources = [];
  const ctx = {
    state: "running",
    currentTime: 0,
    destination: {},
    listener: {
      positionX: makeParam(), positionY: makeParam(), positionZ: makeParam(),
      forwardX: makeParam(), forwardY: makeParam(), forwardZ: makeParam(),
      upX: makeParam(), upY: makeParam(), upZ: makeParam(),
    },
    createGain: () => makeNode(),
    createPanner: () => {
      const p = makeNode();
      p.panningModel = "equalpower";
      p.distanceModel = "linear";
      p.refDistance = 1;
      p.maxDistance = 1;
      p.rolloffFactor = 1;

      return p;
    },
    createBufferSource: () => {
      const src = {
        buffer: null,
        loop: false,
        connect() {},
        start() {},
        stop() {},
        onended: null,
      };
      sources.push(src);

      return src;
    },
    resume: () => Promise.resolve(),
    close() { this.closed = true; },
  };

  return { ctx, sources };
}

// create a fake dom element with child bookkeeping
export function makeElement() {
  return {
    style: {},
    parentNode: null,
    children: [],
    appendChild(child) { child.parentNode = this; this.children.push(child); },
    removeChild(child) { this.children = this.children.filter((c) => c !== child); child.parentNode = null; },
  };
}

// create a fake capture canvas without a stream
export function makeCaptureCanvas() {
  return {
    width: 0,
    height: 0,
    captureStream: null,
  };
}

// pack a gltf json object and one binary buffer into glb bytes
export function makeGlb(json, bin) {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonPadded = new Uint8Array(Math.ceil(jsonBytes.length / 4) * 4).fill(0x20);
  jsonPadded.set(jsonBytes);

  const binBytes = new Uint8Array(bin.buffer ?? bin, bin.byteOffset ?? 0, bin.byteLength);
  const binPadded = new Uint8Array(Math.ceil(binBytes.length / 4) * 4);
  binPadded.set(binBytes);

  const total = new Uint8Array(12 + 8 + jsonPadded.length + 8 + binPadded.length);
  const dv = new DataView(total.buffer);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total.length, true);
  dv.setUint32(12, jsonPadded.length, true);
  dv.setUint32(16, 0x4e4f534a, true);
  total.set(jsonPadded, 20);

  const binStart = 20 + jsonPadded.length;
  dv.setUint32(binStart, binPadded.length, true);
  dv.setUint32(binStart + 4, 0x004e4942, true);
  total.set(binPadded, binStart + 8);

  return total;
}