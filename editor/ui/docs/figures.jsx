/* Diagrams for the book. Each figure is a small inline SVG that draws with theme colours
   (classes .fg-* in styles.css) and takes every word from `labels`, which comes from the
   chapter JSON — so translating a chapter translates its pictures too. A missing label
   renders as the key, which is ugly on purpose: it shows up in review. */

import React from "react";
import { I } from "../icons.jsx";
import { t as UT } from "../i18n.js";   // figures that draw the editor itself use the editor's own translations

const W = 480;

function Fig({ h = 240, children, title }) {
  return (
    <svg className="fg" viewBox={`0 0 ${W} ${h}`} role="img" aria-label={title} xmlns="http://www.w3.org/2000/svg">
      {children}
    </svg>
  );
}
/* Text that fits. Every word in a figure comes from a translation, and a translation is rarely as
   short as the English the box was drawn around, so T measures its text (canvas, same font) and
   wraps it onto lines within `w` (default: what is left of the figure on that side of the anchor),
   shrinking a single word that is still too wide. `wrapText` / `cardH` are shared with the figures
   that size boxes around their text. */
const _cv = typeof document !== "undefined" ? document.createElement("canvas").getContext("2d") : null;
function measure(s, px = 11, weight = 400) {
  if (!_cv) return s.length * px * 0.55;
  _cv.font = `${weight} ${px}px Geist, system-ui, sans-serif`;
  return _cv.measureText(s).width;
}
function wrapText(s, w, px = 11, weight = 400) {
  if (!/\s/.test(s) && Array.from(s).length <= 16) return [s];   // a short unbroken label is one word: shrink it, never split it
  const words = /\s/.test(s) ? s.split(/\s+/) : Array.from(s);   // no spaces (Chinese, Japanese): break anywhere
  const glue = /\s/.test(s) ? " " : "";
  const lines = []; let cur = "";
  for (const word of words) {
    const t = cur ? cur + glue + word : word;
    if (cur && measure(t, px, weight) > w) { lines.push(cur); cur = word; } else cur = t;
  }
  if (cur) lines.push(cur);
  return lines;
}
const styleOf = (cls) => ({ px: cls.includes("fg-big") ? 22 : 11, weight: cls.includes("fg-b") ? 500 : 400 });
const LH = 13;
const T = ({ x, y, children, anchor = "start", cls = "fg-t", w, lines: pre, size, nowrap }) => {
  if (typeof children !== "string" || !children) return <text x={x} y={y} textAnchor={anchor} className={cls}>{children}</text>;
  const { px: px0, weight } = styleOf(cls);
  const px = size || px0;
  const room = anchor === "start" ? W - 2 - x : anchor === "end" ? x - 2 : 2 * Math.min(x - 2, W - 2 - x);
  const max = Math.max(24, Math.min(w ?? Infinity, room));
  const lines = pre || (nowrap ? [children] : wrapText(children, max, px, weight));
  const widest = Math.max(...lines.map((l) => measure(l, px, weight)));
  const scale = widest > max ? max / widest : 1;
  return (
    <text x={x} y={y} textAnchor={anchor} className={cls} style={scale < 1 || size ? { fontSize: px * scale } : undefined}>
      {lines.map((l, i) => <tspan key={i} x={x} dy={i ? LH : 0}>{l}</tspan>)}
    </text>
  );
};
/* A card whose height follows its text: items = [{ text, cls }], stacked and centred. */
const CARD_PAD = 10, ITEM_GAP = 3;
function cardLines(items, w) {
  return items.map((it) => { const { px, weight } = styleOf(it.cls); return { ...it, lines: wrapText(it.text, w - 12, px, weight) }; });
}
function cardH(items, w) {
  return 2 * CARD_PAD + cardLines(items, w).reduce((h, it, i) => h + it.lines.length * LH + (i ? ITEM_GAP : 0), 0) - 3;
}
function Card({ x, y, w, h, hot, items, left }) {
  let ty = y + CARD_PAD + 8;
  return (
    <g>
      <rect x={x} y={y} width={w} height={h} rx="5" className={hot ? "fg-box fg-hot" : "fg-box"} />
      {cardLines(items, w).map((it, i) => {
        if (i) ty += ITEM_GAP;
        const top = ty; ty += it.lines.length * LH;
        return <T key={i} x={left ? x + 8 : x + w / 2} y={top} anchor={left ? "start" : "middle"} cls={it.cls} w={w - 12} lines={it.lines}>{it.text}</T>;
      })}
    </g>
  );
}
const L = (labels, k) => (labels && labels[k] != null) ? labels[k] : `⟦${k}⟧`;

/* ---- the whole window, labelled ---- */
function PanelsMap({ labels }) {
  return (
    <Fig h={270} title={L(labels, "alt")}>
      <rect x="4" y="4" width="472" height="262" rx="4" className="fg-win" />
      <rect x="4" y="4" width="472" height="22" className="fg-bar" />
      <T x="14" y="19">{L(labels, "menu")}</T>
      <T x="466" y="19" anchor="end">{L(labels, "workspace")}</T>
      <rect x="4" y="26" width="92" height="214" className="fg-panel" />
      <T x="50" y="46" anchor="middle" cls="fg-t fg-b">{L(labels, "rail")}</T>
      {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => <rect key={i} x={12 + (i % 4) * 20} y={60 + Math.floor(i / 4) * 20} width="16" height="16" rx="2" className="fg-chip" />)}
      <rect x="12" y="110" width="76" height="6" rx="3" className="fg-chip" /><rect x="12" y="124" width="60" height="6" rx="3" className="fg-chip" />
      <T x="50" y="150" anchor="middle" w={84}>{L(labels, "options")}</T>
      <rect x="96" y="26" width="236" height="214" className="fg-view" />
      <path d="M96 190 Q 150 120 200 160 T 332 140 V240 H96Z" className="fg-land" />
      <T x="214" y="46" anchor="middle" cls="fg-t fg-b">{L(labels, "viewport")}</T>
      <rect x="104" y="32" width="150" height="10" rx="2" className="fg-chip" opacity="0" />
      <T x="214" y="226" anchor="middle">{L(labels, "overlays")}</T>
      <rect x="332" y="26" width="144" height="214" className="fg-panel" />
      <rect x="338" y="32" width="132" height="56" className="fg-view" />
      <T x="404" y="64" anchor="middle">{L(labels, "minimap")}</T>
      <T x="404" y="104" anchor="middle" cls="fg-t fg-b">{L(labels, "layers")}</T>
      {[0, 1, 2, 3].map((i) => <rect key={i} x="340" y={112 + i * 14} width="128" height="10" rx="2" className="fg-chip" />)}
      <line x1="338" y1="176" x2="470" y2="176" className="fg-line fg-dash" />
      <T x="404" y="196" anchor="middle" cls="fg-t fg-b">{L(labels, "props")}</T>
      <rect x="4" y="240" width="472" height="26" className="fg-bar" />
      <T x="14" y="257">{L(labels, "status")}</T>
    </Fig>
  );
}

