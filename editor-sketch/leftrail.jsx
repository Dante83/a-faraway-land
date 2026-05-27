/* Left rail — mode tabs + tool grid + tool options */
const MODES = [
  { id: "geom",    label: "Geometry", icon: "Geometry",
    sections: [
      { id: "sculpt", label: "Sculpt", tools: [
        { id: "raise",   icon: "Raise",   label: "Raise" },
        { id: "lower",   icon: "Lower",   label: "Lower" },
        { id: "smooth",  icon: "Smooth",  label: "Smooth" },
        { id: "flatten", icon: "Flatten", label: "Flatten" },
        { id: "ridge",   icon: "Ridge",   label: "Ridge",  hasMore: true },
        { id: "erode",   icon: "Erode",   label: "Erode",  hasMore: true },
        { id: "noise",   icon: "Noise",   label: "Noise" },
        { id: "stamp",   icon: "Stamp",   label: "Stamp",  hasMore: true },
      ]},
      { id: "xf", label: "Selection", tools: [
        { id: "marquee", icon: "Marquee",   label: "Marquee Select" },
        { id: "lasso",   icon: "Lasso",     label: "Lasso Select" },
        { id: "move",    icon: "Move",      label: "Move Selection" },
        { id: "rotate",  icon: "Rotate",    label: "Rotate Selection" },
        { id: "scale",   icon: "Scale",     label: "Scale Selection" },
        { id: "duplicate", icon: "Duplicate", label: "Duplicate / Stamp" },
      ]},
    ],
  },
  { id: "paint",   label: "Paint", icon: "Paint",
    sections: [
      { id: "draw", label: "Brushes", tools: [
        { id: "brush",   icon: "Brush",   label: "Brush",   hasMore: true },
        { id: "bucket",  icon: "Bucket",  label: "Bucket" },
        { id: "eraser",  icon: "Eraser",  label: "Eraser" },
        { id: "smudge",  icon: "Smudge",  label: "Smudge" },
        { id: "sharpen", icon: "Sharpen", label: "Sharpen" },
        { id: "dropper", icon: "Dropper", label: "Eyedropper" },
        { id: "mask",    icon: "Mask",    label: "Mask" },
        { id: "clone",   icon: "Clone",   label: "Clone" },
      ]},
      { id: "xf", label: "Selection", tools: [
        { id: "marquee", icon: "Marquee", label: "Marquee Select" },
        { id: "lasso",   icon: "Lasso",   label: "Lasso Select" },
        { id: "move",    icon: "Move",    label: "Move Selection" },
      ]},
    ],
  },
  { id: "objects", label: "Objects", icon: "Objects",
    sections: [
      { id: "place", label: "Placement", tools: [
        { id: "place",    icon: "Place",    label: "Single" },
        { id: "scatter",  icon: "Scatter",  label: "Scatter" },
        { id: "line",     icon: "Line",     label: "Line" },
        { id: "path",     icon: "Path",     label: "Path" },
        { id: "scaleref", icon: "Ruler",    label: "Scale Marker" },
        { id: "erase",    icon: "Erase",    label: "Erase" },
        { id: "group",    icon: "Group",    label: "Group" },
      ]},
      { id: "xf", label: "Selection", tools: [
        { id: "select",  icon: "Select",  label: "Pick Object" },
        { id: "marquee", icon: "Marquee", label: "Marquee" },
        { id: "move",    icon: "Move",    label: "Move" },
        { id: "rotate",  icon: "Rotate",  label: "Rotate" },
        { id: "scale",   icon: "Scale",   label: "Scale" },
        { id: "duplicate", icon: "Duplicate", label: "Duplicate" },
      ]},
    ],
  },
];

