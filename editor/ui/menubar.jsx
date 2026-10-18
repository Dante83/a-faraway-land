/* Menu bar + dropdowns */

import { useEffect, useRef, useState } from "react";
import { I } from "./icons.jsx";
import { readRecents } from "./startpage.jsx";
import { useHotkeys, withKey } from "./hotkey-ui.jsx";

// An item's key label is read from the hotkey registry (src/hotkeys.js) by its `hk` action id, so
// it always shows what is really bound — including after a rebind in Preferences.
const MENU_TREE = [
  { id: "file", label: "File", items: [
    { type: "item", id: "new",    label: "New Project…",           hk: "file.new", action: "openNewProject" },
    { type: "item", id: "open",   label: "Open…",                  hk: "file.open", action: "openStartPage" },
    { type: "item", id: "recent", label: "Open Recent",            recents: true },
    { type: "sep" },
    { type: "item", id: "save",   label: "Save",                   hk: "file.save" },
    { type: "item", id: "props",  label: "Project Properties…",              action: "openProjectProperties" },
    { type: "sep" },
    { type: "item", id: "import", label: "Import", children: [
      { type: "item", id: "imp",    label: "Textures…",   hk: "file.import", action: "openImport" },
      { type: "item", id: "imph",   label: "Heightmap…",  action: "openHeightmap" },
      { type: "item", id: "impo",   label: "Object…",     action: "openObjects" },
    ]},
    { type: "item", id: "exp",    label: "Export Heightmap…",      action: "openExportHeightmap" },
    { type: "sep" },
    // The ONE path from authoring to a build: Compile bakes first (compile.js _bakePrelude).
    // "Bake & Export" used to sit beside it as a flatten-only step; two items that looked like
    // alternatives let you ship a stale build, so it is gone.
    { type: "item", id: "compile",label: "Compile Land…",          hk: "file.compile", action: "openCompile" },
    { type: "sep" },
    { type: "item", id: "prefs",  label: "Preferences…",           hk: "file.prefs", action: "openPreferences" },
  ]},
  { id: "edit", label: "Edit", items: [
    { type: "item", id: "undo", label: "Undo", hk: "edit.undo" },
    { type: "item", id: "redo", label: "Redo", hk: "edit.redo" },
    { type: "sep" },
    { type: "item", id: "cut",  label: "Cut",  hk: "edit.cut" },
    { type: "item", id: "copy", label: "Copy", hk: "edit.copy" },
    { type: "item", id: "paste",label: "Paste",hk: "edit.paste" },
  ]},
  // (The Terrain top-menu was removed — its actions duplicate the layer panel's ⋯ menu and the
  // insolation mask's Settings/Bake row, which have a clear target. Action ids still live in
  // app.jsx so those panel surfaces keep working.)
  { id: "help", label: "Help", items: [
    { type: "item", id: "docs",     label: "Documentation", hk: "help.docs", action: "openDocs" },
    { type: "sep" },
    { type: "item", id: "about",    label: "About", action: "openAbout" },
  ]},
];

// File ▸ Open Recent's flyout, read fresh from the Start Page's list each time the menu opens.
// The project you are in is left out: "open" it again and you would only reload it.
function recentItems() {
  const B = window.ALandEditor;
  const here = B && B.projectId;
  const list = readRecents()
    .filter((r) => r && r.path && String(r.path).replace(/^\/+|\/+$/g, "") !== here)
    .sort((a, b) => (b.lastOpened || 0) - (a.lastOpened || 0))
    .slice(0, 8)
    .map((r) => ({ type: "item", id: "recent:" + r.id, label: r.name || r.id, action: "openRecent", payload: r }));
  return list.length ? list : [{ type: "item", id: "recent:none", label: "No other recent projects", disabled: true }];
}

function Dropdown({ menu, state, onToggle, onAction, onClose, flyout }) {
  const hk = useHotkeys();
  const kbdOf = (it) => (it.hk && hk ? hk.label(it.hk) : it.kbd);
  return (
    <div className={`dropdown ${flyout ? "flyout" : ""}`} onMouseDown={(e) => e.stopPropagation()}>
      {menu.items.map((it0, idx) => {
        const it = it0.recents ? { ...it0, children: recentItems() } : it0;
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
              {kbdOf(it) && <span className="kbd">{kbdOf(it)}</span>}
            </div>
          );
        }
        // An item with `children` opens a flyout to its right on hover; clicking the parent does nothing.
        if (it.children) {
          return (
            <div key={idx} className="row sub has-flyout">
              <span className="check" />
              <span className="label">{it.label}</span>
              <Dropdown menu={{ items: it.children }} state={state} onToggle={onToggle}
                        onAction={onAction} onClose={onClose} flyout />
            </div>
          );
        }
        return (
          <div key={idx}
               className={`row ${it.sub ? "sub" : ""} ${it.disabled ? "disabled" : ""}`}
               onClick={it.disabled ? undefined : (e) => { e.stopPropagation(); onAction(it.action || it.id, it.payload); if (!it.sub) onClose(); }}>
            <span className="check" />
            <span className="label">{it.label}{it.soon && <span style={{ opacity: 0.55, marginLeft: 6 }}>soon</span>}</span>
            {kbdOf(it) && <span className="kbd">{kbdOf(it)}</span>}
          </div>
        );
      })}
    </div>
  );
}

function MenuBar({ state, setState, onAction }) {
  const hk = useHotkeys();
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
        <button className="iconbtn" title={withKey("Undo", "edit.undo", hk)} onClick={() => onAction("undo")}><I.Undo /></button>
        <button className="iconbtn" title={withKey("Redo", "edit.redo", hk)} onClick={() => onAction("redo")}><I.Redo /></button>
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
      </div>
    </div>
  );
}

const WORKSPACES = [
  { id: "terrain", label: "Terrain",      sub: "Sculpt · paint · objects", icon: "Mountain" },
  // Paint the WHOLE map flat, in black & white (height, texture masks, ambience beds).
  // Painting stays in a 2D grid; leaving the workspace pushes it into the layers.
  { id: "world",   label: "World",        sub: "Paint the whole map",      icon: "Globe" },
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
  const current = WORKSPACES.find(w => w.id === (state.workspace || "terrain")) || WORKSPACES[0];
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
        </div>
      )}
    </div>
  );
}

export { MenuBar };