/* ---- Terrain workspace vs World workspace ---- */
function Workspaces({ labels }) {
  return (
    <Fig h={190} title={L(labels, "alt")}>
      <rect x="8" y="8" width="220" height="150" rx="4" className="fg-view" />
      <path d="M8 130 L70 60 L110 100 L150 40 L228 120 V158 H8Z" className="fg-land" />
      <circle cx="190" cy="34" r="10" className="fg-sun" />
      <T x="118" y="180" anchor="middle" cls="fg-t fg-b">{L(labels, "terrain")}</T>
      <rect x="252" y="8" width="220" height="150" rx="4" className="fg-view" />
      <defs>
        <linearGradient id="fgw" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#111" /><stop offset="0.5" stopColor="#bbb" /><stop offset="1" stopColor="#333" />
        </linearGradient>
      </defs>
      <rect x="252" y="8" width="220" height="150" rx="4" fill="url(#fgw)" opacity="0.9" />
      <circle cx="340" cy="80" r="26" fill="#fff" opacity="0.7" />
      <circle cx="400" cy="100" r="16" fill="#000" opacity="0.6" />
      <T x="362" y="180" anchor="middle" cls="fg-t fg-b">{L(labels, "world")}</T>
      <path d="M232 83 H248" className="fg-line fg-arrow" />
      <T x="240" y="74" anchor="middle">{L(labels, "push")}</T>
    </Fig>
  );
}

/* ---- the four blend modes: a hill layer and a pit layer meeting the same ground ----
   Mirrors TerrainCompositor's fold (checked in Wolfram): `below` is the ground already built by
   the layers underneath; the layer holds its own SURFACE (its base plus its edit) and a soft
   painted area `cov`. Add offsets by the edit alone; every other mode moves the ground towards
   a target by `cov`: Replace -> the layer's surface, Raise -> max(surface, below), Lower -> min. */
function BlendModes({ labels }) {
  const CW = 90, GAP = 7, CH = 70, MID = 36, SC = 62, N = 40;
  const sstep = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  const below = (u) => 0.2 * Math.exp(-Math.pow((u - 0.5) / 0.28, 2));
  const cov = (u) => sstep(0.15, 0.3, u) * (1 - sstep(0.7, 0.85, u));
  const edit = (u, sg) => sg * 0.42 * Math.exp(-Math.pow((u - 0.5) / 0.1, 2));
  const toward = (u, sg, target) => below(u) + (target - below(u)) * cov(u);
  const modes = {
    add:     (u, sg) => below(u) + edit(u, sg),
    replace: (u, sg) => toward(u, sg, edit(u, sg)),
    raise:   (u, sg) => toward(u, sg, Math.max(edit(u, sg), below(u))),
    lower:   (u, sg) => toward(u, sg, Math.min(edit(u, sg), below(u))),
  };
  const path = (fn) => "M" + Array.from({ length: N + 1 }, (_, k) => {
    const u = k / N; return `${(u * (CW - 12) + 6).toFixed(1)},${(MID - fn(u) * SC).toFixed(1)}`;
  }).join(" L");
  const cell = (x, y, sg, key) => (
    <g key={key + sg} transform={`translate(${x} ${y})`}>
      <rect width={CW} height={CH} rx="4" className="fg-view" />
      <path d={path(below)} className="fg-line fg-faint" />
      <path d={path((u) => edit(u, sg))} className="fg-line fg-dash fg-faint" />
      {key !== "layer" && <path d={path((u) => modes[key](u, sg))} className="fg-line fg-accent" />}
      <T x={CW / 2} y={CH + 14} anchor="middle" cls="fg-t fg-b">{L(labels, key)}</T>
    </g>
  );
  const keys = ["layer", "add", "replace", "raise", "lower"];
  return (
    <Fig h={252} title={L(labels, "alt")}>
      {[[1, "hillTitle", 4], [-1, "pitTitle", 122]].map(([sg, title, y]) => (
        <g key={title}>
          <T x="4" y={y + 10} cls="fg-t fg-b">{L(labels, title)}</T>
          {keys.map((k, i) => cell(i * (CW + GAP), y + 18, sg, k))}
        </g>
      ))}
      <T x="240" y="246" anchor="middle" cls="fg-t fg-faintt">{L(labels, "key")}</T>
    </Fig>
  );
}

/* ---- brush falloff by hardness ---- */
function BrushFalloff({ labels }) {
  const curve = (cx, soft) => {
    const pts = [];
    for (let i = 0; i <= 40; i++) {
      const u = (i / 40) * 2 - 1, a = Math.abs(u);
      const edge = 1 - soft;
      const v = a <= edge ? 1 : Math.max(0, 1 - (a - edge) / Math.max(soft, 0.001));
      const s = v * v * (3 - 2 * v);
      pts.push(`${cx - 50 + (i / 40) * 100},${140 - s * 90}`);
    }
    return "M" + pts.join(" L");
  };
  return (
    <Fig h={200} title={L(labels, "alt")}>
      {[["soft", 80, 1], ["medium", 240, 0.55], ["hard", 400, 0.08]].map(([k, cx, s]) => (
        <g key={k}>
          <rect x={cx - 64} y="14" width="128" height="150" rx="4" className="fg-view" />
          <line x1={cx - 54} y1="140" x2={cx + 54} y2="140" className="fg-line fg-faint" />
          <path d={curve(cx, s)} className="fg-line fg-accent" />
          <T x={cx} y="184" anchor="middle" cls="fg-t fg-b">{L(labels, k)}</T>
        </g>
      ))}
    </Fig>
  );
}

/* ---- a mask gating a layer: RED lets it through, dark hides it (and the inverted mask does the opposite) ---- */
function MaskGate({ labels }) {
  const RED = "#e62832";
  const LAND = "M0 90 L40 40 L80 80 L130 30 V110 H0Z";   // the layer: a pointy mountain, in a 130x110 panel
  const ELL = { cx: 65, cy: 55, rx: 42, ry: 34 };
  const holePath = `M0 0 H130 V110 H0Z M${ELL.cx - ELL.rx} ${ELL.cy} a${ELL.rx} ${ELL.ry} 0 1 0 ${ELL.rx * 2} 0 a${ELL.rx} ${ELL.ry} 0 1 0 -${ELL.rx * 2} 0Z`;
  const row = (y, inverted) => {
    const id = inverted ? "inv" : "mask";
    return (
      <g transform={`translate(0 ${y})`}>
        <defs>
          <clipPath id={`fgm-${id}`}>
            {inverted ? <path d={holePath} clipRule="evenodd" /> : <ellipse cx={ELL.cx} cy={ELL.cy} rx={ELL.rx} ry={ELL.ry} />}
          </clipPath>
        </defs>
        <g transform="translate(10 0)">
          <rect width="130" height="110" rx="4" className="fg-view" />
          <path d={LAND} className="fg-land" />
        </g>
        <T x="75" y="134" anchor="middle" cls="fg-t fg-b">{L(labels, "layer")}</T>
        <T x="158" y="60" anchor="middle" cls="fg-t fg-big">×</T>
        <g transform="translate(175 0)">
          <rect width="130" height="110" rx="4" className="fg-view" />
          {inverted
            ? <><rect width="130" height="110" rx="4" fill={RED} /><ellipse cx={ELL.cx} cy={ELL.cy} rx={ELL.rx} ry={ELL.ry} className="fg-view" /></>
            : <ellipse cx={ELL.cx} cy={ELL.cy} rx={ELL.rx} ry={ELL.ry} fill={RED} />}
        </g>
        <T x="240" y="134" anchor="middle" cls="fg-t fg-b">{L(labels, inverted ? "maskInv" : "mask")}</T>
        <T x="322" y="60" anchor="middle" cls="fg-t fg-big">=</T>
        <g transform="translate(340 0)">
          <rect width="130" height="110" rx="4" className="fg-view" />
          <g clipPath={`url(#fgm-${id})`}><path d={LAND} className="fg-land" /></g>
        </g>
        <T x="405" y="134" anchor="middle" cls="fg-t fg-b">{L(labels, inverted ? "resultInv" : "result")}</T>
      </g>
    );
  };
  return (
    <Fig h={336} title={L(labels, "alt")}>
      {row(14, false)}
      {row(164, true)}
      <T x="240" y="326" anchor="middle" cls="fg-t fg-faintt">{L(labels, "key")}</T>
    </Fig>
  );
}

