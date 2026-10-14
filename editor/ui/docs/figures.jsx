/* Diagrams for the book. Each figure is a small inline SVG that draws with theme colours
   (classes .fg-* in styles.css) and takes every word from `labels`, which comes from the
   chapter JSON — so translating a chapter translates its pictures too. A missing label
   renders as the key, which is ugly on purpose: it shows up in review. */

import React from "react";
import { I } from "../icons.jsx";

const W = 480;

function Fig({ h = 240, children, title }) {
  return (
    <svg className="fg" viewBox={`0 0 ${W} ${h}`} role="img" aria-label={title} xmlns="http://www.w3.org/2000/svg">
      {children}
    </svg>
  );
}
const T = ({ x, y, children, anchor = "start", cls = "fg-t" }) =>
  <text x={x} y={y} textAnchor={anchor} className={cls}>{children}</text>;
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
      <T x="50" y="150" anchor="middle">{L(labels, "options")}</T>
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
  const box = (x, y, w, k, sub, strong) => (
    <g key={k}>
      <rect x={x} y={y} width={w} height="58" rx="5" className={strong ? "fg-box fg-hot" : "fg-box"} />
      <T x={x + w / 2} y={y + 24} anchor="middle" cls="fg-t fg-b">{L(labels, k)}</T>
      <T x={x + w / 2} y={y + 42} anchor="middle" cls="fg-t fg-faintt">{L(labels, sub)}</T>
    </g>
  );
  return (
    <Fig h={200} title={L(labels, "alt")}>
      {box(10, 20, 100, "author", "authorSub")}
      {box(140, 20, 100, "save", "saveSub")}
      <path d="M110 49 H138 M240 49 H268" className="fg-line fg-arrow" />
      {box(270, 20, 200, "compile", "compileSub", true)}
      <path d="M370 78 V102" className="fg-line fg-arrow" />
      {["tiles", "lights", "water", "sound", "nav"].map((k, i) => (
        <g key={k}><rect x={150 + i * 64} y="104" width="58" height="26" rx="13" className="fg-chip" />
          <T x={179 + i * 64} y="121" anchor="middle">{L(labels, k)}</T></g>
      ))}
      <path d="M370 134 V152" className="fg-line fg-arrow" />
      <rect x="270" y="154" width="200" height="34" rx="5" className="fg-box" />
      <T x="370" y="176" anchor="middle" cls="fg-t fg-b">{L(labels, "dist")}</T>
      <T x="10" y="150" cls="fg-t fg-faintt">{L(labels, "note")}</T>
    </Fig>
  );
}

/* ---- Shift = the alternate action ---- */
function ModifierCard({ labels }) {
  const rows = ["stroke", "click", "select", "world"];
  return (
    <Fig h={190} title={L(labels, "alt")}>
      <rect x="10" y="10" width="460" height="170" rx="6" className="fg-box" />
      <rect x="26" y="24" width="64" height="30" rx="5" className="fg-key" /><T x="58" y="44" anchor="middle" cls="fg-t fg-b">Shift</T>
      <T x="104" y="44" cls="fg-t fg-b">{L(labels, "head")}</T>
      {rows.map((k, i) => (
        <g key={k}>
          <T x="30" y={84 + i * 24} cls="fg-t fg-dimt">{L(labels, k + "A")}</T>
          <path d={`M170 ${80 + i * 24} H196`} className="fg-line fg-arrow" />
          <T x="206" y={84 + i * 24} cls="fg-t">{L(labels, k + "B")}</T>
        </g>
      ))}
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
  const pills = [["Eye", "Preview", 22, 86, "viewMode"], ["Snap", "Snap: Free", 116, 96, "snap"], ["Camera", "Persp \u00b7 50mm", 220, 108, "camera"]];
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
          <T x={x + 28} y={32} cls="fg-t fg-b">{txt}</T>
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
      <T x="142" y="26" cls="fg-t fg-faintt">PREVIEW</T>
      <Ic name="Chev" x={328} y={17} />
      <rect x="140" y="34" width="200" height="124" rx="3" className="fg-view" />
      <path d="M140 140 Q 190 80 235 112 T 340 90 V158 H140Z" className="fg-land" />
      <circle cx="270" cy="104" r="5" className="fg-dot" />
      <path d="M270 104 L 286 84 M270 104 L 294 96" className="fg-line fg-accent" />
      <rect x="244" y="166" width="46" height="20" rx="3" className="fg-box fg-hot" />
      <T x="267" y="180" anchor="middle" cls="fg-t fg-b">Layer</T>
      <rect x="294" y="166" width="40" height="20" rx="3" className="fg-box" />
      <T x="314" y="180" anchor="middle">All</T>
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
      <T x="164" y="168" anchor="middle" cls="fg-t fg-faintt">{L(labels, "empty")}</T>
      {tile(262, 52, 76, 22, "drag", true)}
      <path d="M262 126 Q 238 156 216 160" className="fg-line fg-arrow fg-dash" />
      <T x="300" y="150" anchor="middle" cls="fg-t fg-b">{L(labels, "drag")}</T>
      <g>
        <rect x="372" y="62" width="40" height="40" rx="3" className="fg-box" />
        <T x="392" y="87" anchor="middle" cls="fg-t fg-b">A</T>
        <rect x="430" y="62" width="40" height="40" rx="3" className="fg-box" />
        <T x="450" y="87" anchor="middle" cls="fg-t fg-b">B</T>
        <path d="M414 74 H428 M414 90 H428" className="fg-line fg-arrow" />
        <T x="421" y="128" anchor="middle" cls="fg-t fg-dimt">{L(labels, "swap")}</T>
      </g>
      <T x="240" y="256" anchor="middle" cls="fg-t fg-faintt">{L(labels, "key")}</T>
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
};