const TOOL_OPTS = {
  raise:   { title: "Raise",   sub: "GEOM·01", fields: ["size","strength","flow","falloff","brush"] },
  lower:   { title: "Lower",   sub: "GEOM·02", fields: ["size","strength","flow","falloff","brush"] },
  smooth:  { title: "Smooth",  sub: "GEOM·03", fields: ["size","strength","iter","brush"] },
  flatten: { title: "Flatten", sub: "GEOM·04", fields: ["size","strength","level","brush"] },
  ridge:   { title: "Ridge",   sub: "GEOM·05", fields: ["size","strength","sharpness","brush"] },
  erode:   { title: "Erode",   sub: "GEOM·06", fields: ["size","strength","iter","sediment"] },
  noise:   { title: "Noise",   sub: "GEOM·07", fields: ["size","strength","frequency","octaves","seed"] },
  stamp:   { title: "Stamp",   sub: "GEOM·08", fields: ["size","strength","stamp","rotation"] },

  brush:   { title: "Brush",   sub: "PAINT·01", fields: ["size","strength","flow","material","brush"] },
  bucket:  { title: "Paint Bucket", sub: "PAINT·02", fields: ["material","tolerance","contig"] },
  eraser:  { title: "Eraser",  sub: "PAINT·03", fields: ["size","strength","flow","brush"] },
  smudge:  { title: "Smudge",  sub: "PAINT·04", fields: ["size","strength","sample","brush"] },
  sharpen: { title: "Sharpen", sub: "PAINT·05", fields: ["size","strength","radius"] },
  dropper: { title: "Eyedropper", sub: "PAINT·06", fields: ["sample"] },
  mask:    { title: "Mask",    sub: "PAINT·07", fields: ["size","invert","brush"] },
  clone:   { title: "Clone",   sub: "PAINT·08", fields: ["size","strength","sample","align","brush"] },

  place:    { title: "Place Object", sub: "OBJ·01", fields: ["asset","objScale","jitter","alignNorm"] },
  scatter:  { title: "Scatter",      sub: "OBJ·02", fields: ["asset","size","density","scaleVar","rotVar","mask","brush"] },
  line:     { title: "Line",         sub: "OBJ·03", fields: ["asset","spacing","jitter"] },
  path:     { title: "Path",         sub: "OBJ·04", fields: ["asset","spacing","alignPath"] },
  scaleref: { title: "Scale Marker", sub: "OBJ·05", fields: ["refShape","height","width","depth","showLabel"] },
  erase:    { title: "Erase Objects",sub: "OBJ·06", fields: ["size","strength"] },
  group:    { title: "Group Tool",   sub: "OBJ·07", fields: ["asset"] },

  move:    { title: "Move Selection",    sub: "SEL·01", fields: ["snap","axis","falloff"] },
  rotate:  { title: "Rotate Selection",  sub: "SEL·02", fields: ["snap","angle","pivot"] },
  scale:   { title: "Scale Selection",   sub: "SEL·03", fields: ["snap","uniform","pivot"] },
  select:  { title: "Pick",     sub: "SEL·00", fields: ["mode"] },
  marquee: { title: "Marquee",  sub: "SEL·04", fields: ["mode","feather","snap"] },
  lasso:   { title: "Lasso",    sub: "SEL·05", fields: ["mode","feather","smooth"] },
  duplicate: { title: "Duplicate", sub: "SEL·06", fields: ["mode","offsetX","offsetY","jitter"] },
};

function Slider({ label, value, onChange, min = 0, max = 100, unit = "" }) {
  const ref = useRef(null);
  const [editing, setEditing] = useState(false);
  const onDown = (e) => {
    if (editing) return;
    const upd = (ev) => {
      const r = ref.current.getBoundingClientRect();
      const x = Math.max(0, Math.min(r.width, ev.clientX - r.left));
      onChange(Math.round((x / r.width) * (max - min) + min));
    };
    upd(e);
    const move = (ev) => upd(ev);
    const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
    window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
  };
  const commit = (e) => {
    const n = parseFloat(e.target.value);
    if (!Number.isNaN(n)) onChange(Math.max(min, Math.min(max, Math.round(n))));
    setEditing(false);
  };
  const pct = ((value - min) / (max - min)) * 100;
  return (
    <div className="field">
      <div className="lbl">
        <span>{label}</span>
        {editing ? (
          <input className="v-input" autoFocus
                 defaultValue={value}
                 onBlur={commit}
                 onKeyDown={(e) => { if (e.key === "Enter") e.target.blur(); if (e.key === "Escape") setEditing(false); }} />
        ) : (
          <span className="v" title="Click to edit" onClick={() => setEditing(true)}>{value}{unit}</span>
        )}
      </div>
      <div className="slider" ref={ref} onMouseDown={onDown}>
        <div className="fill" style={{ width: pct + "%" }} />
        <div className="thumb" style={{ left: `calc(${pct}% - 1px)` }} />
      </div>
    </div>
  );
}