/* ---- Save / Bake / Compile ---- */
function BakeFlow({ labels }) {
  const B = "fg-t fg-b", F = "fg-t fg-faintt";
  const cards = [[10, 100, "author", "authorSub"], [140, 100, "save", "saveSub"], [270, 200, "compile", "compileSub", true]]
    .map(([x, w, k, sub, hot]) => ({ x, w, hot, items: [{ text: L(labels, k), cls: B }, { text: L(labels, sub), cls: F }] }));
  const H = Math.max(58, ...cards.map((c) => cardH(c.items, c.w)));
  const top = 20, mid = top + H / 2;
  // the five outputs are pills sized to their words, centred under Compile and kept inside the figure
  const kinds = ["tiles", "lights", "water", "sound", "nav"].map((k) => ({ k, w: Math.ceil(measure(L(labels, k))) + 18 }));
  const gap = 6, total = kinds.reduce((n, c) => n + c.w, 0) + gap * (kinds.length - 1);
  const x0 = Math.max(10, Math.min(370 - total / 2, 470 - total));
  const chipY = top + H + 30, distY = chipY + 26 + 22;
  let cx = x0;
  return (
    <Fig h={distY + 34 + 30} title={L(labels, "alt")}>
      {cards.map((c, i) => <Card key={i} x={c.x} y={top} w={c.w} h={H} hot={c.hot} items={c.items} />)}
      <path d={`M110 ${mid} H138 M240 ${mid} H268`} className="fg-line fg-arrow" />
      <path d={`M370 ${top + H + 2} V${chipY - 4}`} className="fg-line fg-arrow" />
      {kinds.map((c) => { const x = cx; cx += c.w + gap; return (
        <g key={c.k}><rect x={x} y={chipY} width={c.w} height="26" rx="13" className="fg-chip" />
          <T x={x + c.w / 2} y={chipY + 17} anchor="middle" w={c.w}>{L(labels, c.k)}</T></g>
      ); })}
      <path d={`M370 ${chipY + 30} V${distY - 2}`} className="fg-line fg-arrow" />
      <rect x="270" y={distY} width="200" height="34" rx="5" className="fg-box" />
      <T x="370" y={distY + 22} anchor="middle" cls="fg-t fg-b" w={188}>{L(labels, "dist")}</T>
      <T x="10" y={chipY + 17} cls="fg-t fg-faintt" w={Math.max(90, x0 - 22)}>{L(labels, "note")}</T>
    </Fig>
  );
}

/* ---- Shift = the alternate action ---- */
function ModifierCard({ labels }) {
  const rows = ["stroke", "click", "select", "world"];
  return (
    <Fig h={244} title={L(labels, "alt")}>
      <rect x="10" y="10" width="460" height="224" rx="6" className="fg-box" />
      <rect x="26" y="24" width="64" height="30" rx="5" className="fg-key" /><T x="58" y="44" anchor="middle" cls="fg-t fg-b">Shift</T>
      <T x="104" y="44" cls="fg-t fg-b">{L(labels, "head")}</T>
      {rows.map((k, i) => {
        const y = 82 + i * 38;
        return (
          <g key={k}>
            <T x="30" y={y} cls="fg-t fg-dimt">{L(labels, k + "A")}</T>
            <path d={`M34 ${y + 14} H50 M46 ${y + 11} L50 ${y + 14} L46 ${y + 17}`} className="fg-line fg-arrow" />
            <T x="58" y={y + 18} cls="fg-t fg-b">{L(labels, k + "B")}</T>
          </g>
        );
      })}
    </Fig>
  );
}

/* ---- a road carved into a hillside, in section ---- */
function RoadCarve({ labels }) {
  return (
    <Fig h={200} title={L(labels, "alt")}>
      <path d="M0 60 L170 100 L310 100 L480 150 V200 H0Z" className="fg-land" />
      <path d="M0 60 L480 150" className="fg-line fg-dash fg-faint" />
      <rect x="170" y="94" width="140" height="6" rx="2" className="fg-road" />
      <path d="M170 94 L170 76 L120 62" className="fg-line fg-faint" opacity="0" />
      <T x="240" y="84" anchor="middle">{L(labels, "road")}</T>
      <path d="M150 72 V92" className="fg-line fg-arrow" />
      <T x="150" y="64" anchor="middle">{L(labels, "cut")}</T>
      <path d="M340 128 V106" className="fg-line fg-arrow" />
      <T x="340" y="144" anchor="middle">{L(labels, "fill")}</T>
      <T x="60" y="120" cls="fg-t fg-faintt">{L(labels, "orig")}</T>
    </Fig>
  );
}

/* ---- lake level + overflow becomes river ---- */
function LakeLevel({ labels }) {
  return (
    <Fig h={190} title={L(labels, "alt")}>
      <path d="M0 50 L120 70 L180 130 L300 130 L360 80 L480 150 V190 H0Z" className="fg-land" />
      <path d="M150 100 H330 L300 130 H180Z" className="fg-water" />
      <path d="M0 100 H480" className="fg-line fg-dash fg-faint" opacity="0" />
      <line x1="128" y1="100" x2="352" y2="100" className="fg-line fg-accent fg-dash" />
      <T x="240" y="92" anchor="middle">{L(labels, "level")}</T>
      <T x="240" y="152" anchor="middle" cls="fg-t fg-b">{L(labels, "lake")}</T>
      <path d="M356 82 Q 400 110 420 140 T 470 160" className="fg-line fg-river" />
      <T x="420" y="124" anchor="middle">{L(labels, "river")}</T>
    </Fig>
  );
}

/* ---- sound: emitter range and an ambience region ---- */
function SoundRange({ labels }) {
  return (
    <Fig h={190} title={L(labels, "alt")}>
      <rect x="10" y="10" width="220" height="150" rx="4" className="fg-view" />
      {[70, 48, 26].map((r, i) => <circle key={r} cx="120" cy="85" r={r} className="fg-ring" opacity={0.25 + i * 0.25} />)}
      <circle cx="120" cy="85" r="5" className="fg-dot" />
      <T x="120" y="178" anchor="middle" cls="fg-t fg-b">{L(labels, "emitter")}</T>
      <rect x="250" y="10" width="220" height="150" rx="4" className="fg-view" />
      <path d="M290 80 Q 300 30 360 40 T 440 90 Q 430 140 360 138 T 290 80Z" className="fg-region" />
      <path d="M340 90 Q 350 70 370 80 T 380 110 Q 360 120 340 90Z" className="fg-view" />
      <T x="360" y="178" anchor="middle" cls="fg-t fg-b">{L(labels, "bed")}</T>
      <T x="360" y="100" anchor="middle" cls="fg-t fg-faintt">{L(labels, "hole")}</T>
    </Fig>
  );
}

