// Everything heavy happens here, off the page's thread: Python (homr), the models and Verovio.
import { loadPyodide } from "./vendor/pyodide/pyodide.mjs";
import createVerovioModule from "./vendor/verovio/verovio-module.mjs";
import { VerovioToolkit } from "./vendor/verovio/verovio.mjs";

const here = (path) => new URL(path, import.meta.url).href;

const say = (type, more = {}, transfer = []) => postMessage({ type, ...more }, transfer);

// --- downloads, with one running total for the page's progress bar
let sizes, got = 0;
async function bytes(path) {
  const response = await fetch(here(path));
  if (!response.ok) throw new Error(`Could not load ${path} (${response.status})`);
  const parts = [], reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    say("loading", { part: Math.min(1, got / sizes.total) });
  }
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  return all;
}

// --- models: two teams that never hold memory at the same time, so that a phone can cope
const TEAMS = { scan: ["segnet"], read: ["pieces", "relations", "numbers", "encoder", "decoder"] };
const weights = {};
async function fetchModel(name) {
  return new Blob(await Promise.all(Array.from({ length: sizes.models[name] }, (_, i) => bytes(`./models/${name}.${i}.bin`))));
}
let team = null;
function dismiss() { team?.worker.terminate(); team = null; }
async function call(who, job, ...args) {
  if (team?.who !== who) {
    dismiss();
    const blobs = Object.fromEntries(await Promise.all(TEAMS[who].map(async (n) => [n, await weights[n]])));
    const worker = new Worker(here("./models.js"), { type: "module" });
    const open = new Map();
    team = { who, worker, open, asked: 0 };
    worker.onmessage = ({ data }) => { const p = open.get(data.id); open.delete(data.id); data.error ? p.reject(new Error(data.error)) : p.resolve(data.result); };
    worker.onerror = (e) => { for (const p of open.values()) p.reject(new Error(e.message || "The music reader ran out of memory.")); open.clear(); dismiss(); };
    send(null, [], blobs).catch(() => {});
  }
  return send(job, args);
}
const send = (job, args, blobs) => new Promise((resolve, reject) => {
  const id = ++team.asked;
  team.open.set(id, { resolve, reject });
  team.worker.postMessage({ id, job, args, blobs });
});

// These are what py/backend.py hands to homr
const models = {
  run: (...a) => call("read", "run", ...a),
  segment: (...a) => call("scan", "segment", ...a),
  read_staff: (...a) => call("read", "read_staff", ...a),
};

// --- start-up
let session, toolkit, progress = () => {};
async function start() {
  sizes = await (await fetch(here("./models/sizes.json"))).json();
  for (const name of Object.keys(sizes.models)) (weights[name] = fetchModel(name)).catch(() => {});
  const python = (async () => {
    const py = await loadPyodide({ indexURL: here("./vendor/pyodide/") });
    await py.loadPackage(["numpy", "opencv-python", "pillow", "typing-extensions"], { messageCallback() {}, errorCallback: console.warn });
    py.unpackArchive(await bytes("./reader.bin"), "zip", { extractDir: "/app" });
    py.registerJsModule("_models", models);
    py.runPython("import sys; sys.path.insert(0, '/app')");
    return py.pyimport("session");
  })();
  session = await python;
  await Promise.all(Object.values(weights));
  say("ready");
}

const escape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
async function engrave(xml, { width, height, size, title, composer, instrument }) {
  const options = {
    pageWidth: width, pageHeight: height, scale: 100, unit: size, svgViewBox: true, footer: "encoded", header: "encoded", mnumInterval: 0,
    pageMarginLeft: 130, pageMarginRight: 130, pageMarginTop: 120, pageMarginBottom: 120, breaks: "auto", spacingSystem: 6, spacingStaff: 9,
  };
  toolkit ??= new VerovioToolkit(await createVerovioModule());
  toolkit.setOptions(options);
  if (!toolkit.loadData(xml)) throw new Error("The new part could not be engraved.");
  const plain = (s) => escape(s.replace(/♭/g, " flat").replace(/♯/g, " sharp"));
  const line = (h, v, s, size, extra = "") => s ? `<rend halign="${h}" valign="${v}" fontsize="${size}"${extra}>${plain(s)}</rend>` : "";
  const head = `<pgHead func="first">${line("center", "top", title, "170%")}${line("left", "bottom", instrument, "95%")}${line("right", "bottom", composer, "95%")}</pgHead><pgFoot func="all"><rend halign="center" valign="bottom" fontsize="95%"><num label="page">#</num></rend></pgFoot>`;
  const mei = toolkit.getMEI().replace(/<pgHead[\s\S]*?<\/pgHead>/, "").replace(/(<scoreDef\b[^>]*[^/]>)/, (tag) => tag + head);
  toolkit.setOptions(options);
  if (!toolkit.loadData(mei)) throw new Error("The new part could not be engraved.");
  if (toolkit.getPageCount() === 1) {
    toolkit.setOptions({ ...options, footer: "none" });
    toolkit.loadData(mei);
  }
  return Array.from({ length: toolkit.getPageCount() }, (_, i) => toolkit.renderToSVG(i + 1));
}

const jobs = {
  begin: () => { dismiss(); session.start(); },
  page: async ({ pixels, width, height }) => ({
    staves: await session.add_page(new Uint8Array(pixels), width, height, (stage, part) => say("progress", { stage, part })),
  }),
  finish: () => { dismiss(); return { score: JSON.parse(session.finish()) }; },
  move: async ({ settings, paper }) => {
    const { xml, about } = JSON.parse(session.move(JSON.stringify(settings)));
    return { xml, about, svgs: await engrave(xml, { ...paper, title: settings.title, composer: settings.composer, instrument: settings.target.id === "concert" ? "" : settings.target.name }) };
  },
};

const ready = start();
ready.catch((e) => say("broken", { message: String(e?.message ?? e) }));
let queue = ready.catch(() => {});
onmessage = ({ data }) => {
  queue = queue.then(async () => {
    try { say("done", { id: data.id, result: await jobs[data.job](data) }); }
    catch (e) { console.error(e); say("failed", { id: data.id, message: String(e?.message ?? e) }); }
  });
};
