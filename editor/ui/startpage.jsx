/* Start Page flow — Recent Projects, New Project wizard, Loading, Project Properties.
 *
 * Gates app boot: app.jsx renders these full-viewport over the (always-mounting)
 * editor shell until a project is picked, then reveals it.
 *
 * Projects are REAL now, and they live OUTSIDE the repo — under the projects root
 * (~/Documents/webland/a-faraway-project by default, $ALAND_PROJECTS_ROOT to move it),
 * one folder per project holding a <name>.aland manifest. The recents list comes from
 * /editor-api/list-projects, New Project scaffolds a flat world through
 * /editor-api/new-world, and opening one reloads with ?project=<id> (see editor/src/
 * project.js — the runtime is scoped to a single world, so switching is a reload).
 *
 * World Size is fixed once a project exists: pick it at creation, since growing an
 * existing world needs tile renumbering that does not exist yet.
 *
 * Max/Min height IS real (B.setHeightEnvelope). It sets bounds.heightEncoding — the
 * genuine hard limit that brushes, noise and bakes all clamp at. Because that value is
 * the [0,1] storage denominator, changing it REWRITES every height tile so elevations
 * survive in metres, then reloads. There is no separate "authoring range" control: once
 * brush amplitude became absolute metres, bounds.verticalRange clamped nothing, so a
 * second ceiling knob could only mislead.
 */

import React, { useEffect, useRef, useState } from "react";
import { I } from "./icons.jsx";
import { useTranslation } from "react-i18next";
import { LANGUAGES, readLocale, rich, setLanguage, t as T, timeAgo, tn, tp } from "./i18n.js";
import { InfoTip, Seg, Slider } from "./leftrail.jsx";
import { TextureCompressionField } from "./texture-compression.jsx";
import { groupLabel, useHotkeys } from "./hotkey-ui.jsx";

// The loading screen's avatar badge as a build shows it (editor/src/compile.js AVATAR_SUPPORT). A
// product name and version, so it is not translated, the same as on the curtain itself.
const AVATAR_BADGE_PREVIEW = "supports a-loveable-avatar v0.1.0";

const START_LS_KEY = "aland.recentProjects";

/* Elevation slider bounds. Wide enough to cover anything from a hillside to trench-to-
 * summit — 24-bit storage means even the full span costs only ~1.2 mm of resolution, so
 * the limit here is what is plausible to author, not what is affordable to store. */
const VERT_CEIL_MAX = 9000;
const VERT_FLOOR_MIN = -11000;
/* Both elevation sliders share ONE range, and each stops at the other: the lowest cannot
 * rise to the highest, nor the highest drop to the lowest. */
const VERT_GAP = 10;

