/* Menu bar + dropdowns */

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { I } from "./icons.jsx";
import { tn } from "./i18n.js";
import { readRecents } from "./startpage.jsx";
import { useHotkeys, withKey } from "./hotkey-ui.jsx";

// An item's key label is read from the hotkey registry (src/hotkeys.js) by its `hk` action id, so
// it always shows what is really bound — including after a rebind in Preferences.
const MENU_TREE = [
  { id: "file", label: tn("File"), items: [
    { type: "item", id: "new",    label: tn("New Project…"),           hk: "file.new", action: "openNewProject" },
    { type: "item", id: "open",   label: tn("Open…"),                  hk: "file.open", action: "openStartPage" },
    { type: "item", id: "recent", label: tn("Open Recent"),            recents: true },
    { type: "sep" },
    { type: "item", id: "save",   label: tn("Save"),                   hk: "file.save" },
    { type: "item", id: "props",  label: tn("Project Properties…"),              action: "openProjectProperties" },
    { type: "sep" },
    { type: "item", id: "import", label: tn("Import"), children: [
      { type: "item", id: "imp",    label: tn("Textures…"),   hk: "file.import", action: "openImport" },
      { type: "item", id: "imph",   label: tn("Heightmap…"),  action: "openHeightmap" },
      { type: "item", id: "impo",   label: tn("Object…"),     action: "openObjects" },
      // Every library that imports files is reachable from here, not only from the tool that
      // happens to use it (sounds used to hide behind the Sound tool's button).
      { type: "item", id: "imps",   label: tn("Sounds…"),            action: "openSounds" },
      { type: "item", id: "impa",   label: tn("Ambience Playlists…"), action: "openAmbience" },
      { type: "item", id: "impc",   label: tn("Light Cookies…"),     action: "openCookies" },
    ]},
    { type: "item", id: "exp",    label: tn("Export Heightmap…"),      action: "openExportHeightmap" },
    { type: "sep" },
    // The ONE path from authoring to a build: Compile bakes first (compile.js _bakePrelude).
    // "Bake & Export" used to sit beside it as a flatten-only step; two items that looked like
    // alternatives let you ship a stale build, so it is gone.
    { type: "item", id: "compile",label: tn("Compile Land…"),          hk: "file.compile", action: "openCompile" },
    { type: "sep" },
    { type: "item", id: "prefs",  label: tn("Preferences…"),           hk: "file.prefs", action: "openPreferences" },
  ]},
  { id: "edit", label: tn("Edit"), items: [
    { type: "item", id: "undo", label: tn("Undo"), hk: "edit.undo" },
    { type: "item", id: "redo", label: tn("Redo"), hk: "edit.redo" },
    { type: "sep" },
    { type: "item", id: "cut",  label: tn("Cut"),  hk: "edit.cut" },
    { type: "item", id: "copy", label: tn("Copy"), hk: "edit.copy" },
    { type: "item", id: "paste",label: tn("Paste"),hk: "edit.paste" },
  ]},
  // (The Terrain top-menu was removed — its actions duplicate the layer panel's ⋯ menu and the
  // insolation mask's Settings/Bake row, which have a clear target. Action ids still live in
  // app.jsx so those panel surfaces keep working.)
  { id: "help", label: tn("Help"), items: [
    { type: "item", id: "docs",     label: tn("Documentation"), hk: "help.docs", action: "openDocs" },
    { type: "sep" },
    { type: "item", id: "about",    label: tn("About"), action: "openAbout" },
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
  return list.length ? list : [{ type: "item", id: "recent:none", label: tn("No other recent projects"), disabled: true }];
}

function Dropdown({ menu, state, onToggle, onAction, onClose, flyout }) {
  const { t } = useTranslation();
  const hk = useHotkeys();
  const kbdOf = (it) => (it.hk && hk ? hk.label(it.hk) : it.kbd);
  return (
    <div className={`dropdown ${flyout ? "flyout" : ""}`} onMouseDown={(e) => e.stopPropagation()}>
      {menu.items.map((it0, idx) => {
        const it = it0.recents ? { ...it0, children: recentItems() } : it0;
        if (it.type === "sep") return <div key={idx} className="sep" />;
        if (it.type === "heading") return <div key={idx} className="heading">{t(it.label)}</div>;
        if (it.type === "toggle") {
          const checked = !!state[it.bind];
          return (
            <div key={idx}
                 className={`row ${checked ? "checked" : ""}`}
                 onClick={() => { onToggle(it.bind); }}>
              <span className="check"><I.Check /></span>
              <span className="label">{t(it.label)}</span>
              {kbdOf(it) && <span className="kbd">{kbdOf(it)}</span>}
            </div>
          );
        }
        // An item with `children` opens a flyout to its right on hover; clicking the parent does nothing.
        if (it.children) {
          return (
            <div key={idx} className="row sub has-flyout">
              <span className="check" />
              <span className="label">{t(it.label)}</span>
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
            <span className="label">{it.id.startsWith("recent:") && it.id !== "recent:none" ? it.label : t(it.label)}{it.soon && <span style={{ opacity: 0.55, marginLeft: 6 }}>{t("soon")}</span>}</span>
            {kbdOf(it) && <span className="kbd">{kbdOf(it)}</span>}
          </div>
        );
      })}
    </div>
  );
}

function MenuBar({ state, setState, onAction }) {
  const { t } = useTranslation();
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
          {t(m.label)}
          {open === m.id && <Dropdown menu={m} state={state} onToggle={onToggle} onAction={onAction} onClose={() => setOpen(null)} />}
        </div>
      ))}
      <div className="right">
        <WorkspaceSwitcher state={state} setState={setState} />
        <div className="divider-v" />
        <button className="iconbtn" title={withKey(t("Undo"), "edit.undo", hk)} onClick={() => onAction("undo")}><I.Undo /></button>
        <button className="iconbtn" title={withKey(t("Redo"), "edit.redo", hk)} onClick={() => onAction("redo")}><I.Redo /></button>
        <button className="iconbtn" title={t("History")} onClick={() => onAction("openHistory")}><I.History /></button>
        <div className="divider-v" />
        <div className="theme-seg" role="tablist" aria-label={t("Theme")}>
          <button className={`tsb ${state.theme === "light" ? "active" : ""}`}
                  title={t("Light theme")}
                  onClick={() => setState(s => ({ ...s, theme: "light" }))}>
            <I.Sun />
          </button>
          <button className={`tsb ${state.theme === "dark" ? "active" : ""}`}
                  title={t("Dark theme")}
                  onClick={() => setState(s => ({ ...s, theme: "dark" }))}>
            <I.Moon />
          </button>
        </div>
      </div>
    </div>
  );
}

const WORKSPACES = [
  { id: "terrain", label: tn("Terrain"),      sub: tn("Sculpt · paint · objects"), icon: "Mountain" },
  // Paint the WHOLE map flat, in black & white (height, texture masks, ambience beds).
  // Painting stays in a 2D grid; leaving the workspace pushes it into the layers.
  { id: "world",   label: tn("World"),        sub: tn("Paint the whole map"),      icon: "Globe" },
];

function WorkspaceSwitcher({ state, setState }) {
  const { t } = useTranslation();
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
        <span className="l">{t(current.label)}</span>
        <I.Chev />
      </button>
      {open && (
        <div className="dropdown" style={{ right: 0, left: "auto", minWidth: 240 }} onMouseDown={(e) => e.stopPropagation()}>
          <div className="heading">{t("Workspace")}</div>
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
                  <span>{t(w.label)}</span>
                  <span style={{ fontSize: 9.5, color: "var(--text-faint)", fontFamily: "var(--font-mono)", textTransform: "uppercase", letterSpacing: ".06em" }}>{t(w.sub)}</span>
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
