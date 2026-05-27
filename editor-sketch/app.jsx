/* a-land — main shell */

const DEFAULT_STATE = /*EDITMODE-BEGIN*/{
  "theme": "dark",
  "mode": "geom",
  "tool": "raise",
  "navMode": "orbit",
  "showLeft": true,
  "showRight": true,
  "showStatus": true,
  "showGrid": true,
  "showAxis": true,
  "showMinimap": true,
  "showCursor": true,
  "dockLeft": false,
  "dockRight": true,
  "pLayers": true,
  "pAssets": false,
  "pInspect": false,
  "pHistory": false
}/*EDITMODE-END*/;

function App() {
  const [state, setState] = useState({ ...DEFAULT_STATE, toolValues: {} });
  const [modal, setModal] = useState(null); // "import" | "bake" | null

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", state.theme);
  }, [state.theme]);

  // Recalculate row template when status bar visibility changes
  const rows = `28px 26px 1fr ${state.showStatus ? "22px" : "0px"}`;

  const onAction = (id) => {
    if (id === "openImport") setModal("import");
    else if (id === "openBake") setModal("bake");
  };

  return (
    <div className="app" style={{ gridTemplateRows: rows }}>
      <div className="titlebar">
        <div className="brand">
          <span className="dot" />
          <span>a-land</span>
        </div>
        <div className="meta">
          <span className="file">untitled-terrain.aland</span>
          <span className="dirty">●</span>
          <span>·</span>
          <span>Project · 2.4 GB</span>
        </div>
        <div className="tools">
          <button className="iconbtn" title="Minimize"><I.Minus /></button>
          <button className="iconbtn" title="Close"><I.Close /></button>
        </div>
      </div>

      <MenuBar state={state} setState={setState} onAction={onAction} />

      <div className="workspace">
        {state.showLeft && <LeftRail state={state} setState={setState} />}
        {state.showLeft && (
          <div className="splitter" onMouseDown={(e) => {
            // resize left rail
            const sx = e.clientX;
            const sw = parseInt(getComputedStyle(document.documentElement).getPropertyValue("--rail-w"));
            const move = (ev) => {
              const nw = Math.max(150, Math.min(360, sw + (ev.clientX - sx)));
              document.documentElement.style.setProperty("--rail-w", nw + "px");
            };
            const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
            window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
          }} />
        )}

        <Viewport state={state} setState={setState} onAction={onAction} />

        {state.showRight && (
          <div className="splitter" onMouseDown={(e) => {
            const sx = e.clientX;
            const sw = parseInt(getComputedStyle(document.documentElement).getPropertyValue("--right-w"));
            const move = (ev) => {
              const nw = Math.max(200, Math.min(440, sw - (ev.clientX - sx)));
              document.documentElement.style.setProperty("--right-w", nw + "px");
            };
            const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
            window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
          }} />
        )}
        <RightPanel state={state} setState={setState} onAction={onAction} />
      </div>

      {state.showStatus && (
        <div className="statusbar">
          <div className="sb-item"><span className="live-dot" /><span className="v">Ready</span></div>
          <div className="sb-item">TOOL <span className="v">{TOOL_OPTS[state.tool]?.title ?? state.tool}</span></div>
          <div className="sb-item">MODE <span className="v">{MODES.find(m => m.id === state.mode)?.label}</span></div>
          <div className="sb-item">NAV <span className="v">{state.navMode.toUpperCase()}</span></div>
          <div className="grow" />
          <div className="sb-item">MEM <span className="v">1.8 / 12.0 GB</span></div>
          <div className="sb-item">FPS <span className="v">60</span></div>
          <div className="sb-item">UNDO <span className="v">12 / 64</span></div>
          <div className="sb-item">⌘B <span className="v">to bake</span></div>
        </div>
      )}

      {modal === "import" && <ImportModal onClose={() => setModal(null)} />}
      {modal === "bake"   && <BakePopover  onClose={() => setModal(null)} />}
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root")).render(<App />);