function readRecents() {
  try {
    const list = JSON.parse(localStorage.getItem(START_LS_KEY) || "[]");
    if (!Array.isArray(list)) return [];
    // Projects moved out of the repo, so a stored path of "examples/<name>" is now just
    // the id "<name>". Migrate in place rather than dropping the entry: a recents list
    // that silently empties itself on upgrade looks like lost work.
    return list.map((r) => (r && typeof r.path === "string" && r.path.indexOf("examples/") === 0)
      ? { ...r, path: r.path.slice("examples/".length), id: r.id || r.path.slice("examples/".length) }
      : r);
  } catch (e) { return []; }
}
function writeRecents(list) {
  try { localStorage.setItem(START_LS_KEY, JSON.stringify(list)); } catch (e) {}
}
function fmtWorld(world) { return world ? `${world[0]} × ${world[1]} m` : "—"; }
function fmtRange(vr) { return vr ? `${vr[0]} – ${vr[1]} m` : "—"; }
function slug(name) { return (name || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "untitled"; }

function liveBounds() {
  const B = window.ALandEditor;
  const mj = B && B.director && B.director.mapJson;
  return (mj && mj.bounds) || null;
}
function liveSchema() {
  const B = window.ALandEditor;
  const mj = B && B.director && B.director.mapJson;
  return (mj && mj.version) || null;
}
function liveMapUrl() {
  const B = window.ALandEditor;
  return (B && B.director && B.director.mapUrl) || null;
}

// Seed the list with the project this session actually has open, so the panel is never
// empty on first paint. /editor-api/list-projects replaces this a tick later with every
// world on disk.
function ensureSeed(list) {
  if (list.some((r) => r.real)) return list;
  const B = window.ALandEditor;
  const id = (B && B.projectId) || "test-world";
  const bounds = liveBounds();
  const seed = {
    id, name: id, path: id,
    lastOpened: Date.now(), world: bounds ? bounds.size : null,
    verticalRange: bounds ? (bounds.heightEncoding || bounds.verticalRange) : null,
    schema: liveSchema(), real: true,
  };
  return [seed, ...list];
}

/* ---------------------------------------------------------------------------- */

function StartPageModal({ onOpen, onNewProject }) {
  const { t } = useTranslation();
  const [recents, setRecents] = useState(() => ensureSeed(readRecents()));
  const [selectedId, setSelectedId] = useState(null);
  const [menu, setMenu] = useState(null); // { id, x, y } | null
  const [projectsRoot, setProjectsRoot] = useState(null);
  const [listError, setListError] = useState(null);
  const [importError, setImportError] = useState(null);
  const [importFolder, setImportFolder] = useState(false);   // in-app fallback picker open
  const [listTick, setListTick] = useState(0);   // bumped when Browse closes, to pick up imports
  const panelRef = useRef(null);

  useEffect(() => { writeRecents(recents); }, [recents]);
  useEffect(() => {
    if (!selectedId && recents.length) setSelectedId(recents[0].id);
  }, [recents, selectedId]);

  // Ground truth: every folder under the projects root that holds a map.json. localStorage alone could
  // offer worlds that had been deleted and miss ones created outside the editor (by
  // new-world.sh, say), so the server's list wins and localStorage only contributes
  // last-opened times.
  useEffect(() => {
    let dead = false;
    fetch("/editor-api/list-projects")
      .then((r) => (r.ok ? r.json() : r.text().then((t) => { throw new Error(t || `HTTP ${r.status}`); })))
      .then((res) => {
        if (dead || !res || !res.projects) return;
        setProjectsRoot(res.root || null);
        setRecents((prev) => {
          const seen = Object.create(null);
          prev.forEach((r) => { if (r.path) seen[String(r.path).replace(/^\/+/, "")] = r; });
          return res.projects.map((p) => {
            const old = seen[p.path];
            return {
              id: p.name, name: p.name, path: p.path, real: true, dir: p.dir, external: p.external,
              world: p.size, verticalRange: p.heightEncoding, schema: p.schema,
              baseHeight: p.baseHeight,
              // Prefer the locally-remembered open time; fall back to the file mtime so a
              // project made outside the editor still sorts sensibly.
              lastOpened: (old && old.lastOpened) || p.modified,
            };
          });
        });
      })
      // Falling back to localStorage is right, but doing it SILENTLY is not: a stale
      // recents list is indistinguishable from a live one, so a misconfigured projects
      // root or a dev server started before these endpoints existed just looks like
      // projects going missing. Say which it is.
      .catch((err) => { if (!dead) setListError(String((err && err.message) || err)); });
    return () => { dead = true; };
  }, [listTick]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e) => { if (e.key === "Escape") close(); };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("click", close); window.removeEventListener("keydown", onKey); };
  }, [menu]);

  const sorted = [...recents].sort((a, b) => (b.lastOpened || 0) - (a.lastOpened || 0));
  const selected = sorted.find((r) => r.id === selectedId) || sorted[0] || null;

  const openEntry = (entry) => {
    if (!entry) return;
    setRecents((prev) => prev.map((r) => (r.id === entry.id ? { ...r, lastOpened: Date.now() } : r)));
    onOpen(entry);
  };

  // Browse: ask the OS for a project file (.aland), register that folder in place, and
  // refresh the list. Where the dev server has no native dialog (no zenity/kdialog), fall
  // back to the in-app folder picker rather than doing nothing.
  const importDir = (dir, name) => {
    setImportError(null);
    return fetch("/editor-api/import-project", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dir, name }),
    })
      .then((r) => (r.ok ? r.json() : r.text().then((t) => { throw new Error(t || `HTTP ${r.status}`); })))
      .then((res) => { setSelectedId(res.id); setListTick((t) => t + 1); })
      .catch((err) => setImportError(String((err && err.message) || err)));
  };
  const browse = () => {
    setImportError(null);
    pickNative("aland", projectsRoot || "").then((res) => {
      if (res.unavailable) { setImportFolder(true); return; }
      if (!res.path) return;                       // cancelled
      const dir = res.path.replace(/\/[^/]*$/, "") || "/";
      const name = res.path.split("/").pop().replace(/\.aland$/i, "");
      return importDir(dir, name);
    }).catch((err) => setImportError(String((err && err.message) || err)));
  };

  const openMenu = (e, id) => {
    e.preventDefault();
    const r = panelRef.current ? panelRef.current.getBoundingClientRect() : { left: 0, top: 0 };
    setMenu({ id, x: e.clientX - r.left, y: e.clientY - r.top });
  };
  const removeRecent = () => {
    const id = menu && menu.id;
    setRecents((prev) => prev.filter((r) => r.id !== id));
    setMenu(null);
  };

  return (
    <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center" }}>
      <div ref={panelRef} className="modal" style={{ width: 820, height: 600, position: "relative" }}>
        <div className="mtitle">
          <div style={{ width: 9, height: 9, background: "var(--accent)", borderRadius: 2, transform: "rotate(45deg)" }} />
          <span className="t">{t("A Faraway Land — Start Page")}</span>
          <button className="x" title={sorted[0] ? `Open ${sorted[0].name}` : t("No recent projects")}
                  disabled={!sorted[0]} onClick={() => openEntry(sorted[0])}><I.Close /></button>
        </div>
        <div style={{ padding: "20px 22px", flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
          <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginBottom: 16 }}>{t("Terrain editor for real-time worlds")}</div>
          <div style={{ flex: 1, minHeight: 0, display: "grid", gridTemplateColumns: "1fr 260px", border: "1px solid var(--border-soft)", borderRadius: 4, overflow: "hidden" }}>
            <div style={{ minHeight: 0, display: "flex", flexDirection: "column" }}>
              <div style={{ fontSize: 9.5, textTransform: "uppercase", letterSpacing: ".08em", color: "var(--text-faint)", padding: "10px 14px", borderBottom: "1px solid var(--border-soft)", background: "var(--bg-panel-2)" }}>{t("Recent Projects")}</div>
              <div style={{ flex: 1, overflow: "auto", padding: 4 }}>
                {sorted.length === 0 && (
                  <div style={{ padding: 24, fontSize: 11.5, color: "var(--text-faint)", textAlign: "center" }}>{t("No recent projects yet.")}</div>
                )}
                {sorted.map((item) => {
                  const active = item.id === selected?.id;
                  return (
                    <div key={item.id} onClick={() => setSelectedId(item.id)} onDoubleClick={() => openEntry(item)}
                         onContextMenu={(e) => openMenu(e, item.id)}
                         style={{ display: "flex", alignItems: "baseline", gap: 10, height: 38, padding: "0 10px", borderRadius: 2, cursor: "pointer", position: "relative", background: active ? "var(--accent-soft)" : "transparent" }}>
                      {active && <div style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: 2, background: "var(--accent)" }} />}
                      <span style={{ fontSize: 12, color: "var(--text)", whiteSpace: "nowrap" }}>{item.name}</span>
                      {/* Only a project living OUTSIDE the projects root gets a path: for the rest it was
                          just the name again. */}
                      <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", flex: 1 }} title={item.dir || ""}>{item.external ? item.dir : ""}</span>
                      <span style={{ fontSize: 10, color: "var(--text-dim)", whiteSpace: "nowrap" }}>{timeAgo(item.lastOpened)}</span>
                    </div>
                  );
                })}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 14px", borderTop: "1px solid var(--border-soft)", background: "var(--bg-panel-2)" }}>
                <span style={{ fontSize: 9.5, color: "var(--text-faint)" }}>{t("Double-click a project to open it")}</span>
                <div style={{ flex: 1 }} />
                <button className="btn" onClick={browse} title={t("Find a project anywhere on this computer")}>{t("Browse…")}</button>
                <button className="btn" disabled={!selected} onClick={() => openEntry(selected)}>{t("Open")}</button>
                <button className="btn primary" onClick={onNewProject}>{t("New Project")}</button>
              </div>
            </div>
            <div style={{ borderLeft: "1px solid var(--border-soft)", background: "var(--bg-panel-2)", padding: 16, display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ fontSize: 9.5, textTransform: "uppercase", letterSpacing: ".08em", color: "var(--text-faint)" }}>{t("Details")}</div>
              {importError && (
                <div style={{ fontSize: 10, color: "var(--err, #d05a5a)", lineHeight: 1.5, background: "var(--bg-panel)", border: "1px solid var(--err, #d05a5a)", borderRadius: 3, padding: "6px 8px" }}>{importError}</div>
              )}
              {listError && (
                <div style={{ fontSize: 10, color: "var(--err, #d05a5a)", lineHeight: 1.5, background: "var(--bg-panel)", border: "1px solid var(--err, #d05a5a)", borderRadius: 3, padding: "6px 8px" }}>
                  {t("Couldn't read the project list — showing remembered projects, which may be out of date.")}
                  <div style={{ fontFamily: "var(--font-mono)", marginTop: 4, wordBreak: "break-all" }}>{listError}</div>
                  <div style={{ color: "var(--text-faint)", marginTop: 4 }}>{t("Needs the Vite dev server, restarted since the editor API changed.")}</div>
                </div>
              )}
              {selected ? (
                <>
                  <div>
                    <div style={{ fontSize: 13, color: "var(--text)" }}>{selected.name}</div>
                    <div style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)", marginTop: 3, wordBreak: "break-all" }}>
                      {projectsRoot ? `${projectsRoot}/${selected.path}` : selected.path}
                    </div>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8, fontSize: 11, color: "var(--text-dim)", borderTop: "1px solid var(--border-soft)", paddingTop: 12 }}>
                    <div style={{ display: "flex", justifyContent: "space-between" }}><span>{t("Last modified")}</span><span style={{ color: "var(--text)" }}>{timeAgo(selected.lastOpened)}</span></div>
                    <div style={{ display: "flex", justifyContent: "space-between" }}><span>{t("World size")}</span><span style={{ fontFamily: "var(--font-mono)", color: "var(--text)" }}>{fmtWorld(selected.world)}</span></div>
                    <div style={{ display: "flex", justifyContent: "space-between" }}><span>{t("Vertical range")}</span><span style={{ fontFamily: "var(--font-mono)", color: "var(--text)" }}>{fmtRange(selected.verticalRange)}</span></div>
                    <div style={{ display: "flex", justifyContent: "space-between" }}><span>{t("Schema")}</span><span style={{ fontFamily: "var(--font-mono)", color: "var(--text)" }}>{selected.schema || "—"}</span></div>
                  </div>
                </>
              ) : <div style={{ fontSize: 11, color: "var(--text-faint)" }}>{t("Select a project")}</div>}
            </div>
          </div>
        </div>
        {menu && (
          <div className="dropdown" style={{ position: "absolute", left: menu.x, top: menu.y, minWidth: 190 }} onClick={(e) => e.stopPropagation()}>
            <div className="row" onClick={removeRecent}><span className="label">{t("Remove from list")}</span></div>
            <div className="row" onClick={() => setMenu(null)}><span className="label">{t("Show in folder")}</span></div>
            <div className="sep" />
            <div style={{ fontSize: 9, color: "var(--text-faint)", padding: "2px 10px 0", fontFamily: "var(--font-mono)" }}>{t("Doesn't touch disk")}</div>
          </div>
        )}
        {importFolder && (
          <FolderPickerModal title={t("Find Project")} importMode confirmLabel={t("Import")} start={projectsRoot || ""}
                             onClose={() => setImportFolder(false)}
                             onPick={(dir, name) => { setImportFolder(false); importDir(dir, name); }} />
        )}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------------------- */

/* World extent is built from WORLD_STEP-metre tiles (new-world.py --tile-size), so a side
 * is at least one tile and a whole number of them. */
const WORLD_STEP = 256;
const WORLD_MAX = 65536;
function snapWorld(n) {
  if (!Number.isFinite(n)) return null;
  return Math.min(WORLD_MAX, Math.max(WORLD_STEP, Math.round(n / WORLD_STEP) * WORLD_STEP));
}

/* The operating system's own file dialog, opened by the dev server (which runs on this
 * machine). mode: "folder" | "aland". Resolves {path} (null if cancelled) or
 * {unavailable:true} when the server has no dialog program, so callers can fall back. */
function pickNative(mode, start) {
  return fetch(`/editor-api/pick-path?mode=${mode}&start=${encodeURIComponent(start || "")}`)
    .then((r) => {
      if (r.status === 501) return { unavailable: true };
      return r.ok ? r.json() : r.text().then((t) => { throw new Error(t || `HTTP ${r.status}`); });
    });
}

const FIELD_STYLE = { width: "100%", height: 26, padding: "0 8px", background: "var(--bg-panel-2)", border: "1px solid var(--border)", borderRadius: 3, color: "var(--text)", fontSize: 11.5, fontFamily: "inherit", boxSizing: "border-box" };

/* InfoTip (the small "i") lives in leftrail.jsx — the left rail uses it for tool hints. */

/* Free-typing size field. The draft is a STRING so the user can clear it and type a new
 * number without being snapped mid-keystroke; validation and rounding happen on blur
 * (or Enter), and an unusable draft reverts to the last good value. */
