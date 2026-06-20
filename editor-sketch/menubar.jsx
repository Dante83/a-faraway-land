/* Menu bar + dropdowns */
const { useState, useEffect, useRef, useCallback, useMemo } = React;

const MENU_TREE = [
  { id: "file", label: "File", items: [
    { type: "item", id: "new",    label: "New Project",            kbd: "⌘N" },
    { type: "item", id: "open",   label: "Open…",                  kbd: "⌘O" },
    { type: "item", id: "recent", label: "Open Recent",            sub: true },
    { type: "sep" },
    { type: "item", id: "save",   label: "Save",                   kbd: "⌘S" },
    { type: "item", id: "saveas", label: "Save As…",               kbd: "⇧⌘S" },
    { type: "sep" },
    { type: "item", id: "imp",    label: "Import Textures…",       kbd: "⌘⇧I", action: "openImport" },
    { type: "item", id: "imph",   label: "Import Heightmap…",      action: "openHeightmap" },
    { type: "item", id: "impo",   label: "Import Object…",         action: "openObjects" },
    { type: "item", id: "exp",    label: "Export Heightmap…" },
    { type: "sep" },
    { type: "item", id: "bake",   label: "Bake & Export…",         kbd: "⌘B", action: "openBake" },
  ]},
  { id: "edit", label: "Edit", items: [
    { type: "item", id: "undo", label: "Undo", kbd: "⌘Z" },
    { type: "item", id: "redo", label: "Redo", kbd: "⇧⌘Z" },
    { type: "sep" },
    { type: "item", id: "cut",  label: "Cut",  kbd: "⌘X" },
    { type: "item", id: "copy", label: "Copy", kbd: "⌘C" },
    { type: "item", id: "paste",label: "Paste",kbd: "⌘V" },
    { type: "sep" },
    { type: "item", id: "prefs", label: "Preferences…", kbd: "⌘," },
  ]},
  { id: "view", label: "View", items: [
    { type: "heading", label: "Workspace" },
    { type: "toggle", id: "leftPanel",  label: "Left Toolbar",  bind: "showLeft", kbd: "⌘1" },
    { type: "toggle", id: "rightPanel", label: "Right Panel",   bind: "showRight", kbd: "⌘2" },
    { type: "toggle", id: "statusbar",  label: "Status Bar",    bind: "showStatus" },
    { type: "sep" },
    { type: "heading", label: "Overlays" },
    { type: "toggle", id: "grid",       label: "Floor Grid",     bind: "showGrid", kbd: "G" },
    { type: "toggle", id: "axis",       label: "Axis Gizmo",     bind: "showAxis" },
    { type: "toggle", id: "minimap",    label: "Preview Map",    bind: "showMinimap", kbd: "M" },
    { type: "toggle", id: "cursor",     label: "Brush Cursor",   bind: "showCursor" },
    { type: "sep" },
    { type: "item",   id: "frame",      label: "Frame Selection", kbd: "F" },
    { type: "item",   id: "reset",      label: "Reset Camera",    kbd: "0" },
  ]},
  { id: "terrain", label: "Terrain", items: [
    { type: "item", id: "resample",label: "Resample Heightmap…" },
    { type: "sep" },
    { type: "item", id: "smooth",  label: "Smooth All Layers" },
    { type: "item", id: "noise",   label: "Generate from Noise…" },
    { type: "item", id: "erode",   label: "Hydraulic Erosion…" },
    { type: "sep" },
    { type: "item", id: "flatten", label: "Flatten Terrain" },
  ]},
  { id: "window", label: "Window", items: [
    { type: "heading", label: "Dock Panels" },
    { type: "toggle",  id: "dockLeft",  label: "Dock Layers Left",  bind: "dockLeft" },
    { type: "toggle",  id: "dockRight", label: "Dock Layers Right", bind: "dockRight" },
    { type: "item",    id: "float",     label: "Float Panel…" },
    { type: "sep" },
    { type: "heading", label: "Panels" },
    { type: "toggle",  id: "pLayers",   label: "Layers",      bind: "pLayers" },
    { type: "toggle",  id: "pAssets",   label: "Asset Browser", bind: "pAssets" },
    { type: "toggle",  id: "pInspect",  label: "Inspector",   bind: "pInspect" },
    { type: "sep" },
    { type: "item",    id: "newView",   label: "New Viewport Window" },
  ]},
  { id: "help", label: "Help", items: [
    { type: "item", id: "docs",     label: "Documentation" },
    { type: "item", id: "shortcut", label: "Keyboard Shortcuts", kbd: "?" },
    { type: "sep" },
    { type: "item", id: "about",    label: "About a-land" },
  ]},
];

