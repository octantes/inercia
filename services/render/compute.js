// compute is the data-parallel service: one kernel runs as a webgpu compute shader, or as a cpu loop
// owns its device (unless given one), the compiled pipelines, and the staging buffers of each run

// CONTRACT: createCompute(options?) -> { ready, backend, kernel, stats, onReport, reports, dispose, disposed }

// RETURNS: kernel handle -> { run(inputs, length, values?) -> Promise<Float32Array>, backend, dispose }

// INVARIANTS
// landing on the cpu when a gpu was possible is reported as fallback with its reason, kept as stats().fallbackReason
// a kernel is { inputs: [names], wgsl, cpu, workgroupSize? }; every input and the output are f32 arrays
// wgsl defines fn kernel(i: u32) writing out[i] from named inputs and params.values; the engine declares the rest
// one kernel, two bodies: wgsl fn kernel(i: u32) writes out[i]; cpu(i, inputs, out, values) computes the same element
// the cpu body is both the fallback and the reference
// ready resolves to "webgpu" or "cpu" once; prefer "cpu" or no navigator.gpu chooses cpu without touching the gpu
// run never shares buffers between calls; results are fresh Float32Arrays of length elements
// a lost device drops to cpu for every later run; runs in flight reject
// a gpu run whose shader or dispatch fails validation rejects with the driver's message instead of resolving zeros
// lengths past 65535 workgroups spill into a second dispatch dimension, so any length a buffer can hold runs
// a gpu run sits in a validation error scope: bad WGSL or a bad dispatch rejects with the driver's message, never zeros