function WorldSizeField({ label, value, onCommit }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(String(value));
  const commit = () => {
    const n = snapWorld(parseFloat(draft));
    if (n === null) { setDraft(String(value)); return; }
    setDraft(String(n));
    onCommit(n);
  };
  const n = parseFloat(draft);
  const hint = !Number.isFinite(n) ? null
    : n < WORLD_STEP ? t("Minimum {m} m", { m: WORLD_STEP })
    : n > WORLD_MAX ? t("Maximum {m} m", { m: WORLD_MAX })
    : n % WORLD_STEP ? t("Will become {m} m", { m: snapWorld(n) }) : null;
  return (
    <div>
      <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 4 }}>{t(label)}</div>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <input type="text" inputMode="numeric" value={draft}
               onChange={(e) => setDraft(e.target.value.replace(/[^0-9.]/g, ""))}
               onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
               style={{ ...FIELD_STYLE, border: `1px solid ${hint ? "var(--warn, #c98a3a)" : "var(--border)"}`, fontFamily: "var(--font-mono)" }} />
        <span style={{ fontSize: 10, color: "var(--text-faint)" }}>m</span>
      </div>
      <div style={{ fontSize: 9.5, color: "var(--warn, #c98a3a)", marginTop: 3, minHeight: 12 }}>{hint || ""}</div>
    </div>
  );
}

/* Folder picker. A web page cannot be handed an absolute path by the browser, so this is
 * drawn here and fed by /editor-api/list-dirs.
 *
 * importMode: the folder chosen must itself be a world (hold a map.json), and a project
 * name field appears — the name it will carry in the list, defaulting to the folder's. */
function FolderPickerModal({ title, start, confirmLabel, importMode = false, onPick, onClose }) {
  const { t } = useTranslation();
  const [cwd, setCwd] = useState(null);       // last listing from the server
  const [typed, setTyped] = useState("");
  const [error, setError] = useState(null);
  const [name, setName] = useState("");
  const [nameEdited, setNameEdited] = useState(false);

  const go = (p) => {
    setError(null);
    fetch("/editor-api/list-dirs?path=" + encodeURIComponent(p || ""))
      .then((r) => (r.ok ? r.json() : r.text().then((t) => { throw new Error(t || `HTTP ${r.status}`); })))
      .then((res) => {
        setCwd(res); setTyped(res.path);
        if (!nameEdited) setName(res.path.split("/").filter(Boolean).pop() || "");
      })
      .catch((err) => setError(String((err && err.message) || err)));
  };
  useEffect(() => { go(start || ""); }, []);

  const canPick = cwd && (!importMode || cwd.isProject) && (!importMode || name.trim().length > 0);
  const crumb = { fontSize: 10.5, color: "var(--text-dim)" };
  return (
    <div className="scrim" style={{ zIndex: 50 }} onClick={onClose}>
      <div className="modal" style={{ width: 540, height: 480 }} onClick={(e) => e.stopPropagation()}>
        <div className="mtitle">
          <span className="t">{title}</span>
          <button className="x" onClick={onClose}><I.Close /></button>
        </div>
        <div style={{ padding: "12px 16px 8px", display: "flex", gap: 6 }}>
          <button className="btn" disabled={!cwd || !cwd.parent} title={t("Up one folder")} onClick={() => go(cwd.parent)}>↑</button>
          <button className="btn" disabled={!cwd} title={t("Home folder")} onClick={() => go(cwd.home)}>{t("Home")}</button>
          <input value={typed} onChange={(e) => setTyped(e.target.value)}
                 onKeyDown={(e) => { if (e.key === "Enter") go(typed); }}
                 style={{ ...FIELD_STYLE, fontFamily: "var(--font-mono)", flex: 1 }} spellCheck={false} />
        </div>
        <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "0 8px 8px" }}>
          {error && <div style={{ margin: 8, fontSize: 10, color: "var(--err, #d05a5a)", lineHeight: 1.5 }}>{error}</div>}
          {cwd && cwd.dirs.length === 0 && !error && <div style={{ padding: 24, ...crumb, textAlign: "center", color: "var(--text-faint)" }}>{t("No sub-folders here.")}</div>}
          {cwd && cwd.dirs.map((d) => (
            <div key={d.name} onClick={() => go(cwd.path.replace(/\/+$/, "") + "/" + d.name)}
                 style={{ padding: "6px 10px", cursor: "pointer", display: "flex", gap: 8, alignItems: "baseline", borderRadius: 2 }}
                 onMouseEnter={(e) => { e.currentTarget.style.background = "var(--accent-soft)"; }}
                 onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}>
              <span style={{ fontSize: 12, color: "var(--text)" }}>{d.name}</span>
              {d.isProject && <span style={{ fontSize: 9.5, color: "var(--accent)" }}>{t("world")}</span>}
            </div>
          ))}
        </div>
        {importMode && (
          <div style={{ padding: "8px 16px", borderTop: "1px solid var(--border-soft)" }}>
            <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 4 }}>{t("Project name")}</div>
            <input value={name} onChange={(e) => { setNameEdited(true); setName(e.target.value); }} style={FIELD_STYLE} />
            {cwd && !cwd.isProject && <div style={{ fontSize: 9.5, color: "var(--text-faint)", marginTop: 4 }}>{t("Open the world's own folder (the one holding map.json) to import it.")}</div>}
          </div>
        )}
        <div className="mfoot">
          <span className="hint" title={cwd ? cwd.path : ""} style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{cwd ? cwd.path : t("Reading folders…")}</span>
          <div className="grow" />
          <button className="btn" onClick={onClose}>{t("Cancel")}</button>
          <button className="btn primary" disabled={!canPick} onClick={() => onPick(cwd.path, name.trim())}>{confirmLabel || t("Select Folder")}</button>
        </div>
      </div>
    </div>
  );
}

// Sea level is a PROJECT setting (settings.water.seaLevelM in the .aland): one world-wide
// height that the ocean preview, Solve Water, shore bakes and the shoreline/water-depth
// layer masks all read. It used to be a Water-mode tool slider. null = the world has no sea.
function SeaLevelField({ value, onChange, min, max }) {
  const { t } = useTranslation();
  const on = value != null;
  const clamp = (x) => Math.max(min, Math.min(max, x));
  return (
    <div>
      <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--text-dim)", marginBottom: on ? 4 : 0, cursor: "pointer" }}>
        <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked ? clamp(0) : null)} />
        {t("This world has a sea")}
        <InfoTip>{t("The ocean's surface height in metres. Solve Water floods every coast open to the world's edge up to it, and shoreline / water-depth layer masks measure from it. Turn on Display water in the viewport's View menu to see it while you work.")}</InfoTip>
      </label>
      {on && <Slider label="Sea level" value={value} min={min} max={max} unit=" m" onChange={(x) => onChange(clamp(x))} />}
    </div>
  );
}

