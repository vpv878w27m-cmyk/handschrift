// Bild-Bereich: ein Bild (Arbeitsblatt, Tabelle, Matheaufgaben) einlesen, den Text erkennen
// und ihn an derselben Stelle in deiner Handschrift neu schreiben. Tabellen- und Bruchstriche
// werden als leicht unruhige Handstriche nachgezeichnet.
//
// Texterkennung: Tesseract.js (liegt im Ordner ocr/ mit bei, läuft im Browser, nach dem ersten
// Laden auch offline). Alles bleibt auf dem Gerät.
(() => {
  const $ = (id) => document.getElementById(id);
  const HS = window.HS;
  const MARGIN_X = 22, MARGIN_TOP = 40, MARGIN_BOTTOM = 36;   // Ränder der Seite in Punkten
  const HAND_CAP_PT = 10.2;     // Höhe deiner Großbuchstaben/Oberlängen im Heft
  const HAND_X_PT = 4.3;        // deine x-Höhe (Höhe von a, e, n …)
  const OCR_MAX_W = 2000;       // Bild für die Erkennung auf höchstens diese Breite bringen

  let img = null;        // geladenes Bild (HTMLImageElement)
  let ocr = null;        // { W, H, lines: [{ text, words: [{ text, x0, y0, x1, y1 }], base: [x0, y0, x1, y1] }] }
  let rules = [];        // erkannte Striche [{ x0, y0, x1, y1 }] in Bildpixeln
  let edits = [];        // bearbeiteter Text je Zeile
  let lastPng = null, lastScene = null, worker = null;

  // ---------- Bereich umschalten ----------
  function setMode(m) {
    document.body.classList.toggle("mode-bild", m === "bild");
    document.body.classList.toggle("mode-text", m !== "bild");
    $("tabText").setAttribute("aria-selected", String(m !== "bild"));
    $("tabBild").setAttribute("aria-selected", String(m === "bild"));
    try { localStorage.setItem("hs-mode", m); } catch (e) {}
    if (m === "bild") requestAnimationFrame(render);
  }
  $("tabText").addEventListener("click", () => setMode("text"));
  $("tabBild").addEventListener("click", () => setMode("bild"));
  let start = "text";
  try { start = localStorage.getItem("hs-mode") || "text"; } catch (e) {}
  setMode(start);
  if (window.HANDSCHRIFT_APP) $("bildPdf").hidden = false;

  // ---------- Bild hereinholen: Auswahl, Einsetzen, Ziehen ----------
  $("bildFile").addEventListener("change", (e) => { const f = e.target.files[0]; if (f) load(f); e.target.value = ""; });
  const pasteBox = $("pasteBox");
  document.addEventListener("paste", (e) => {
    if (!document.body.classList.contains("mode-bild")) return;
    const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith("image/"));
    if (item) { e.preventDefault(); load(item.getAsFile()); }
    setTimeout(() => { pasteBox.innerHTML = ""; }, 0);
  });
  pasteBox.addEventListener("input", () => {
    // Manche Browser fügen das Bild als <img> ein statt ein paste-Ereignis mit Datei zu liefern.
    const im = pasteBox.querySelector("img");
    if (im && im.src) fetch(im.src).then((r) => r.blob()).then(load).catch(() => {});
    pasteBox.innerHTML = "";
  });
  const drop = $("drop");
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => {
    e.preventDefault(); drop.classList.remove("over");
    const f = [...e.dataTransfer.files].find((x) => x.type.startsWith("image/"));
    if (f) load(f);
  });

  function status(t) { $("bildStatus").textContent = t; }

  async function load(blob) {
    const url = URL.createObjectURL(blob);
    const im = new Image();
    im.src = url;
    try { await im.decode(); } catch (e) { status("Dieses Bild konnte nicht geöffnet werden. Bitte ein Foto oder einen Screenshot (JPG/PNG) nehmen."); return; }
    img = im;
    $("bildOrig").src = url; $("bildOrig").hidden = false;
    $("bildResult").hidden = true;
    await recognize();
  }

  // ---------- Texterkennung ----------
  function loadScript(src) {
    return new Promise((res, rej) => {
      if (window.Tesseract) return res();
      const s = document.createElement("script");
      s.src = src; s.onload = res; s.onerror = rej;
      document.head.append(s);
    });
  }

  async function getWorker() {
    if (worker) return worker;
    status("Texterkennung wird geladen … (beim ersten Mal etwa 6 MB)");
    await loadScript("ocr/tesseract.min.js");
    const abs = (p) => new URL(p, location.href).href;
    worker = await Tesseract.createWorker("deu", 1, {
      workerPath: abs("ocr/worker.min.js"), corePath: abs("ocr/core"), langPath: abs("ocr/lang"),
      gzip: true, workerBlobURL: false,
      logger: (m) => {
        if (m.status === "recognizing text") status(`Erkenne Text … ${Math.round(m.progress * 100)} %`);
      },
    });
    return worker;
  }

  function prepCanvas() {
    // Kleine Bilder vergrößern (Tesseract mag ca. 30 px hohe Buchstaben), große verkleinern.
    const f = Math.min(OCR_MAX_W / img.naturalWidth, img.naturalWidth < 1200 ? 2 : 1);
    const c = document.createElement("canvas");
    c.width = Math.round(img.naturalWidth * f); c.height = Math.round(img.naturalHeight * f);
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, 0, 0, c.width, c.height);
    return c;
  }

  async function recognize() {
    let w;
    try { w = await getWorker(); } catch (e) {
      status("Die Texterkennung konnte nicht geladen werden. Bitte die App auf dem Home-Bildschirm mit Internet einmal öffnen.");
      return;
    }
    const c = prepCanvas();
    const clean = eraseLongLines(c);   // Gitterlinien stören die Erkennung von Tabelleninhalt
    status("Erkenne Text …");
    let res;
    try { res = await w.recognize(clean); } catch (e) { status("Beim Erkennen ist ein Fehler aufgetreten. Bitte ein anderes Bild probieren."); return; }
    const lines = [];
    const srcLines = res.data.lines || (res.data.blocks || []).flatMap((b) => b.paragraphs.flatMap((p) => p.lines));
    for (const ln of srcLines) {
      const words = [];
      for (const wd of ln.words || []) {
        const t = (wd.text || "").trim();
        if (!t) continue;
        const b = wd.bbox, wpx = b.x1 - b.x0, hpx = b.y1 - b.y0;
        // Reine Strich-„Wörter“ (— ___ ---) sind Linien, keine Schrift: die zeichnen wir als Striche.
        if (/^[-—–_=‒─]+$/.test(t) && wpx > 3 * hpx) continue;
        if (wd.confidence < 25 && !/[\p{L}\p{N}]/u.test(t)) continue;   // Krümel aus Grafiken
        words.push({ text: t, x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 });
      }
      if (!words.length) continue;
      const bl = ln.baseline && ln.baseline.has_baseline !== false
        ? [ln.baseline.x0, ln.baseline.y0, ln.baseline.x1, ln.baseline.y1] : null;
      lines.push({ text: words.map((x) => x.text).join(" "), words, base: bl });
    }
    ocr = { W: c.width, H: c.height, lines };
    rules = findRules(c, lines);
    edits = lines.map((l) => l.text);
    buildEditor();
    $("bildResult").hidden = false;
    status(lines.length
      ? `${lines.length} Zeilen erkannt${rules.length ? `, ${rules.length} Striche` : ""}. Unter „Erkannten Text korrigieren“ kannst du Fehler verbessern.`
      : "Im Bild wurde kein Text gefunden.");
    render();
  }

  // Lange gerade Linien (Tabellengitter, Kästen) weiß übermalen, bevor Tesseract liest.
  function eraseLongLines(src) {
    const W = src.width, H = src.height;
    const c = document.createElement("canvas"); c.width = W; c.height = H;
    const ctx = c.getContext("2d"); ctx.drawImage(src, 0, 0);
    const im = ctx.getImageData(0, 0, W, H), px = im.data;
    const dark = (i) => (px[i * 4] * 0.3 + px[i * 4 + 1] * 0.59 + px[i * 4 + 2] * 0.11) < 150;
    const minH = Math.max(60, W * 0.05), minV = Math.max(60, H * 0.05);
    const wipe = [];
    for (let y = 0; y < H; y++) {
      let x = 0;
      while (x < W) {
        if (!dark(y * W + x)) { x++; continue; }
        let x1 = x; while (x1 < W && dark(y * W + x1)) x1++;
        if (x1 - x >= minH) wipe.push([x, y, x1 - x, 1]);
        x = x1;
      }
    }
    for (let x = 0; x < W; x++) {
      let y = 0;
      while (y < H) {
        if (!dark(y * W + x)) { y++; continue; }
        let y1 = y; while (y1 < H && dark(y1 * W + x)) y1++;
        if (y1 - y >= minV) wipe.push([x, y, 1, y1 - y]);
        y = y1;
      }
    }
    ctx.fillStyle = "#fff";
    for (const [x, y, w, h] of wipe) ctx.fillRect(x - 1, y - 1, w + 2, h + 2);
    return c;
  }

  // ---------- Striche finden (Tabellenlinien, Bruchstriche, Kästen) ----------
  function findRules(c, lines) {
    const W = c.width, H = c.height;
    const px = c.getContext("2d").getImageData(0, 0, W, H).data;
    const dark = new Uint8Array(W * H);
    for (let i = 0, j = 0; i < px.length; i += 4, j++) dark[j] = (px[i] * 0.3 + px[i + 1] * 0.59 + px[i + 2] * 0.11) < 150 ? 1 : 0;
    // Text ausblenden, damit Buchstaben nicht als Striche gelten
    for (const l of lines) for (const w of l.words) {
      for (let y = Math.max(0, w.y0 - 1); y < Math.min(H, w.y1 + 1); y++)
        for (let x = Math.max(0, w.x0 - 1); x < Math.min(W, w.x1 + 1); x++) dark[y * W + x] = 0;
    }
    const out = [];
    const hs = lines.flatMap((l) => l.words.map((w) => w.y1 - w.y0)).sort((a, b) => a - b);
    const medH = hs.length ? hs[Math.floor(hs.length / 2)] : 30;
    // Buchstaben sind höchstens etwa so breit/hoch wie die Zeile; echte Striche sind länger.
    const minH = Math.max(18, 0.9 * medH), minV = Math.max(18, 1.8 * medH);
    // waagrecht: Läufe je Zeile, Lücken bis 2 px überbrücken, dann benachbarte Zeilen zusammenfassen
    const runs = [];
    for (let y = 0; y < H; y++) {
      let x = 0;
      while (x < W) {
        if (!dark[y * W + x]) { x++; continue; }
        let x1 = x, gap = 0;
        while (x1 < W && gap <= 2) { if (dark[y * W + x1]) gap = 0; else gap++; x1++; }
        const end = x1 - gap;
        if (end - x >= minH) runs.push({ x0: x, x1: end, y });
        x = x1;
      }
    }
    mergeRuns(runs, "h").forEach((r) => out.push(r));
    const vruns = [];
    for (let x = 0; x < W; x++) {
      let y = 0;
      while (y < H) {
        if (!dark[y * W + x]) { y++; continue; }
        let y1 = y, gap = 0;
        while (y1 < H && gap <= 2) { if (dark[y1 * W + x]) gap = 0; else gap++; y1++; }
        const end = y1 - gap;
        if (end - y >= minV) vruns.push({ y0: y, y1: end, x });
        y = y1;
      }
    }
    mergeRuns(vruns, "v").forEach((r) => out.push(r));
    return out;
  }

  function mergeRuns(runs, dir) {
    // Läufe in direkt benachbarten Zeilen/Spalten mit Überlappung = ein Strich (dicke Linien)
    const segs = [];
    for (const r of runs) {
      const a0 = dir === "h" ? r.x0 : r.y0, a1 = dir === "h" ? r.x1 : r.y1, p = dir === "h" ? r.y : r.x;
      let hit = null;
      for (const s of segs) {
        if (p - s.pLast <= 2 && Math.min(a1, s.a1) - Math.max(a0, s.a0) > 0.6 * Math.min(a1 - a0, s.a1 - s.a0)) { hit = s; break; }
      }
      if (hit) { hit.a0 = Math.min(hit.a0, a0); hit.a1 = Math.max(hit.a1, a1); hit.pSum += p; hit.n++; hit.pLast = p; hit.thick = p - hit.pFirst + 1; }
      else segs.push({ a0, a1, pSum: p, n: 1, pLast: p, pFirst: p, thick: 1 });
    }
    return segs.filter((s) => s.thick <= 10).map((s) => {
      const p = s.pSum / s.n;
      return dir === "h" ? { x0: s.a0, y0: p, x1: s.a1, y1: p } : { x0: p, y0: s.a0, x1: p, y1: s.a1 };
    });
  }

  // ---------- Korrektur-Liste ----------
  function buildEditor() {
    const box = $("bildLines");
    box.innerHTML = "";
    ocr.lines.forEach((l, i) => {
      const inp = document.createElement("input");
      inp.type = "text"; inp.value = edits[i]; inp.id = "bl" + i;
      inp.setAttribute("aria-label", `Zeile ${i + 1}`);
      inp.addEventListener("input", () => { edits[i] = inp.value; schedule(); });
      box.append(inp);
    });
  }

  // ---------- Szene aufbauen: alles in Seiten-Punkten, y nach unten ----------
  function buildScene() {
    const data = HS.data, U = data.unit, vary = HS.vary(), R = HS.rng(HS.seed + 7);
    const { PAGE_W, PAGE_H } = HS;
    const f = Math.min((PAGE_W - 2 * MARGIN_X) / ocr.W, (PAGE_H - MARGIN_TOP - MARGIN_BOTTOM) / ocr.H);   // px -> pt
    const X = (x) => MARGIN_X + x * f, Y = (y) => MARGIN_TOP + y * f;
    const sizeF = Number($("bildSize").value) / 100;
    const items = [], missing = new Set();
    const lastVariant = {};

    ocr.lines.forEach((ln, li) => {
      const text = (edits[li] || "").trim();
      if (!text) return;
      // Wörter: Positionen aus dem Bild, wenn die Anzahl noch stimmt, sonst gleichmäßig weiter
      const toks = text.split(/\s+/);
      const keepPos = toks.length === ln.words.length;
      const hs = ln.words.map((w) => w.y1 - w.y0).sort((a, b) => a - b);
      const hPt = hs[Math.floor((hs.length - 1) / 2)] * f;   // untere Mitte: einzelne hohe Ausreißer (Brüche) zählen weniger
      // Gedruckte Schrift hat eine größere x-Höhe als deine: Mittelweg aus Großbuchstaben-
      // und x-Höhe, damit die Handschrift weder zu klein noch zu groß wirkt.
      const byCap = 0.62 * hPt / HAND_CAP_PT, byX = 0.5 * hPt / HAND_X_PT;
      let s = Math.max(0.3, Math.min(2.2, Math.sqrt(byCap * byX) * sizeF));
      const baseAt = (xpx) => {
        if (ln.base) { const [bx0, by0, bx1, by1] = ln.base; const t = bx1 > bx0 ? (xpx - bx0) / (bx1 - bx0) : 0; return by0 + (by1 - by0) * t; }
        return Math.max(...ln.words.map((w) => w.y1)) - 0.18 * hs[Math.floor(hs.length / 2)];
      };
      const lineR = X(Math.max(...ln.words.map((w) => w.x1)));
      const place = (scale) => {
        const out = [];
        let cursor = -Infinity;
        const medPx = hs[Math.floor(hs.length / 2)];
        toks.forEach((tok, wi) => {
          const src = keepPos ? ln.words[wi] : ln.words[0];
          // Normale Wortabstände: einfach weiterschreiben. Große Lücken im Original (Tabellen-
          // spalten, Einrückungen): an der Originalposition weiterschreiben, damit Spalten stimmen.
          const bigGap = wi === 0 || (keepPos && src.x0 - ln.words[wi - 1].x1 > 1.2 * medPx);
          const flow = cursor + (6.2 + (R() - 0.5) * 1.2 * vary) * scale;
          const target = keepPos && bigGap ? X(src.x0) : (wi === 0 ? X(src.x0) : flow);
          let x = Math.max(target, cursor + 3.2 * scale);
          const yb = Y(baseAt(keepPos ? src.x0 : ln.words[0].x0));
          for (const ch of tok) {
            const g = HS.sourceFor(ch);
            if (!g) { missing.add(ch); out.push({ kind: "t", ch, x, y: yb, size: 9 * scale }); x += 4.6 * scale; continue; }
            if (g.approx) missing.add(ch);
            let vi = Math.floor(R() * g.list.length);
            if (g.list.length > 1 && vi === lastVariant[ch]) vi = (vi + 1) % g.list.length;
            lastVariant[ch] = vi;
            const v = g.list[vi];
            const sc = 1 + (R() - 0.5) * 0.06 * vary;
            const k = scale / U;   // Glyphen-Einheiten -> Punkte
            out.push({ kind: "g", it: { d: v.d, st: v.stroke, gw: v.w, mirror: !!g.mirror },
              x, y: yb + (R() - 0.5) * 0.4 * vary * scale, k, sx: g.sx * sc, sy: g.sy * sc, rot: (R() - 0.5) * 0.03 * vary });
            x += (v.w * g.sx * sc) / U * scale + (0.18 + (R() - 0.4) * 0.25 * vary) * scale;
          }
          cursor = x;
        });
        return { out, right: cursor };
      };
      let res = place(s);
      const allowed = lineR + Math.max(8, 0.12 * (lineR - X(ln.words[0].x0)));
      if (res.right > allowed && res.right > X(ln.words[0].x0)) {
        s *= Math.max(0.6, (allowed - X(ln.words[0].x0)) / (res.right - X(ln.words[0].x0)));
        res = place(s);
      }
      items.push(...res.out);
    });

    if ($("bildLinesOn").checked) {
      for (const r of rules) items.push({ kind: "l", pts: wobble(X(r.x0), Y(r.y0), X(r.x1), Y(r.y1), R, vary) });
    }
    return { items, missing };
  }

  // Ein gerader Strich, wie von Hand gezogen: leicht schief, minimal wellig, Enden nicht ganz exakt.
  function wobble(x0, y0, x1, y1, R, vary) {
    const len = Math.hypot(x1 - x0, y1 - y0);
    const ux = (x1 - x0) / len, uy = (y1 - y0) / len, nx = -uy, ny = ux;
    const a = (R() - 0.5) * 1.2, b = (R() - 0.5) * 1.2;          // Über-/Unterlänge an den Enden
    const tilt = (R() - 0.5) * Math.min(1.5, len * 0.006) * (0.5 + vary);
    const n = Math.max(2, Math.round(len / 25));
    const pts = [];
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const along = -a + t * (len + a + b);
      const off = tilt * (t - 0.5) + (i && i < n ? (R() - 0.5) * 0.35 * (0.4 + vary) : 0);
      pts.push([x0 + ux * along + nx * off, y0 + uy * along + ny * off]);
    }
    return pts;
  }

  // ---------- Zeichnen (Vorschau/Bild) ----------
  function paint(ctx, scene, pxPerPt) {
    ctx.save();
    ctx.scale(pxPerPt, pxPerPt);
    ctx.fillStyle = HS.ink; ctx.strokeStyle = HS.ink;
    for (const it of scene.items) {
      ctx.save();
      if (it.kind === "g") {
        ctx.translate(it.x, it.y);
        ctx.rotate(it.rot);
        ctx.scale(it.k * it.sx, it.k * it.sy);
        HS.paintGlyph(ctx, it.it);
      } else if (it.kind === "l") {
        ctx.lineWidth = 0.6; ctx.lineCap = "round"; ctx.lineJoin = "round";
        ctx.beginPath(); it.pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.stroke();
      } else {
        ctx.font = `${it.size}px "Bradley Hand", cursive`; ctx.fillText(it.ch, it.x, it.y);
      }
      ctx.restore();
    }
    ctx.restore();
  }

  function paintPaper(ctx, pxPerPt, H) {
    const { PAGE_W, FIRST_RULE } = HS, L = HS.linePt();
    ctx.fillStyle = "#f8f7e8"; ctx.fillRect(0, 0, PAGE_W * pxPerPt, H * pxPerPt);
    ctx.strokeStyle = "#d1d1d4"; ctx.lineWidth = Math.max(1, 0.54 * pxPerPt);
    for (let y = FIRST_RULE; y < H - 8; y += L) {
      const py = Math.round(y * pxPerPt) + 0.5;
      ctx.beginPath(); ctx.moveTo(0, py); ctx.lineTo(PAGE_W * pxPerPt, py); ctx.stroke();
    }
  }

  function render() {
    if (!ocr || !HS.data || !document.body.classList.contains("mode-bild")) return;
    const scene = buildScene();
    lastScene = scene;
    const { PAGE_W, PAGE_H } = HS;
    const cv = $("bildPaper");
    const cssW = cv.parentElement.clientWidth;
    const k = cssW / PAGE_W, cssH = Math.ceil(PAGE_H * k), dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(cssW * dpr); cv.height = Math.round(cssH * dpr);
    cv.style.width = cssW + "px"; cv.style.height = cssH + "px";
    const ctx = cv.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if ($("bildPaperOn").checked) paintPaper(ctx, k, PAGE_H); else { ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, cssW, cssH); }
    paint(ctx, scene, k);

    // Bild für GoodNotes: transparent, A4-breit, so hoch wie der Inhalt
    let maxY = 0;
    for (const it of scene.items) maxY = Math.max(maxY, it.kind === "l" ? Math.max(...it.pts.map((p) => p[1])) : it.y + 6);
    const s = HS.EXPORT_PX_PER_PT, ex = document.createElement("canvas");
    ex.width = Math.ceil(PAGE_W * s); ex.height = Math.max(1, Math.ceil((maxY + 12) * s));
    paint(ex.getContext("2d"), scene, s);
    ex.toBlob(async (raw) => {
      lastPng = await HS.withDpi(raw, s * 72);
      const out = $("bildOut");
      if (out.dataset.url) URL.revokeObjectURL(out.dataset.url);
      out.dataset.url = URL.createObjectURL(lastPng); out.src = out.dataset.url;
    }, "image/png");

    const m = [...scene.missing].filter((c) => c.trim());
    if (m.length) status(`Diese Zeichen fehlen noch in deiner Schrift und werden ersetzt: ${m.join(" ")}`);
  }

  // ---------- PDF ----------
  function buildPdf() {
    const { PAGE_W, PAGE_H, FIRST_RULE, n4, hexRgb } = HS, L = HS.linePt();
    const c = [];
    if ($("bildPaperOn").checked) {
      c.push("0.973 0.969 0.910 rg", `0 0 ${PAGE_W} ${PAGE_H} re f`, "0.820 0.820 0.831 RG 0.54 w");
      for (let y = FIRST_RULE; y < PAGE_H - 8; y += L) { const py = n4(PAGE_H - y); c.push(`0 ${py} m ${PAGE_W} ${py} l S`); }
    }
    const col = hexRgb(HS.ink);
    c.push(`${col} rg ${col} RG`, "q", `1 0 0 -1 0 ${PAGE_H} cm`);
    const texts = [];
    for (const it of lastScene.items) {
      if (it.kind === "g") {
        const cs = Math.cos(it.rot), sn = Math.sin(it.rot);
        c.push("q", [cs * it.k * it.sx, sn * it.k * it.sx, -sn * it.k * it.sy, cs * it.k * it.sy, it.x, it.y].map(n4).join(" ") + " cm",
               HS.pdfGlyph(it.it), "Q");
      } else if (it.kind === "l") {
        c.push("0.6 w 1 J 1 j", it.pts.map(([x, y], i) => `${n4(x)} ${n4(y)} ${i ? "l" : "m"}`).join("\n"), "S");
      } else texts.push(it);
    }
    c.push("Q");
    for (const t of texts) {
      if (!/^[\x20-\x7e]$/.test(t.ch)) continue;
      const esc = t.ch.replace(/[\\()]/g, (m) => "\\" + m);
      c.push(`BT /F1 ${n4(t.size)} Tf ${n4(t.x)} ${n4(PAGE_H - t.y)} Td (${esc}) Tj ET`);
    }
    return HS.assemblePdf([c.join("\n")]);
  }

  $("bildPdf").addEventListener("click", () => { if (lastScene) HS.sharePdf(buildPdf(), "Handschrift-Bild.pdf"); });
  $("bildCopy").addEventListener("click", () => HS.copyPng(lastPng, $("bildCopy"), "Bild kopieren"));
  let timer = 0;
  const schedule = () => { clearTimeout(timer); timer = setTimeout(render, 80); };
  $("bildSize").addEventListener("input", () => { $("bildSizeVal").textContent = $("bildSize").value + " %"; schedule(); });
  $("bildLinesOn").addEventListener("change", schedule);
  $("bildPaperOn").addEventListener("change", schedule);
  window.addEventListener("resize", schedule);
  HS.onChange.push(schedule);

  // nur für Tests
  window.__bild = { load, buildPdf: () => buildPdf(), get ocr() { return ocr; }, get rules() { return rules; } };
})();