function Select({ label, value }) {
  return (
    <div className="field">
      <div className="lbl"><span>{label}</span></div>
      <div className="select"><span>{value}</span><span className="chev"><I.Chev /></span></div>
    </div>
  );
}

function Seg({ label, options, value, onChange }) {
  return (
    <div className="field">
      <div className="lbl"><span>{label}</span></div>
      <div className="seg">
        {options.map(o => (
          <div key={o} className={`opt ${value === o ? "active" : ""}`} onClick={() => onChange && onChange(o)}>{o}</div>
        ))}
      </div>
    </div>
  );
}

function ColorSwatches({ label, colors, active, onChange }) {
  return (
    <div className="field">
      <div className="lbl"><span>{label}</span></div>
      <div className="swatch-row">
        {colors.map((c, i) => (
          <div key={i}
               className={`swatch ${i === active ? "active" : ""}`}
               style={{ background: c }}
               onClick={() => onChange && onChange(i)} />
        ))}
      </div>
    </div>
  );
}

const MATERIALS = [
  { id: "grass",  name: "Grass",         kind: "PBR · 4ch", grad: "linear-gradient(135deg,#3a5a3a,#6b8a4a)" },
  { id: "rock",   name: "Granite",       kind: "PBR · 4ch", grad: "linear-gradient(135deg,#5a5650,#7a7570)" },
  { id: "sand",   name: "Beach Sand",    kind: "PBR · 3ch", grad: "linear-gradient(135deg,#c4b894,#9a8a6f)" },
  { id: "mud",    name: "Wet Mud",       kind: "PBR · 4ch", grad: "linear-gradient(135deg,#3a2f25,#5a4a3a)" },
  { id: "snow",   name: "Mountain Snow", kind: "PBR · 3ch", grad: "linear-gradient(135deg,#dde4ea,#a8b4c0)" },
  { id: "moss",   name: "Mossy Stone",   kind: "PBR · 4ch", grad: "linear-gradient(135deg,#4a5a3a,#6a7a5a)" },
  { id: "dry",    name: "Dry Grass",     kind: "PBR · 3ch", grad: "linear-gradient(135deg,#8a7a3a,#a89a5a)" },
  { id: "lava",   name: "Volcanic Rock", kind: "PBR · 3ch", grad: "linear-gradient(135deg,#2a2520,#4a4540)" },
  { id: "forest", name: "Forest Floor",  kind: "PBR · 4ch", grad: "linear-gradient(135deg,#3a4a2a,#5a6f3a)" },
  { id: "path",   name: "Worn Dirt",     kind: "PBR · 3ch", grad: "linear-gradient(135deg,#5a4530,#7a6045)" },
  { id: "gravel", name: "Gravel",        kind: "PBR · 3ch", grad: "linear-gradient(135deg,#6a6560,#8a8580)" },
];

const BRUSHES = [
  { id: "soft",     name: "Soft Round 64",   kind: "Procedural", svg: "radial-gradient(circle,#fff 0%,rgba(255,255,255,0) 70%)" },
  { id: "hard",     name: "Hard Round 32",   kind: "Procedural", svg: "radial-gradient(circle,#fff 0%,#fff 55%,rgba(255,255,255,0) 65%)" },
  { id: "splatter", name: "Splatter",        kind: "Procedural", svg: "radial-gradient(circle at 30% 40%,#fff,rgba(255,255,255,0) 35%),radial-gradient(circle at 70% 60%,#fff,rgba(255,255,255,0) 35%),radial-gradient(circle at 50% 80%,#fff,rgba(255,255,255,0) 30%)" },
  { id: "cliff",    name: "Cliff Stamp 02",  kind: "Imported",   svg: "linear-gradient(135deg,#fff,#888 60%,#222)" },
  { id: "crack",    name: "Crack Network",   kind: "Procedural", svg: "linear-gradient(45deg,rgba(255,255,255,0) 0,#fff 50%,rgba(255,255,255,0) 100%)" },
  { id: "scatter",  name: "Scatter Dots",    kind: "Programmed", svg: "radial-gradient(circle at 20% 30%,#fff 0,#fff0 10%),radial-gradient(circle at 70% 60%,#fff 0,#fff0 10%),radial-gradient(circle at 40% 80%,#fff 0,#fff0 8%)" },
];