function NewProjectModal({ onCancel, onCreate }) {
  const { t } = useTranslation();
  const [name, setName] = useState("untitled-world");
  const [width, setWidth] = useState(4096);
  const [depth, setDepth] = useState(4096);
  const [ceiling, setCeiling] = useState(4000);
  // Default the floor BELOW sea level, not at it: the starting elevation can only range
  // within the envelope, so a floor of 0 would make it impossible to begin a world
  // underwater without first realising a different slider was gating it. -200 m is
  // enough to carve a real seabed without handing someone an abyss to climb out of;
  // the slider still reaches VERT_FLOOR_MIN for anyone who wants a trench.
  const [floor, setFloor] = useState(-200);
  // Shallow shoals: just under the waterline, so a new world opens as wadeable water
  // you raise islands out of. Far easier to react to than either a dry plain or a
  // kilometre of open ocean.
  const [baseHeight, setBaseHeight] = useState(-10);
  // 0 m: the shoals above start 10 m under it, so a new world opens as wadeable water.
  const [seaLevel, setSeaLevel] = useState(0);
  // How Compile Land ships this world's textures (Project Properties can change it later).
  const [texComp, setTexComp] = useState("balanced");
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  // The real folder this will create, so "Location" is somewhere you can actually go
  // look. Falls back to the bare id until the server answers.
  const [root, setRoot] = useState(null);
  useEffect(() => {
    let dead = false;
    fetch("/editor-api/list-projects")
      .then((r) => (r.ok ? r.json() : null))
      .then((res) => { if (!dead && res && res.root) setRoot(res.root); })
      .catch(() => {});
    return () => { dead = true; };
  }, []);
  const [parent, setParent] = useState(null);     // null = the projects root
  const [pickingFolder, setPickingFolder] = useState(false);
  const chooseFolder = () => {
    pickNative("folder", parent || root || "").then((res) => {
      if (res.unavailable) setPickingFolder(true);
      else if (res.path) setParent(res.path);
    }).catch(() => setPickingFolder(true));
  };
  const base = parent || root;
  const path = base ? `${base.replace(/\/+$/, "")}/${slug(name)}` : slug(name);
  const nameOk = name.trim().length > 0;
  const rangeOk = floor < ceiling;
  const baseOk = baseHeight >= floor && baseHeight <= ceiling;
  const canCreate = nameOk && rangeOk && baseOk && !busy;

  // Squeezing the envelope must not strand the starting elevation outside it — follow it
  // in rather than leaving the form in a state whose only cue is a disabled button.
  // The sea follows too: a level outside the envelope is one no terrain can ever meet.
  const setFloorClamped = (x) => { const v = Math.min(x, ceiling - VERT_GAP); setFloor(v); if (baseHeight < v) setBaseHeight(v); if (seaLevel != null && seaLevel < v) setSeaLevel(v); };
  const setCeilingClamped = (x) => { const v = Math.max(x, floor + VERT_GAP); setCeiling(v); if (baseHeight > v) setBaseHeight(v); if (seaLevel != null && seaLevel > v) setSeaLevel(v); };

  // Real scaffolding now: POST to the dev server, which shells out to
  // src/python/new-world.sh and writes a flat height + splat pyramid, materials and
  // map.json. Python rather than the browser because a big world is thousands of
  // tiles — 4 s there versus thousands of POSTs here.
  const create = () => {
    setAttempted(true);
    if (!canCreate) return;
    setError(null);
    setBusy(true);
    fetch("/editor-api/new-world", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: slug(name), title: name.trim(), size: width, depth,
        parent: parent && parent !== root ? parent : undefined,
        encLo: floor, encHi: ceiling, baseHeight,
        seaLevel: seaLevel == null ? undefined : seaLevel,
        textureCompression: texComp,
      }),
    })
      .then((r) => (r.ok ? r.json() : r.text().then((t) => { throw new Error(t); })))
      .then((res) => {
        onCreate({
          id: slug(name), name: name.trim(), path: res.path,
          lastOpened: Date.now(), world: [width, depth], verticalRange: [floor, ceiling],
          schema: liveSchema() || "0.1.0", real: true,
        });
      })
      .catch((err) => {
        setBusy(false);
        setError(String((err && err.message) || err));
      });
  };

  return (
    <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center" }}>
      <div className="modal" style={{ width: 460, height: "auto" }}>
        <div className="mtitle">
          <span className="t">{t("New Project")}</span>
          <button className="x" onClick={onCancel}><I.Close /></button>
        </div>
        <div className="mbody" style={{ padding: "18px 20px", display: "flex", flexDirection: "column", gap: 14 }}>
          <div>
            <div style={{ fontSize: 11, color: "var(--text-dim)", marginBottom: 4 }}>{t("Location")}</div>
            <div style={{ display: "flex", gap: 6 }}>
              <input value={path} readOnly title={path} style={{ ...FIELD_STYLE, flex: 1 }} />
              <button type="button" className="btn" onClick={chooseFolder} title={t("Choose the folder to create the project in")}>{t("Choose…")}</button>
            </div>
            <div style={{ fontSize: 9.5, color: "var(--text-faint)", marginTop: 4 }}>
              {t("A folder named after the project is created inside the chosen folder.")}
              {parent && <> <a href="#" onClick={(e) => { e.preventDefault(); setParent(null); }} style={{ color: "var(--accent)" }}>{t("Reset to default")}</a></>}
            </div>
          </div>
          <div>
            <div style={{ fontSize: 11, color: "var(--text-dim)", marginBottom: 4 }}>{t("Project Name")} <span style={{ color: "var(--danger)" }}>*</span></div>
            <input value={name} onChange={(e) => setName(e.target.value)}
                   style={{ width: "100%", height: 26, padding: "0 8px", background: "var(--bg-panel-2)", border: `1px solid ${attempted && !nameOk ? "var(--danger)" : "var(--border)"}`, borderRadius: 3, color: "var(--text)", fontSize: 12, fontFamily: "inherit", boxSizing: "border-box" }} />
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, borderTop: "1px solid var(--border-soft)", paddingTop: 12, marginTop: 2 }}>
            <span style={{ fontSize: 9.5, textTransform: "uppercase", letterSpacing: ".08em", color: "var(--text-faint)" }}>{t("World")}</span>
            <InfoTip>
              {t("The world's footprint in metres, built from square tiles of {step} m. That is why each side must be at least {step} m and a whole multiple of it — a value in between is rounded to the nearest one when you leave the field. The size is fixed once the project is created.", { step: WORLD_STEP })}
            </InfoTip>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <WorldSizeField label="Width" value={width} onCommit={setWidth} />
            <WorldSizeField label="Depth" value={depth} onCommit={setDepth} />
          </div>
          <Slider label="Highest possible elevation" value={ceiling} min={VERT_FLOOR_MIN} max={VERT_CEIL_MAX} unit=" m" onChange={setCeilingClamped} />
          <Slider label="Lowest possible elevation" value={floor} min={VERT_FLOOR_MIN} max={VERT_CEIL_MAX} unit=" m" onChange={setFloorClamped} />
          <Slider label="Starting elevation" value={baseHeight} min={floor} max={ceiling} unit=" m" onChange={setBaseHeight} />
          <SeaLevelField value={seaLevel} onChange={setSeaLevel} min={floor} max={ceiling} />
          <TextureCompressionField value={texComp} onChange={setTexComp} />
          {error && (
            <div style={{ fontSize: 10, color: "var(--err, #d05a5a)", lineHeight: 1.5, background: "var(--bg-panel-2)", border: "1px solid var(--err, #d05a5a)", borderRadius: 3, padding: "8px 10px" }}>
              {error}
            </div>
          )}
        </div>
        <div className="mfoot">
          <span className="hint">{
            busy ? t("Creating world…")
              : !nameOk && attempted ? t("Name your project")
              : !rangeOk ? t("Floor must be below ceiling")
              : !baseOk ? t("Starting height must sit between floor and ceiling")
              : ""
          }</span>
          <div className="grow" />
          <button className="btn" disabled={busy} onClick={onCancel}>{t("Cancel")}</button>
          <button className="btn primary" disabled={busy || (!canCreate && attempted)} onClick={create}>
            {busy ? t("Creating…") : t("Create")}
          </button>
        </div>
        {pickingFolder && (
          <FolderPickerModal title={t("Choose Location")} start={parent || root || ""} confirmLabel={t("Use This Folder")}
                             onClose={() => setPickingFolder(false)}
                             onPick={(dir) => { setParent(dir); setPickingFolder(false); }} />
        )}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------------------- */

const LOADING_STEP_LABELS = {
  scaffold: tn("Generating project folder"),
};

