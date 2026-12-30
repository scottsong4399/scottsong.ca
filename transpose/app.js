import { makePdf } from "./pdf.js";

const $ = (id) => document.getElementById(id);
const PAPER = { letter: [215.9, 279.4, 612, 792], a4: [210, 297, 595, 842] };
const instruments = await (await fetch(new URL("instruments.json", import.meta.url))).json();
const byId = Object.fromEntries(instruments.map((i) => [i.id, i]));

// --- the worker, asked one thing at a time
// It starts with the first file, so that people who only look at the page don't download the reader
let worker;
const waiting = new Map();
let asked = 0, onProgress = () => {}, loaded = 0, isReady = false, broken = "";
const hear = ({ data }) => {
  if (data.type === "loading") { loaded = data.part; showLoading(); }
  else if (data.type === "ready") { isReady = true; showLoading(); }
  else if (data.type === "broken") { broken = data.message; fail(`The music reader could not start. ${broken}`); }
  else if (data.type === "progress") onProgress(data);
  else {
    const { resolve, reject } = waiting.get(data.id);
    waiting.delete(data.id);
    data.type === "done" ? resolve(data.result) : reject(new Error(data.message));
  }
};
const crash = (e) => { broken = e.message || "This browser may be too old."; fail(`The music reader could not start. ${broken}`); };
const ask = (job, more = {}, transfer = []) => new Promise((resolve, reject) => {
  if (!worker) {
    worker = new Worker(new URL("worker.js", import.meta.url), { type: "module" });
    worker.onmessage = hear;
    worker.onerror = crash;
  }
  const id = ++asked;
  waiting.set(id, { resolve, reject });
  worker.postMessage({ id, job, ...more }, transfer);
});

// --- settings, remembered on this device
const kept = (() => { try { return JSON.parse(localStorage.getItem("transposer") ?? "{}"); } catch { return {}; } })();
const keep = () => { try { localStorage.setItem("transposer", JSON.stringify({ source: $("source").value, target: $("target").value, size: $("size").value, paper: $("paper").value })); } catch {} };
for (const id of ["source", "target"]) {
  for (const group of new Set(instruments.map((i) => i.group))) {
    const box = document.createElement("optgroup");
    box.label = group;
    for (const i of instruments) if (i.group === group) box.append(new Option(i.name, i.id));
    $(id).append(box);
  }
}
$("source").value = byId[kept.source] ? kept.source : "flute";
$("target").value = byId[kept.target] ? kept.target : "clarinet-bb";
$("size").value = kept.size ?? "9";
$("paper").value = kept.paper ?? (/-(US|CA|MX|PH)/.test(navigator.language) ? "letter" : "a4");
for (let k = 6; k >= -6; k--) $("extra").append(new Option(k ? `${Math.abs(k)} half step${Math.abs(k) > 1 ? "s" : ""} ${k > 0 ? "higher" : "lower"}` : "No", k, !k, !k));

// --- messages
let busy = false;
function fail(message) {
  $("work").hidden = true;
  $("error").hidden = false;
  $("error").textContent = message;
}
function show(stage, part, detail = "") {
  $("work").hidden = false;
  $("stage").textContent = stage;
  $("fill").style.width = `${Math.round(part * 100)}%`;
  $("detail").textContent = detail;
}
function showLoading() {
  if (!busy || isReady || broken) return;
  show(loaded < 1 ? `Getting the music reader ready, ${Math.round(loaded * 100)}%` : "Starting the music reader", loaded,
    "The first time, this downloads about 150 MB. After that it is usually much quicker.");
}

// --- opening files
let pdfjs;
async function openPdf(data) {
  if (!pdfjs) {
    pdfjs = await import("./vendor/pdfjs/pdf.min.mjs");
    pdfjs.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;
  }
  return pdfjs.getDocument({ data }).promise;
}
function blank(width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width); canvas.height = Math.round(height);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  return [canvas, context];
}
const isPdf = (file) => file.type === "application/pdf" || /\.pdf$/i.test(file.name);

async function* pagesOf(files) {
  for (const file of files) {
    if (isPdf(file)) {
      const pdf = await openPdf(new Uint8Array(await file.arrayBuffer()));
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i), size = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: Math.min(2550 / size.width, 4000 / size.height) });
        const [canvas, context] = blank(viewport.width, viewport.height);
        await page.render({ canvasContext: context, viewport, canvas }).promise;
        const words = (await page.getTextContent()).items.filter((t) => t.str?.trim()).map((t) => {
          const [x, y] = [t.transform[4], t.transform[5]];
          return { text: t.str.trim(), size: Math.hypot(t.transform[2], t.transform[3]), x: x / size.width, right: (x + t.width) / size.width, y: 1 - y / size.height };
        });
        yield { canvas, words, total: files.length === 1 ? pdf.numPages : null };
      }
      await pdf.loadingTask.destroy();
    } else {
      let picture;
      try { picture = await createImageBitmap(file); }
      catch { throw new Error(`"${file.name}" is not a PDF or a picture this browser can open.`); }
      const scale = Math.min(1, 2550 / picture.width, 4000 / picture.height), [canvas, context] = blank(picture.width * scale, picture.height * scale);
      context.drawImage(picture, 0, 0, canvas.width, canvas.height);
      picture.close();
      yield { canvas, words: [], total: files.length };
    }
  }
}