import { defineFactory, finishApi, reporter } from "../../control/factory.js";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// create a compute service
export function createCompute(options) {

  options ??= {};

  const report = reporter("compute");
  const prefer = options.prefer ?? "auto";
  if (prefer !== "auto" && prefer !== "cpu" && prefer !== "webgpu") throw new TypeError("prefer must be auto, cpu or webgpu");

  const gpu = options.gpu ?? (typeof navigator !== "undefined" ? navigator.gpu : undefined);
  const ownsDevice = !options.device;

  let device = options.device ?? null;

  // where kernels run, and how often
  let backend = "cpu";
  let fallbackReason = null;   // why compute runs on the cpu when it could have used a gpu, or null
  let runs = 0;
  let gpuRuns = 0;
  let disposed = false;

  const kernels = new Set();

  // settle the backend: a given device, a requested one, or the cpu
  async function acquire() {
    if (prefer === "cpu") return "cpu";

    try {
      if (!device && gpu) {
        const adapter = await gpu.requestAdapter();
        if (!adapter) fallbackReason = "no webgpu adapter";
        device = adapter ? await adapter.requestDevice() : null;
        if (adapter && !device) fallbackReason = "the adapter gave no device";
      } else if (!device) {
        fallbackReason = "no webgpu in this environment";
      }
    } catch (error) {
      device = null;
      fallbackReason = "requesting a webgpu device failed: " + (error?.message ?? error);
    }

    // disposed while the device was on its way: release it and stay on the cpu
    if (disposed) {
      if (ownsDevice) device?.destroy?.();
      device = null;
      return "cpu";
    }

    if (!device) {
      if (prefer === "webgpu") throw new Error("webgpu compute is unavailable");
      if (gpu) report.fallback("device", "compute runs on the cpu: " + fallbackReason, { from: "webgpu", to: "cpu", reason: fallbackReason });
      return "cpu";
    }

    fallbackReason = null;

    device.lost?.then?.((info) => {
      if (disposed) return;
      device = null; backend = "cpu";
      fallbackReason = "the webgpu device was lost" + (info?.message ? ": " + info.message : "");
      report.fallback("device", "compute dropped to the cpu: " + fallbackReason, { from: "webgpu", to: "cpu", reason: fallbackReason });
    });

    return "webgpu";
  }

  const ready = acquire().then((name) => (backend = name));

  // the full wgsl module for a kernel
  function moduleSource(desc, size) {
    const lines = desc.inputs.map((name, i) => `@group(0) @binding(${i}) var<storage, read> ${name}: array<f32>;`);
    lines.push(`@group(0) @binding(${desc.inputs.length}) var<storage, read_write> out: array<f32>;`);
    lines.push("struct Params { count: u32, pad0: u32, pad1: u32, pad2: u32, values: vec4<f32> };");
    lines.push(`@group(0) @binding(${desc.inputs.length + 1}) var<uniform> params: Params;`);
    lines.push(desc.wgsl);
    lines.push(`@compute @workgroup_size(${size}) fn main(@builtin(global_invocation_id) id: vec3<u32>, @builtin(num_workgroups) groups: vec3<u32>) {`
      + ` let i = id.x + id.y * groups.x * ${size}u; if (i >= params.count) { return; } kernel(i); }`);

    return lines.join("\n");
  }

  // compile a kernel and return its handle -> kernel
  function kernel(desc = {}) {
    const inputs = desc.inputs ?? [];
    if (!Array.isArray(inputs)
      || !inputs.every((n) => typeof n === "string" && NAME.test(n) && n !== "out"
      && n !== "params")) throw new TypeError("inputs must be identifier names other than out and params");
    if (typeof desc.cpu !== "function") throw new TypeError("a kernel needs a cpu function");
    if (typeof desc.wgsl !== "string") throw new TypeError("a kernel needs wgsl source");

    const size = desc.workgroupSize ?? 64;
    if (!Number.isInteger(size) || size < 1 || size > 256) throw new TypeError("workgroupSize must be an integer from 1 to 256");

    let pipeline = null;
    let disposed = false;

    // the compute pipeline, built on first gpu use
    function pipelineFor() {
      if (!pipeline) {
        const module = device.createShaderModule({ code: moduleSource({ ...desc, inputs }, size) });
        pipeline = device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" } });
      }
      return pipeline;
    }

    // run on the cpu
    function runCpu(arrays, length, values) {
      const out = new Float32Array(length);
      const named = Object.fromEntries(inputs.map((n, i) => [n, arrays[i]]));
      for (let i = 0; i < length; i += 1) desc.cpu(i, named, out, values);
      return out;
    }

    // run on the gpu and read the output back
    async function runGpu(arrays, length, values) {
      const created = [];

      // a gpu buffer holding data, tracked for release
      const buffer = (size, usage, data) => {
        const b = device.createBuffer({ size: Math.max(16, Math.ceil(size / 4) * 4), usage, mappedAtCreation: !!data });
        if (data) { new Float32Array(b.getMappedRange()).set(data); b.unmap(); }
        created.push(b);
        return b;
      };

      device.pushErrorScope?.("validation");

      let scoped = !!device.pushErrorScope;

      try {
        const S = globalThis.GPUBufferUsage;
        const ins = arrays.map((a) => buffer(a.byteLength, S.STORAGE, a));
        const out = buffer(length * 4, S.STORAGE | S.COPY_SRC);
        const read = buffer(length * 4, S.MAP_READ | S.COPY_DST);
        const uniform = new ArrayBuffer(32);
        new Uint32Array(uniform, 0, 1)[0] = length;
        new Float32Array(uniform, 16, 4).set(values);

        const params = buffer(32, S.UNIFORM | S.COPY_DST);
        device.queue.writeBuffer(params, 0, uniform);

        const pipe = pipelineFor();
        const entries = [...ins, out, params].map((b, i) => ({ binding: i, resource: { buffer: b } }));
        const group = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries });
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipe);
        pass.setBindGroup(0, group);

        const groups = Math.ceil(length / size);
        const wide = Math.min(groups, 65535);
        pass.dispatchWorkgroups(wide, Math.ceil(groups / wide));
        pass.end();
        encoder.copyBufferToBuffer(out, 0, read, 0, length * 4);
        device.queue.submit([encoder.finish()]);

        if (scoped) {
          scoped = false;
          const error = await device.popErrorScope();
          if (error) throw new Error("compute kernel failed: " + error.message);
        }

        await read.mapAsync(globalThis.GPUMapMode.READ);

        const result = new Float32Array(read.getMappedRange().slice(0, length * 4));

        read.unmap();

        gpuRuns += 1;

        return result;
      } finally {
        if (scoped) device?.popErrorScope?.().catch(() => {});
        for (const b of created) b.destroy?.();
      }
    }

    // run the kernel over length elements
    async function run(given = {}, length, values = [0, 0, 0, 0]) {
      if (disposed) throw new Error("kernel disposed");
      if (!Number.isInteger(length) || length < 0) throw new TypeError("length must be a non-negative integer");

      const arrays = inputs.map((n) => {
        const a = given[n];
        if (!(a instanceof Float32Array)) throw new TypeError("input " + n + " must be a Float32Array");
        return a;
      });
      const u = values ?? [];
      const v = [u[0] ?? 0, u[1] ?? 0, u[2] ?? 0, u[3] ?? 0];

      await ready;

      runs += 1;

      if (length === 0) return new Float32Array(0);

      return backend === "webgpu" && device ? runGpu(arrays, length, v) : runCpu(arrays, length, v);
    }

    const handle = {
      run,                                                                     // run over length elements
      get backend() { return backend; },                                       // where runs go now
      dispose() { disposed = true; pipeline = null; kernels.delete(handle); }, // release the pipeline
    };
    kernels.add(handle);

    return handle;
  }

  // report backend and run counts
  function stats() {
    return { backend, fallbackReason, kernels: kernels.size, runs, gpuRuns };
  }

  // release kernels and an owned device
  function dispose() {
    disposed = true;
    for (const k of [...kernels]) k.dispose();
    if (ownsDevice) device?.destroy?.();
    device = null;
    backend = "cpu";
  }

  const api = {
    ready,                             // resolves to the settled backend
    get backend() { return backend; }, // "webgpu" or "cpu"
    kernel,                            // compile a kernel
    stats,                             // backend and run counts
    dispose,                           // release everything
  };

  return finishApi(api, options.signal, undefined, report);

}

defineFactory(createCompute, {
  name:    "compute",
  tier:    "service",
  summary: "data-parallel kernels on webgpu compute with a cpu fallback that computes the same result",
  options: {
    device: {
      kind: "value",
      type: "GPUDevice",
      doc: "a device to share; one is requested when absent"
    },
    gpu: {
      kind: "value",
      type: "GPU",
      doc: "the gpu entry point; default navigator.gpu"
    },
    prefer: {
      kind: "value",
      type: "string",
      default: "auto",
      doc: "auto, cpu or webgpu"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    },
  },
  methods: [
    "onReport",
    "kernel",
    "stats",
    "dispose"
  ],
  values: [
    "reports",
    "ready",
    "backend",
    "disposed"
  ],
  reports: [
    "device"
  ]
});