function LoadingScreen({ variant, project, onDone, onBack }) {
  const { t } = useTranslation();
  const [boot, setBoot] = useState(() => (window.ALandEditor && window.ALandEditor.director) ? { steps: [], error: null } : { steps: [], error: null });
  const [scaffoldDone, setScaffoldDone] = useState(variant !== "new");
  const doneFired = useRef(false);

  useEffect(() => {
    const B = window.ALandEditor;
    if (!B || !B.subscribeBoot) return;
    return B.subscribeBoot((state) => setBoot({ steps: state.steps, error: state.error }));
  }, []);

  useEffect(() => {
    if (variant !== "new") return;
    const t = setTimeout(() => setScaffoldDone(true), 650);
    return () => clearTimeout(t);
  }, [variant]);

  const steps = variant === "new"
    ? [{ key: "scaffold", label: LOADING_STEP_LABELS.scaffold, status: scaffoldDone ? "done" : "active" }, ...boot.steps]
    : boot.steps;
  const allDone = steps.length > 0 && steps.every((s) => s.status === "done");
  const failed = !!boot.error;
  const failedIdx = failed ? steps.findIndex((s) => s.key === boot.error.step) : -1;

  useEffect(() => {
    if (!allDone || failed || doneFired.current) return;
    doneFired.current = true;
    const t = setTimeout(() => onDone(project), 300);
    return () => clearTimeout(t);
  }, [allDone, failed]);

  const activeIdx = steps.findIndex((s) => s.status === "active");
  const doneCount = steps.filter((s) => s.status === "done").length;
  const pct = steps.length ? Math.round((doneCount / steps.length) * 100) : 0;
  // Never dereference `project` blindly. This screen is also reached WITHOUT a pick in
  // this page load (the ?project= auto-open after openProject navigates), and a throw
  // here happens during render — React unmounts the whole editor and you get a blank
  // page, which reads as "it didn't load" rather than "the loading screen crashed".
  const projName = (project && project.name) || (window.ALandEditor && window.ALandEditor.projectId) || "project";
  // The name lives in the title; there is deliberately no subtitle (it only repeated it).
  const title = failed ? t("Project failed to load") : variant === "new" ? t("Setting up {name}…", { name: projName }) : t("Loading {name}…", { name: projName });

  return (
    <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center" }}>
      <div className="bake-pop" style={{ width: 340 }}>
        <div className="bh">
          <div className="ic" style={failed ? { background: "rgba(196,122,114,.18)", color: "var(--danger)" } : undefined}>
            {failed ? "!" : <I.Mountain />}
          </div>
          <div className="t" style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={title}>{title}</div>
        </div>
        <div className="bb">
          <div className="bar"><div className="fill" style={{ width: pct + "%", background: failed ? "var(--danger)" : undefined }} /></div>
          <div className="steps">
            {steps.map((s, i) => {
              const st = s.status;
              const mark = st === "done" ? "✓" : st === "error" ? "!" : "·";
              return (
                <div key={s.key} className={`step ${st}`} style={st === "error" ? { color: "var(--danger)" } : undefined}>
                  <span className="mark">
                    {st === "active" ? <I.Spinner w={10} h={10} className="al-spinner" /> : mark}
                  </span>
                  <span>{t(s.label)}</span>
                </div>
              );
            })}
          </div>
          {failed && (
            <div style={{ marginTop: 8, fontSize: 9.5, color: "var(--danger)", fontFamily: "var(--font-mono)" }}>{boot.error.detail}</div>
          )}
        </div>
        <div className="bf">
          {!failed && <button className="btn" onClick={onBack}>{t("Cancel")}</button>}
          {failed && (
            <>
              <button className="btn" onClick={onBack}>{t("Back to Start Page")}</button>
              <button className="btn primary" onClick={() => window.location.reload()}>{t("Retry")}</button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------------------- */

// The credit lines a build would ship right now, from the live libraries (Compile reads the same
// fields from the saved sidecars; see compile.js creditsFor).
function liveCredits(B) {
  if (!B || !B.creditsFor) return [];
  const assets = (lib) => ({ assets: (lib && lib.getAssets) ? lib.getAssets() : [] });
  const mats = (B.getMaterials ? B.getMaterials() : []).map(m => ({ name: m.name, credit: m.credit }));
  return B.creditsFor({ objects: assets(B.objects), sounds: assets(B.sounds), cookies: assets(B.cookies) }, { materials: mats });
}

function ProjectPropertiesModal({ onClose }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const bounds = liveBounds();
  const ready = !!bounds;
  // Ceiling/Floor ARE the storage envelope (bounds.heightEncoding) — the real, hard
  // limit that noise, paint and every brush clamp at. There is deliberately no separate
  // "authoring range" control any more: it clamped nothing once brush amplitude moved to
  // absolute metres, so it was a knob wired to nothing while the actual ceiling sat
  // elsewhere. One number, and it means what it says.
  const encoding = (B && B.getHeightEncoding && B.getHeightEncoding()) || (bounds && bounds.heightEncoding) || [0, 220];
  const [ceiling, setCeiling] = useState(encoding[1]);
  const [floor, setFloor] = useState(encoding[0]);
  const sea0 = (B && B.getSeaLevel) ? B.getSeaLevel() : null;
  const [seaLevel, setSeaLevel] = useState(sea0);
  const [saving, setSaving] = useState(false);
  const [progress, setProgress] = useState(null);   // {frac, phase} while rewriting
  const [error, setError] = useState(null);
  const rangeOk = floor < ceiling;
  const changed = ceiling !== encoding[1] || floor !== encoding[0];
  const seaChanged = seaLevel !== sea0;

  // The loading screen's preview image (shipped by Compile; see runtime aland-loader.js).
  // A pick is STAGED like the other fields and only written on Apply: null = untouched,
  // "remove" = clear it, {dataUrl, ext} = a new file.
  // The display name (.aland `name`): staged like the rest, written on Apply. The folder never moves.
  const name0 = (B && B.projectName && B.projectName()) || (B && B.projectId) || "project";
  const [projNameIn, setProjNameIn] = useState(name0);
  const nameChanged = projNameIn.trim() !== name0;
  const projName = projNameIn.trim() || (B && B.projectId) || "project";
  const writeName = () => (nameChanged && B.setProjectName ? Promise.resolve(B.setProjectName(projNameIn)) : Promise.resolve());
  const cover0 = (B && B.loadingImage && B.loadingImage()) || null;
  const [coverPick, setCoverPick] = useState(null);
  const coverChanged = coverPick !== null;
  const coverShown = coverPick === "remove" ? null
    : coverPick ? coverPick.dataUrl
    : cover0 && B.projectUrl ? B.projectUrl(cover0) : null;
  const coverInput = useRef(null);
  const pickCover = (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!f) return;
    const ext = ({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" })[f.type];
    if (!ext) { setError(t("Loading image must be a JPEG, PNG or WebP")); return; }
    const r = new FileReader();
    r.onload = () => { setError(null); setCoverPick({ dataUrl: r.result, ext }); };
    r.readAsDataURL(f);
  };
  const writeCover = () => {
    if (!coverChanged) return Promise.resolve();
    if (coverPick === "remove") return B.setLoadingImage(null);
    return B.setLoadingImage(coverPick.dataUrl.slice(coverPick.dataUrl.indexOf(",") + 1), coverPick.ext);
  };

  // Two tabs: the world itself, and what a build shows while it loads. Both are staged and
  // written together on Apply, so switching tabs never loses an edit.
  const [propTab, setPropTab] = useState("general");
  // Terms of use + credits on the loading screen (settings.legal). Staged, written on Apply.
  const legal0 = (B && B.legal) ? B.legal() : { terms: "", agree: false, credits: false, extra: [] };
  const [terms, setTerms] = useState(legal0.terms);
  const [agree, setAgree] = useState(legal0.agree);
  const [showCredits, setShowCredits] = useState(legal0.credits);
  // Hand-written credit lines ({what, author, url}) for people who aren't in any library: a
  // collaborator, a tester, the music. Listed after the asset credits.
  const [extra, setExtra] = useState(legal0.extra || []);
  const setExtraRow = (i, k, v) => setExtra(rows => rows.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  const keptRows = (rows) => JSON.stringify(rows.filter(r => (r.what || "").trim() || (r.author || "").trim() || (r.url || "").trim())
    .map(r => ({ what: (r.what || "").trim(), author: (r.author || "").trim(), url: (r.url || "").trim() })));
  const legalChanged = terms.trim() !== legal0.terms || agree !== legal0.agree || showCredits !== legal0.credits ||
                       keptRows(extra) !== keptRows(legal0.extra || []);
  const writeLegal = () => (legalChanged && B.setLegal ? Promise.resolve(B.setLegal({ terms, agree, credits: showCredits, extra })) : Promise.resolve());
  const creditCount = React.useMemo(() => liveCredits(B).length, []);
  // The "supports a-loveable-avatar" badge in the loading screen's lower-left corner
  // (settings.visitors). Off unless switched on here. Staged, written on Apply.
  const badge0 = !!(B && B.visitors && B.visitors().badge);
  const [avatarBadge, setAvatarBadge] = useState(badge0);
  const badgeChanged = avatarBadge !== badge0;
  const writeBadge = () => (badgeChanged && B.setVisitors ? Promise.resolve(B.setVisitors({ badge: avatarBadge })) : Promise.resolve());
  // How Compile Land ships textures (settings.compression.textures). Staged, written on Apply;
  // it only changes what the NEXT compile produces.
  const texComp0 = (B && B.textureCompression) ? B.textureCompression() : "balanced";
  const [texComp, setTexComp] = useState(texComp0);
  const texCompChanged = texComp !== texComp0;
  const writeTexComp = () => (texCompChanged && B.setTextureCompression ? Promise.resolve(B.setTextureCompression(texComp)) : Promise.resolve());
  // "Encrypt object files" (settings.encryption). Staged, written on Apply; it only changes what the
  // NEXT compile produces. The key is made on first switch-on and kept (project-file.js).
  const encrypt0 = !!(B && B.assetEncryption && B.assetEncryption().on);
  const [encrypt, setEncrypt] = useState(encrypt0);
  const encryptChanged = encrypt !== encrypt0;
  const writeEncrypt = () => (encryptChanged && B.setAssetEncryption ? Promise.resolve(B.setAssetEncryption(encrypt)) : Promise.resolve());

  // 24-bit storage: a wider envelope buys headroom and pays in resolution. Showing the
  // tradeoff here is what makes "just pick something generous" an informed choice.
  const stepMm = ((ceiling - floor) / 16777215) * 1000;

  // Set when the range would cut into existing terrain. Holds the numbers needed to
  // decide, and turns the error into an explicit "do it anyway" rather than a wall.
  const [clip, setClip] = useState(null);

  const save = (allowClip) => {
    if (!ready || !rangeOk || saving) return;
    // Sea level applies live (nothing on disk to rewrite) and BEFORE the envelope, so it is
    // already in the .aland when an envelope change reloads the editor.
    if (seaChanged && B.setSeaLevel) B.setSeaLevel(seaLevel);
    if (!changed) {
      if (!coverChanged && !nameChanged && !legalChanged && !badgeChanged && !texCompChanged && !encryptChanged) { onClose(); return; }
      setSaving(true);
      writeName().then(writeCover).then(writeLegal).then(writeBadge).then(writeTexComp).then(writeEncrypt).then(onClose, (err) => { setSaving(false); setError(t("Could not save: {reason}", { reason: String((err && err.message) || err) })); });
      return;
    }
    if (!B.setHeightEnvelope) { setError(t("This build has no setHeightEnvelope — use src/python/reencode-height.sh")); return; }
    setError(null);
    if (!allowClip) setClip(null);
    setSaving(true);
    setProgress({ frac: 0, phase: "starting" });
    // Rewrites every height tile so elevations survive in metres, then reloads: the
    // in-memory caches (tiles, compositor base, journal, patch uniforms) are all
    // snapshots of disk truth, so a reload is simpler and safer than invalidating each.
    // The loading image goes first, so the reload cannot lose it.
    writeName().then(writeCover).then(writeLegal).then(writeBadge).then(writeTexComp).then(writeEncrypt)
      .then(() => B.setHeightEnvelope(floor, ceiling, (frac, phase) => setProgress({ frac, phase }), { allowClip: !!allowClip }))
      .then((res) => {
        if (res && res.changed) window.location.reload();
        else { setSaving(false); onClose(); }
      })
      .catch((err) => {
        setSaving(false);
        setProgress(null);
        if (err && err.clip) { setClip(err.clip); setError(null); }
        else setError(String((err && err.message) || err));
      });
  };

  return (
    <div className="scrim" onClick={saving ? undefined : onClose}>
      <div className="modal" style={{ width: 460, height: "auto" }} onClick={(e) => e.stopPropagation()}>
        <div className="mtitle">
          <div style={{ display: "grid", gridTemplateColumns: "repeat(2,4px)", gridTemplateRows: "repeat(2,4px)", gap: 2 }}>
            <div style={{ background: "var(--text-dim)", borderRadius: 1 }} /><div style={{ background: "var(--text-dim)", borderRadius: 1 }} />
            <div style={{ background: "var(--text-dim)", borderRadius: 1 }} /><div style={{ background: "var(--text-dim)", borderRadius: 1 }} />
          </div>
          <span className="t">{t("Project Properties")}</span>
          <button className="x" onClick={onClose}><I.Close /></button>
        </div>
        <div style={{ display: "flex", gap: 4, padding: "10px 20px 8px", borderBottom: "1px solid var(--border-soft)" }}>
          {[["general", t("General")], ["loading", t("Loading screen")]].map(([id, label]) => (
            <button key={id} className="btn sm" onClick={() => setPropTab(id)}
                    style={{ padding: "4px 12px", background: propTab === id ? "var(--accent,#6f8aa6)" : "var(--bg-panel-2)" }}>{label}</button>
          ))}
        </div>
        <div className="mbody" style={{ padding: "18px 20px", overflowY: "auto", display: "flex", flexDirection: "column", gap: 14 }}>
          {!ready && <p style={{ margin: 0, fontSize: 12, color: "var(--warn, #c98a3a)" }}>{t("Terrain isn't loaded yet — this opens once the project finishes loading.")}</p>}
          {propTab === "general" && <>
          <div style={{ fontSize: 9.5, textTransform: "uppercase", letterSpacing: ".08em", color: "var(--text-faint)" }}>{t("Name")}</div>
          <div>
            <input value={projNameIn} disabled={saving} maxLength={120} placeholder={B && B.projectId}
                   onChange={(e) => setProjNameIn(e.target.value)}
                   style={{ width: "100%", height: 26, padding: "0 8px", background: "var(--bg-app)", border: "1px solid var(--border)", borderRadius: 3, color: "var(--text)", fontSize: 12, boxSizing: "border-box" }} />
            <div style={{ fontSize: 9.5, color: "var(--text-faint)", marginTop: 4 }}>
              {rich("Shown on the loading screen and in the browser tab. The folder stays <code>{id}</code>.", { id: B && B.projectId })}
            </div>
          </div>
          <div style={{ fontSize: 9.5, textTransform: "uppercase", letterSpacing: ".08em", color: "var(--text-faint)" }}>{t("World")}</div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            {["Width", "Depth"].map((label, i) => (
              <div key={label}>
                <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 4 }}>{t(label)}</div>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input value={bounds ? bounds.size[i] : "—"} disabled
                         style={{ width: "100%", height: 26, padding: "0 8px", background: "var(--bg-app)", border: "1px solid var(--border)", borderRadius: 3, color: "var(--text-faint)", fontFamily: "var(--font-mono)", fontSize: 11.5, boxSizing: "border-box" }} />
                  <span style={{ fontSize: 10, color: "var(--text-faint)" }}>m</span>
                </div>
              </div>
            ))}
          </div>
          <div style={{ fontSize: 9.5, color: "var(--text-faint)", marginTop: -8 }}>{t("Fixed at creation — resizing an open world isn't supported yet.")}</div>
          <div style={{ fontSize: 9.5, textTransform: "uppercase", letterSpacing: ".08em", color: "var(--text-faint)" }}>{t("Elevation range")}</div>
          {/* Moving either slider invalidates a pending clip warning — it was computed
              against the previous target and would otherwise show stale numbers. */}
          <Slider label="Max height (ceiling)" value={ceiling} min={VERT_FLOOR_MIN} max={VERT_CEIL_MAX} unit=" m" onChange={(x) => { setClip(null); const v = Math.max(x, floor + VERT_GAP); setCeiling(v); if (seaLevel != null && seaLevel > v) setSeaLevel(v); }} />
          <div>
            <Slider label="Min height (floor)" value={floor} min={VERT_FLOOR_MIN} max={VERT_CEIL_MAX} unit=" m" onChange={(x) => { setClip(null); const v = Math.min(x, ceiling - VERT_GAP); setFloor(v); if (seaLevel != null && seaLevel < v) setSeaLevel(v); }} />
            <div style={{ fontSize: 9.5, color: "var(--text-faint)", marginTop: -2, lineHeight: 1.5 }}>
              {t("The real limit terrain can reach — brushes, noise and bakes all stop here. Below 0 authors terrain below sea level.")}
              <br />
              {rich("Storage precision <code>{mm} mm</code> per step", { mm: stepMm.toFixed(3) })}
              {stepMm > 5 ? " " + t("— unusually coarse; consider a narrower range.") : ""}
            </div>
          </div>
          <div style={{ fontSize: 9.5, textTransform: "uppercase", letterSpacing: ".08em", color: "var(--text-faint)" }}>{t("Water")}</div>
          <SeaLevelField value={seaLevel} onChange={setSeaLevel} min={Math.floor(floor)} max={Math.ceil(ceiling)} />
          <TextureCompressionField value={texComp} onChange={setTexComp} />
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button className={`btn sm ${encrypt ? "on" : ""}`} disabled={saving} onClick={() => setEncrypt(v => !v)}>{t("Encrypt object files")}</button>
            <InfoTip>{t("Compile Land stores every model and object texture in the build encrypted, so a file saved out of the build on its own can't be opened. The world decrypts them as it loads, with keys it carries. This keeps assets from being lifted out of a build casually; it is not copy protection, since anyone with the browser's developer tools can still get at them. The download stays about the same size and stays cached between compiles. An encrypted build must be served over https:// or from localhost.")}</InfoTip>
          </div>
          </>}
          {propTab === "loading" && <>
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 9.5, textTransform: "uppercase", letterSpacing: ".08em", color: "var(--text-faint)" }}>
            {t("Loading screen")}
            <InfoTip>{t("Shown while a compiled build loads, until the terrain, objects, roads and lighting have settled; then it offers Enter. With no image it is black with the project name. The image fills the window, so keep the subject near the middle.")}</InfoTip>
          </div>
          <div style={{ display: "flex", gap: 12, alignItems: "flex-end" }}>
            {/* The runtime's own two layouts, in miniature: image filling the frame with the
                name low, or black with the name in the middle. */}
            <div style={{ position: "relative", width: 192, aspectRatio: "16 / 9", flex: "none", background: "#000", borderRadius: 3, overflow: "hidden", border: "1px solid var(--border)",
                          backgroundImage: coverShown ? `url("${coverShown}")` : undefined, backgroundSize: "cover", backgroundPosition: "center" }}>
              <div style={{ position: "absolute", left: 6, right: 6, ...(coverShown ? { bottom: 8 } : { top: "50%", transform: "translateY(-50%)" }),
                            textAlign: "center", color: "#e8ecf1", fontSize: 12, fontWeight: 300, textShadow: "0 1px 4px rgba(0,0,0,.7)",
                            overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{projName}</div>
              {avatarBadge && (
                <div style={{ position: "absolute", left: 5, bottom: 4, padding: "1px 5px", borderRadius: 999, fontSize: 6.5, color: "#e8ecf1",
                              background: "rgba(255,255,255,.12)", opacity: .8, whiteSpace: "nowrap" }}>{AVATAR_BADGE_PREVIEW}</div>
              )}
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <input ref={coverInput} type="file" accept="image/jpeg,image/png,image/webp" style={{ display: "none" }} onChange={pickCover} />
              <button className="btn" disabled={saving} onClick={() => coverInput.current && coverInput.current.click()}>{coverShown ? t("Replace image…") : t("Choose image…")}</button>
              {coverShown && <button className="btn" disabled={saving} onClick={() => setCoverPick(cover0 ? "remove" : null)}>{t("Remove")}</button>}
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 10, color: "var(--text-dim)" }}>
            {t("Terms of use")}
            <InfoTip>{t("Shown from a link under Enter on the loading screen. Plain text; a blank line starts a new paragraph. Leave it empty for no terms. When visitors must agree, their browser remembers it in one small cookie holding only a fingerprint of the terms, so they aren't asked again until you change them.")}</InfoTip>
          </div>
          <textarea value={terms} disabled={saving} rows={5} maxLength={20000} onChange={(e) => setTerms(e.target.value)}
                    placeholder={t("No terms")}
                    style={{ width: "100%", padding: "6px 8px", marginTop: -8, background: "var(--bg-app)", border: "1px solid var(--border)", borderRadius: 3, color: "var(--text)", fontSize: 11.5, lineHeight: 1.5, resize: "vertical", boxSizing: "border-box", fontFamily: "inherit" }} />
          {terms.trim() && (
            <Seg label="Before Enter" value={agree ? "agree" : "notice"} onChange={(v) => setAgree(v === "agree")}
                 options={[{ value: "notice", label: "Notice only", title: "“By entering you agree to the Terms of use”" },
                           { value: "agree", label: "Must tick “I agree”", title: "Enter stays shut until the visitor ticks I agree" }]} />
          )}
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button className={`btn sm ${showCredits ? "on" : ""}`} disabled={saving} onClick={() => setShowCredits(v => !v)}>{t("Show credits")}</button>
            <InfoTip>{t("Lists every credited object, sound and material the build ships, grouped by author and source, then any lines you add here. Give an asset a credit in its Configure pane (Credit: author, source link, license).")}</InfoTip>
            <span style={{ fontSize: 9.5, color: "var(--text-faint)" }}>
              {tp("{count} line from your libraries", "{count} lines from your libraries", creditCount)}
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button className={`btn sm ${avatarBadge ? "on" : ""}`} disabled={saving} onClick={() => setAvatarBadge(v => !v)}>{t("Show avatar support badge")}</button>
            <InfoTip>{t("A small “supports a-loveable-avatar” note in the lower-left corner of the loading screen, so visitors know they can bring their own avatar from the extension's toolbar button. Every build has a seat for a visiting avatar either way; this only says so. The world never checks whether a visitor has the extension.")}</InfoTip>
          </div>
          {showCredits && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: -6 }}>
              {extra.map((r, i) => (
                <div key={i} style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1.4fr 22px", gap: 6, alignItems: "center" }}>
                  <input className="inp sm" style={{ width: "100%", minWidth: 0, boxSizing: "border-box" }} value={r.what || ""} disabled={saving} maxLength={200} placeholder={t("For (e.g. Music)")}
                         onChange={(e) => setExtraRow(i, "what", e.target.value)} />
                  <input className="inp sm" style={{ width: "100%", minWidth: 0, boxSizing: "border-box" }} value={r.author || ""} disabled={saving} maxLength={200} placeholder={t("Name")}
                         onChange={(e) => setExtraRow(i, "author", e.target.value)} />
                  <input className="inp sm" value={r.url || ""} disabled={saving} maxLength={500} placeholder="https://…"
                         onChange={(e) => setExtraRow(i, "url", e.target.value)} style={{ width: "100%", minWidth: 0, boxSizing: "border-box", fontFamily: "var(--font-mono)" }} />
                  <button className="btn sm" disabled={saving} title={t("Remove line")} aria-label={t("Remove line")}
                          onClick={() => setExtra(rows => rows.filter((_, j) => j !== i))} style={{ padding: 0, width: 22 }}><I.Close /></button>
                </div>
              ))}
              <div><button className="btn sm" disabled={saving || extra.length >= 200} onClick={() => setExtra(rows => [...rows, { what: "", author: "", url: "" }])}>{t("+ Add line")}</button></div>
            </div>
          )}
          </>}
          {changed && !saving && (
            <div style={{ fontSize: 10, color: "var(--warn, #c98a3a)", lineHeight: 1.5, background: "var(--bg-panel-2)", border: "1px solid var(--border)", borderRadius: 3, padding: "8px 10px" }}>{t("Applying rewrites every height tile so your terrain keeps its exact elevations, then reloads the editor. Existing hills do not move. Any unbaked edits are baked down first automatically, so nothing is lost.")}</div>
          )}
          {saving && progress && (
            <div>
              <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 4, fontFamily: "var(--font-mono)" }}>
                {progress.phase} — {Math.round((progress.frac || 0) * 100)}%
              </div>
              <div style={{ height: 4, background: "var(--bg-app)", borderRadius: 2, overflow: "hidden" }}>
                <div style={{ height: "100%", width: `${Math.round((progress.frac || 0) * 100)}%`, background: "var(--accent)", transition: "width .2s" }} />
              </div>
            </div>
          )}
          {error && (
            <div style={{ fontSize: 10, color: "var(--err, #d05a5a)", lineHeight: 1.5, background: "var(--bg-panel-2)", border: "1px solid var(--err, #d05a5a)", borderRadius: 3, padding: "8px 10px" }}>
              {error}
            </div>
          )}
          {clip && !saving && (
            <div style={{ fontSize: 10, color: "var(--text)", lineHeight: 1.6, background: "var(--bg-panel-2)", border: "1px solid var(--warn, #c98a3a)", borderRadius: 3, padding: "8px 10px" }}>
              <b style={{ color: "var(--warn, #c98a3a)" }}>{t("This will cut into your terrain.")}</b>
              <br />
              {rich("Your ground spans <code>{lo} – {hi} m</code>, outside the new {newLo} – {newHi} m range.", { lo: clip.lo.toFixed(1), hi: clip.hi.toFixed(1), newLo: clip.newLo, newHi: clip.newHi })}
              {clip.overPct > 0 && <> {rich("<code>{pct}%</code> of the map would flatten to {newHi} m (losing up to {lost} m of height).", { pct: clip.overPct.toFixed(2), newHi: clip.newHi, lost: (clip.hi - clip.newHi).toFixed(1) })}</>}
              {clip.underPct > 0 && <> {rich("<code>{pct}%</code> would rise to {newLo} m.", { pct: clip.underPct.toFixed(2), newLo: clip.newLo })}</>}
              <br />
              <span style={{ color: "var(--text-faint)" }}>{t("This cannot be undone — the flattened height is gone from the tiles.")}</span>
              <div style={{ marginTop: 8, display: "flex", gap: 8 }}>
                <button className="btn" onClick={() => save(true)}>{t("Flatten and apply")}</button>
                <button className="btn" onClick={() => setClip(null)}>{t("Cancel")}</button>
              </div>
            </div>
          )}
        </div>
        <div style={{ padding: "6px 20px", borderTop: "1px solid var(--border-soft)", display: "flex", justifyContent: "space-between", fontFamily: "var(--font-mono)", fontSize: 9.5, color: "var(--text-faint)" }}>
          <span>{t("schema {value}", { value: liveSchema() || "—" })}</span>
          <span>{liveMapUrl() || "—"}</span>
        </div>
        <div className="mfoot">
          <span className="hint">{
            !ready ? ""
              : !rangeOk ? t("Floor must be below ceiling")
              : saving ? t("Rewriting terrain — don't close this")
              : changed ? `${encoding[0]} – ${encoding[1]} m  →  ${floor} – ${ceiling} m`
              : seaChanged ? (seaLevel == null ? t("Sea removed") : t("Sea level {from}  →  {to} m", { from: sea0 == null ? t("none") : sea0 + " m", to: seaLevel }))
              : coverChanged ? (coverPick === "remove" ? t("Loading image removed") : t("New loading image"))
              : legalChanged ? t("Terms & credits changed")
              : badgeChanged ? (avatarBadge ? t("Avatar badge on") : t("Avatar badge off"))
              : texCompChanged ? t("Texture compression changed (applies to the next compile)")
              : t("No changes")
          }</span>
          <div className="grow" />
          <button className="btn" disabled={saving} onClick={onClose}>{t("Cancel")}</button>
          {/* Explicit () => save(false): passing `save` directly would hand React's click
              event in as allowClip, making every ordinary Apply a destructive one. */}
          <button className="btn primary" disabled={!ready || !rangeOk || saving} onClick={() => save(false)}>
            {(changed || seaChanged || coverChanged || nameChanged || legalChanged || badgeChanged) ? t("Apply") : t("Close")}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------------------- */

