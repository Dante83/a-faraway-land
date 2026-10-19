/* World workspace canvas — the whole map, flat, in black & white.
   The model is B.worldPainter (editor/src/world-painter.js): this component only DRAWS its
   grids and turns pointer input into its calls. Mounting enters the workspace (samples the
   map in); unmounting leaves it (pushes the paint into the layers as grid ops). */

import { useEffect, useRef, useState } from "react";
import { useStore } from "./app.jsx";
import { Slider, snapToGrey, useHeldMods, worldHeightOf, worldRangeOf, worldUsesHeight } from "./leftrail.jsx";
import { masksRootSelected } from "./masks.jsx";
import { useTranslation } from "react-i18next";
import { t as T } from "./i18n.js";

const WORLD_BRUSH_TOOLS = { raise: 1, lower: 1, smooth: 1, flatten: 1, ridge: 1, erode: 1, noise: 1, stamp: 1,
                            heightBrush: 1, brush: 1, eraser: 1, smudge: 1, bedPaint: 1, bedErase: 1 };
const WORLD_FILL_TOOLS = { heightFill: 1, bucket: 1, bedFill: 1 };
const WORLD_XFORM_TOOLS = { move: 1, rotate: 1, scale: 1 };
// Tools with nothing to invert, where Shift-click PICKS a height instead (as in the 3D viewport).
const WORLD_PICK_TOOLS = { flatten: 1, heightBrush: 1, heightFill: 1 };

