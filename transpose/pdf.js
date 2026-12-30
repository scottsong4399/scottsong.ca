// Writes Verovio's SVG pages as one vector PDF. It knows only what Verovio draws: groups, reused glyphs, paths, polygons, ellipses, text.

const n = (v) => (Math.round(v * 1000) / 1000).toString();
const WIN = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ";
const FONTS = ["Times-Roman", "Times-Italic", "Times-Bold", "Times-BoldItalic"];

function winAnsi(text) {
  const out = [];
  for (const ch of text) {
    const c = ch.codePointAt(0), k = WIN.indexOf(ch);
    if ((c >= 32 && c < 127) || (c >= 160 && c < 256)) out.push(c);
    else if (k >= 0) out.push(128 + k);
    else return null;
  }
  return out.map((c) => c.toString(16).padStart(2, "0")).join("");
}

function matrix(text) {
  let m = [1, 0, 0, 1, 0, 0];
  for (const [, name, args] of (text ?? "").matchAll(/(\w+)\(([^)]*)\)/g)) {
    const a = args.split(/[\s,]+/).filter(Boolean).map(Number);
    let t;
    if (name === "translate") t = [1, 0, 0, 1, a[0], a[1] ?? 0];
    else if (name === "scale") t = [a[0], 0, 0, a[1] ?? a[0], 0, 0];
    else if (name === "matrix") t = a;
    else if (name === "rotate") {
      const r = (a[0] * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r), x = a[1] ?? 0, y = a[2] ?? 0;
      t = [c, s, -s, c, x - c * x + s * y, y - s * x - c * y];
    } else throw new Error(`Unknown transform ${name}`);
    m = [m[0] * t[0] + m[2] * t[1], m[1] * t[0] + m[3] * t[1], m[0] * t[2] + m[2] * t[3], m[1] * t[2] + m[3] * t[3],
      m[0] * t[4] + m[2] * t[5] + m[4], m[1] * t[4] + m[3] * t[5] + m[5]];
  }
  return m;
}

const LENGTHS = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, Z: 0 };
export function pathOps(d) {
  const tokens = d.match(/[A-Za-z]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g) ?? [];
  const out = [];
  let i = 0, x = 0, y = 0, sx = 0, sy = 0, cx = 0, cy = 0, command = "", before = "";
  while (i < tokens.length) {
    if (/[A-Za-z]/.test(tokens[i])) command = tokens[i++];
    let C = command.toUpperCase();
    if (!(C in LENGTHS)) throw new Error(`Unknown path command ${command}`);
    const a = tokens.slice(i, i + LENGTHS[C]).map(Number);
    i += LENGTHS[C];
    if (command !== C) for (let k = 0; k < a.length; k++) a[k] += C === "H" ? x : C === "V" ? y : k % 2 ? y : x;
    const curve = (x1, y1, x2, y2, X, Y) => { out.push(`${n(x1)} ${n(y1)} ${n(x2)} ${n(y2)} ${n(X)} ${n(Y)} c`); x = X; y = Y; };
    const quad = (qx, qy, X, Y) => { curve(x + (2 / 3) * (qx - x), y + (2 / 3) * (qy - y), X + (2 / 3) * (qx - X), Y + (2 / 3) * (qy - Y), X, Y); cx = qx; cy = qy; };
    if (C === "M") { [x, y] = a; sx = x; sy = y; out.push(`${n(x)} ${n(y)} m`); command = command === "M" ? "L" : "l"; }
    else if (C === "L") { [x, y] = a; out.push(`${n(x)} ${n(y)} l`); }
    else if (C === "H") { x = a[0]; out.push(`${n(x)} ${n(y)} l`); }
    else if (C === "V") { y = a[0]; out.push(`${n(x)} ${n(y)} l`); }
    else if (C === "C") { const [c, d2] = [a[2], a[3]]; curve(...a); cx = c; cy = d2; }
    else if (C === "S") { const smooth = "CS".includes(before); const p = [smooth ? 2 * x - cx : x, smooth ? 2 * y - cy : y]; curve(...p, ...a); cx = a[0]; cy = a[1]; }
    else if (C === "Q") quad(...a);
    else if (C === "T") { const smooth = "QT".includes(before); quad(smooth ? 2 * x - cx : x, smooth ? 2 * y - cy : y, ...a); }
    else { out.push("h"); x = sx; y = sy; if (i < tokens.length && !/[A-Za-z]/.test(tokens[i])) throw new Error("Numbers after Z"); }
    before = C;
  }
  return out.join("\n");
}