const notify = (n) => { if (window.ALandNotify) window.ALandNotify(n); };

// One row's key button. Click it, then press the new combination: Esc cancels, Backspace/Delete
// clears the binding. The editor's own key handler is told to stand down (setCapturing) so
// pressing ⌘S here binds ⌘S instead of saving.
function HotkeyCell({ id, hk, capturing, onCapture, onDone }) {
  const { t } = useTranslation();
  React.useEffect(() => {
    if (!capturing) return undefined;
    hk.setCapturing(true);
    const onKey = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      if (e.key === "Escape") { onDone(); return; }
      const bare = !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
      if (bare && (e.key === "Backspace" || e.key === "Delete")) { hk.setBinding(id, null); onDone(); return; }
      const c = hk.fromEvent(e);
      if (!c) return;   // a modifier on its own: keep waiting for the key it goes with
      const r = hk.setBinding(id, c);
      if (!r.ok) { notify({ kind: "warn", title: r.code === "fixed" ? T("{key} is a fixed key (Esc, Enter, Delete, Backspace, Space, F and WASD/QE do their own jobs).", { key: r.key }) : r.code === "browser" ? T("{key} belongs to the browser, so the editor can't use it.", { key: r.key }) : T(r.reason), detail: T("Press another key, or Esc to cancel.") }); return; }
      if (r.displaced.length) {
        const names = r.displaced.map((a) => T(a.label) + (a.scope ? " (" + T(a.group.replace("Tools · ", "")) + ")" : "")).join(", ");
        notify({ kind: "warn", title: T("{key} was used by {names}", { key: hk.format(c), names }), detail: T("That action is now unbound.") });
      }
      onDone();
    };
    const away = (e) => { if (!(e.target.closest && e.target.closest(".hk-key.capturing"))) onDone(); };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("mousedown", away, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("mousedown", away, true);
      hk.setCapturing(false);
    };
  }, [capturing, id]);
  const caps = hk.caps(id);
  return (
    <button className={`hk-key ${capturing ? "capturing" : ""}`}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={() => (capturing ? onDone() : onCapture())}
            title={capturing ? t("Press the new shortcut. Esc cancels, Backspace clears.") : t("Click to rebind")}>
      {capturing
        ? <span className="hk-none">{t("Press a key…")}</span>
        : caps.length
          ? <span className="hk-caps">{caps.map((c, i) => <kbd key={i}>{c}</kbd>)}</span>
          : <span className="hk-none">{t("Unbound")}</span>}
    </button>
  );
}