const PAINT_PALETTE = ["#6b8a4a", "#8a6f4a", "#9a8a6f", "#c4b894", "#5a4a3a", "#3a4a5a", "#789a8a", "#404040"];

function MaterialPicker({ active = 0, onChange }) {
  const cur = MATERIALS[active] || MATERIALS[0];
  const visible = MATERIALS.slice(0, 11);
  return (
    <div className="field">
      <div className="lbl"><span>Material</span><span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{visible.length} / {MATERIALS.length}</span></div>
      <div className="mat-pick">
        <div className="sw" style={{ background: cur.grad }} />
        <div className="meta">
          <div className="n">{cur.name}</div>
          <div className="k">{cur.kind}</div>
        </div>
      </div>
      <div className="mat-strip">
        {visible.map((m, i) => (
          <div key={m.id}
               className={`m ${i === active ? "active" : ""}`}
               title={m.name}
               style={{ background: m.grad }}
               onClick={() => onChange && onChange(i)} />
        ))}
        <div className="m more" title="Browse materials"><I.More /></div>
      </div>
    </div>
  );
}

function BrushPicker({ active = 0, onChange, onUpload, onProgram }) {
  const cur = BRUSHES[active] || BRUSHES[0];
  return (
    <div className="field">
      <div className="lbl"><span>Brush Tip</span><span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{cur.kind}</span></div>
      <div className="brush-pick">
        <div className="preview" style={{ background: "#0e1014" }}>
          <div className="blob" style={{ background: cur.svg }} />
        </div>
        <div className="meta">
          <div className="n">{cur.name}</div>
          <div className="k">Tap to swap</div>
        </div>
        <div className="acts">
          <button className="bb" title="Upload texture as brush"><I.Upload /></button>
          <button className="bb" title="Program brush…"><I.Code /></button>
        </div>
      </div>
      <div className="brush-strip">
        {BRUSHES.map((b, i) => (
          <div key={b.id}
               className={`b ${i === active ? "active" : ""}`}
               title={b.name}
               onClick={() => onChange && onChange(i)}>
            <div className="tile">
              <div style={{ width: "100%", height: "100%", background: b.svg, backgroundColor: "#0e1014" }} />
            </div>
            <div className="meta">
              <div className="n">{b.name}</div>
              <div className="k">{b.kind}</div>
            </div>
            <div className="tag">{b.id === "soft" || b.id === "hard" ? "PROC" : b.kind === "Imported" ? "IMG" : b.kind === "Programmed" ? "JS" : "PROC"}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

function ToolOptions({ toolId, state, setState }) {
  const def = TOOL_OPTS[toolId];
  if (!def) return <div className="tool-opts"><div className="title"><span>—</span></div></div>;
  const v = state.toolValues[toolId] || {};
  const set = (k, val) => setState(s => ({
    ...s,
    toolValues: { ...s.toolValues, [toolId]: { ...(s.toolValues[toolId] || {}), [k]: val } }
  }));

  const renderField = (f) => {
    switch (f) {
      case "size":      return <Slider key={f} label="Size"       value={v.size      ?? 64}  min={1} max={512} onChange={(x) => set("size", x)} unit="px" />;
      case "strength":  return <Slider key={f} label="Strength"   value={v.strength  ?? 60}  onChange={(x) => set("strength", x)} unit="%" />;
      case "flow":      return <Slider key={f} label="Flow"       value={v.flow      ?? 80}  onChange={(x) => set("flow", x)} unit="%" />;
      case "falloff":   return <Seg key={f} label="Falloff" options={["Soft", "Linear", "Hard"]} value={v.falloff ?? "Soft"} onChange={(x) => set("falloff", x)} />;
      case "brush":     return <BrushPicker key={f} active={v.brushIdx ?? 0} onChange={(x) => set("brushIdx", x)} />;
      case "material":  return <MaterialPicker key={f} active={v.matIdx ?? 0} onChange={(x) => set("matIdx", x)} />;
      case "iter":      return <Slider key={f} label="Iterations" value={v.iter      ?? 4}   min={1} max={32} onChange={(x) => set("iter", x)} />;
      case "level":     return <Slider key={f} label="Target Level" value={v.level   ?? 32}  min={0} max={255} onChange={(x) => set("level", x)} />;
      case "sharpness": return <Slider key={f} label="Sharpness"  value={v.sharpness ?? 70}  onChange={(x) => set("sharpness", x)} unit="%" />;
      case "frequency": return <Slider key={f} label="Frequency"  value={v.frequency ?? 12}  min={1} max={64} onChange={(x) => set("frequency", x)} />;
      case "octaves":   return <Slider key={f} label="Octaves"    value={v.octaves   ?? 4}   min={1} max={8}  onChange={(x) => set("octaves", x)} />;
      case "seed":      return <Slider key={f} label="Seed"       value={v.seed      ?? 1024} min={0} max={9999} onChange={(x) => set("seed", x)} />;
      case "sediment":  return <Slider key={f} label="Sediment"   value={v.sediment  ?? 40}  onChange={(x) => set("sediment", x)} unit="%" />;
      case "stamp":     return <Select key={f} label="Stamp"      value={v.stamp     ?? "Cliff face 02"} />;
      case "rotation":  return <Slider key={f} label="Rotation"   value={v.rotation  ?? 0}   min={0} max={360} onChange={(x) => set("rotation", x)} unit="°" />;
      case "objScale":  return <Slider key={f} label="Scale"      value={v.objScale  ?? 100} min={10} max={400} onChange={(x) => set("objScale", x)} unit="%" />;
      case "refShape":  return <Seg key={f} label="Reference" options={["Box", "Human", "Tree"]} value={v.refShape ?? "Human"} onChange={(x) => set("refShape", x)} />;
      case "height":    return <Slider key={f} label="Height"     value={v.height    ?? 180} min={10} max={5000} onChange={(x) => set("height", x)} unit="cm" />;
      case "width":     return <Slider key={f} label="Width"      value={v.width     ?? 50}  min={10} max={5000} onChange={(x) => set("width", x)} unit="cm" />;
      case "depth":     return <Slider key={f} label="Depth"      value={v.depth     ?? 25}  min={10} max={5000} onChange={(x) => set("depth", x)} unit="cm" />;
      case "showLabel": return <Seg key={f} label="Label" options={["Off", "Inline", "Floating"]} value={v.showLabel ?? "Floating"} onChange={(x) => set("showLabel", x)} />;
      case "color":     return null;
      case "blend":     return null;
      case "tolerance": return <Slider key={f} label="Tolerance"  value={v.tolerance ?? 30}  onChange={(x) => set("tolerance", x)} unit="%" />;
      case "contig":    return <Seg key={f} label="Region" options={["Contig.", "Global"]} value={v.contig ?? "Contig."} onChange={(x) => set("contig", x)} />;
      case "sample":    return <Seg key={f} label="Sample" options={["Layer", "All"]} value={v.sample ?? "All"} onChange={(x) => set("sample", x)} />;
      case "align":     return <Seg key={f} label="Align" options={["Aligned", "Each"]} value={v.align ?? "Aligned"} onChange={(x) => set("align", x)} />;
      case "radius":    return <Slider key={f} label="Radius"     value={v.radius    ?? 3}   min={1} max={16} onChange={(x) => set("radius", x)} unit="px" />;
      case "invert":    return <Seg key={f} label="Mode" options={["Mask", "Invert"]} value={v.invert ?? "Mask"} onChange={(x) => set("invert", x)} />;
      case "asset":     return <Select key={f} label="Asset"      value={v.asset ?? "Pine Tree · Tall"} />;
      case "density":   return <Slider key={f} label="Density"    value={v.density   ?? 45}  onChange={(x) => set("density", x)} unit="%" />;
      case "scaleVar":  return <Slider key={f} label="Scale Var." value={v.scaleVar  ?? 30}  onChange={(x) => set("scaleVar", x)} unit="%" />;
      case "rotVar":    return <Slider key={f} label="Rotation Var." value={v.rotVar ?? 90}  min={0} max={360} onChange={(x) => set("rotVar", x)} unit="°" />;
      case "jitter":    return <Slider key={f} label="Jitter"     value={v.jitter    ?? 20}  onChange={(x) => set("jitter", x)} unit="%" />;
      case "spacing":   return <Slider key={f} label="Spacing"    value={v.spacing   ?? 80}  min={1} max={500} onChange={(x) => set("spacing", x)} unit="px" />;
      case "alignNorm": return <Seg key={f} label="Align" options={["World", "Normal"]} value={v.alignNorm ?? "Normal"} onChange={(x) => set("alignNorm", x)} />;
      case "alignPath": return <Seg key={f} label="Align" options={["Path", "World"]} value={v.alignPath ?? "Path"} onChange={(x) => set("alignPath", x)} />;
      case "scale":     return <Slider key={f} label="Scale"      value={v.scale     ?? 100} min={10} max={400} onChange={(x) => set("scale", x)} unit="%" />;
      case "snap":      return <Seg key={f} label="Snap" options={["Off", "Grid", "Vert."]} value={v.snap ?? "Grid"} onChange={(x) => set("snap", x)} />;
      case "angle":     return <Slider key={f} label="Angle Step" value={v.angle ?? 15} min={1} max={90} onChange={(x) => set("angle", x)} unit="°" />;
      case "uniform":   return <Seg key={f} label="Mode" options={["Uniform", "Per-axis"]} value={v.uniform ?? "Uniform"} onChange={(x) => set("uniform", x)} />;
      case "mask":      return <Select key={f} label="Slope Mask" value={v.mask ?? "None"} />;
      case "mode":      return <Seg key={f} label="Mode" options={["New", "Add", "Sub"]} value={v.mode ?? "New"} onChange={(x) => set("mode", x)} />;
      case "axis":      return <Seg key={f} label="Axis" options={["Free", "X", "Y", "Z"]} value={v.axis ?? "Free"} onChange={(x) => set("axis", x)} />;
      case "pivot":     return <Seg key={f} label="Pivot" options={["Center", "3D Cursor", "Origin"]} value={v.pivot ?? "Center"} onChange={(x) => set("pivot", x)} />;
      case "feather":   return <Slider key={f} label="Feather" value={v.feather ?? 12} min={0} max={128} onChange={(x) => set("feather", x)} unit="px" />;
      case "smooth":    return <Slider key={f} label="Smoothing" value={v.smooth ?? 30} onChange={(x) => set("smooth", x)} unit="%" />;
      case "offsetX":   return <Slider key={f} label="Offset X" value={v.offsetX ?? 64} min={-512} max={512} onChange={(x) => set("offsetX", x)} unit="px" />;
      case "offsetY":   return <Slider key={f} label="Offset Y" value={v.offsetY ?? 0} min={-512} max={512} onChange={(x) => set("offsetY", x)} unit="px" />;
      default: return null;
    }
  };

  return (
    <div className="tool-opts">
      <div className="title">
        <span>{def.title}</span>
        <span className="sub">{def.sub}</span>
      </div>
      {def.fields.map(renderField)}
    </div>
  );
}

function LeftRail({ state, setState }) {
  const mode = MODES.find(m => m.id === state.mode);
  return (
    <div className="leftrail">
      <div className="mode-tabs">
        {MODES.map(m => {
          const Ico = I[m.icon];
          return (
            <div key={m.id} className={`mode-tab ${state.mode === m.id ? "active" : ""}`}
                 onClick={() => setState(s => ({ ...s, mode: m.id, tool: MODES.find(x => x.id === m.id).sections[0].tools[0].id }))}>
              <Ico />
              <span>{m.label}</span>
            </div>
          );
        })}
      </div>

      {mode.sections.map(sec => (
        <div key={sec.id} className="tool-section">
          <div className="head">
            <span>{sec.label}</span>
            <span className="chev"><I.Chev /></span>
          </div>
          <div className="tool-grid grid">
            {sec.tools.map(t => {
              const Ico = I[t.icon];
              return (
                <button key={t.id}
                        className={`tool-btn ${state.tool === t.id ? "active" : ""}`}
                        title={t.label}
                        onClick={() => setState(s => ({ ...s, tool: t.id }))}>
                  <Ico />
                  {t.hasMore && <span className="corner" />}
                </button>
              );
            })}
          </div>
        </div>
      ))}

      <ToolOptions toolId={state.tool} state={state} setState={setState} />
    </div>
  );
}

window.LeftRail = LeftRail;
window.MODES = MODES;
window.TOOL_OPTS = TOOL_OPTS;
