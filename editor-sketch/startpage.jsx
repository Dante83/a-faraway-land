/* Start Page flow — Recent Projects, New Project wizard, Loading, Project Properties.
 *
 * Gates app boot: app.jsx renders these full-viewport over the (always-mounting)
 * editor shell until a project is picked, then reveals it. Only one project is
 * actually real today (the hardcoded /examples/test-world load — see
 * layer-bridge.js B.onDirectorReady); "New Project" and additional recents are
 * UI-complete but mock-backed (no filesystem scaffolding yet), matching the design
 * handoff's brief. World Size is a display-only field once a project exists — no
 * live world-resize exists; Vertical Ceiling/Floor IS real (B.setVerticalRange).
 */

const START_LS_KEY = "aland.recentProjects";

function readRecents() {
  try {
    const list = JSON.parse(localStorage.getItem(START_LS_KEY) || "[]");
    return Array.isArray(list) ? list : [];
  } catch (e) { return []; }
}
function writeRecents(list) {
  try { localStorage.setItem(START_LS_KEY, JSON.stringify(list)); } catch (e) {}
}
function timeAgo(ms) {
  if (!ms) return "—";
  const d = Date.now() - ms;
  const units = [[31536000000, "year"], [2592000000, "month"], [604800000, "week"], [86400000, "day"], [3600000, "hour"], [60000, "minute"]];
  for (const [span, label] of units) {
    const n = Math.floor(d / span);
    if (n >= 1) return `${n} ${label}${n === 1 ? "" : "s"} ago`;
  }
  return "just now";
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

// The one real project always seeds the list — its world/vertical-range/schema fill
// in live once the director has actually parsed map.json (may be a tick behind boot).
function ensureSeed(list) {
  if (list.some((r) => r.real)) return list;
  const bounds = liveBounds();
  const seed = {
    id: "test-world", name: "test-world", path: "/examples/test-world",
    lastOpened: Date.now(), world: bounds ? bounds.size : null,
    verticalRange: bounds ? bounds.verticalRange : null, schema: liveSchema(), real: true,
  };
  return [seed, ...list];
}

/* ---------------------------------------------------------------------------- */

function StartPageModal({ onOpen, onNewProject }) {
  const [recents, setRecents] = useState(() => ensureSeed(readRecents()));
  const [selectedId, setSelectedId] = useState(null);
  const [menu, setMenu] = useState(null); // { id, x, y } | null
  const panelRef = useRef(null);

  useEffect(() => { writeRecents(recents); }, [recents]);
  useEffect(() => {
    if (!selectedId && recents.length) setSelectedId(recents[0].id);
  }, [recents, selectedId]);

  // The seed's world/verticalRange/schema may still be null if the modal mounted
  // before map.json finished parsing — patch them in the moment boot's first step lands.
  useEffect(() => {
    const B = window.ALandEditor;
    if (!B || !B.subscribeBoot) return;
    return B.subscribeBoot((boot) => {
      const mapDone = boot.steps.some((s) => s.key === "map" && s.status === "done");
      if (!mapDone) return;
      const bounds = liveBounds();
      if (!bounds) return;
      setRecents((prev) => prev.map((r) => (r.real && !r.world)
        ? { ...r, world: bounds.size, verticalRange: bounds.verticalRange, schema: liveSchema() }
        : r));
    });
  }, []);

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
          <span className="t">A-Land — Start Page</span>
          <button className="x" title={sorted[0] ? `Open ${sorted[0].name}` : "No recent projects"}
                  disabled={!sorted[0]} onClick={() => openEntry(sorted[0])}><I.Close /></button>
        </div>
        <div style={{ padding: "20px 22px", flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
          <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginBottom: 16 }}>Terrain editor for real-time worlds</div>
          <div style={{ flex: 1, minHeight: 0, display: "grid", gridTemplateColumns: "1fr 260px", border: "1px solid var(--border-soft)", borderRadius: 4, overflow: "hidden" }}>
            <div style={{ minHeight: 0, display: "flex", flexDirection: "column" }}>
              <div style={{ fontSize: 9.5, textTransform: "uppercase", letterSpacing: ".08em", color: "var(--text-faint)", padding: "10px 14px", borderBottom: "1px solid var(--border-soft)", background: "var(--bg-panel-2)" }}>Recent Projects</div>
              <div style={{ flex: 1, overflow: "auto", padding: 4 }}>
                {sorted.length === 0 && (
                  <div style={{ padding: 24, fontSize: 11.5, color: "var(--text-faint)", textAlign: "center" }}>No recent projects yet.</div>
                )}
                {sorted.map((item) => {
                  const active = item.id === selected?.id;
                  return (
                    <div key={item.id} onClick={() => setSelectedId(item.id)} onDoubleClick={() => openEntry(item)}
                         onContextMenu={(e) => openMenu(e, item.id)}
                         style={{ display: "flex", alignItems: "baseline", gap: 10, height: 38, padding: "0 10px", borderRadius: 2, cursor: "pointer", position: "relative", background: active ? "var(--accent-soft)" : "transparent" }}>
                      {active && <div style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: 2, background: "var(--accent)" }} />}
                      <span style={{ fontSize: 12, color: "var(--text)", whiteSpace: "nowrap" }}>{item.name}</span>
                      <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", flex: 1 }}>{item.path}</span>
                      <span style={{ fontSize: 10, color: "var(--text-dim)", whiteSpace: "nowrap" }}>{timeAgo(item.lastOpened)}</span>
                    </div>
                  );
                })}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 14px", borderTop: "1px solid var(--border-soft)", background: "var(--bg-panel-2)" }}>
                <div style={{ flex: 1 }} />
                <button className="btn" disabled={!selected} onClick={() => openEntry(selected)}>Open…</button>
                <button className="btn primary" onClick={onNewProject}>New Project</button>
              </div>
            </div>
            <div style={{ borderLeft: "1px solid var(--border-soft)", background: "var(--bg-panel-2)", padding: 16, display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ fontSize: 9.5, textTransform: "uppercase", letterSpacing: ".08em", color: "var(--text-faint)" }}>Details</div>
              {selected ? (
                <>
                  <div>
                    <div style={{ fontSize: 13, color: "var(--text)" }}>{selected.name}</div>
                    <div style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)", marginTop: 3, wordBreak: "break-all" }}>{selected.path}</div>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8, fontSize: 11, color: "var(--text-dim)", borderTop: "1px solid var(--border-soft)", paddingTop: 12 }}>
                    <div style={{ display: "flex", justifyContent: "space-between" }}><span>Last modified</span><span style={{ color: "var(--text)" }}>{timeAgo(selected.lastOpened)}</span></div>
                    <div style={{ display: "flex", justifyContent: "space-between" }}><span>World size</span><span style={{ fontFamily: "var(--font-mono)", color: "var(--text)" }}>{fmtWorld(selected.world)}</span></div>
                    <div style={{ display: "flex", justifyContent: "space-between" }}><span>Vertical range</span><span style={{ fontFamily: "var(--font-mono)", color: "var(--text)" }}>{fmtRange(selected.verticalRange)}</span></div>
                    <div style={{ display: "flex", justifyContent: "space-between" }}><span>Schema</span><span style={{ fontFamily: "var(--font-mono)", color: "var(--text)" }}>{selected.schema || "—"}</span></div>
                  </div>
                </>
              ) : <div style={{ fontSize: 11, color: "var(--text-faint)" }}>Select a project</div>}
            </div>
          </div>
        </div>
        {menu && (
          <div className="dropdown" style={{ position: "absolute", left: menu.x, top: menu.y, minWidth: 190 }} onClick={(e) => e.stopPropagation()}>
            <div className="row" onClick={removeRecent}><span className="label">Remove from list</span></div>
            <div className="row" onClick={() => setMenu(null)}><span className="label">Show in folder</span></div>
            <div className="sep" />
            <div style={{ fontSize: 9, color: "var(--text-faint)", padding: "2px 10px 0", fontFamily: "var(--font-mono)" }}>Doesn't touch disk</div>
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------------------- */

function NewProjectModal({ onCancel, onCreate }) {
  const [name, setName] = useState("untitled-world");
  const [width, setWidth] = useState(4096);
  const [depth, setDepth] = useState(4096);
  const [ceiling, setCeiling] = useState(220);
  const [floor, setFloor] = useState(-50);
  const [attempted, setAttempted] = useState(false);

  const path = `~/projects/aland/${slug(name)}`;
  const nameOk = name.trim().length > 0;
  const rangeOk = floor < ceiling;
  const canCreate = nameOk && rangeOk;

  const create = () => {
    setAttempted(true);
    if (!canCreate) return;
    onCreate({
      id: `${slug(name)}-${Date.now()}`, name: name.trim(), path,
      lastOpened: Date.now(), world: [width, depth], verticalRange: [floor, ceiling],
      schema: liveSchema() || "v?", real: false,
    });
  };

  return (
    <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center" }}>
      <div className="modal" style={{ width: 460, height: "auto" }}>
        <div className="mtitle">
          <span className="t">New Project</span>
          <button className="x" onClick={onCancel}><I.Close /></button>
        </div>
        <div className="mbody" style={{ padding: "18px 20px", display: "flex", flexDirection: "column", gap: 14 }}>
          <div>
            <div style={{ fontSize: 11, color: "var(--text-dim)", marginBottom: 4 }}>Location</div>
            <div style={{ display: "flex", gap: 6 }}>
              <input value={path} readOnly style={{ flex: 1, height: 26, padding: "0 8px", background: "var(--bg-panel-2)", border: "1px solid var(--border)", borderRadius: 3, color: "var(--text)", fontSize: 11.5, fontFamily: "inherit" }} />
              <button className="btn" disabled title="Folder picker coming soon">Browse</button>
            </div>
          </div>
          <div>
            <div style={{ fontSize: 11, color: "var(--text-dim)", marginBottom: 4 }}>Project Name <span style={{ color: "var(--danger)" }}>*</span></div>
            <input value={name} onChange={(e) => setName(e.target.value)}
                   style={{ width: "100%", height: 26, padding: "0 8px", background: "var(--bg-panel-2)", border: `1px solid ${attempted && !nameOk ? "var(--danger)" : "var(--border)"}`, borderRadius: 3, color: "var(--text)", fontSize: 12, fontFamily: "inherit", boxSizing: "border-box" }} />
          </div>
          <div style={{ fontSize: 9.5, textTransform: "uppercase", letterSpacing: ".08em", color: "var(--text-faint)", borderTop: "1px solid var(--border-soft)", paddingTop: 12, marginTop: 2 }}>World</div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            {[["Width", width, setWidth], ["Depth", depth, setDepth]].map(([label, val, set]) => (
              <div key={label}>
                <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 4 }}>{label}</div>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input type="number" min={64} step={64} value={val} onChange={(e) => set(Math.max(64, +e.target.value || 64))}
                         style={{ width: "100%", height: 26, padding: "0 8px", background: "var(--bg-panel-2)", border: "1px solid var(--border)", borderRadius: 3, color: "var(--text)", fontFamily: "var(--font-mono)", fontSize: 11.5, boxSizing: "border-box" }} />
                  <span style={{ fontSize: 10, color: "var(--text-faint)" }}>m</span>
                </div>
              </div>
            ))}
          </div>
          <Slider label="Vertical Ceiling (max height)" value={ceiling} min={10} max={2000} unit=" m" onChange={setCeiling} />
          <div>
            <Slider label="Vertical Floor (min height)" value={floor} min={-500} max={0} unit=" m" onChange={setFloor} />
            <div style={{ fontSize: 9.5, color: "var(--text-faint)", marginTop: -2 }}>Below 0 authors terrain below sea level.</div>
          </div>
        </div>
        <div className="mfoot">
          <span className="hint">{!nameOk && attempted ? "Name your project" : !rangeOk ? "Vertical floor must be below ceiling" : "Ready — Create adds it to the project"}</span>
          <div className="grow" />
          <button className="btn" onClick={onCancel}>Cancel</button>
          <button className="btn primary" disabled={!canCreate && attempted} onClick={create}>Create Project</button>
        </div>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------------------- */

const LOADING_STEP_LABELS = {
  scaffold: "Generating project folder",
};

function LoadingScreen({ variant, project, onDone, onBack }) {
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
  const title = failed ? "Project failed to load" : (variant === "new" ? "Setting up project…" : "Loading project…");
  const subtitle = failed
    ? `${project.name} · ${steps[failedIdx] ? steps[failedIdx].key + ".json" : ""}`
    : `${project.name} · ${variant === "new" ? "new" : "map.json"}`;

  return (
    <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center" }}>
      <div className="bake-pop" style={{ width: 340 }}>
        <div className="bh">
          <div className="ic" style={failed ? { background: "rgba(196,122,114,.18)", color: "var(--danger)" } : undefined}>
            {failed ? "!" : <I.Mountain />}
          </div>
          <div className="t">{title}<span className="s">{subtitle}</span></div>
        </div>
        <div className="bb">
          <div className="bar"><div className="fill" style={{ width: pct + "%", background: failed ? "var(--danger)" : undefined }} /></div>
          <div className="steps">
            {steps.map((s, i) => {
              const st = s.status;
              const mark = st === "done" ? "✓" : st === "active" ? "›" : st === "error" ? "!" : "·";
              return (
                <div key={s.key} className={`step ${st}`} style={st === "error" ? { color: "var(--danger)" } : undefined}>
                  <span className="mark">
                    {st === "active" ? <span style={{ display: "inline-block", animation: "al-spin 1s linear infinite" }}>{mark}</span> : mark}
                  </span>
                  <span>{s.label}</span>
                </div>
              );
            })}
          </div>
          {failed && (
            <div style={{ marginTop: 8, fontSize: 9.5, color: "var(--danger)", fontFamily: "var(--font-mono)" }}>{boot.error.detail}</div>
          )}
        </div>
        <div className="bf">
          {!failed && <button className="btn" onClick={onBack}>Cancel</button>}
          {failed && (
            <>
              <button className="btn" onClick={onBack}>Back to Start Page</button>
              <button className="btn primary" onClick={() => window.location.reload()}>Retry</button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------------------- */

function ProjectPropertiesModal({ onClose }) {
  const B = window.ALandEditor;
  const bounds = liveBounds();
  const ready = !!bounds;
  const [ceiling, setCeiling] = useState(bounds ? bounds.verticalRange[1] : 220);
  const [floor, setFloor] = useState(bounds ? bounds.verticalRange[0] : -50);
  const [saving, setSaving] = useState(false);
  const rangeOk = floor < ceiling;

  const save = () => {
    if (!ready || !rangeOk || saving || !B.setVerticalRange) return;
    setSaving(true);
    B.setVerticalRange(floor, ceiling).then(() => { setSaving(false); onClose(); });
  };

  return (
    <div className="scrim" onClick={onClose}>
      <div className="modal" style={{ width: 460, height: "auto" }} onClick={(e) => e.stopPropagation()}>
        <div className="mtitle">
          <div style={{ display: "grid", gridTemplateColumns: "repeat(2,4px)", gridTemplateRows: "repeat(2,4px)", gap: 2 }}>
            <div style={{ background: "var(--text-dim)", borderRadius: 1 }} /><div style={{ background: "var(--text-dim)", borderRadius: 1 }} />
            <div style={{ background: "var(--text-dim)", borderRadius: 1 }} /><div style={{ background: "var(--text-dim)", borderRadius: 1 }} />
          </div>
          <span className="t">Project Properties</span>
          <button className="x" onClick={onClose}><I.Close /></button>
        </div>
        <div className="mbody" style={{ padding: "18px 20px", display: "flex", flexDirection: "column", gap: 14 }}>
          {!ready && <p style={{ margin: 0, fontSize: 12, color: "var(--warn, #c98a3a)" }}>Terrain isn't loaded yet — this opens once the project finishes loading.</p>}
          <div style={{ fontSize: 9.5, textTransform: "uppercase", letterSpacing: ".08em", color: "var(--text-faint)" }}>World</div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            {["Width", "Depth"].map((label, i) => (
              <div key={label}>
                <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 4 }}>{label}</div>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input value={bounds ? bounds.size[i] : "—"} disabled
                         style={{ width: "100%", height: 26, padding: "0 8px", background: "var(--bg-app)", border: "1px solid var(--border)", borderRadius: 3, color: "var(--text-faint)", fontFamily: "var(--font-mono)", fontSize: 11.5, boxSizing: "border-box" }} />
                  <span style={{ fontSize: 10, color: "var(--text-faint)" }}>m</span>
                </div>
              </div>
            ))}
          </div>
          <div style={{ fontSize: 9.5, color: "var(--text-faint)", marginTop: -8 }}>Fixed at creation — resizing an open world isn't supported yet.</div>
          <Slider label="Vertical Ceiling (max height)" value={ceiling} min={10} max={2000} unit=" m" onChange={setCeiling} />
          <div>
            <Slider label="Vertical Floor (min height)" value={floor} min={-500} max={0} unit=" m" onChange={setFloor} />
            <div style={{ fontSize: 9.5, color: "var(--text-faint)", marginTop: -2 }}>Below 0 authors terrain below sea level.</div>
          </div>
        </div>
        <div style={{ padding: "6px 20px", borderTop: "1px solid var(--border-soft)", display: "flex", justifyContent: "space-between", fontFamily: "var(--font-mono)", fontSize: 9.5, color: "var(--text-faint)" }}>
          <span>schema {liveSchema() || "—"}</span>
          <span>{liveMapUrl() || "—"}</span>
        </div>
        <div className="mfoot">
          <span className="hint">{!ready ? "" : !rangeOk ? "Vertical floor must be below ceiling" : saving ? "Saving…" : "Changes apply to world bounds only"}</span>
          <div className="grow" />
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={!ready || !rangeOk || saving} onClick={save}>Save</button>
        </div>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------------------- */

function PreferencesModal({ onClose }) {
  return (
    <div className="scrim" onClick={onClose}>
      <div className="modal" style={{ width: 420, height: "auto" }} onClick={(e) => e.stopPropagation()}>
        <div className="mtitle">
          <I.Cog />
          <span className="t">Preferences</span>
          <button className="x" onClick={onClose}><I.Close /></button>
        </div>
        <div className="mbody" style={{ padding: "24px 20px", display: "flex", alignItems: "center", justifyContent: "center", minHeight: 100 }}>
          <span style={{ fontSize: 12, color: "var(--text-faint)" }}>Nothing here yet — settings are coming in a future pass.</span>
        </div>
        <div className="mfoot">
          <div className="grow" />
          <button className="btn" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}