function HotkeysSection() {
  const { t } = useTranslation();
  const hk = useHotkeys();
  const [query, setQuery] = React.useState("");
  const [capturing, setCapturing] = React.useState(null);
  const [confirm, setConfirm] = React.useState(false);
  if (!hk) return <div className="pref-empty">{t("Hotkeys are not available here.")}</div>;
  const q = query.trim().toLowerCase();
  const rows = hk.actions().filter((a) => !q || (t(a.label) + " " + groupLabel(a.group, t) + " " + hk.label(a.id)).toLowerCase().indexOf(q) >= 0);
  const list = [];
  let last = null;
  rows.forEach((a) => {
    if (a.group !== last) { list.push(<div key={"g-" + a.group} className="hk-group">{groupLabel(a.group, t)}</div>); last = a.group; }
    list.push(
      <div key={a.id} className="hk-row">
        <span className="hk-label">{t(a.label)}</span>
        <HotkeyCell id={a.id} hk={hk} capturing={capturing === a.id}
                    onCapture={() => setCapturing(a.id)} onDone={() => setCapturing((c) => (c === a.id ? null : c))} />
        {hk.isDefault(a.id)
          ? <span />
          : <button className="hk-reset" title={t("Back to the default")} onClick={() => {
              const r = hk.resetAction(a.id);
              if (r.displaced.length) notify({ kind: "warn", title: t("Default restored"), detail: t("{names} lost that key.", { names: r.displaced.map((d) => t(d.label)).join(", ") }) });
            }}><I.Refresh /></button>}
      </div>
    );
  });
  return (
    <>
      <div className="pref-head" style={{ display: "flex", alignItems: "flex-end", gap: 12 }}>
        <div style={{ flex: 1 }}>
          <div className="pref-title">{t("Hotkeys")}</div>
          <div className="pref-sub">{t("Click a shortcut to rebind it. A key that is already taken moves to the action you pick.")}</div>
        </div>
        {confirm
          ? (
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <span className="pref-sub" style={{ margin: 0 }}>{t("Reset every shortcut?")}</span>
              <button className="btn primary" onClick={() => { hk.resetAll(); setConfirm(false); setCapturing(null); }}>{t("Reset")}</button>
              <button className="btn" onClick={() => setConfirm(false)}>{t("Cancel")}</button>
            </span>
          )
          : <button className="btn" onClick={() => setConfirm(true)}>{t("Reset all")}</button>}
      </div>
      <div className="pref-content" style={{ display: "flex", flexDirection: "column", minHeight: 0, flex: 1, paddingBottom: 8 }}>
        <input className="doc-search" placeholder={t("Search actions or keys")} value={query}
               onChange={(e) => setQuery(e.target.value)} style={{ margin: "0 0 10px" }} />
        <div className="hk-head"><span>{t("Action")}</span><span>{t("Shortcut")}</span><span /></div>
        <div className="hk-list">
          {list.length ? list : <div className="pref-empty" style={{ padding: 24 }}>{t("Nothing matches “{query}”", { query })}</div>}
        </div>
      </div>
    </>
  );
}