function Dropdown({ menu, state, onToggle, onAction, onClose }) {
  return (
    <div className="dropdown" onMouseDown={(e) => e.stopPropagation()}>
      {menu.items.map((it, idx) => {
        if (it.type === "sep") return <div key={idx} className="sep" />;
        if (it.type === "heading") return <div key={idx} className="heading">{it.label}</div>;
        if (it.type === "toggle") {
          const checked = !!state[it.bind];
          return (
            <div key={idx}
                 className={`row ${checked ? "checked" : ""}`}
                 onClick={() => { onToggle(it.bind); }}>
              <span className="check"><I.Check /></span>
              <span className="label">{it.label}</span>
              {it.kbd && <span className="kbd">{it.kbd}</span>}
            </div>
          );
        }
        return (
          <div key={idx}
               className={`row ${it.sub ? "sub" : ""}`}
               onClick={() => { onAction(it.action || it.id); if (!it.sub) onClose(); }}>
            <span className="check" />
            <span className="label">{it.label}</span>
            {it.kbd && <span className="kbd">{it.kbd}</span>}
          </div>
        );
      })}
    </div>
  );
}

function MenuBar({ state, setState, onAction }) {
  const [open, setOpen] = useState(null);
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return;
    const off = (e) => {
      if (ref.current && !ref.current.contains(e.target)) setOpen(null);
    };
    window.addEventListener("mousedown", off);
    return () => window.removeEventListener("mousedown", off);
  }, [open]);

  const onToggle = (key) => setState(s => ({ ...s, [key]: !s[key] }));

  return (
    <div className="menubar" ref={ref}>
      {MENU_TREE.map(m => (
        <div key={m.id}
             className={`menu ${open === m.id ? "open" : ""}`}
             onMouseDown={(e) => { e.stopPropagation(); setOpen(open === m.id ? null : m.id); }}
             onMouseEnter={() => { if (open) setOpen(m.id); }}>
          {m.label}
          {open === m.id && <Dropdown menu={m} state={state} onToggle={onToggle} onAction={onAction} onClose={() => setOpen(null)} />}
        </div>
      ))}
      <div className="right">
        <WorkspaceSwitcher state={state} setState={setState} />
        <div className="divider-v" />
        <button className="iconbtn" title="Undo (⌘Z)" onClick={() => onAction("undo")}><I.Undo /></button>
        <button className="iconbtn" title="Redo (⇧⌘Z)" onClick={() => onAction("redo")}><I.Redo /></button>
        <button className="iconbtn" title="History" onClick={() => onAction("openHistory")}><I.History /></button>
        <div className="divider-v" />
        <div className="theme-seg" role="tablist" aria-label="Theme">
          <button className={`tsb ${state.theme === "light" ? "active" : ""}`}
                  title="Light theme"
                  onClick={() => setState(s => ({ ...s, theme: "light" }))}>
            <I.Sun />
          </button>
          <button className={`tsb ${state.theme === "dark" ? "active" : ""}`}
                  title="Dark theme"
                  onClick={() => setState(s => ({ ...s, theme: "dark" }))}>
            <I.Moon />
          </button>
        </div>
        <button className="iconbtn" title="Preferences"><I.Cog /></button>
      </div>
    </div>
  );
}

const WORKSPACES = [
  { id: "terrain", label: "Terrain",      sub: "Sculpt · paint · objects", icon: "Mountain" },
  { id: "shader",  label: "Shader Graph", sub: "Node-driven materials",   icon: "Layers" },
  { id: "preview", label: "Preview",      sub: "Render & inspect",         icon: "Eye" },
];

function WorkspaceSwitcher({ state, setState }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const off = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    window.addEventListener("mousedown", off);
    return () => window.removeEventListener("mousedown", off);
  }, [open]);
  const current = WORKSPACES.find(w => w.id === (state.workspace || "terrain"));
  const CurIco = I[current.icon];
  return (
    <div className="ws-switch" ref={ref}>
      <button className={`ws-btn ${open ? "open" : ""}`} onMouseDown={(e) => { e.stopPropagation(); setOpen(!open); }}>
        <CurIco />
        <span className="l">{current.label}</span>
        <I.Chev />
      </button>
      {open && (
        <div className="dropdown" style={{ right: 0, left: "auto", minWidth: 240 }} onMouseDown={(e) => e.stopPropagation()}>
          <div className="heading">Workspace</div>
          {WORKSPACES.map(w => {
            const Ico = I[w.icon];
            const checked = (state.workspace || "terrain") === w.id;
            return (
              <div key={w.id}
                   className={`row ${checked ? "checked" : ""}`}
                   onClick={() => { setState(s => ({ ...s, workspace: w.id })); setOpen(false); }}>
                <span className="check"><I.Check /></span>
                <span className="icon"><Ico /></span>
                <span className="label" style={{ display: "flex", flexDirection: "column", lineHeight: 1.2 }}>
                  <span>{w.label}</span>
                  <span style={{ fontSize: 9.5, color: "var(--text-faint)", fontFamily: "var(--font-mono)", textTransform: "uppercase", letterSpacing: ".06em" }}>{w.sub}</span>
                </span>
              </div>
            );
          })}
          <div className="sep" />
          <div className="row"><span className="check" /><span className="label">New Workspace…</span></div>
          <div className="row"><span className="check" /><span className="label">Manage Workspaces…</span></div>
        </div>
      )}
    </div>
  );
}

window.MenuBar = MenuBar;
window.MENU_TREE = MENU_TREE;
window.WORKSPACES = WORKSPACES;
