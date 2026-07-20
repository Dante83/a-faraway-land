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

const START_LS_KEY = "aland.recentProjects";

/* Elevation slider bounds. Wide enough to cover anything from a hillside to trench-to-
 * summit — 24-bit storage means even the full span costs only ~1.2 mm of resolution, so
 * the limit here is what is plausible to author, not what is affordable to store. */
const VERT_CEIL_MAX = 9000;
const VERT_FLOOR_MIN = -11000;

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

/* Browse — every world on disk, re-read at open time.
 *
 * Distinct from the recents list, which is fetched once when the Start Page mounts:
 * a world scaffolded from the CLI (or in another tab) while this page sat open would
 * not be there. Browse always asks the server again, so it is the answer to "I made
 * one and cannot see it". It also filters, which matters once you have more worlds
 * than fit the panel.
 */
function BrowseModal({ onPick, onClose }) {
  const [projects, setProjects] = useState(null);   // null = loading
  const [root, setRoot] = useState(null);           // absolute projects root, from the server
  const [error, setError] = useState(null);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(null);

  useEffect(() => {
    let dead = false;
    fetch("/editor-api/list-projects")
      .then((r) => (r.ok ? r.json() : r.text().then((t) => { throw new Error(t || `HTTP ${r.status}`); })))
      .then((res) => { if (!dead) { setProjects(res.projects || []); setRoot(res.root || null); } })
      .catch((err) => { if (!dead) { setProjects([]); setError(String((err && err.message) || err)); } });
    return () => { dead = true; };
  }, []);

  const list = (projects || []).filter((p) => !q || p.name.toLowerCase().includes(q.toLowerCase()));

  return (
    <div className="scrim" onClick={onClose}>
      <div className="modal" style={{ width: 560, height: 440 }} onClick={(e) => e.stopPropagation()}>
        <div className="mtitle">
          <span className="t">Browse Projects</span>
          <button className="x" onClick={onClose}><I.Close /></button>
        </div>
        <div style={{ padding: "12px 16px 8px" }}>
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter by name…"
                 style={{ width: "100%", height: 28, padding: "0 8px", background: "var(--bg-panel-2)", border: "1px solid var(--border)", borderRadius: 3, color: "var(--text)", fontSize: 11.5, boxSizing: "border-box", fontFamily: "inherit" }} />
        </div>
        <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "0 8px 8px" }}>
          {projects === null && <div style={{ padding: 24, fontSize: 11.5, color: "var(--text-faint)", textAlign: "center" }}>Reading projects…</div>}
          {error && (
            <div style={{ margin: 8, fontSize: 10, color: "var(--err, #d05a5a)", lineHeight: 1.5, background: "var(--bg-panel-2)", border: "1px solid var(--err, #d05a5a)", borderRadius: 3, padding: "8px 10px" }}>
              Couldn't read the project list: {error}
              <br />
              <span style={{ color: "var(--text-faint)" }}>This needs the Vite dev server — and a restart if it was running before the editor API was added.</span>
            </div>
          )}
          {projects !== null && !error && list.length === 0 && (
            <div style={{ padding: 24, fontSize: 11.5, color: "var(--text-faint)", textAlign: "center" }}>
              {q ? `No project matches "${q}".` : "No projects here yet."}
              {!q && root && <div style={{ fontFamily: "var(--font-mono)", fontSize: 9.5, marginTop: 6 }}>{root}</div>}
            </div>
          )}
          {list.map((p) => (
            <div key={p.path} onClick={() => setSel(p.path)} onDoubleClick={() => onPick(p)}
                 style={{ padding: "8px 10px", borderRadius: 2, cursor: "pointer", background: sel === p.path ? "var(--accent-soft)" : "transparent" }}>
              <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
                <span style={{ fontSize: 12, color: "var(--text)" }}>{p.name}</span>
                <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)", flex: 1, overflow: "hidden", textOverflow: "ellipsis" }} title={p.dir || p.path}>{p.dir || p.path}</span>
                <span style={{ fontSize: 10, color: "var(--text-dim)" }}>{timeAgo(p.modified)}</span>
              </div>
              <div style={{ fontFamily: "var(--font-mono)", fontSize: 9.5, color: "var(--text-faint)", marginTop: 2 }}>
                {fmtWorld(p.size)} · {fmtRange(p.heightEncoding)}
                {p.baseHeight != null ? ` · starts ${p.baseHeight} m` : ""}
                {p.manifest === false ? " · no project file yet" : ""}
              </div>
            </div>
          ))}
        </div>
        <div className="mfoot">
          <span className="hint" title={root || ""} style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {list.length} project{list.length === 1 ? "" : "s"}{root ? ` in ${root}` : ""}
          </span>
          <div className="grow" />
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={!sel}
                  onClick={() => onPick(list.find((p) => p.path === sel))}>Open</button>
        </div>
      </div>
    </div>
  );
}