// Titles are only words, so they come from the PDF's own text when it has any
function headings(words) {
  const MARK = /^([sfrzmp]{1,4}|cresc\.?|dim\.?|dolce|rit\.?|solo|\s)+$/i;
  const top = words.filter((w) => w.y < 0.3 && /\p{L}{2}/u.test(w.text) && !MARK.test(w.text));
  const title = top.filter((w) => w.y < 0.2).reduce((a, b) => (b.size > (a?.size ?? 0) * 1.05 ? b : a), null);
  if (!title) return { title: "", composer: "" };
  const line = top.filter((w) => Math.abs(w.y - title.y) < 0.006 && Math.abs(w.size - title.size) < 1).sort((a, b) => a.x - b.x);
  const composer = top.filter((w) => !line.includes(w) && w.right > 0.8 && w.x > 0.5 && w.y < 0.25).sort((a, b) => a.y - b.y)[0];
  return { title: line.map((w) => w.text).join(" ").replace(/\s+/g, " "), composer: composer?.text ?? "" };
}
const CHORD = /^[A-G][#b♯♭]?(m|maj|min|dim|aug|sus|add|M|°|ø|\+)?\d{0,2}((b|#|♭|♯|sus|add|maj)\d{1,2})*(\/[A-G][#b♯♭]?)?$/;

let reading = 0, score = null, lost = {}, latest = null, fileName = "";
async function open(files) {
  files = [...files];
  if (!files.length) return;
  if (busy) return;
  if (broken) return fail(`The music reader could not start. ${broken}`);
  const mine = ++reading;
  turn++;
  busy = true; score = latest = null;
  for (const id of ["file", "sample"]) $(id).disabled = true;
  $("error").hidden = true; $("result").hidden = true;
  $("oldpages").replaceChildren(); $("newpages").replaceChildren();
  fileName = files[0].name.replace(/\.[^.]+$/, "");
  $("picked").textContent = files.length > 1 ? `${files.length} files` : files[0].name;
  $("hint").textContent = "You can choose the instruments while it is being read.";
  $("part").value = ""; $("octave").value = "auto"; $("extra").value = "0"; $("title").value = $("composer").value = "";
  showLoading();
  try {
    let number = 0, staves = 0, chords = 0;
    await ask("begin");
    for await (const { canvas, words, total } of pagesOf(files)) {
      number++;
      const name = total === 1 ? "Reading the music" : `Reading page ${number}${total ? ` of ${total}` : ""}`;
      onProgress = ({ stage, part }) => show(name, stage === "scan" ? part * 0.35 : 0.35 + part * 0.65, stage === "scan" ? "Finding the staves" : "Reading the notes");
      if (isReady) show(name, 0, "Finding the staves");
      if (number === 1) { const h = headings(words); $("title").value = h.title; $("composer").value = h.composer; }
      chords += words.filter((w) => CHORD.test(w.text)).length;
      const { width, height } = canvas, pixels = canvas.getContext("2d").getImageData(0, 0, width, height).data.buffer;
      staves += (await ask("page", { pixels, width, height }, [pixels])).staves;
      // Keep a smaller copy to look at: phones have little room for full-size pages
      const [small, context] = blank(Math.min(1100, width), (Math.min(1100, width) / width) * height);
      context.drawImage(canvas, 0, 0, small.width, small.height);
      canvas.width = canvas.height = 0;
      small.setAttribute("role", "img"); small.setAttribute("aria-label", `Original page ${number}`);
      $("oldpages").append(small);
    }
    ({ score } = await ask("finish"));
    if (!score || !score.parts.some((p) => p.notes)) throw new Error("No music was found. Check that the page is the right way up and that the staves are clear.");
    lost = { staves, chords };
    $("partfield").hidden = score.parts.length < 2;
    $("part").replaceChildren(new Option("All of them", ""), ...score.parts.map((p, i) => new Option(`Part ${i + 1} from the top`, i)));
    show("Engraving the new part", 1);
    await update();
  } catch (e) {
    console.error(e);
    fail(/password/i.test(e.name + e.message) ? "This PDF is locked with a password. Save an unlocked copy and try again." : e.message);
  } finally {
    if (mine === reading) { busy = false; for (const id of ["file", "sample"]) $(id).disabled = false; $("file").value = ""; $("work").hidden = true; }
  }
}

// --- the new part
const plural = (k, one, many = one + "s") => `${k} ${k === 1 ? one : many}`;
let turn = 0, urls = [];
async function update() {
  keep();
  if (!score) return;
  const mine = ++turn, read = score, [w, h, W, H] = PAPER[$("paper").value];
  $("new").classList.add("busy");
  const settings = {
    source: byId[$("source").value], target: byId[$("target").value], part: $("part").value === "" ? null : +$("part").value,
    octave: $("octave").value === "auto" ? null : +$("octave").value, extra: +$("extra").value, title: $("title").value.trim(), composer: $("composer").value.trim(),
  };
  let answer;
  try { answer = await ask("move", { settings, paper: { width: Math.round(w * 10), height: Math.round(h * 10), size: +$("size").value } }); }
  catch (e) { if (mine === turn) fail(e.message); return; }
  if (mine !== turn) return;
  latest = { ...answer, settings, width: W, height: H };
  const { about, svgs } = answer, target = settings.target.name;
  urls.forEach((u) => URL.revokeObjectURL(u));
  urls = svgs.map((s) => URL.createObjectURL(new Blob([s], { type: "image/svg+xml" })));
  $("newpages").replaceChildren(...urls.map((u, i) => Object.assign(new Image(), { src: u, alt: `New page ${i + 1}` })));
  $("keys").textContent = about.semitones % 12 ? `${about.from.split(" or ")[0]} becomes ${about.to.split(" or ")[0]}` : `It stays in ${about.to.split(" or ")[0]}`;

  const shown = settings.part === null ? read.parts : [read.parts[settings.part]], notes = [];
  const odd = [...new Set(shown.flatMap((p) => p.odd))].sort((a, b) => a - b);
  if (read.skipped > 0.02) notes.push(["check", "Some notes on the page could not be placed on a staff, so lines or bars may be missing. Compare the new part with the original. A larger or sharper copy often helps."]);
  if (odd.length) notes.push(["check", `Check ${odd.length > 1 ? "bars" : "bar"} ${odd.slice(0, 20).join(", ")}${odd.length > 20 ? ` and ${odd.length - 20} more` : ""}. The beats there don't add up, so something was probably misread.`]);
  if (about.outside) notes.push(["check", `${plural(about.outside, "note")} may be out of reach on ${target}. Try another octave.`]);
  if (lost.chords >= 3) notes.push(["check", "This music seems to have chord symbols. They are not carried over to the new part."]);
  const steps = Math.abs(about.semitones);
  notes.push(["", `${steps ? `The written notes move ${about.semitones > 0 ? "up" : "down"} ${plural(steps, "half step")}` : "The written notes stay where they are"}${about.octave ? `, which includes ${plural(Math.abs(about.octave), "octave")} ${about.octave > 0 ? "up" : "down"}${settings.octave === null ? " to suit the instrument" : ""}` : ""}. Read ${plural(lost.staves, "line")}, ${plural(shown[0].bars, "bar")} and ${plural(about.notes, "note")}.`]);
  if (read.parts.length > 1 && settings.part === null) notes.push(["", `This score has ${read.parts.length} parts and all of them were moved by the same amount. Pick one below to print it alone.`]);
  $("notes").replaceChildren(...notes.map(([kind, text]) => Object.assign(document.createElement("li"), { className: kind, textContent: text })));
  $("error").hidden = true; $("saved").textContent = "";
  $("new").classList.remove("busy");
  $("result").hidden = false;
}

// --- saving
const downloads = Promise.race([Promise.resolve(window.claude?.use?.("downloads")).catch(() => null), new Promise((r) => setTimeout(r, 8000, null))]);
async function save(button, make, ending) {
  if (!latest) return;
  button.disabled = true;
  $("saved").textContent = "";
  const { target, title } = latest.settings, filename = `${(title || fileName || "Music").replace(/[\\/:*?"<>|]+/g, " ").slice(0, 80)} - ${target.name.replace("♭", "b")}.${ending}`;
  try {
    const data = await make(), service = window.claude ? await downloads : null;
    if (service) await service.save({ filename, data });
    else {
      const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(data), download: filename });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }
    $("saved").textContent = "Saved.";
  } catch (e) {
    console.error(e);
    $("saved").textContent = "It was not saved. Try again.";
  }
  button.disabled = false;
}
$("pdf").onclick = () => save($("pdf"), () => makePdf(latest.svgs, { width: latest.width, height: latest.height, title: latest.settings.title }), "pdf");
$("xml").onclick = () => save($("xml"), async () => new Blob([latest.xml], { type: "application/xml" }), "musicxml");

// --- controls
$("file").onchange = () => open($("file").files);
$("sample").onclick = async () => {
  const data = await (await fetch(new URL("sample.pdf", import.meta.url))).blob();
  $("source").value = "violin";
  open([new File([data], "Sample reel.pdf", { type: "application/pdf" })]);
};
for (const [type, on] of [["dragover", true], ["dragleave", false], ["drop", false]]) $("drop").addEventListener(type, (e) => {
  e.preventDefault();
  $("drop").classList.toggle("over", on);
  if (type === "drop") open(e.dataTransfer.files);
});
for (const id of ["source", "target", "part", "octave", "extra", "size", "paper"]) $(id).onchange = update;
for (const id of ["title", "composer"]) $(id).onchange = update;
$("swap").onclick = () => { [$("source").value, $("target").value] = [$("target").value, $("source").value]; update(); };
for (const which of ["new", "old"]) $("show" + which).onclick = () => {
  document.querySelector(".views").dataset.show = which;
  $("shownew").setAttribute("aria-pressed", which === "new"); $("showold").setAttribute("aria-pressed", which === "old");
};