/* ---- the ten rail modes, drawn with the rail's own icons ---- */
function Rail({ labels }) {
  const items = [["geom", "Geometry"], ["paint", "Paint"], ["objects", "Objects"], ["sound", "Sound"], ["ambience", "AreaEmit"],
                 ["mask", "Mask"], ["water", "Water"], ["paths", "Paths"], ["light", "Lighting"], ["navmesh", "Navmesh"]];
  return (
    <Fig h={366} title={L(labels, "alt")}>
      {items.map(([k, icon], i) => {
        const Ico = I[icon];
        return (
          <g key={k} transform={`translate(12 ${8 + i * 35})`}>
            <rect width="456" height="30" rx="4" className="fg-box" />
            <g transform="translate(10 7)" className="fg-ico">{Ico ? <Ico /> : null}</g>
            <T x="36" y="20" cls="fg-t fg-b">{L(labels, k)}</T>
          </g>
        );
      })}
    </Fig>
  );
}

/* ---- the layer stack, bottom to top ---- */
function LayerStack({ labels }) {
  const rows = ["top", "mid", "base"];
  return (
    <Fig h={190} title={L(labels, "alt")}>
      {rows.map((k, i) => (
        <g key={k} transform={`translate(${10 + i * 6} ${14 + i * 40})`}>
          <rect width="250" height="34" rx="4" className={i === 0 ? "fg-box fg-hot" : "fg-box"} />
          <T x="12" y="21" cls="fg-t fg-b">{L(labels, k)}</T>
          <T x="238" y="21" anchor="end" cls="fg-t fg-faintt">{L(labels, k + "Mode")}</T>
        </g>
      ))}
      <path d="M290 36 V140" className="fg-line fg-arrow" />
      <T x="302" y="70" cls="fg-t fg-dimt">{L(labels, "order")}</T>
      <T x="302" y="130" cls="fg-t fg-dimt">{L(labels, "first")}</T>
      <T x="10" y="170" cls="fg-t fg-faintt">{L(labels, "note")}</T>
    </Fig>
  );
}

/* ---- the viewport's own controls, drawn with the real icons ---- */
const Ic = ({ name, x, y, s = 1 }) => {
  const C = I[name];
  return <g transform={`translate(${x} ${y}) scale(${s})`} className="fg-ico">{C ? <C /> : null}</g>;
};

function ViewportTour({ labels }) {
  const pills = [["Eye", UT("Preview"), 22, 86, "viewMode"], ["Snap", UT("Snap:") + " " + UT("Free"), 116, 96, "snap"], ["Camera", UT("Persp · {mm}mm", { mm: 50 }), 220, 108, "camera"]];
  const btns = [["Fly", "fly"], ["Pan", "pan"], ["Zoom", "zoom"], null, ["Camera", "snapshot"], ["Fullscreen", "fullscreen"]];
  let y = 54; const rows = [];
  btns.forEach((b, i) => {
    if (!b) { rows.push(<line key={i} x1="430" x2="448" y1={y + 2} y2={y + 2} className="fg-line fg-faint" />); y += 6; return; }
    rows.push(
      <g key={b[1]}>
        <rect x="428" y={y} width="22" height="22" rx="3" className="fg-box" />
        <Ic name={b[0]} x={431} y={y + 3} />
        <T x="418" y={y + 15} anchor="end">{L(labels, b[1])}</T>
      </g>
    );
    y += 26;
  });
  return (
    <Fig h={236} title={L(labels, "alt")}>
      <rect x="6" y="6" width="468" height="224" rx="4" className="fg-view" />
      <path d="M6 190 Q 90 140 170 175 T 330 160 T 474 185 V230 H6Z" className="fg-land" />
      {pills.map(([ic, txt, x, w, k]) => (
        <g key={k}>
          <rect x={x} y="16" width={w} height="24" rx="4" className="fg-box" />
          <Ic name={ic} x={x + 7} y={20} />
          <T x={x + 28} y={32} cls="fg-t fg-b" w={w - 32} nowrap>{txt}</T>
          <T x={x + w / 2} y={54} anchor="middle">{L(labels, k)}</T>
        </g>
      ))}
      {rows}
    </Fig>
  );
}

/* ---- the mini-map preview, with its fold arrow ---- */
function MiniMapTour({ labels }) {
  return (
    <Fig h={200} title={L(labels, "alt")}>
      <rect x="130" y="6" width="220" height="188" rx="4" className="fg-panel" />
      <T x="142" y="26" cls="fg-t fg-faintt" w={180}>{UT("Preview").toUpperCase()}</T>
      <Ic name="Chev" x={328} y={17} />
      <rect x="140" y="34" width="200" height="124" rx="3" className="fg-view" />
      <path d="M140 140 Q 190 80 235 112 T 340 90 V158 H140Z" className="fg-land" />
      <circle cx="270" cy="104" r="5" className="fg-dot" />
      <path d="M270 104 L 286 84 M270 104 L 294 96" className="fg-line fg-accent" />
      <rect x="244" y="166" width="46" height="20" rx="3" className="fg-box fg-hot" />
      <T x="267" y="180" anchor="middle" cls="fg-t fg-b" w={42} nowrap>{UT("Layer")}</T>
      <rect x="294" y="166" width="40" height="20" rx="3" className="fg-box" />
      <T x="314" y="180" anchor="middle" w={36} nowrap>{UT("All")}</T>
      <path d="M122 96 H262" className="fg-line fg-arrow fg-dash" />
      <T x="118" y="92" anchor="end">{L(labels, "click")}</T>
      <path d="M358 22 H334" className="fg-line fg-arrow fg-dash" />
      <T x="364" y="26">{L(labels, "fold")}</T>
      <path d="M232 176 H210" className="fg-line fg-arrow fg-dash" />
      <T x="204" y="172" anchor="end">{L(labels, "toggle")}</T>
    </Fig>
  );
}

/* ---- a heightmap is only shades; Black and White say which heights they stand for ---- */
function HeightmapGreys({ labels }) {
  return (
    <Fig h={200} title={L(labels, "alt")}>
      <defs>
        <radialGradient id="fgh-b"><stop offset="0" stopColor="#fff" stopOpacity="1" /><stop offset="1" stopColor="#fff" stopOpacity="0" /></radialGradient>
        <linearGradient id="fgh-l" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#fff" /><stop offset="1" stopColor="#000" /></linearGradient>
      </defs>
      <rect x="10" y="14" width="120" height="120" rx="4" fill="#000" />
      <circle cx="58" cy="82" r="52" fill="url(#fgh-b)" />
      <circle cx="94" cy="50" r="34" fill="url(#fgh-b)" />
      <rect x="10" y="14" width="120" height="120" rx="4" className="fg-view" fillOpacity="0" />
      <T x="70" y="154" anchor="middle" cls="fg-t fg-b">{L(labels, "picture")}</T>
      <rect x="146" y="14" width="14" height="120" className="fg-key" fill="url(#fgh-l)" />
      <T x="168" y="24" cls="fg-t">{L(labels, "white")}</T>
      <T x="168" y="134" cls="fg-t">{L(labels, "black")}</T>
      <path d="M246 74 H268" className="fg-line fg-arrow" />
      <rect x="276" y="14" width="194" height="120" rx="4" className="fg-view" />
      <path d="M284 26 H462 M284 122 H462" className="fg-line fg-faint fg-dash" />
      <T x="290" y="22" cls="fg-t fg-faintt">{L(labels, "top")}</T>
      <T x="290" y="118" cls="fg-t fg-faintt">{L(labels, "zero")}</T>
      <path d="M284 122 C312 122 322 66 346 66 C362 66 366 96 380 88 C396 78 398 32 420 32 C440 32 446 122 462 122" className="fg-line fg-accent" />
      <T x="373" y="154" anchor="middle" cls="fg-t fg-b">{L(labels, "profile")}</T>
      <T x="240" y="186" anchor="middle" cls="fg-t fg-faintt">{L(labels, "key")}</T>
    </Fig>
  );
}