function StartPageModal({ onOpen, onNewProject }) {
  const [recents, setRecents] = useState(() => ensureSeed(readRecents()));
  const [selectedId, setSelectedId] = useState(null);
  const [menu, setMenu] = useState(null); // { id, x, y } | null
  const [projectsRoot, setProjectsRoot] = useState(null);
  const [listError, setListError] = useState(null);
  const [browsing, setBrowsing] = useState(false);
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
              id: p.name, name: p.name, path: p.path, real: true,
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
                <span style={{ fontSize: 9.5, color: "var(--text-faint)" }}>Double-click a project to open it</span>
                <div style={{ flex: 1 }} />
                <button className="btn" onClick={() => setBrowsing(true)}>Browse…</button>
                <button className="btn" disabled={!selected} onClick={() => openEntry(selected)}>Open</button>
                <button className="btn primary" onClick={onNewProject}>New Project</button>
              </div>
            </div>
            <div style={{ borderLeft: "1px solid var(--border-soft)", background: "var(--bg-panel-2)", padding: 16, display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ fontSize: 9.5, textTransform: "uppercase", letterSpacing: ".08em", color: "var(--text-faint)" }}>Details</div>
              {listError && (
                <div style={{ fontSize: 10, color: "var(--err, #d05a5a)", lineHeight: 1.5, background: "var(--bg-panel)", border: "1px solid var(--err, #d05a5a)", borderRadius: 3, padding: "6px 8px" }}>
                  Couldn't read the project list — showing remembered projects, which may be out of date.
                  <div style={{ fontFamily: "var(--font-mono)", marginTop: 4, wordBreak: "break-all" }}>{listError}</div>
                  <div style={{ color: "var(--text-faint)", marginTop: 4 }}>Needs the Vite dev server, restarted since the editor API changed.</div>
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
        {browsing && (
          <BrowseModal
            onClose={() => setBrowsing(false)}
            onPick={(p) => {
              if (!p) return;
              setBrowsing(false);
              openEntry({ id: p.name, name: p.name, path: p.path, real: true,
                          world: p.size, verticalRange: p.heightEncoding, schema: p.schema });
            }}
          />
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
  const path = root ? `${root}/${slug(name)}` : slug(name);
  const nameOk = name.trim().length > 0;
  const rangeOk = floor < ceiling;
  const baseOk = baseHeight >= floor && baseHeight <= ceiling;
  const canCreate = nameOk && rangeOk && baseOk && !busy;

  const stepMm = ((ceiling - floor) / 16777215) * 1000;

  // Squeezing the envelope must not strand the starting elevation outside it — follow it
  // in rather than leaving the form in a state whose only cue is a disabled button.
  const setFloorClamped = (v) => { setFloor(v); if (baseHeight < v) setBaseHeight(v); };
  const setCeilingClamped = (v) => { setCeiling(v); if (baseHeight > v) setBaseHeight(v); };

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
        name: slug(name), size: width, depth,
        encLo: floor, encHi: ceiling, baseHeight,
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
          <span className="t">New Project</span>
          <button className="x" onClick={onCancel}><I.Close /></button>
        </div>
        <div className="mbody" style={{ padding: "18px 20px", display: "flex", flexDirection: "column", gap: 14 }}>
          <div>
            <div style={{ fontSize: 11, color: "var(--text-dim)", marginBottom: 4 }}>Location</div>
            {/* No folder picker: worlds live under the projects root and the name decides
                the folder, so a Browse button here could only ever be decorative. */}
            <input value={path} readOnly style={{ width: "100%", height: 26, padding: "0 8px", background: "var(--bg-panel-2)", border: "1px solid var(--border)", borderRadius: 3, color: "var(--text)", fontSize: 11.5, fontFamily: "inherit", boxSizing: "border-box" }} />
            <div style={{ fontSize: 9.5, color: "var(--text-faint)", marginTop: 4 }}>Derived from the project name. Created fresh — an existing folder is never reused.</div>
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
          <Slider label="Highest possible elevation" value={ceiling} min={10} max={VERT_CEIL_MAX} unit=" m" onChange={setCeilingClamped} />
          <div>
            <Slider label="Lowest possible elevation" value={floor} min={VERT_FLOOR_MIN} max={0} unit=" m" onChange={setFloorClamped} />
            <div style={{ fontSize: 9.5, color: "var(--text-faint)", marginTop: -2, lineHeight: 1.5 }}>
              The hard limits terrain can ever reach — brushes, noise and bakes all stop here.
              Pick generously: storage costs only <span style={{ fontFamily: "var(--font-mono)" }}>{stepMm.toFixed(3)} mm</span> of
              precision, and widening it later means rewriting every tile.
            </div>
          </div>
          <div>
            <Slider label="Starting elevation" value={baseHeight} min={floor} max={ceiling} unit=" m" onChange={setBaseHeight} />
            <div style={{ fontSize: 9.5, color: "var(--text-faint)", marginTop: -2, lineHeight: 1.5 }}>
              {baseHeight < 0
                ? <>The world starts flat at <span style={{ fontFamily: "var(--font-mono)" }}>{baseHeight} m</span> — {Math.abs(baseHeight)} m
                   below sea level. {Math.abs(baseHeight) <= 30 ? "Shallow shoals to raise islands out of." : "Open seabed to raise islands out of."}</>
                : baseHeight === 0
                  ? <>The world starts flat at sea level. Drag below 0 to begin submerged instead.</>
                  : <>The world starts flat at <span style={{ fontFamily: "var(--font-mono)" }}>{baseHeight} m</span> — a plateau
                     to carve valleys into.</>}
            </div>
          </div>
          {error && (
            <div style={{ fontSize: 10, color: "var(--err, #d05a5a)", lineHeight: 1.5, background: "var(--bg-panel-2)", border: "1px solid var(--err, #d05a5a)", borderRadius: 3, padding: "8px 10px" }}>
              {error}
            </div>
          )}
        </div>
        <div className="mfoot">
          <span className="hint">{
            busy ? "Creating world…"
              : !nameOk && attempted ? "Name your project"
              : !rangeOk ? "Floor must be below ceiling"
              : !baseOk ? "Starting height must sit between floor and ceiling"
              : `Creates ${path} — flat at ${baseHeight} m`
          }</span>
          <div className="grow" />
          <button className="btn" disabled={busy} onClick={onCancel}>Cancel</button>
          <button className="btn primary" disabled={busy || (!canCreate && attempted)} onClick={create}>
            {busy ? "Creating…" : "Create"}
          </button>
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
  // Never dereference `project` blindly. This screen is also reached WITHOUT a pick in
  // this page load (the ?project= auto-open after openProject navigates), and a throw
  // here happens during render — React unmounts the whole editor and you get a blank
  // page, which reads as "it didn't load" rather than "the loading screen crashed".
  const projName = (project && project.name) || (window.ALandEditor && window.ALandEditor.projectId) || "project";
  const subtitle = failed
    ? `${projName} · ${steps[failedIdx] ? steps[failedIdx].key : ""}`
    : `${projName} · ${variant === "new" ? "new" : "map.json"}`;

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
  // Ceiling/Floor ARE the storage envelope (bounds.heightEncoding) — the real, hard
  // limit that noise, paint and every brush clamp at. There is deliberately no separate
  // "authoring range" control any more: it clamped nothing once brush amplitude moved to
  // absolute metres, so it was a knob wired to nothing while the actual ceiling sat
  // elsewhere. One number, and it means what it says.
  const encoding = (B && B.getHeightEncoding && B.getHeightEncoding()) || (bounds && bounds.heightEncoding) || [0, 220];
  const [ceiling, setCeiling] = useState(encoding[1]);
  const [floor, setFloor] = useState(encoding[0]);
  const [saving, setSaving] = useState(false);
  const [progress, setProgress] = useState(null);   // {frac, phase} while rewriting
  const [error, setError] = useState(null);
  const rangeOk = floor < ceiling;
  const changed = ceiling !== encoding[1] || floor !== encoding[0];

  // 24-bit storage: a wider envelope buys headroom and pays in resolution. Showing the
  // tradeoff here is what makes "just pick something generous" an informed choice.
  const stepMm = ((ceiling - floor) / 16777215) * 1000;

  // Set when the range would cut into existing terrain. Holds the numbers needed to
  // decide, and turns the error into an explicit "do it anyway" rather than a wall.
  const [clip, setClip] = useState(null);

  const save = (allowClip) => {
    if (!ready || !rangeOk || saving) return;
    if (!changed) { onClose(); return; }
    if (!B.setHeightEnvelope) { setError("This build has no setHeightEnvelope — use src/python/reencode-height.sh"); return; }
    setError(null);
    if (!allowClip) setClip(null);
    setSaving(true);
    setProgress({ frac: 0, phase: "starting" });
    // Rewrites every height tile so elevations survive in metres, then reloads: the
    // in-memory caches (tiles, compositor base, journal, patch uniforms) are all
    // snapshots of disk truth, so a reload is simpler and safer than invalidating each.
    B.setHeightEnvelope(floor, ceiling, (frac, phase) => setProgress({ frac, phase }), { allowClip: !!allowClip })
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
          <div style={{ fontSize: 9.5, textTransform: "uppercase", letterSpacing: ".08em", color: "var(--text-faint)" }}>Elevation range</div>
          {/* Moving either slider invalidates a pending clip warning — it was computed
              against the previous target and would otherwise show stale numbers. */}
          <Slider label="Max height (ceiling)" value={ceiling} min={10} max={VERT_CEIL_MAX} unit=" m" onChange={(x) => { setClip(null); setCeiling(x); }} />
          <div>
            <Slider label="Min height (floor)" value={floor} min={VERT_FLOOR_MIN} max={0} unit=" m" onChange={(x) => { setClip(null); setFloor(x); }} />
            <div style={{ fontSize: 9.5, color: "var(--text-faint)", marginTop: -2, lineHeight: 1.5 }}>
              The real limit terrain can reach — brushes, noise and bakes all stop here.
              Below 0 authors terrain below sea level.
              <br />
              Storage precision <span style={{ fontFamily: "var(--font-mono)" }}>{stepMm.toFixed(3)} mm</span> per step
              {stepMm > 5 ? " — unusually coarse; consider a narrower range." : ""}
            </div>
          </div>
          {changed && !saving && (
            <div style={{ fontSize: 10, color: "var(--warn, #c98a3a)", lineHeight: 1.5, background: "var(--bg-panel-2)", border: "1px solid var(--border)", borderRadius: 3, padding: "8px 10px" }}>
              Applying rewrites every height tile so your terrain keeps its exact elevations,
              then reloads the editor. Existing hills do not move. Any unbaked edits are baked
              down first automatically, so nothing is lost.
            </div>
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
              <b style={{ color: "var(--warn, #c98a3a)" }}>This will cut into your terrain.</b>
              <br />
              Your ground spans <span style={{ fontFamily: "var(--font-mono)" }}>{clip.lo.toFixed(1)} – {clip.hi.toFixed(1)} m</span>,
              outside the new {clip.newLo} – {clip.newHi} m range.
              {clip.overPct > 0 && <> <span style={{ fontFamily: "var(--font-mono)" }}>{clip.overPct.toFixed(2)}%</span> of the map
                would flatten to {clip.newHi} m (losing up to {(clip.hi - clip.newHi).toFixed(1)} m of height).</>}
              {clip.underPct > 0 && <> <span style={{ fontFamily: "var(--font-mono)" }}>{clip.underPct.toFixed(2)}%</span> would
                rise to {clip.newLo} m.</>}
              <br />
              <span style={{ color: "var(--text-faint)" }}>This cannot be undone — the flattened height is gone from the tiles.</span>
              <div style={{ marginTop: 8, display: "flex", gap: 8 }}>
                <button className="btn" onClick={() => save(true)}>Flatten and apply</button>
                <button className="btn" onClick={() => setClip(null)}>Cancel</button>
              </div>
            </div>
          )}
        </div>
        <div style={{ padding: "6px 20px", borderTop: "1px solid var(--border-soft)", display: "flex", justifyContent: "space-between", fontFamily: "var(--font-mono)", fontSize: 9.5, color: "var(--text-faint)" }}>
          <span>schema {liveSchema() || "—"}</span>
          <span>{liveMapUrl() || "—"}</span>
        </div>
        <div className="mfoot">
          <span className="hint">{
            !ready ? ""
              : !rangeOk ? "Floor must be below ceiling"
              : saving ? "Rewriting terrain — don't close this"
              : changed ? `${encoding[0]} – ${encoding[1]} m  →  ${floor} – ${ceiling} m`
              : "No changes"
          }</span>
          <div className="grow" />
          <button className="btn" disabled={saving} onClick={onClose}>Cancel</button>
          {/* Explicit () => save(false): passing `save` directly would hand React's click
              event in as allowClip, making every ordinary Apply a destructive one. */}
          <button className="btn primary" disabled={!ready || !rangeOk || saving} onClick={() => save(false)}>
            {changed ? "Apply" : "Close"}
          </button>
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