function measurer() {
  const context = document.createElement("canvas").getContext("2d");
  return (text, style, weight, family) => {
    context.font = `${style} ${weight} 100px ${family}`;
    return context.measureText(text).width / 100;
  };
}

// Letters outside the built-in PDF fonts (ř, Cyrillic, Chinese…) are drawn as a sharp picture
async function letterPicture(text, style, weight, family) {
  const size = 200, font = `${style} ${weight} ${size}px ${family}`, canvas = document.createElement("canvas");
  let context = canvas.getContext("2d");
  context.font = font;
  const wide = Math.max(1, Math.ceil(context.measureText(text).width)), high = Math.ceil(size * 1.5);
  canvas.width = wide; canvas.height = high;
  context = canvas.getContext("2d");
  context.font = font;
  context.fillText(text, 0, size * 1.1);
  const pixels = context.getImageData(0, 0, wide, high).data, ink = new Uint8Array(wide * high);
  for (let i = 0; i < ink.length; i++) ink[i] = pixels[i * 4 + 3];
  return { wide, high, ink, size };
}

async function pack(data) {
  if (typeof data === "string") data = new TextEncoder().encode(data);
  if (typeof CompressionStream === "undefined") return { data, filter: "" };
  const stream = new Blob([data]).stream().pipeThrough(new CompressionStream("deflate"));
  return { data: new Uint8Array(await new Response(stream).arrayBuffer()), filter: " /Filter /FlateDecode" };
}

class Writer {
  constructor() { this.objects = [null]; }
  hold() { return this.objects.push(null) - 1; }
  set(id, head, stream) { this.objects[id] = { head, stream }; return id; }
  add(head, stream) { return this.set(this.hold(), head, stream); }
  async addStream(head, data) { const p = await pack(data); return this.add(`<< ${head}${p.filter} /Length ${p.data.length} >>`, p.data); }
  bytes(root, info) {
    const encode = (s) => new TextEncoder().encode(s), parts = [encode("%PDF-1.5\n"), Uint8Array.of(37, 226, 227, 207, 211, 10)], at = [];
    let length = parts[0].length + parts[1].length;
    const push = (p) => { parts.push(p); length += p.length; };
    this.objects.forEach((o, i) => {
      if (!i) return;
      at[i] = length;
      push(encode(`${i} 0 obj\n${o.head}\n`));
      if (o.stream) { push(encode("stream\n")); push(o.stream); push(encode("\nendstream\n")); }
      push(encode("endobj\n"));
    });
    const start = length;
    push(encode(`xref\n0 ${this.objects.length}\n0000000000 65535 f \n${at.slice(1).map((o) => String(o).padStart(10, "0") + " 00000 n \n").join("")}`
      + `trailer\n<< /Size ${this.objects.length} /Root ${root} 0 R /Info ${info} 0 R >>\nstartxref\n${start}\n%%EOF\n`));
    return new Blob(parts, { type: "application/pdf" });
  }
}

const utf16 = (s) => "<FEFF" + Array.from({ length: s.length }, (_, i) => s.charCodeAt(i).toString(16).padStart(4, "0")).join("") + ">";

