/* Icon set — simple stroked SVGs.
   All icons sized to inherit (defaults 16x16). */
const Icon = ({ children, w = 16, h = 16, sw = 1.5, className }) => (
  <svg width={w} height={h} viewBox="0 0 16 16" fill="none" className={className}
    stroke="currentColor" strokeWidth={sw} strokeLinecap="round" strokeLinejoin="round">
    {children}
  </svg>
);

const I = {
  // mode tabs
  Geometry: () => <Icon><path d="M2.5 11.5 L8 3 L13.5 11.5 Z" /><path d="M2.5 11.5 L13.5 11.5" opacity=".5"/></Icon>,
  Paint: () => <Icon><path d="M3 8 L9 2 L14 7 L8 13 Z" /><path d="M5 13 C5 13 4 14.2 4 14.6 C4 15 4.4 15.2 4.8 15.2 C5.2 15.2 6 14.6 6 14"/></Icon>,
  Objects: () => <Icon><path d="M8 2 L13 5 L13 11 L8 14 L3 11 L3 5 Z" /><path d="M3 5 L8 8 L13 5" /><path d="M8 8 L8 14" /></Icon>,

  // geometry tools
  Raise: () => <Icon><path d="M3 13 L13 13" /><path d="M8 11 L8 4" /><path d="M5.5 6.5 L8 4 L10.5 6.5" /></Icon>,
  Lower: () => <Icon><path d="M3 3 L13 3" /><path d="M8 5 L8 12" /><path d="M5.5 9.5 L8 12 L10.5 9.5" /></Icon>,
  Smooth: () => <Icon><path d="M2 11 C5 11 5 5 8 5 C11 5 11 11 14 11" /></Icon>,
  Flatten: () => <Icon><path d="M2 8 L14 8" /><path d="M4 6 L4 8" /><path d="M8 4 L8 8" /><path d="M12 6 L12 8" /></Icon>,
  Ridge: () => <Icon><path d="M2 12 L5 7 L8 10 L11 4 L14 12" /></Icon>,
  Erode: () => <Icon><path d="M2 5 L4 7 L7 5 L10 8 L12 6 L14 9" /><path d="M2 11 L14 11" /></Icon>,
  Noise: () => <Icon><circle cx="4" cy="5" r=".7" fill="currentColor" stroke="none"/><circle cx="9" cy="4" r=".7" fill="currentColor" stroke="none"/><circle cx="12" cy="7" r=".7" fill="currentColor" stroke="none"/><circle cx="6" cy="9" r=".7" fill="currentColor" stroke="none"/><circle cx="11" cy="11" r=".7" fill="currentColor" stroke="none"/><circle cx="4" cy="12" r=".7" fill="currentColor" stroke="none"/></Icon>,
  Stamp: () => <Icon><rect x="3" y="6" width="10" height="6" rx="1"/><path d="M5 6 L5 3 L11 3 L11 6" /></Icon>,

  // paint tools
  Brush: () => <Icon><path d="M3 10 L6 13 L9.5 9.5 L6.5 6.5 Z" /><path d="M6.5 6.5 L11 2 L14 5 L9.5 9.5" /><path d="M5 11 L4 14 M7 11.5 L7 14.5 M5.5 12.5 L6.5 13" opacity=".8" /></Icon>,
  Eraser: () => <Icon><path d="M3 11 L9 3 L13 7 L7 13 Z" /><path d="M3 11 L7 13" /></Icon>,
  Bucket: () => <Icon><path d="M3.5 5 L12.5 5 L11 13 C11 13.6 10.5 14 10 14 L6 14 C5.5 14 5 13.6 5 13 Z" /><ellipse cx="8" cy="5" rx="4.5" ry="1.2" /><path d="M5 8 L11 8" opacity=".5" /><path d="M3.5 5 C3.5 3.5 5 2.5 6.5 2.5 C7.5 2.5 8 3 8 3.5" /></Icon>,
  Dropper: () => <Icon><path d="M9 4 L12 7" /><path d="M11 2.5 L13.5 5 L11.5 7 L9 4.5 Z" /><path d="M9 4.5 L4 9.5 L2.5 11 L3 11.5 L4.5 13.5 L5 14 L6.5 12.5 L11.5 7.5" /></Icon>,
  Smudge: () => <Icon><path d="M3 8 C3 8 6 5 8 8 C10 11 13 8 13 8" /><circle cx="3" cy="8" r="1"/></Icon>,
  Sharpen: () => <Icon><path d="M8 2 L11 8 L8 6 L5 8 Z" /><path d="M5 11 L11 11" /><path d="M6 13 L10 13" /></Icon>,
  Mask: () => <Icon><rect x="2" y="2" width="12" height="12"/><path d="M5 5 L11 11 M11 5 L5 11" opacity=".5"/></Icon>,
  Wind: () => <Icon><path d="M1 6h9a2.5 2.5 0 1 0-2.5-2.5" /><path d="M1 10h12a2 2 0 1 1-2 2" /></Icon>,
  Clone: () => <Icon><rect x="2" y="2" width="9" height="9" rx="1"/><rect x="5" y="5" width="9" height="9" rx="1"/></Icon>,

  // object tools
  Place: () => <Icon><circle cx="8" cy="6" r="2.5"/><path d="M8 8.5 L8 14"/><path d="M5 14 L11 14"/></Icon>,
  Scatter: () => <Icon><circle cx="4" cy="5" r="1.2"/><circle cx="11" cy="4" r="1.2"/><circle cx="9" cy="9" r="1.2"/><circle cx="4" cy="11" r="1.2"/><circle cx="13" cy="11" r="1.2"/></Icon>,
  Line: () => <Icon><circle cx="3" cy="13" r="1.2"/><circle cx="7" cy="9" r="1.2"/><circle cx="11" cy="5" r="1.2"/></Icon>,
  Path: () => <Icon><circle cx="3" cy="13" r="1"/><circle cx="13" cy="3" r="1"/><path d="M3 13 C3 7 13 9 13 3" /></Icon>,
  Erase: () => <Icon><circle cx="6" cy="6" r="2"/><circle cx="11" cy="11" r="2"/><path d="M3 13 L13 3" /></Icon>,
  Group: () => <Icon><rect x="2" y="2" width="5" height="5"/><rect x="9" y="9" width="5" height="5"/></Icon>,

  // shared transform
  Move: () => <Icon><path d="M8 2 L8 14 M2 8 L14 8" /><path d="M5 5 L8 2 L11 5 M5 11 L8 14 L11 11 M5 5 L2 8 L5 11 M11 5 L14 8 L11 11" /></Icon>,
  Rotate: () => <Icon><path d="M13 8 A5 5 0 1 1 8 3 L11 3 M11 3 L11 6 M11 3 L8 6" /></Icon>,
  Scale: () => <Icon><path d="M3 13 L9 7" /><path d="M3 9 L3 13 L7 13" /><path d="M9 3 L13 3 L13 7" /></Icon>,
  Select: () => <Icon><path d="M3 2 L3 12 L6 9 L8 13 L10 12 L8 8 L12 8 Z" /></Icon>,

  // viewport overlays
  Orbit: () => <Icon><circle cx="8" cy="8" r="5"/><ellipse cx="8" cy="8" rx="5" ry="2"/></Icon>,
  Fly: () => <Icon><path d="M2 9 L14 3 L9.5 14 L8 9.5 Z"/><path d="M8 9.5 L14 3"/></Icon>,
  Pan: () => <Icon><path d="M7 8 V4.5 A1 1 0 0 1 9 4.5 V8" /><path d="M9 8 V5.5 A1 1 0 0 1 11 5.5 V9" /><path d="M11 8 V6 A1 1 0 0 1 13 6 V11 C13 13 11 14 9 14 H7 C5 14 4 13 4 11 L2.5 8.5 C2.2 8 3 7 3.5 7.3 L5 8.5 V5 A1 1 0 0 1 7 5 V8" /></Icon>,
  Zoom: () => <Icon><circle cx="7" cy="7" r="4"/><path d="M10 10 L14 14"/><path d="M5 7 L9 7 M7 5 L7 9"/></Icon>,
  Camera: () => <Icon><rect x="2" y="5" width="12" height="8" rx="1"/><circle cx="8" cy="9" r="2"/><path d="M5 5 L6 3 L10 3 L11 5"/></Icon>,
  Frame: () => <Icon><path d="M3 5 V3 H5 M11 3 H13 V5 M13 11 V13 H11 M5 13 H3 V11"/></Icon>,

  // common
  Chev: ({ dir = "down" }) => (
    <Icon w="10" h="10" sw="1.6">
      {dir === "down" && <path d="M2 4 L5 7 L8 4" />}
      {dir === "right" && <path d="M4 2 L7 5 L4 8" />}
      {dir === "up" && <path d="M2 6 L5 3 L8 6" />}
      {dir === "left" && <path d="M6 2 L3 5 L6 8" />}
    </Icon>
  ),
  Check: () => <Icon w="12" h="12" sw="2"><path d="M3 6.5 L5 8.5 L9 4" /></Icon>,
  Plus: () => <Icon><path d="M8 3 L8 13 M3 8 L13 8" /></Icon>,
  Minus: () => <Icon><path d="M3 8 L13 8" /></Icon>,
  Close: () => <Icon><path d="M4 4 L12 12 M12 4 L4 12" /></Icon>,
  Search: () => <Icon><circle cx="7" cy="7" r="4"/><path d="M10 10 L13.5 13.5"/></Icon>,
  Folder: () => <Icon><path d="M2 4 L7 4 L8.5 5.5 L14 5.5 L14 12 L2 12 Z" /></Icon>,
  Eye: () => <Icon><path d="M2 8 C4 4.5 6 3.5 8 3.5 C10 3.5 12 4.5 14 8 C12 11.5 10 12.5 8 12.5 C6 12.5 4 11.5 2 8 Z"/><circle cx="8" cy="8" r="2"/></Icon>,
  EyeOff: () => <Icon><path d="M3 3 L13 13" /><path d="M5 5.5 C3.5 6.5 2.5 8 2 8 C4 11.5 6 12.5 8 12.5 C9 12.5 9.8 12.3 10.6 12 M11 10.5 C12 10 13 9 14 8 C12 4.5 10 3.5 8 3.5 C7.5 3.5 7 3.6 6.5 3.7"/></Icon>,
  Lock: () => <Icon><rect x="3" y="7" width="10" height="7" rx="1"/><path d="M5 7 V5 A3 3 0 0 1 11 5 V7"/></Icon>,
  Layers: () => <Icon><path d="M8 2 L14 5 L8 8 L2 5 Z"/><path d="M2 8 L8 11 L14 8" opacity=".6"/><path d="M2 11 L8 14 L14 11" opacity=".4"/></Icon>,
  Trash: () => <Icon><path d="M3 4 L13 4"/><path d="M5 4 V13 H11 V4"/><path d="M6 4 V2 H10 V4"/></Icon>,
  Pencil: () => <Icon><path d="M11 2.5 L13.5 5 L5.5 13 L3 13.5 L3.5 11 Z"/></Icon>,
  Copy: () => <Icon><rect x="2" y="2" width="9" height="9" rx="1"/><path d="M5 11 V14 H14 V5 H11"/></Icon>,
  More: () => <Icon><circle cx="4" cy="8" r=".9" fill="currentColor"/><circle cx="8" cy="8" r=".9" fill="currentColor"/><circle cx="12" cy="8" r=".9" fill="currentColor"/></Icon>,
  Mask2: () => <Icon><rect x="2" y="2" width="12" height="12" rx="1"/><circle cx="8" cy="8" r="3" fill="currentColor" stroke="none"/></Icon>,
  Bake: () => <Icon><path d="M3 13 L13 13"/><path d="M4 13 V8 C4 5 6 3 8 3 C10 3 12 5 12 8 V13"/><path d="M6 6 C6 6 7 5 8 5"/></Icon>,
  Import: () => <Icon><path d="M8 2 L8 10"/><path d="M5 7 L8 10 L11 7"/><path d="M2 13 L14 13"/></Icon>,
  Export: () => <Icon><path d="M8 10 L8 2"/><path d="M5 5 L8 2 L11 5"/><path d="M2 13 L14 13"/></Icon>,
  Sun: () => <Icon><circle cx="8" cy="8" r="3"/><path d="M8 1.5 V3 M8 13 V14.5 M1.5 8 H3 M13 8 H14.5 M3.5 3.5 L4.5 4.5 M11.5 11.5 L12.5 12.5 M3.5 12.5 L4.5 11.5 M11.5 4.5 L12.5 3.5"/></Icon>,
  Moon: () => <Icon><path d="M13 9.5 A5.5 5.5 0 1 1 6.5 3 A4 4 0 0 0 13 9.5 Z"/></Icon>,
  Cog: () => <Icon><circle cx="8" cy="8" r="2"/><path d="M8 1.5 L8 3 M8 13 L8 14.5 M1.5 8 L3 8 M13 8 L14.5 8 M3 3 L4.2 4.2 M11.8 11.8 L13 13 M3 13 L4.2 11.8 M11.8 4.2 L13 3"/></Icon>,
  Grid: () => <Icon><path d="M2 6 H14 M2 10 H14 M6 2 V14 M10 2 V14"/></Icon>,
  Snap: () => <Icon><rect x="2" y="2" width="5" height="5"/><rect x="9" y="9" width="5" height="5"/><path d="M5 7 L11 9" strokeDasharray="2 1.5"/></Icon>,
  Dock: () => <Icon><rect x="2" y="2" width="12" height="12"/><path d="M10 2 V14" /><rect x="11" y="3" width="2" height="3" fill="currentColor" stroke="none"/></Icon>,
  Float: () => <Icon><rect x="2" y="3" width="9" height="9"/><rect x="6" y="6" width="8" height="7"/></Icon>,
  Undo: () => <Icon><path d="M3 8 H10 A3 3 0 1 1 7 12"/><path d="M5 5 L3 8 L5 11"/></Icon>,
  Redo: () => <Icon><path d="M13 8 H6 A3 3 0 1 0 9 12"/><path d="M11 5 L13 8 L11 11"/></Icon>,
  History: () => <Icon><circle cx="8" cy="8" r="5.5"/><path d="M8 5 V8 L10 9.5"/></Icon>,
  Spinner: (p) => <Icon {...p}><circle cx="8" cy="8" r="6" opacity=".2"/><path d="M8 2 A6 6 0 0 1 14 8"/></Icon>,
  Lasso: () => <Icon><path d="M3 4 C3 2.5 6 1.8 8.5 2 C12 2.3 14 4 14 6.5 C14 9 11 10 8 10 C5 10 3 9 3 7.5" /><path d="M5 9.5 L4 13.5" /><circle cx="4" cy="14" r="1" fill="currentColor" stroke="none"/></Icon>,
  Marquee: () => <Icon><path d="M2 3 L4 3 M6 3 L8 3 M10 3 L12 3 M14 3 L14 5 M14 7 L14 9 M14 11 L14 13 M12 14 L10 14 M8 14 L6 14 M4 14 L2 14 M2 13 L2 11 M2 9 L2 7 M2 5 L2 3" /></Icon>,
  Duplicate: () => <Icon><rect x="3" y="3" width="7" height="7" rx="1" strokeDasharray="2 1.5"/><rect x="7" y="7" width="6" height="6" rx="1"/><path d="M9.5 9 L11 9 M10.25 8.25 L10.25 9.75" /></Icon>,
  Bulb: () => <Icon><path d="M5 9 C4 8 3.5 6.5 4 5 C4.5 3.5 6 2.5 8 2.5 C10 2.5 11.5 3.5 12 5 C12.5 6.5 12 8 11 9 L11 11 L5 11 Z" /><path d="M5 11 L11 11 M6 13 L10 13 M7 14.5 L9 14.5" /></Icon>,
  Ruler: () => <Icon><path d="M2 6 L10 14 L14 10 L6 2 Z" /><path d="M4 6 L5 5 M6 8 L7.5 6.5 M8 10 L9 9 M10 12 L11.5 10.5" /></Icon>,
  Edit: () => <Icon><path d="M3 13 L3 11 L11 3 L13 5 L5 13 Z" /><path d="M10 4 L12 6" /></Icon>,
  Code: () => <Icon><path d="M5 4 L2 8 L5 12" /><path d="M11 4 L14 8 L11 12" /><path d="M9 3 L7 13" opacity=".6"/></Icon>,
  Upload: () => <Icon><path d="M8 11 L8 3" /><path d="M5 6 L8 3 L11 6" /><path d="M3 13 L13 13" /></Icon>,
  Mountain: () => <Icon><path d="M2 13 L6 5 L9 10 L11 7 L14 13 Z"/></Icon>,
  Globe: () => <Icon><circle cx="8" cy="8" r="6"/><path d="M2 8 L14 8"/><path d="M8 2 C10.3 4.3 10.3 11.7 8 14 M8 2 C5.7 4.3 5.7 11.7 8 14"/></Icon>,
  // World workspace: paint an absolute height (the Height slider's grey).
  HeightBrush: () => <Icon><path d="M2.5 13.5 L13.5 13.5" opacity=".5"/><path d="M4 11 L4 6 M8 11 L8 3 M12 11 L12 7.5"/><path d="M2.5 3 L13.5 3" strokeDasharray="1.5 1.5"/></Icon>,
  Tree: () => <Icon><path d="M8 2 L11 7 L9.5 7 L12 11 L10 11 L11 14 L5 14 L6 11 L4 11 L6.5 7 L5 7 Z"/></Icon>,
  Rock: () => <Icon><path d="M3 12 L5 6 L9 4 L13 9 L11 13 Z"/></Icon>,
  Refresh: () => <Icon><path d="M13 4 A5 5 0 1 0 13 12 M13 2 V5 H10"/></Icon>,
  Fullscreen: () => <Icon><path d="M2 6 V2 H6 M10 2 H14 V6 M14 10 V14 H10 M6 14 H2 V10"/></Icon>,
  FullscreenExit: () => <Icon><path d="M6 2 V6 H2 M14 6 H10 V2 M10 14 V10 H14 M2 10 H6 V14"/></Icon>,
  Persp: () => <Icon><path d="M3 4 L13 2.5 L13 13.5 L3 12 Z" opacity=".5"/><path d="M3 4 L13 2.5 M3 12 L13 13.5"/></Icon>,
  Ortho: () => <Icon><rect x="3" y="3" width="10" height="10"/></Icon>,

  // ── Next-wave chunk mode tabs ──────────────────────────────────────
  Sound: () => <Icon><path d="M3 6 L3 10 L6 10 L9 13 L9 3 L6 6 Z"/><path d="M11 6 C12.5 7.5 12.5 8.5 11 10" opacity=".7"/></Icon>,
  Water: () => <Icon><path d="M2 6 C4 4 5 8 7 6 C9 4 10 8 12 6 C13 5 14 5.5 14 6" opacity=".8"/><path d="M2 10 C4 8 5 12 7 10 C9 8 10 12 12 10 C13 9 14 9.5 14 10"/></Icon>,
  Paths: () => <Icon><path d="M5 14 C5 9 11 7 11 2" /><path d="M5 14 L3 14 M5 11 L3 11 M7 9 L5 9 M9 6 L7 6 M11 4 L9 4" opacity=".6"/></Icon>,
  Lighting: () => <Icon><circle cx="8" cy="7" r="3.5"/><path d="M8 1 L8 2.5 M14 7 L12.5 7 M2 7 L3.5 7 M12.2 2.8 L11.2 3.8 M3.8 2.8 L4.8 3.8" opacity=".7"/><path d="M6.5 12 L9.5 12 M7 14 L9 14"/></Icon>,

  // ── Sound tools ────────────────────────────────────────────────────
  PointEmit: () => <Icon><circle cx="8" cy="8" r="1.5" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="4" opacity=".55"/><circle cx="8" cy="8" r="6.5" opacity=".3"/></Icon>,
  AreaEmit: () => <Icon><rect x="3" y="3" width="10" height="10" rx="1" opacity=".6"/><circle cx="8" cy="8" r="1.3" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="3" opacity=".5"/></Icon>,
  Listener: () => <Icon><path d="M4 9 C4 4 12 4 12 9 L12 11" /><path d="M3 9 L3 11 C3 12 4 12.5 5 12 L5 9 C5 8 3 8 3 9 Z"/><path d="M13 9 L13 11 C13 12 12 12.5 11 12 L11 9 C11 8 13 8 13 9 Z"/></Icon>,
  Biome: () => <Icon><path d="M8 14 L8 8" /><path d="M8 8 C8 5 5 5 4 3 C7 3 8 5 8 7" /><path d="M8 9 C8 6 11 6 12 4 C9 4 8 6 8 8" opacity=".8"/></Icon>,
  AutoFill: () => <Icon><path d="M3 8 L7 12 L13 4" /><path d="M2 12 L6 12" opacity=".5"/><path d="M10 13 L14 13" opacity=".5"/></Icon>,
  Droplet: () => <Icon><path d="M8 2 C8 2 12 7 12 10 A4 4 0 0 1 4 10 C4 7 8 2 8 2 Z"/></Icon>,

  // ── Water tools ────────────────────────────────────────────────────
  Sea: () => <Icon><path d="M2 9 C4 7 5 11 7 9 C9 7 10 11 12 9 C13 8 14 8.5 14 9"/><path d="M2 12 L14 12" opacity=".4"/><path d="M2 6 L14 6" opacity=".4"/></Icon>,
  Lake: () => <Icon><ellipse cx="8" cy="9" rx="6" ry="3.5"/><path d="M5 9 C6 8 7 10 8.5 9" opacity=".6"/></Icon>,
  Waterfall: () => <Icon><path d="M4 2 L4 8 M7 2 L7 9 M10 2 L10 8 M13 2 L13 9" /><path d="M3 11 C5 9 6 13 8 11 C10 9 11 13 13 11" opacity=".7"/></Icon>,
  Flow: () => <Icon><path d="M2 5 L11 5 M11 5 L9 3 M11 5 L9 7" /><path d="M2 9 L13 9 M13 9 L11 7 M13 9 L11 11" /><path d="M2 13 L8 13 M8 13 L6 11 M8 13 L6 15" opacity=".7"/></Icon>,
  Shoreline: () => <Icon><path d="M2 4 C2 4 5 4 6 6 C7 8 5 9 6 11 C7 13 10 13 14 13" /><path d="M14 4 L14 13 L2 13" opacity=".35"/></Icon>,

  // ── Paths tools ────────────────────────────────────────────────────
  Road: () => <Icon><path d="M5 14 L7 2 M11 14 L9 2" /><path d="M8 4 L8 6 M8 8 L8 10 M8 12 L8 13" opacity=".7"/></Icon>,
  Stairs: () => <Icon><path d="M2 13 L5 13 L5 10 L8 10 L8 7 L11 7 L11 4 L14 4" /></Icon>,
  CrossSection: () => <Icon><path d="M2 11 L5 6 L11 6 L14 11 Z" opacity=".6"/><path d="M5 6 L6 4 L10 4 L11 6"/></Icon>,
  Grade: () => <Icon><path d="M2 13 L13 13 L13 4 Z"/><path d="M5 13 L5 10.5 M8 13 L8 8 M11 13 L11 5.5" opacity=".6"/></Icon>,
  Bridge: () => <Icon><path d="M2 6 C5 6 11 6 14 6" /><path d="M2 6 L2 11 M14 6 L14 11" /><path d="M2 11 C5 8 11 8 14 11" /><path d="M6 9 L6 11 M10 9 L10 11" opacity=".6"/></Icon>,

  // ── Lighting tools ─────────────────────────────────────────────────
  GiSource: () => <Icon><circle cx="8" cy="8" r="2.5"/><path d="M8 1.5 L8 3.5 M8 12.5 L8 14.5 M1.5 8 L3.5 8 M12.5 8 L14.5 8 M3.4 3.4 L4.8 4.8 M11.2 11.2 L12.6 12.6 M12.6 3.4 L11.2 4.8 M4.8 11.2 L3.4 12.6" opacity=".7"/></Icon>,
  Emissive: () => <Icon><rect x="4" y="4" width="8" height="8" rx="1"/><path d="M8 1.5 L8 3 M8 13 L8 14.5 M1.5 8 L3 8 M13 8 L14.5 8" opacity=".6"/></Icon>,

  // ── Navmesh + Link ─────────────────────────────────────────────────
  Navmesh: () => <Icon><path d="M2 5 L8 2 L14 5 L8 8 Z"/><path d="M2 5 L2 10 L8 13 L8 8 M14 5 L14 10 L8 13" opacity=".6"/><path d="M5 3.5 L11 6.5 M11 3.5 L5 6.5" opacity=".4"/></Icon>,
  Block: () => <Icon><circle cx="8" cy="8" r="6"/><path d="M4 4 L12 12"/></Icon>,
  Walk: () => <Icon><circle cx="9" cy="3" r="1.3"/><path d="M9 5 L7 9 L9 9 L8 14" /><path d="M9 6.5 L12 8" /><path d="M7 9 L5 13" /></Icon>,
  Pin: () => <Icon><path d="M8 14 C8 14 12 9 12 6 A4 4 0 0 0 4 6 C4 9 8 14 8 14 Z"/><circle cx="8" cy="6" r="1.4"/></Icon>,
  Link: () => <Icon><path d="M6.5 9.5 L9.5 6.5" /><path d="M7 5 L8.5 3.5 A2.5 2.5 0 0 1 12.5 7.5 L11 9" /><path d="M9 11 L7.5 12.5 A2.5 2.5 0 0 1 3.5 8.5 L5 7" /></Icon>,

  // ── Transport (Ambience playlists) ─────────────────────────────────
  // Filled, unlike the rest of the set: a play button reads as a control to press, and a
  // hairline outline at 16px reads as a diagram. Before these existed the code used literal
  // "▶"/"■"/"❚❚" characters, which render at whatever size and weight the font decides.
  Play:  () => <Icon><path d="M5 3 L12.5 8 L5 13 Z" fill="currentColor" strokeWidth="1" strokeLinejoin="round"/></Icon>,
  Pause: () => <Icon><rect x="4.5" y="3.5" width="2.5" height="9" rx=".5" fill="currentColor" strokeWidth="0"/><rect x="9" y="3.5" width="2.5" height="9" rx=".5" fill="currentColor" strokeWidth="0"/></Icon>,
  Stop:  () => <Icon><rect x="4" y="4" width="8" height="8" rx="1" fill="currentColor" strokeWidth="0"/></Icon>,
  Prev:  () => <Icon><path d="M11.5 3.5 L5 8 L11.5 12.5 Z" fill="currentColor" strokeWidth="1" strokeLinejoin="round"/><rect x="3.5" y="3.5" width="1.6" height="9" rx=".5" fill="currentColor" strokeWidth="0"/></Icon>,
  Next:  () => <Icon><path d="M4.5 3.5 L11 8 L4.5 12.5 Z" fill="currentColor" strokeWidth="1" strokeLinejoin="round"/><rect x="10.9" y="3.5" width="1.6" height="9" rx=".5" fill="currentColor" strokeWidth="0"/></Icon>,
  Shuffle: () => <Icon><path d="M2 4 L5 4 C7 4 9 12 11 12 L14 12"/><path d="M12.2 10.2 L14 12 L12.2 13.8"/><path d="M2 12 L5 12 C6 12 7 10 7.6 8.4" opacity=".75"/><path d="M12.2 2.2 L14 4 L12.2 5.8"/><path d="M10.4 7.6 C11 6 12 4 13 4 L14 4" opacity=".75"/></Icon>,
  Repeat: () => <Icon><path d="M3 7 A4 4 0 0 1 7 3 L13 3"/><path d="M11.2 1.2 L13 3 L11.2 4.8"/><path d="M13 9 A4 4 0 0 1 9 13 L3 13"/><path d="M4.8 11.2 L3 13 L4.8 14.8"/></Icon>,
  // Drag handle. Six dots, the universal "grab me" — matches the layer stack's own handle.
  Grip:  () => <Icon><circle cx="6" cy="4" r="1" fill="currentColor" strokeWidth="0"/><circle cx="10" cy="4" r="1" fill="currentColor" strokeWidth="0"/><circle cx="6" cy="8" r="1" fill="currentColor" strokeWidth="0"/><circle cx="10" cy="8" r="1" fill="currentColor" strokeWidth="0"/><circle cx="6" cy="12" r="1" fill="currentColor" strokeWidth="0"/><circle cx="10" cy="12" r="1" fill="currentColor" strokeWidth="0"/></Icon>,
  // Two overlapping loops — a bed's several sounds running together.
  Together: () => <Icon><path d="M9.5 5 A3.5 3.5 0 1 1 9.5 11" /><path d="M6.5 11 A3.5 3.5 0 1 0 6.5 5" opacity=".7"/></Icon>,
};

window.I = I;