/* ---- the import window: tiles snap into the cells of the world ---- */
function HeightmapTiles({ labels }) {
  const tile = (x, y, s, bend, key, hot) => (
    <g key={key}>
      <rect x={x} y={y} width={s} height={s} rx="3" className={hot ? "fg-box fg-hot" : "fg-box"} />
      <path d={`M${x + 10} ${y + s - 18} Q${x + s / 2} ${y + bend} ${x + s - 10} ${y + s - 18}`} className="fg-line fg-accent" />
    </g>
  );
  return (
    <Fig h={262} title={L(labels, "alt")}>
      <rect x="14" y="14" width="200" height="200" rx="4" className="fg-view" />
      {tile(18, 18, 92, 22, "a")}
      {tile(118, 18, 92, 40, "b")}
      {tile(18, 118, 92, 30, "c")}
      <rect x="118" y="118" width="92" height="92" rx="3" className="fg-ring fg-dash" />
      <path d="M114 14 V214 M14 114 H214" className="fg-line fg-faint fg-dash" />
      <T x="114" y="234" anchor="middle" cls="fg-t fg-b">{L(labels, "world")}</T>
      <T x="164" y="168" anchor="middle" cls="fg-t fg-faintt" w={84}>{L(labels, "empty")}</T>
      {tile(262, 52, 76, 22, "drag", true)}
      <path d="M262 126 Q 238 156 216 160" className="fg-line fg-arrow fg-dash" />
      <T x="300" y="150" anchor="middle" cls="fg-t fg-b" w={110}>{L(labels, "drag")}</T>
      <g>
        <rect x="372" y="62" width="40" height="40" rx="3" className="fg-box" />
        <T x="392" y="87" anchor="middle" cls="fg-t fg-b">A</T>
        <rect x="430" y="62" width="40" height="40" rx="3" className="fg-box" />
        <T x="450" y="87" anchor="middle" cls="fg-t fg-b">B</T>
        <path d="M414 74 H428 M414 90 H428" className="fg-line fg-arrow" />
        <T x="421" y="128" anchor="middle" cls="fg-t fg-dimt" w={104}>{L(labels, "swap")}</T>
      </g>
      <T x="240" y="256" anchor="middle" cls="fg-t fg-faintt">{L(labels, "key")}</T>
    </Fig>
  );
}

/* ---- the engine: who answers "can I stand here?" ---- */
function PhysicsPipeline({ labels }) {
  const B = "fg-t fg-b", F = "fg-t fg-faintt";
  const cards = [[8, 104, "ask"], [136, 104, "grid"], [264, 104, "rapier", true], [392, 80, "answer"]]
    .map(([x, w, k, hot]) => ({ x, w, hot, k, items: [{ text: L(labels, k), cls: B }, { text: L(labels, k + "2"), cls: F }] }));
  const H = Math.max(54, ...cards.map((c) => cardH(c.items, c.w)));
  const top = 30, mid = top + H / 2, rule = top + H + 28;
  return (
    <Fig h={rule + 60} title={L(labels, "alt")}>
      {cards.map((c) => <Card key={c.k} x={c.x} y={top} w={c.w} h={H} hot={c.hot} items={c.items} />)}
      <path d={`M112 ${mid} H134 M240 ${mid} H262 M368 ${mid} H390`} className="fg-line fg-arrow" />
      <T x="188" y="22" anchor="middle" cls="fg-t fg-faintt" w={120}>{L(labels, "ours")}</T>
      <T x="316" y="22" anchor="middle" cls="fg-t fg-faintt" w={120}>{L(labels, "theirs")}</T>
      <path d={`M8 ${rule} H472`} className="fg-line fg-faint fg-dash" />
      <T x="240" y={rule + 24} anchor="middle" cls="fg-t fg-dimt" w={440}>{L(labels, "note")}</T>
      <T x="240" y={rule + 24 + 18} anchor="middle" cls="fg-t fg-faintt" w={440}>{L(labels, "note2")}</T>
    </Fig>
  );
}

/* ---- the four shapes a thing can collide as ---- */
function CollisionShapes({ labels }) {
  const tile = (x, key) => (
    <g key={key}>
      <rect x={x} y="14" width="108" height="150" rx="4" className="fg-view" />
      <path d={`M${x + 4} 140 H${x + 104}`} className="fg-line fg-faint" />
      <T x={x + 54} y="184" anchor="middle" cls="fg-t fg-b">{L(labels, key)}</T>
      <T x={x + 54} y="200" anchor="middle" cls="fg-t fg-faintt">{L(labels, key + "2")}</T>
    </g>
  );
  return (
    <Fig h={214} title={L(labels, "alt")}>
      {tile(8, "auto")}
      {tile(126, "prim")}
      {tile(244, "trunk")}
      {tile(362, "mesh")}
      {/* auto: a rock, ghost model with the hull around it */}
      <path d="M26 140 L38 96 L60 78 L88 90 L102 140Z" className="fg-ghost" />
      <path d="M22 140 L36 90 L60 72 L92 86 L106 140Z" className="fg-carry" fillOpacity="0.2" />
      {/* primitives: a hut = box + sloped plane + cylinder chimney */}
      <rect x="140" y="104" width="64" height="36" className="fg-block" />
      <path d="M136 106 L172 74 L208 106Z" className="fg-carry" />
      <rect x="190" y="82" width="10" height="22" className="fg-block" />
      <path d="M216 140 L232 116" className="fg-line fg-accent" />
      {/* trunk: a tree and a post */}
      <circle cx="298" cy="62" r="30" className="fg-ghost" />
      <rect x="292" y="88" width="12" height="52" className="fg-ghost" />
      <rect x="289" y="40" width="18" height="100" rx="3" className="fg-block" />
      <circle cx="298" cy="40" r="3" className="fg-gizmo" />
      {/* mesh: an arch in several parts */}
      <rect x="376" y="96" width="20" height="44" className="fg-block" />
      <rect x="428" y="96" width="20" height="44" className="fg-block" />
      <rect x="376" y="76" width="72" height="20" rx="8" className="fg-carry" />
      <path d="M396 140 V112 Q412 94 428 112 V140" className="fg-line fg-faint fg-dash" />
    </Fig>
  );
}