/** svgs: one SVG string per page. width and height: the paper in points. */
export async function makePdf(svgs, { width, height, title = "" }) {
  const file = new Writer(), root = file.hold(), pagesId = file.hold(), measure = measurer(), glyphs = new Map(), pages = [];
  const fonts = FONTS.map((f) => file.add(`<< /Type /Font /Subtype /Type1 /BaseFont /${f} /Encoding /WinAnsiEncoding >>`));
  const glyph = async (element) => {
    const key = element.id.split("-")[0];
    if (!glyphs.has(key)) {
      const m = matrix(element.getAttribute("transform")).map(n).join(" ");
      const name = `G${glyphs.size}`;
      glyphs.set(key, { name, id: null });
      glyphs.get(key).id = await file.addStream("/Type /XObject /Subtype /Form /BBox [-9999 -9999 9999 9999]", `${m} cm\n${pathOps(element.getAttribute("d"))}\nf`);
    }
    return glyphs.get(key).name;
  };

  for (const svg of svgs) {
    const doc = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement, out = [], pictures = [];
    const defs = new Map(Array.from(doc.querySelectorAll("defs [id]"), (e) => [e.id, e]));

    const text = async (element) => {
      // Runs of one style; a new x or y starts a new line, which text-anchor then places as a whole
      const lines = [];
      const visit = (e, style) => {
        const get = (k, fallback) => e.getAttribute(k) ?? fallback;
        const s = {
          size: e.hasAttribute("font-size") ? parseFloat(get("font-size")) : style.size, slant: get("font-style", style.slant), weight: get("font-weight", style.weight),
          family: get("font-family", style.family), anchor: get("text-anchor", style.anchor), x: style.x, y: style.y,
        };
        if (e.hasAttribute("x") || e.hasAttribute("y") || !lines.length) {
          s.x = +get("x", style.x); s.y = +get("y", style.y);
          lines.push({ x: s.x, y: s.y, anchor: s.anchor, runs: [] });
        }
        for (const child of e.childNodes) {
          if (child.nodeType === 3) {
            const t = child.data.replace(/\s*\n\s*/g, "");
            if (t && s.size) lines.at(-1).runs.push({ t, ...s });
          } else if (child.localName === "tspan") visit(child, s);
        }
      };
      visit(element, { size: 0, slant: "normal", weight: "normal", family: "'Times New Roman', Tinos, 'Liberation Serif', Times, serif", anchor: "start", x: 0, y: 0 });
      for (const line of lines) {
        const widths = line.runs.map((r) => measure(r.t, r.slant, r.weight, r.family) * r.size), total = widths.reduce((a, b) => a + b, 0);
        let x = line.x - (line.anchor === "middle" ? total / 2 : line.anchor === "end" ? total : 0);
        for (const [i, r] of line.runs.entries()) {
          const code = /leipzig/i.test(r.family) ? null : winAnsi(r.t);
          if (code) {
            const f = (r.slant === "italic" ? 1 : 0) + (/bold|[6-9]00/.test(r.weight) ? 2 : 0);
            out.push(`BT /F${f} ${n(r.size)} Tf 1 0 0 -1 ${n(x)} ${n(line.y)} Tm <${code}> Tj ET`);
          } else if (r.t.trim()) {
            const p = await letterPicture(r.t, r.slant, r.weight, r.family), scale = r.size / p.size;
            const mask = await file.addStream(`/Type /XObject /Subtype /Image /Width ${p.wide} /Height ${p.high} /ColorSpace /DeviceGray /BitsPerComponent 8`, p.ink);
            const id = file.add(`<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /SMask ${mask} 0 R /Length 1 >>`, Uint8Array.of(0));
            pictures.push(id);
            out.push(`q ${n(p.wide * scale)} 0 0 ${n(-p.high * scale)} ${n(x)} ${n(line.y - 1.1 * r.size + p.high * scale)} cm /P${pictures.length - 1} Do Q`);
          }
          x += widths[i];
        }
      }
    };

    const visit = async (e) => {
      const tag = e.localName;
      if (["defs", "style", "desc", "title"].includes(tag) || e.classList?.contains("placeholder")) return;
      if (tag === "text") return text(e);
      if (tag === "g" || tag === "svg") {
        const move = e.getAttribute("transform");
        if (move) out.push(`q ${matrix(move).map(n).join(" ")} cm`);
        if (tag === "svg" && e !== doc) {
          const [, , w] = e.getAttribute("viewBox").split(/\s+/).map(Number), [, , W] = doc.getAttribute("viewBox").split(/\s+/).map(Number);
          out.push(`q ${W / w} 0 0 ${W / w} 0 0 cm`);
        }
        for (const child of e.children) await visit(child);
        if (tag === "svg" && e !== doc) out.push("Q");
        if (move) out.push("Q");
        return;
      }
      if (tag === "use") {
        const target = defs.get((e.getAttribute("xlink:href") ?? e.getAttribute("href")).slice(1));
        out.push(`q ${matrix(e.getAttribute("transform")).map((v) => (Math.round(v * 1e5) / 1e5).toString()).join(" ")} cm /${await glyph(target)} Do Q`);
        return;
      }
      let shape;
      if (tag === "path") shape = pathOps(e.getAttribute("d"));
      else if (tag === "polygon" || tag === "polyline") shape = pathOps("M" + e.getAttribute("points")) + (tag === "polygon" ? "\nh" : "");
      else if (tag === "rect") {
        const [x, y, w, h] = ["x", "y", "width", "height"].map((k) => parseFloat(e.getAttribute(k) ?? 0));
        shape = `${n(x)} ${n(y)} ${n(w)} ${n(h)} re`;
      } else if (tag === "ellipse" || tag === "circle") {
        const [cx, cy] = ["cx", "cy"].map((k) => +e.getAttribute(k)), r = e.getAttribute("r"), a = +(r ?? e.getAttribute("rx")), b = +(r ?? e.getAttribute("ry")), k = 0.5523;
        shape = pathOps(`M${cx + a} ${cy}C${cx + a} ${cy + k * b} ${cx + k * a} ${cy + b} ${cx} ${cy + b}C${cx - k * a} ${cy + b} ${cx - a} ${cy + k * b} ${cx - a} ${cy}`
          + `C${cx - a} ${cy - k * b} ${cx - k * a} ${cy - b} ${cx} ${cy - b}C${cx + k * a} ${cy - b} ${cx + a} ${cy - k * b} ${cx + a} ${cy}Z`);
      } else throw new Error(`Unknown drawing <${tag}>`);
      const stroke = parseFloat(e.getAttribute("stroke-width") ?? 0), hollow = e.getAttribute("fill") === "none" || e.getAttribute("fill-opacity") === "0" || tag === "polyline";
      const dash = e.getAttribute("stroke-dasharray"), cap = { round: 1, square: 2 }[e.getAttribute("stroke-linecap")] ?? 0, join = { round: 1, bevel: 2 }[e.getAttribute("stroke-linejoin")] ?? 0;
      out.push(`q ${stroke ? `${n(stroke)} w ${cap} J ${join} j` : ""} ${dash ? `[${dash.replace(/,/g, " ")}] 0 d` : ""}\n${shape}\n${stroke ? (hollow ? "S" : "B") : "f"} Q`);
    };

    const [, , W, H] = doc.getAttribute("viewBox").split(/\s+/).map(Number);
    out.push(`q ${width / W} 0 0 ${-height / H} 0 ${height} cm`);
    await visit(doc);
    out.push("Q");
    pages.push({ content: await file.addStream("", out.join("\n")), pictures });
  }

  const shared = `/Font << ${fonts.map((id, i) => `/F${i} ${id} 0 R`).join(" ")} >>`;
  const kids = pages.map(({ content, pictures }) => file.add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${width} ${height}] /Contents ${content} 0 R /Resources << ${shared} /XObject << `
    + `${[...glyphs.values()].map((g) => `/${g.name} ${g.id} 0 R`).join(" ")} ${pictures.map((id, i) => `/P${i} ${id} 0 R`).join(" ")} >> >> >>`));
  file.set(pagesId, `<< /Type /Pages /Count ${kids.length} /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] >>`);
  file.set(root, `<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  return file.bytes(root, file.add(`<< /Title ${utf16(title)} /Producer (Transposer) >>`));
}