// Editor texture budget (editor/src/texture-budget.js): how large object maps may be on the
// GPU while editing. Builds and Compile Land always use the originals.
const TEXTURE_MODES = [
  { id: "preview",  label: tn("Preview"),  detail: tn("Objects 512 px. Lightest; enough to tell what is what.") },
  { id: "balanced", label: tn("Balanced"), detail: tn("Objects 1024 px.") },
  { id: "full",     label: tn("Full"),     detail: tn("Every texture at its own size. Heaviest.") },
];
function PerformanceSection() {
  const { t } = useTranslation();
  const TB = window.ALandTextureBudget;
  const loaded = TB ? TB.mode : "full";
  const [pick, setPick] = React.useState(() => { try { return localStorage.getItem("aland.editorTextures") || loaded; } catch (e) { return loaded; } });
  if (!TB) return <div className="pref-empty">{t("Not available here.")}</div>;
  return (
    <>
      <div className="pref-head">
        <div className="pref-title">{t("Editor textures")}</div>
        <div className="pref-sub">{t("How large object textures are while you edit. Compiled worlds always use the originals. Takes effect after a reload.")}</div>
      </div>
      <div className="pref-content">
        <div className="lang-list" role="listbox" aria-label={t("Editor textures")}>
          {TEXTURE_MODES.map((m) => (
            <button key={m.id} type="button" role="option" aria-selected={m.id === pick}
                    className={`lang-item ${m.id === pick ? "active" : ""}`}
                    onClick={() => { if (TB.set(m.id)) setPick(m.id); }}>
              <span>{t(m.label)} <span style={{ opacity: 0.6 }}>· {t(m.detail)}</span></span>
              {m.id === pick && <I.Check />}
            </button>
          ))}
        </div>
        {pick !== loaded && (
          <div style={{ marginTop: 12, display: "flex", alignItems: "center", gap: 10 }}>
            <span className="pref-sub" style={{ margin: 0 }}>{t("Save your work, then reload to apply.")}</span>
            <button className="btn" onClick={() => window.location.reload()}>{t("Reload")}</button>
          </div>
        )}
      </div>
    </>
  );
}

function PreferencesModal({ onClose }) {
  const { t } = useTranslation();
  const [section, setSection] = React.useState("language");
  const [lang, setLang] = React.useState(readLocale);
  const SECTIONS = [{ id: "language", label: tn("Language") }, { id: "hotkeys", label: tn("Hotkeys") }, { id: "performance", label: tn("Performance") }];
  const current = LANGUAGES.find((l) => l.code === lang) || LANGUAGES[0];
  return (
    <div className="scrim" onClick={onClose}>
      <div className="modal" style={{ width: 780, height: 640, maxWidth: "96vw", maxHeight: "94vh" }} onClick={(e) => e.stopPropagation()}>
        <div className="mtitle">
          <I.Cog />
          <span className="t">{t("Preferences")}</span>
          <button className="x" onClick={onClose}><I.Close /></button>
        </div>
        <div className="mbody" style={{ gridTemplateColumns: "180px 1fr" }}>
          <div className="nav">
            {SECTIONS.map((s) => (
              <button key={s.id} className={`nitem ${section === s.id ? "active" : ""}`} onClick={() => setSection(s.id)}>
                <span>{t(s.label)}</span>
              </button>
            ))}
          </div>
          <div className="pref-pane">
            {section === "language" && (
              <>
                <div className="pref-head">
                  <div className="pref-title">{t("Language")}</div>
                  <div className="pref-sub">{t("Choose the language used by the editor interface. Remembered in this browser.")}</div>
                </div>
                <div className="pref-content">
                  <div className="lang-list" role="listbox" aria-label={t("Language")}>
                    {LANGUAGES.map((l) => (
                      <button key={l.code} type="button" role="option" aria-selected={l.code === current.code}
                              className={`lang-item ${l.code === current.code ? "active" : ""}`}
                              onClick={() => { setLang(l.code); setLanguage(l.code); }}>
                        <span>{l.name}</span>
                        {l.code === current.code && <I.Check />}
                      </button>
                    ))}
                  </div>
                </div>
              </>
            )}
            {section === "hotkeys" && <HotkeysSection />}
            {section === "performance" && <PerformanceSection />}
          </div>
        </div>
        <div className="mfoot">
          <div className="grow" />
          <button className="btn" onClick={onClose}>{t("Close")}</button>
        </div>
      </div>
    </div>
  );
}

export { LoadingScreen, NewProjectModal, PreferencesModal, ProjectPropertiesModal, StartPageModal, readRecents, writeRecents };