/* ---- walk slope: flat enough carries you, steep stops you ---- */
function WalkSlope({ labels }) {
  return (
    <Fig h={210} title={L(labels, "alt")}>
      <rect x="8" y="8" width="464" height="170" rx="4" className="fg-view" />
      <path d="M8 160 H472" className="fg-line fg-faint" />
      {/* a rock: top and gentle face carry, the cliff face blocks */}
      <path d="M70 160 L84 70 L150 56 L206 60 L214 160Z" className="fg-ghost" />
      <path d="M150 56 L206 60" className="fg-carry" />
      <path d="M84 70 L150 56" className="fg-carry" />
      <path d="M70 160 L84 70" className="fg-block" />
      <path d="M206 60 L214 160" className="fg-block" />
      {/* a walker on top */}
      <circle cx="148" cy="38" r="5" className="fg-dot" /><path d="M148 43 V54" className="fg-line fg-accent" />
      <T x="148" y="26" anchor="middle" cls="fg-t fg-b">{L(labels, "you")}</T>
      {/* the angle: 50 degrees, drawn true */}
      <path d="M280 160 H400" className="fg-line fg-faint" />
      <path d="M280 160 L370 53" className="fg-line fg-accent" />
      <path d="M322 160 A42 42 0 0 0 306 128" className="fg-line fg-dash" />
      <T x="328" y="150" cls="fg-t fg-b">{L(labels, "angle")}</T>
      <T x="376" y="52" cls="fg-t fg-faintt">{L(labels, "limit")}</T>
      <rect x="24" y="20" width="14" height="10" className="fg-carry" /><T x="44" y="29" cls="fg-t">{L(labels, "carry")}</T>
      <rect x="24" y="38" width="14" height="10" className="fg-block" /><T x="44" y="47" cls="fg-t">{L(labels, "block")}</T>
      <T x="240" y="200" anchor="middle" cls="fg-t fg-faintt">{L(labels, "key")}</T>
    </Fig>
  );
}

/* ---- the Collides decision ---- */
function CollidesRule({ labels }) {
  const node = (x, y, w, key, hot) => (
    <g key={key}>
      <rect x={x} y={y} width={w} height="34" rx="5" className={hot ? "fg-box fg-hot" : "fg-box"} />
      <T x={x + w / 2} y={y + 21} anchor="middle" cls="fg-t fg-b">{L(labels, key)}</T>
    </g>
  );
  return (
    <Fig h={210} title={L(labels, "alt")}>
      {node(8, 88, 110, "collides", true)}
      {node(190, 20, 100, "solid")}
      {node(190, 88, 100, "folder")}
      {node(190, 156, 100, "phantom")}
      <path d="M118 98 L188 40 M118 105 H188 M118 112 L188 172" className="fg-line fg-arrow" />
      <path d="M290 37 H340 M290 173 H340" className="fg-line fg-arrow" />
      <T x="346" y="41" cls="fg-t">{L(labels, "solidr")}</T>
      <T x="346" y="177" cls="fg-t">{L(labels, "phantomr")}</T>
      <path d="M290 105 H312" className="fg-line fg-arrow" />
      {(() => {
        const items = [{ text: L(labels, "tag"), cls: "fg-t fg-b" }, ...["t1", "t2", "t3"].map((k) => ({ text: L(labels, k), cls: "fg-t fg-dimt" }))];
        const h = Math.max(82, cardH(items, 158));
        return <Card x={314} y={105 - h / 2} w={158} h={h} items={items} left />;
      })()}
    </Fig>
  );
}

/* ---- the Collision tab, labelled ---- */
function CollisionTabMap({ labels }) {
  return (
    <Fig h={250} title={L(labels, "alt")}>
      <rect x="4" y="4" width="472" height="242" rx="4" className="fg-win" />
      <rect x="4" y="4" width="472" height="22" className="fg-bar" />
      {["Import options", "Materials", "Collision"].map((n, i) =>
        <g key={n}><rect x={12 + i * 86} y="7" width="80" height="16" rx="3" className={i === 2 ? "fg-box fg-hot" : "fg-box"} /><T x={52 + i * 86} y="19" anchor="middle" cls="fg-t" size={10} w={74} nowrap>{UT(n)}</T></g>)}
      <rect x="12" y="34" width="288" height="204" rx="4" className="fg-view" />
      <path d="M36 200 L52 140 L100 112 L152 126 L172 200Z" className="fg-ghost" />
      <path d="M52 140 L100 112 L152 126" className="fg-carry" />
      <path d="M36 200 L52 140 M152 126 L172 200" className="fg-block" />
      <rect x="196" y="140" width="64" height="60" className="fg-block" fillOpacity="0.35" />
      <circle cx="228" cy="140" r="3" className="fg-gizmo" /><circle cx="260" cy="170" r="3" className="fg-gizmo" />
      <T x="156" y="56" anchor="middle" cls="fg-t fg-b">{L(labels, "preview")}</T>
      <T x="20" y="230" cls="fg-t fg-faintt">{L(labels, "colours")}</T>
      {[["collides", 42, 3], ["shape", 94, 4], ["walking", 190, 1]].map(([k, y, n]) => (
        <g key={k}>
          <rect x="310" y={y} width="158" height={k === "shape" ? 88 : 40} rx="4" className="fg-box" />
          <T x="318" y={y + 15} cls="fg-t fg-b">{L(labels, k)}</T>
          {k === "walking"
            ? <rect x="318" y={y + 24} width="140" height="5" rx="2.5" className="fg-chip" />
            : <g>{Array.from({ length: n }, (_, i) => {
                const x = 318 + i * (k === "shape" ? 35 : 47), w = k === "shape" ? 32 : 44;
                const name = UT((k === "shape" ? ["Auto", "Primitive", "Trunk", "Mesh"] : ["Folder", "Solid", "Phantom"])[i]);
                return <g key={i}><rect x={x} y={y + 22} width={w} height="12" rx="3" className={i === 0 ? "fg-box fg-hot" : "fg-box"} />
                  <T x={x + w / 2} y={y + 31} anchor="middle" cls="fg-t" size={8} w={w - 2} nowrap>{name}</T></g>;
              })}</g>}
        </g>
      ))}
      <rect x="318" y="134" width="96" height="12" rx="3" className="fg-box" /><text x="324" y="143" className="fg-t fg-faintt" style={{ fontSize: 8.5 }}>{L(labels, "gen")}</text>
      <rect x="420" y="134" width="40" height="12" rx="3" className="fg-box fg-hot" />
      <rect x="318" y="152" width="140" height="10" rx="2" className="fg-chip" />
      <rect x="318" y="166" width="140" height="10" rx="2" className="fg-chip" />
    </Fig>
  );
}

/* ---- a model's faces are already grouped into material slots ---- */
function MaterialSlots({ labels }) {
  const row = (y, key, hot) => (
    <g key={key}>
      <rect x="290" y={y} width="182" height="100" rx="5" className={hot ? "fg-box fg-hot" : "fg-box"} />
      <T x="298" y={y + 16} cls="fg-t fg-b">{L(labels, key)}</T>
      {["albedo", "normal", "surface", "emissive"].map((m, i) => (
        <g key={m}>
          <rect x={298 + i * 43} y={y + 26} width="38" height="26" rx="3" className="fg-chip" />
          <T x={Math.min(Math.max(317 + i * 43, 296 + measure(L(labels, m)) / 2), 466 - measure(L(labels, m)) / 2)} y={y + 64 + (i % 2) * 13} anchor="middle" cls="fg-t fg-faintt" w={80}>{L(labels, m)}</T>
        </g>
      ))}
      <T x="298" y={y + 94} cls="fg-t fg-dimt" w={168}>{L(labels, "faces")}</T>
    </g>
  );
  return (
    <Fig h={214} title={L(labels, "alt")}>
      {/* a little hut: walls are one material, roof another */}
      <rect x="40" y="110" width="150" height="80" className="fg-ghost" />
      <path d="M26 112 L115 48 L204 112Z" className="fg-block" />
      <rect x="40" y="110" width="150" height="80" className="fg-carry" fillOpacity="0.25" />
      <rect x="98" y="142" width="34" height="48" className="fg-box" />
      <T x="115" y="206" anchor="middle" cls="fg-t fg-b">{L(labels, "model")}</T>
      {row(10, "slot1", true)}
      {row(112, "slot2")}
      <path d="M200 86 C 240 86 250 50 288 50" className="fg-line fg-arrow fg-dash" />
      <path d="M150 150 C 220 150 250 150 288 154" className="fg-line fg-arrow fg-dash" />
    </Fig>
  );
}