function WorldCanvas({ state, setState }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const WP = B && B.worldPainter;
  const snap = useStore();
  const hostRef = useRef(null);
  const canvasRef = useRef(null);
  const offRef = useRef(null);          // grid-resolution offscreen canvas + its ImageData
  const viewRef = useRef(null);         // { scale (px per m), ox, oz (world m at the canvas's top-left) }
  const drawKeyRef = useRef("");        // what the offscreen image currently shows
  const dragRef = useRef(null);
  const spaceRef = useRef(false);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [load, setLoad] = useState({ ready: false, frac: 0, err: null });
  const [cursor, setCursor] = useState(null);   // { x, y } canvas px
  const [selDraft, setSelDraft] = useState(null);
  const [, setTick] = useState(0);
  const bump = () => setTick(t => t + 1);

  // The paint target: a saved mask when one is picked under "Paint into → Masks" (masks aren't
  // layers, so they can't be the active layer), else the active layer.
  const [, setTargetTick] = useState(0);
  useEffect(() => {
    const on = () => setTargetTick(t => t + 1);
    window.addEventListener("aland:world-target", on);
    return () => window.removeEventListener("aland:world-target", on);
  }, []);
  // The Masks ROOT row selected (no mask picked): nothing to paint — never the layer behind it.
  const masksRoot = !!(masksRootSelected && masksRootSelected());
  const activeId = masksRoot ? null : ((WP && WP.target && WP.target()) || (snap && snap.activeId));
  const kind = WP && activeId ? WP.kindOf(activeId) : null;
  const paintable = !!(WP && activeId && B.layers.ready() && WP.isPaintableId(activeId));
  const range = worldRangeOf(state);
  const heightM = worldHeightOf(state);
  const tv = state.toolValues[state.tool] || {};
  const size = (WP && WP.size) || [4096, 4096];

  // ── enter / leave ────────────────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!WP) return;
    let alive = true;
    WP.enter((f) => { if (alive) setLoad(l => ({ ...l, frac: f })); })
      .then(() => { if (alive) setLoad({ ready: true, frac: 1, err: null }); })
      .catch((err) => { console.error("[a-faraway-land] World workspace: could not load the map", err); if (alive) setLoad({ ready: false, frac: 0, err: String(err && err.message || err) }); });
    return () => { alive = false; WP.leave(); };
  }, []);

  // ── size ────────────────────────────────────────────────────────────────────────────────
  useEffect(() => {
    const el = hostRef.current; if (!el) return;
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setBox({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  const fit = () => {
    if (!box.w || !box.h) return;
    const pad = 48;
    const scale = Math.min((box.w - pad * 2) / size[0], (box.h - pad * 2) / size[1]);
    viewRef.current = { scale, fitScale: scale, ox: size[0] / 2 - box.w / 2 / scale, oz: size[1] / 2 - box.h / 2 / scale };
    bump();
  };
  useEffect(() => { if (!viewRef.current && box.w) fit(); }, [box.w, box.h]);

  const toWorld = (x, y) => { const v = viewRef.current; return [v.ox + x / v.scale, v.oz + y / v.scale]; };
  const zoomAt = (factor, x, y) => {
    const v = viewRef.current; if (!v) return;
    const [wx, wz] = toWorld(x, y);
    const scale = Math.max(v.fitScale * 0.25, Math.min(v.fitScale * 64, v.scale * factor));
    viewRef.current = { ...v, scale, ox: wx - x / scale, oz: wz - y / scale };
    bump();
  };

  // ── draw ────────────────────────────────────────────────────────────────────────────────
  // The grid → an n×n image (greys for height; mask over a fadeable relief for the others),
  // rebuilt in full when WHAT is shown changes and only over the dirty rect while painting.
  const paintImage = (full) => {
    const n = WP.n; if (!n || !paintable) return;
    let off = offRef.current;
    if (!off || off.n !== n) {
      const c = document.createElement("canvas"); c.width = n; c.height = n;
      off = offRef.current = { n, canvas: c, ctx: c.getContext("2d"), img: c.getContext("2d").createImageData(n, n) };
      full = true;
    }
    const g = WP.grid(activeId); if (!g) return;
    let r = WP.takeDirtyRect();
    if (full) r = [0, 0, n - 1, n - 1];
    if (!r) return;
    const px = off.img.data;
    if (kind === "terrain") {
      const lo = range[0], inv = 255 / ((range[1] - range[0]) || 1);
      for (let y = r[1]; y <= r[3]; y++) for (let x = r[0]; x <= r[2]; x++) {
        const i = y * n + x; let v = (g[i] - lo) * inv; v = v < 0 ? 0 : (v > 255 ? 255 : v);
        const j = i * 4; px[j] = px[j + 1] = px[j + 2] = v; px[j + 3] = 255;
      }
    } else {
      const rel = WP.relief(), fade = (state.worldRelief ?? 35) / 100 * 0.6 * 255;
      // A saved mask reads RED where painted, over the relief — the same key as the 3D overlay,
      // so a mask looks like a mask wherever you meet it. Layer coverage stays white.
      const red = kind === "mask";
      for (let y = r[1]; y <= r[3]; y++) for (let x = r[0]; x <= r[2]; x++) {
        const i = y * n + x, m = g[i] < 0 ? 0 : (g[i] > 1 ? 1 : g[i]);
        const base = rel ? rel[i] * fade : 0, j = i * 4;
        if (red) {
          px[j] = base * (1 - m) + 230 * m; px[j + 1] = base * (1 - m) + 40 * m; px[j + 2] = base * (1 - m) + 50 * m;
        } else {
          px[j] = px[j + 1] = px[j + 2] = base * (1 - m) + 255 * m;
        }
        px[j + 3] = 255;
      }
    }
    off.ctx.putImageData(off.img, 0, 0, r[0], r[1], r[2] - r[0] + 1, r[3] - r[1] + 1);
  };

  const render = () => {
    const c = canvasRef.current, v = viewRef.current;
    if (!c || !v || !WP) return;
    const dpr = window.devicePixelRatio || 1;
    if (c.width !== Math.round(box.w * dpr) || c.height !== Math.round(box.h * dpr)) {
      c.width = Math.round(box.w * dpr); c.height = Math.round(box.h * dpr);
    }
    const ctx = c.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#101114"; ctx.fillRect(0, 0, box.w, box.h);
    const x0 = -v.ox * v.scale, y0 = -v.oz * v.scale, w = size[0] * v.scale, h = size[1] * v.scale;
    ctx.fillStyle = "#1a1a1a"; ctx.fillRect(x0, y0, w, h);
    const key = [activeId, kind, range[0], range[1], state.worldRelief, WP.n, load.ready].join("|");
    if (load.ready && paintable) {
      paintImage(drawKeyRef.current !== key);
      drawKeyRef.current = key;
      const off = offRef.current;
      if (off) {
        ctx.imageSmoothingEnabled = (w / off.n) < 3;   // crisp cells once you zoom in
        ctx.drawImage(off.canvas, x0, y0, w, h);
      }
    }
    ctx.strokeStyle = "#34373d"; ctx.lineWidth = 1; ctx.strokeRect(x0 + 0.5, y0 + 0.5, w - 1, h - 1);
  };

  // Repaint loop: cheap when idle (version unchanged → only redraw on view changes).
  const lastVer = useRef(-1);
  useEffect(() => {
    let raf = 0;
    const loop = () => {
      if (WP && WP.version !== lastVer.current) { lastVer.current = WP.version; render(); bump(); }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  });
  useEffect(() => { render(); });

  // ── input ───────────────────────────────────────────────────────────────────────────────
  useEffect(() => {
    const kd = (e) => {
      const t = e.target; if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
      if (e.code === "Space") { spaceRef.current = true; e.preventDefault(); }
      if (e.key === "Escape" && WP && WP.getSelection()) { WP.clearSelection(); bump(); }
    };
    const ku = (e) => { if (e.code === "Space") spaceRef.current = false; };
    window.addEventListener("keydown", kd); window.addEventListener("keyup", ku);
    return () => { window.removeEventListener("keydown", kd); window.removeEventListener("keyup", ku); };
  }, []);

  // Picking a height sets the ONE Height value (the slider). On Flatten it also switches the
  // target to Height and disarms its eyedropper pill, exactly as a 3D Flatten pick does.
  const pickHeight = (wx, wz) => {
    const m = WP.heightAt(wx, wz);
    if (m == null) return;
    setState(s => {
      const next = { ...s, worldHeightM: snapToGrey(m, worldRangeOf(s)) };
      if (s.tool === "flatten") next.toolValues = { ...s.toolValues, flatten: { ...(s.toolValues.flatten || {}), flatTarget: "Height", flatPick: false } };
      return next;
    });
  };
  const [hint, setHint] = useState(null);
  const hintTimer = useRef(0);
  const flash = (msg) => { setHint(msg); clearTimeout(hintTimer.current); hintTimer.current = setTimeout(() => setHint(null), 2600); };
  const mods = useHeldMods();
  const selMode = (e) => e.shiftKey ? "Add" : (e.ctrlKey ? "Sub" : (tv.mode || "New"));

  const onDown = (e) => {
    if (!viewRef.current) return;
    const r = canvasRef.current.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const [wx, wz] = toWorld(x, y);
    e.preventDefault();
    if (e.button === 1 || spaceRef.current || e.button === 2) {
      dragRef.current = { kind: "pan", x, y, v: { ...viewRef.current } };
    } else if (!load.ready || !paintable) {
      return;
    } else if (state.tool === "stamp" && (e.shiftKey || e.altKey)) {
      WP.setCloneSource(wx, wz);       // Shift-click sets Clone's source, as in 3D
      return;
    } else if (state.tool === "worldPick" || ((e.shiftKey || e.altKey) && WORLD_PICK_TOOLS[state.tool]) ||
               (state.tool === "flatten" && tv.flatPick) || ((e.ctrlKey || e.altKey) && kind === "terrain")) {
      // Ctrl-click picks height on ANY terrain brush: Shift is taken there (it inverts Raise/Lower),
      // so the secondary action takes Ctrl. Alt stays an alias.
      pickHeight(wx, wz);
      if (state.tool === "worldPick" || (state.tool === "flatten" && tv.flatPick)) return;
      dragRef.current = { kind: "pick" };
    } else if (WORLD_XFORM_TOOLS[state.tool]) {
      if (!WP.beginTransform(activeId)) { flash(T("Select an area first (Marquee or Lasso).")); return; }
      dragRef.current = { kind: "xform", tool: state.tool, a: [wx, wz], pivot: WP.transformPivot() };
    } else if (state.tool === "marquee" || state.tool === "lasso") {
      dragRef.current = { kind: state.tool, a: [wx, wz], pts: [wx, wz], mode: selMode(e) };
      setSelDraft({ kind: state.tool, a: [wx, wz], b: [wx, wz], pts: [wx, wz] });
    } else if (WORLD_FILL_TOOLS[state.tool]) {
      WP.fill(activeId, wx, wz, {
        heightM, invert: e.shiftKey,
        strength: kind === "terrain" ? 1 : (tv.strength ?? 100) / 100,
        tolerance: kind === "terrain" ? (tv.tolMetres ?? 2) : (tv.tolPct ?? 5) / 100,
      });
    } else if (WORLD_BRUSH_TOOLS[state.tool]) {
      if (WP.beginStroke(activeId, { tool: state.tool, values: tv, invert: e.shiftKey, heightM }, wx, wz))
        dragRef.current = { kind: "stroke" };
      else if (state.tool === "stamp") flash(T("Shift-click the map to set Clone's source first."));
    }
    const move = (ev) => onDrag(ev);
    const up = (ev) => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); onUp(ev); };
    window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
  };

  const onDrag = (e) => {
    const d = dragRef.current; if (!d) return;
    const r = canvasRef.current.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    if (d.kind === "pan") {
      viewRef.current = { ...d.v, ox: d.v.ox - (x - d.x) / d.v.scale, oz: d.v.oz - (y - d.y) / d.v.scale };
      bump(); return;
    }
    const [wx, wz] = toWorld(x, y);
    if (d.kind === "xform") {
      const p = d.pivot, a = d.a, t = { dx: 0, dz: 0, angle: 0, scale: 1 };
      if (d.tool === "move") { t.dx = wx - a[0]; t.dz = wz - a[1]; }
      else if (d.tool === "rotate") {
        let ang = Math.atan2(wz - p[1], wx - p[0]) - Math.atan2(a[1] - p[1], a[0] - p[0]);
        if (e.shiftKey) { const st = Math.PI / 12; ang = Math.round(ang / st) * st; }
        t.angle = ang;
      } else {
        const d0 = Math.hypot(a[0] - p[0], a[1] - p[1]) || 1;
        t.scale = Math.max(0.05, Math.min(20, Math.hypot(wx - p[0], wz - p[1]) / d0));
      }
      WP.updateTransform(t);
      return;
    }
    if (d.kind === "stroke") WP.strokeTo(wx, wz);
    else if (d.kind === "pick") pickHeight(wx, wz);
    else if (d.kind === "marquee") setSelDraft({ kind: "marquee", a: d.a, b: [wx, wz] });
    else if (d.kind === "lasso") {
      const p = d.pts, lx = p[p.length - 2], lz = p[p.length - 1];
      if (Math.hypot(wx - lx, wz - lz) * viewRef.current.scale > 3) { p.push(wx, wz); setSelDraft({ kind: "lasso", pts: p.slice() }); }
    }
  };

  const onUp = (e) => {
    const d = dragRef.current; dragRef.current = null;
    if (!d) return;
    if (d.kind === "stroke") WP.endStroke();
    if (d.kind === "xform") WP.endTransform(true);
    const feather = tv.featherM ?? 8;
    // (Not gated on selDraft: this handler was bound at mousedown, when that state was still null.)
    if (d.kind === "marquee") {
      const r = canvasRef.current.getBoundingClientRect();
      const [bx, bz] = toWorld(e.clientX - r.left, e.clientY - r.top);
      const a = d.a;
      if (Math.abs(bx - a[0]) * viewRef.current.scale < 3 && Math.abs(bz - a[1]) * viewRef.current.scale < 3) WP.clearSelection();
      else WP.addSelectionShape({ kind: "rect", feather, minX: Math.min(a[0], bx), minZ: Math.min(a[1], bz), maxX: Math.max(a[0], bx), maxZ: Math.max(a[1], bz) }, d.mode);
    } else if (d.kind === "lasso") {
      if (d.pts.length >= 6) WP.addSelectionShape({ kind: "lasso", feather, pts: d.pts.slice() }, d.mode);
      else WP.clearSelection();
    }
    setSelDraft(null);
  };

  const onWheel = (e) => {
    const r = canvasRef.current.getBoundingClientRect();
    zoomAt(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX - r.left, e.clientY - r.top);
  };
  useEffect(() => {
    const c = canvasRef.current; if (!c) return;
    const wh = (e) => { e.preventDefault(); onWheel(e); };
    c.addEventListener("wheel", wh, { passive: false });
    return () => c.removeEventListener("wheel", wh);
  });

  // ── overlay (selection ants, lasso/marquee draft, brush ring) ───────────────────────────
  const v = viewRef.current;
  const sx = (wx) => (wx - v.ox) * v.scale, sz = (wz) => (wz - v.oz) * v.scale;
  const shapes = [];
  const sel = WP && WP.getSelection();
  if (v && sel) sel.shapes.forEach((sh, i) => {
    if (sh.kind === "rect") shapes.push({ key: "s" + i, rect: [sx(sh.minX), sz(sh.minZ), (sh.maxX - sh.minX) * v.scale, (sh.maxZ - sh.minZ) * v.scale], sub: sh.op === "sub" });
    else { const p = []; for (let k = 0; k < sh.pts.length; k += 2) p.push(sx(sh.pts[k]) + "," + sz(sh.pts[k + 1])); shapes.push({ key: "s" + i, poly: p.join(" "), sub: sh.op === "sub" }); }
  });
  if (v && selDraft) {
    if (selDraft.kind === "marquee") shapes.push({ key: "d", rect: [sx(Math.min(selDraft.a[0], selDraft.b[0])), sz(Math.min(selDraft.a[1], selDraft.b[1])), Math.abs(selDraft.b[0] - selDraft.a[0]) * v.scale, Math.abs(selDraft.b[1] - selDraft.a[1]) * v.scale] });
    else { const p = []; for (let k = 0; k < selDraft.pts.length; k += 2) p.push(sx(selDraft.pts[k]) + "," + sz(selDraft.pts[k + 1])); shapes.push({ key: "d", poly: p.join(" "), open: true }); }
  }
  // Eyedropper while the next click SAMPLES rather than paints (Shift on a pick tool or Clone,
  // Flatten's armed pill, the Eyedropper tool) — the ring hides so it can't read as a dab.
  // Shift only: Linux window managers take Alt-click, so an Alt pick never reaches the page.
  const picking = state.tool === "worldPick" || (state.tool === "flatten" && tv.flatPick) ||
                  (mods.shift && (WORLD_PICK_TOOLS[state.tool] || state.tool === "stamp"));
  const ringR = v && WORLD_BRUSH_TOOLS[state.tool] && !picking ? B.paramMap.radius(tv) * v.scale : 0;
  const cloneSrc = WP && WP.getCloneSource();
  // The transform pivot: live while dragging, else the selection's centre (what a drag will use).
  let selCentre = WP && WP.transformPivot();
  if (!selCentre && sel && window.ALand) {
    const bb = ALand.runtime.tools.SelectionMask.bounds(sel);
    if (bb) selCentre = [(bb.minX + bb.maxX) / 2, (bb.minZ + bb.maxZ) / 2];
  }
  const zoomPct = v ? Math.round(v.scale / v.fitScale * 100) : 100;

  const setRange = (i, val) => {
    const n = parseFloat(val); if (Number.isNaN(n)) return;
    setState(s => { const r = worldRangeOf(s).slice(); r[i] = n; if (r[1] - r[0] < 1) return s; return { ...s, worldRange: r }; });
  };
  const hPct = Math.max(0, Math.min(1, (heightM - range[0]) / ((range[1] - range[0]) || 1))) * 100;

  return (
    <div className="world-canvas" ref={hostRef}
         onMouseMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); setCursor({ x: e.clientX - r.left, y: e.clientY - r.top }); }}
         onMouseLeave={() => setCursor(null)}
         onContextMenu={(e) => e.preventDefault()}>
      <canvas ref={canvasRef} className={picking && !spaceRef.current ? "cursor-pick" : undefined}
              style={{ width: box.w, height: box.h, cursor: spaceRef.current ? "grab" : "crosshair" }}
              onMouseDown={onDown} />

      <svg className="world-overlay" width={box.w} height={box.h}>
        {shapes.map(s => s.rect
          ? <g key={s.key}>
              <rect x={s.rect[0]} y={s.rect[1]} width={s.rect[2]} height={s.rect[3]} fill="none" stroke="#fff" strokeDasharray="4 4" className="ants" />
              <rect x={s.rect[0]} y={s.rect[1]} width={s.rect[2]} height={s.rect[3]} fill="none" stroke={s.sub ? "#c47a72" : "#000"} strokeDasharray="4 4" strokeDashoffset="4" className="ants" />
            </g>
          : <g key={s.key}>
              {s.open
                ? <polyline points={s.poly} fill="none" stroke="#fff" strokeDasharray="4 4" />
                : <><polygon points={s.poly} fill="none" stroke="#fff" strokeDasharray="4 4" className="ants" />
                    <polygon points={s.poly} fill="none" stroke={s.sub ? "#c47a72" : "#000"} strokeDasharray="4 4" strokeDashoffset="4" className="ants" /></>}
            </g>)}
        {v && cloneSrc && state.tool === "stamp" && (
          <g stroke="#6fb3e0" strokeWidth="1.5" fill="none">
            <circle cx={sx(cloneSrc.x)} cy={sz(cloneSrc.z)} r="7" />
            <path d={`M${sx(cloneSrc.x) - 11} ${sz(cloneSrc.z)}h22M${sx(cloneSrc.x)} ${sz(cloneSrc.z) - 11}v22`} />
          </g>
        )}
        {v && selCentre && WORLD_XFORM_TOOLS[state.tool] && (
          <g stroke="#fff" strokeWidth="1.2" fill="none">
            <circle cx={sx(selCentre[0])} cy={sz(selCentre[1])} r="5" />
            <path d={`M${sx(selCentre[0]) - 8} ${sz(selCentre[1])}h16M${sx(selCentre[0])} ${sz(selCentre[1]) - 8}v16`} />
          </g>
        )}
        {cursor && ringR > 0 && <>
          <circle cx={cursor.x} cy={cursor.y} r={ringR} fill="none" stroke="#fff" strokeOpacity=".9" strokeWidth="1.2" />
          <circle cx={cursor.x} cy={cursor.y} r={ringR} fill="none" stroke="#000" strokeOpacity=".6" strokeDasharray="2 3" />
          <path d={`M${cursor.x - 4} ${cursor.y}h8M${cursor.x} ${cursor.y - 4}v8`} stroke="#fff" />
        </>}
      </svg>

      {/* What the greys mean (terrain), or how much relief shows under a mask. */}
      {paintable && kind === "terrain" && worldUsesHeight(state) && (
        <div className="world-range">
          <span className="lbl">{t("Black")}</span>
          <input className="mono" defaultValue={range[0]} key={"b" + range[0]} aria-label={t("Height that black means, in metres")}
                 onBlur={(e) => setRange(0, e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") e.target.blur(); }} />
          <span className="unit">m</span>
          <div className="grad"><div className="tick" style={{ left: `calc(${hPct}% - 1px)` }} /></div>
          <span className="lbl">{t("White")}</span>
          <input className="mono" defaultValue={range[1]} key={"w" + range[1]} aria-label={t("Height that white means, in metres")}
                 onBlur={(e) => setRange(1, e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") e.target.blur(); }} />
          <span className="unit">m</span>
        </div>
      )}
      {paintable && kind !== "terrain" && (
        <div className="world-range">
          <div style={{ width: 200 }}>
            <Slider label="Relief" value={state.worldRelief ?? 35} min={0} max={100} unit="%"
                    onChange={(x) => setState(s => ({ ...s, worldRelief: x }))} />
          </div>
        </div>
      )}

      <div className="world-zoom">
        <button className="iconbtn" aria-label={t("Zoom out")} onClick={() => zoomAt(1 / 1.25, box.w / 2, box.h / 2)}>−</button>
        <span className="mono pct">{zoomPct}%</span>
        <button className="iconbtn" aria-label={t("Zoom in")} onClick={() => zoomAt(1.25, box.w / 2, box.h / 2)}>+</button>
        <button className="iconbtn fit" aria-label={t("Fit to screen")} onClick={fit}>{t("Fit")}</button>
      </div>

      {!load.ready && (
        <div className="world-loading">
          <div className="fold-card">
            <div className="fold-title">{load.err ? t("Couldn't load the map") : t("Reading the whole map…")}</div>
            {!load.err && <div className="fold-bar"><div className="fold-fill" style={{ width: Math.round(load.frac * 100) + "%" }} /></div>}
            <div className="fold-sub">{load.err || t("Waiting for the terrain to load.")}</div>
          </div>
        </div>
      )}
      {hint && <div className="world-hint">{hint}</div>}
      {load.ready && !paintable && (
        <div className="world-empty">{t("Pick a layer to paint into. Only paintable terrain, texture and ambience layers are listed.")}</div>
      )}
    </div>
  );
}

export { WorldCanvas };
