// Runs the neural networks, in a worker of its own: ending the worker is the only way to give its memory back.
import * as ort from "./vendor/ort/ort.wasm.min.mjs";

ort.env.wasm.wasmPaths = new URL("./vendor/ort/", import.meta.url).href;
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
ort.env.logLevel = "error";

const sessions = {};
async function load(name, blob) {
  sessions[name] = await ort.InferenceSession.create(new Uint8Array(await blob.arrayBuffer()),
    { executionProviders: ["wasm"], graphOptimizationLevel: "all", enableCpuMemArena: false, enableMemPattern: false });
}
const model = (name) => sessions[name];

const best = (data, from, n) => { let k = 0; for (let i = 1; i < n; i++) if (data[from + i] > data[from + k]) k = i; return k; };
const one = (v) => new ort.Tensor("int64", BigInt64Array.of(BigInt(v)), [1, 1]);

const models = {
  async run(name, inputs) {
    const session = model(name), feeds = {};
    for (const [key, { data, shape }] of Object.entries(inputs)) feeds[key] = new ort.Tensor("float32", data, shape);
    const out = await session.run(feeds);
    return session.outputNames.map((n) => ({ data: out[n].data, shape: out[n].dims }));
  },
  async segment(data, count) {
    const session = model("segnet");
    const out = (await session.run({ input: new ort.Tensor("float32", data, [count, 3, 320, 320]) }))[session.outputNames[0]];
    const [n, classes, h, w] = out.dims, size = h * w, labels = new Uint8Array(n * size), scores = out.data;
    for (let b = 0; b < n; b++) for (let i = 0; i < size; i++) {
      const base = b * classes * size + i;
      let k = 0, top = scores[base];
      for (let c = 1; c < classes; c++) if (scores[base + c * size] > top) { top = scores[base + c * size]; k = c; }
      labels[b * size + i] = k;
    }
    return labels;
  },
  async read_staff(data, end, limit) {
    const encoder = model("encoder"), decoder = model("decoder");
    const context = (await encoder.run({ input: new ort.Tensor("float32", data, [1, 1, 256, 1280]) }))[encoder.outputNames[0]];
    const short = new ort.Tensor("float32", context.data.slice(0, context.dims[2]), [1, 1, context.dims[2]]);
    const names = ["rhythms", "pitchs", "lifts", "positions", "articulations", "slurs"];
    let last = [1, 0, 0, 0, 0, 0], cache = {};
    for (let i = 0; i < 32; i++) cache[`cache_in${i}`] = new ort.Tensor("float32", new Float32Array(0), [1, 8, 0, 64]);
    const rows = [], centers = [];
    for (let step = 0; step < limit; step++) {
      const out = await decoder.run({
        rhythms: one(last[0]), pitchs: one(last[1]), lifts: one(last[2]), articulations: one(last[4]), slurs: one(last[5]),
        context: step ? short : context, cache_len: new ort.Tensor("int64", BigInt64Array.of(BigInt(step)), [1]), ...cache,
      });
      last = names.map((n) => { const t = out[`out_${n}`], size = t.dims.at(-1); return best(t.data, t.data.length - size, size); });
      if (last[0] === end) break;
      rows.push(...last);
      centers.push(...Array.from(out.attention.data).slice(0, 2));
      cache = {};
      for (let i = 0; i < 32; i++) cache[`cache_in${i}`] = out[`cache_out${i}`];
    }
    return { rows, centers };
  },
};

let queue = Promise.resolve();
onmessage = ({ data: { id, job, args, blobs } }) => {
  queue = queue.then(async () => {
    try {
      for (const [name, blob] of Object.entries(blobs ?? {})) await load(name, blob);
      postMessage({ id, result: job && await models[job](...args) });
    } catch (e) { postMessage({ id, error: String(e?.message ?? e) }); }
  });
};