/* ---- Dry Zone: hide the sea where it floods a valley below sea level ---- */
function DryZone({ labels }) {
  const land = "M0 62 C40 40 80 36 100 78 C112 110 130 128 160 128 C190 128 204 112 214 78 C226 38 250 40 270 50 V160 H0Z";
  const panel = (x, dry) => (
    <g transform={`translate(${x} 0)`}>
      <rect x="0" y="10" width="226" height="150" rx="4" className="fg-view" />
      <path d="M2 86 H224 V160 H2Z" className="fg-water" />
      {dry && <rect x="92" y="60" width="92" height="70" fill="var(--bg-app)" />}
      <g clipPath="url(#fgdz-c)"><path d={land} transform="translate(-22 0)" style={{ fill: "var(--text-faint)" }} /></g>
      <path d="M2 86 H92 M184 86 H224" className="fg-line fg-faint fg-dash" />
      {dry && <rect x="92" y="60" width="92" height="70" rx="3" className="fg-ring fg-dash" />}
    </g>
  );
  return (
    <Fig h={216} title={L(labels, "alt")}>
      <defs><clipPath id="fgdz-c"><rect x="0" y="10" width="226" height="150" /></clipPath></defs>
      {panel(8, false)}
      {panel(246, true)}
      <T x="121" y="180" anchor="middle" cls="fg-t fg-b">{L(labels, "without")}</T>
      <T x="359" y="180" anchor="middle" cls="fg-t fg-b">{L(labels, "with")}</T>
      <T x="14" y="80" cls="fg-t fg-faintt">{L(labels, "sea")}</T>
      <T x="238" y="202" anchor="middle" cls="fg-t fg-faintt">{L(labels, "valley")}</T>
      <T x="338" y="54" anchor="middle" cls="fg-t fg-b">{L(labels, "zone")}</T>
    </Fig>
  );
}

/* ---- a floating box: draft = height x density / sea ---- */
function BuoyancyBox({ labels }) {
  const stops = [["cork", 0.24], ["hull", 0.30], ["pine", 0.50], ["oak", 0.75], ["ice", 0.92]];
  const X = (d) => 28 + (d / 1.5) * 424;
  return (
    <Fig h={260} title={L(labels, "alt")}>
      <rect x="8" y="8" width="464" height="146" rx="4" className="fg-view" />
      <path d="M8 97.5 H472 V154 H8Z" className="fg-water" />
      {/* the boat inside its box */}
      <path d="M150 74 L336 74 L314 118 L172 118Z" className="fg-ghost" />
      <rect x="150" y="48" width="186" height="70" className="fg-ring fg-dash" />
      {[[150, 48], [336, 48], [150, 118], [336, 118]].map(([x, y], i) => <rect key={i} x={x - 3} y={y - 3} width="6" height="6" className="fg-gizmo" />)}
      <path d="M8 97.5 H472" className="fg-line fg-accent" />
      <T x="16" y="91" cls="fg-t fg-b">{L(labels, "sea")}</T>
      {/* height: the whole box, on the right. draft: waterline to box bottom, on the left */}
      <path d="M350 48 H362 M350 118 H362 M356 48 V118" className="fg-line fg-faint" />
      <T x="368" y="86" cls="fg-t">{L(labels, "height")}</T>
      <path d="M124 97.5 H138 M124 118 H138 M131 97.5 V118" className="fg-line fg-accent" />
      <T x="120" y="112" anchor="end" cls="fg-t fg-b">{L(labels, "draft")}</T>
      <T x="243" y="40" anchor="middle" cls="fg-t fg-faintt">{L(labels, "box")}</T>
      <T x="243" y="144" anchor="middle" cls="fg-t fg-dimt">{L(labels, "rule")}</T>
      {/* the density line */}
      <path d="M28 214 H452" className="fg-line fg-faint" />
      <path d={`M${X(1.025)} 198 V230`} className="fg-line fg-accent" />
      <T x={X(1.025)} y="192" anchor="middle" cls="fg-t fg-b">{L(labels, "seaD")}</T>
      {stops.map(([k, d], i) => (
        <g key={k}><circle cx={X(d)} cy="214" r="3.5" className="fg-dot" />
          <T x={X(d)} y={i % 2 ? 236 : 250} anchor="middle" cls="fg-t fg-dimt">{L(labels, k)}</T></g>))}
      <T x={X(1.025) + 8} y="238" cls="fg-t fg-faintt">{L(labels, "sinks")}</T>
      <T x="28" y="176" cls="fg-t fg-faintt">{L(labels, "floats")}</T>
    </Fig>
  );
}

/* ---- the water mask: a hull with and without it ---- */
function WaterMask({ labels }) {
  const hull = (x, masked) => (
    <g transform={`translate(${x} 0)`}>
      <rect x="0" y="10" width="226" height="130" rx="4" className="fg-view" />
      <path d="M0 80 H226 V140 H0Z" className="fg-water" />
      {/* the sea inside the hull, drawn as a lighter band that the mask removes */}
      {!masked && <path d="M58 80 H168 L158 110 H68Z" className="fg-water" opacity="0.9" />}
      <path d="M40 56 L40 66 L62 118 H164 L186 66 L186 56" className="fg-line" style={{ strokeWidth: 3 }} />
      {masked && <rect x="68" y="112" width="90" height="5" rx="2" fill="#d96fa8" />}
      {masked && <path d="M68 112 V80 M158 112 V80" className="fg-line fg-faint fg-dash" />}
      {masked && <rect x="68" y="80" width="90" height="32" fill="var(--bg-app)" fillOpacity="0.9" />}
      <path d="M0 80 H40 M186 80 H226" className="fg-line fg-accent" />
    </g>
  );
  return (
    <Fig h={190} title={L(labels, "alt")}>
      {hull(8, false)}
      {hull(246, true)}
      <T x="121" y="162" anchor="middle" cls="fg-t fg-b">{L(labels, "without")}</T>
      <T x="359" y="162" anchor="middle" cls="fg-t fg-b">{L(labels, "with")}</T>
      <T x="359" y="180" anchor="middle" cls="fg-t fg-faintt">{L(labels, "mask")}</T>
      <T x="121" y="180" anchor="middle" cls="fg-t fg-faintt">{L(labels, "flooded")}</T>
    </Fig>
  );
}

/* ---- a spot-light cookie: the picture, the beam through it, the pool it leaves ---- */
function SpotCookie({ labels }) {
  const pane = [[18, 38], [74, 38], [18, 94], [74, 94]];
  const k = 138 / 52;                       // ground distance / plate distance from the lamp
  const gx = (x) => 240 + (x - 240) * k;    // where a point on the plate lands on the ground
  const lit = [[211, 236], [244, 269]];
  return (
    <Fig h={212} title={L(labels, "alt")}>
      <defs><clipPath id="fgsc-c"><circle cx="412" cy="90" r="60" /></clipPath></defs>
      {/* the cookie: a picture, white = light passes */}
      <rect x="10" y="30" width="120" height="120" rx="3" fill="#141414" stroke="var(--border)" />
      {pane.map(([x, y], i) => <rect key={i} x={x} y={y} width="48" height="48" fill="#f4f1e8" />)}
      <T x="70" y="168" anchor="middle" cls="fg-t fg-b">{L(labels, "cookie")}</T>
      <T x="70" y="182" anchor="middle" cls="fg-t fg-faintt">{L(labels, "cookieNote")}</T>
      {/* the beam, from the side */}
      <path d="M240 32 L147 170 H333Z" fill="var(--warn)" fillOpacity="0.1" />
      <path d="M240 32 L147 170 M240 32 L333 170" className="fg-line fg-faint fg-dash" />
      {lit.map(([a, b], i) => <path key={i} d={`M240 32 L${gx(a)} 170 H${gx(b)}Z`} fill="var(--warn)" fillOpacity="0.38" />)}
      <path d="M133 90 L203 84" className="fg-line fg-faint fg-dash" />
      <path d="M205 84 H211 M236 84 H244 M269 84 H275" className="fg-line" style={{ strokeWidth: 4 }} />
      <path d="M232 16 H248 L252 31 H228Z" className="fg-ghost" />
      <path d="M140 170 H340" className="fg-line fg-faint" />
      {lit.map(([a, b], i) => <path key={i} d={`M${gx(a)} 170 H${gx(b)}`} style={{ stroke: "var(--warn)", strokeWidth: 5, strokeLinecap: "round" }} />)}
      <T x="262" y="24" cls="fg-t fg-b">{L(labels, "spot")}</T>
      <T x="282" y="88" cls="fg-t fg-b">{L(labels, "plate")}</T>
      <T x="240" y="190" anchor="middle" cls="fg-t fg-b">{L(labels, "ground")}</T>
      <T x="240" y="204" anchor="middle" cls="fg-t fg-faintt">{L(labels, "side")}</T>
      {/* the pool it leaves, from above */}
      <rect x="352" y="30" width="120" height="120" className="fg-view" />
      <g clipPath="url(#fgsc-c)">
        {pane.map(([x, y], i) => <rect key={i} x={x + 342} y={y} width="48" height="48" fill="var(--warn)" fillOpacity="0.85" />)}
      </g>
      <rect x="352" y="30" width="120" height="120" className="fg-line fg-faint fg-dash" />
      <circle cx="412" cy="90" r="60" className="fg-ring" />
      <T x="412" y="168" anchor="middle" cls="fg-t fg-b">{L(labels, "pool")}</T>
      <T x="412" y="182" anchor="middle" cls="fg-t fg-faintt">{L(labels, "poolNote")}</T>
    </Fig>
  );
}

/* ---- the Buoyancy tab, labelled ---- */
function BuoyancyTabMap({ labels }) {
  const sect = (y, h, key, body) => (
    <g key={key}>
      <rect x="310" y={y} width="158" height={h} rx="4" className="fg-box" />
      <T x="318" y={y + 14} cls="fg-t fg-b">{L(labels, key)}</T>
      {body}
    </g>
  );
  const bar = (x, y, w) => <rect x={x} y={y} width={w} height="5" rx="2.5" className="fg-chip" />;
  const chips = (y, names, hot) => names.map((n, i) => (
    <g key={n}><rect x={318 + i * 36} y={y} width="33" height="12" rx="3" className={i === hot ? "fg-box fg-hot" : "fg-box"} />
      <T x={318 + i * 36 + 16.5} y={y + 9} anchor="middle" cls="fg-t" size={8} w={31} nowrap>{UT(n)}</T></g>));
  return (
    <Fig h={262} title={L(labels, "alt")}>
      <rect x="4" y="4" width="472" height="254" rx="4" className="fg-win" />
      <rect x="4" y="4" width="472" height="22" className="fg-bar" />
      {[["Import options", 86], ["Materials", 62], ["Collision", 60], ["Buoyancy", 62]].map(([n, w], i, a) => {
        const x = 12 + a.slice(0, i).reduce((t, [, v]) => t + v + 6, 0);
        return <g key={n}><rect x={x} y="7" width={w} height="16" rx="3" className={i === 3 ? "fg-box fg-hot" : "fg-box"} /><T x={x + w / 2} y="19" anchor="middle" cls="fg-t" size={10} w={w - 6} nowrap>{UT(n)}</T></g>;
      })}
      <rect x="12" y="34" width="288" height="216" rx="4" className="fg-view" />
      <path d="M12 150 H300 V250 H12Z" className="fg-water" />
      <path d="M70 130 L230 130 L212 172 H88Z" className="fg-ghost" />
      <rect x="62" y="104" width="176" height="68" className="fg-ring fg-dash" />
      {[[62, 104], [238, 104], [62, 172], [238, 172]].map(([x, y], i) => <rect key={i} x={x - 3} y={y - 3} width="6" height="6" className="fg-gizmo" />)}
      <path d="M12 150 H300" className="fg-line fg-accent" />
      <T x="156" y="56" anchor="middle" cls="fg-t fg-b">{L(labels, "preview")}</T>
      <T x="20" y="242" cls="fg-t fg-faintt">{L(labels, "waterline")}</T>
      {sect(34, 48, "box", <g>{bar(318, 54, 140)}{bar(318, 63, 140)}{bar(318, 72, 140)}</g>)}
      {sect(88, 66, "density", <g>{chips(110, ["Cork", "Hull", "Pine", "Oak"], 2)}{bar(318, 130, 140)}<text x="318" y="148" className="fg-t fg-faintt" style={{ fontSize: 9 }}>{L(labels, "floats")}</text></g>)}
      {sect(160, 40, "mask", <g>{chips(182, ["None", "Auto", "Mesh"], 1)}</g>)}
      {sect(206, 44, "wind", <g><rect x="318" y="228" width="140" height="14" rx="3" className="fg-box fg-hot" /></g>)}
    </Fig>
  );
}

export const FIGURES = {
  "panels-map": PanelsMap,
  "workspaces": Workspaces,
  "blend-modes": BlendModes,
  "brush-falloff": BrushFalloff,
  "mask-gate": MaskGate,
  "bake-flow": BakeFlow,
  "modifier-card": ModifierCard,
  "road-carve": RoadCarve,
  "lake-level": LakeLevel,
  "sound-range": SoundRange,
  "rail": Rail,
  "layer-stack": LayerStack,
  "viewport-tour": ViewportTour,
  "minimap-tour": MiniMapTour,
  "heightmap-greys": HeightmapGreys,
  "heightmap-tiles": HeightmapTiles,
  "physics-pipeline": PhysicsPipeline,
  "collision-shapes": CollisionShapes,
  "walk-slope": WalkSlope,
  "collides-rule": CollidesRule,
  "collision-tab-map": CollisionTabMap,
  "material-slots": MaterialSlots,
  "dry-zone": DryZone,
  "spot-cookie": SpotCookie,
  "buoyancy-box": BuoyancyBox,
  "water-mask": WaterMask,
  "buoyancy-tab-map": BuoyancyTabMap,
};
