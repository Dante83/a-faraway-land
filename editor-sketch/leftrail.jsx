/* Left rail — mode tabs + tool grid + tool options */
const MODES = [
  { id: "geom",    label: "Geometry", icon: "Geometry",
    sections: [
      { id: "sculpt", label: "Sculpt", tools: [
        { id: "raise",   icon: "Raise",   label: "Raise" },
        { id: "lower",   icon: "Lower",   label: "Lower" },
        { id: "smooth",  icon: "Smooth",  label: "Smooth" },
        { id: "flatten", icon: "Flatten", label: "Flatten" },
        { id: "ridge",   icon: "Ridge",   label: "Ridge" },
        { id: "erode",   icon: "Erode",   label: "Erode" },
        { id: "noise",   icon: "Noise",   label: "Noise" },
        { id: "stamp",   icon: "Stamp",   label: "Stamp" },
      ]},
      { id: "xf", label: "Selection", tools: [
        { id: "marquee", icon: "Marquee",   label: "Marquee Select" },
        { id: "lasso",   icon: "Lasso",     label: "Lasso Select" },
        { id: "move",    icon: "Move",      label: "Move Selection" },
        { id: "rotate",  icon: "Rotate",    label: "Rotate Selection" },
        { id: "scale",   icon: "Scale",     label: "Scale Selection" },
      ]},
    ],
  },
  { id: "paint",   label: "Paint", icon: "Paint",
    sections: [
      { id: "draw", label: "Brushes", tools: [
        { id: "brush",   icon: "Brush",   label: "Brush" },
        { id: "bucket",  icon: "Bucket",  label: "Bucket" },
        { id: "eraser",  icon: "Eraser",  label: "Eraser" },
        { id: "smudge",  icon: "Smudge",  label: "Blur" },
      ]},
      { id: "xf", label: "Selection", tools: [
        { id: "marquee", icon: "Marquee", label: "Marquee Select" },
        { id: "lasso",   icon: "Lasso",   label: "Lasso Select" },
        { id: "move",    icon: "Move",    label: "Move Selection" },
        { id: "rotate",  icon: "Rotate",    label: "Rotate Selection" },
        { id: "scale",   icon: "Scale",     label: "Scale Selection" },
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
      ]},
      // Link lives in Selection: with several objects (incl. lights/sounds) selected it bundles
      // them into one compound object (SL-style linked mesh); with a single linked object
      // selected the same button becomes Unlink and breaks it back into its base objects.
      // No options — it's a trigger.
      { id: "xf", label: "Selection", tools: [
        { id: "select",  icon: "Select",  label: "Pick Object" },
        { id: "marquee", icon: "Marquee", label: "Marquee" },
        { id: "move",    icon: "Move",    label: "Move" },
        { id: "rotate",  icon: "Rotate",  label: "Rotate" },
        { id: "scale",   icon: "Scale",   label: "Scale" },
        { id: "link",    icon: "Link",    label: "Link / Unlink" },
      ]},
    ],
  },
  // ── Sound ── emitters ride the Objects placement/fold path (emitter = object with a
  // position). Acoustics live on Materials (Material editor ▸ Acoustics), loudness/range on
  // the CLIP (Sound Library ▸ Configure); the emitter carries clip + volume trim + conditions.
  // Area/Volume + ecotope brushes are deferred (see next-wave design notes).
  { id: "sound", label: "Sound", icon: "Sound",
    sections: [
      { id: "emit", label: "Emitters", tools: [
        { id: "point",    icon: "PointEmit", label: "Point Emitter" },
        { id: "lineEmit", icon: "Line",      label: "Line / Spline" },
        // Global / Listener is RETIRED. It was "an ambient bed that follows the listener
        // everywhere" — which is now an Ambience layer with Fill, and that version has real
        // regions, a playlist, layer opacity and visibility. Keeping both would have been a
        // third way to do the same thing. Existing `kind:'listener'` emitters still export
        // and still play; there is just no longer a tool that creates new ones.
      ]},
      // (Ambient beds moved OUT of Sound and became their own chunk — see the Ambience mode
      // below. Sound places sources; Ambience paints regions. Different verbs, different tools.)
      // Same gesture engine as Objects ▸ Selection (shared SEL providers in the bridge);
      // no Scale — a point emitter has no size, lines reshape by node drags.
      { id: "xf", label: "Selection", tools: [
        { id: "select",    icon: "Select",    label: "Pick Emitter" },
        { id: "marquee",   icon: "Marquee",   label: "Marquee" },
        { id: "move",      icon: "Move",      label: "Move" },
        { id: "rotate",    icon: "Rotate",    label: "Rotate" },
        { id: "duplicate", icon: "Duplicate", label: "Duplicate" },
      ]},
    ],
  },
  // ── Ambience ── the Texture chunk's shape, for sound. A layer is one ambient bed or music
  // playlist; the tools PAINT WHERE IT IS AUDIBLE exactly the way texture tools paint where a
  // material shows. There is deliberately no "place a bed" tool: the bed is the layer.
  { id: "ambience", label: "Ambience", icon: "AreaEmit",
    sections: [
      { id: "paintbeds", label: "Brushes", tools: [
        { id: "bedPaint",  icon: "Brush",  label: "Paint" },
        { id: "bedFill",   icon: "Bucket", label: "Fill" },
        { id: "bedErase",  icon: "Eraser", label: "Erase" },
      ]},
    ],
  },
  // ── Water ── authors a-water's parameters + (future) depth bake. Underwater is a-ocean's;
  // we only query above/below. Audition section dropped.
  { id: "water", label: "Water", icon: "Water",
    sections: [
      //Slimmed on browser feedback: rivers/falls/absorption all FALL OUT of the solve
      //(lakes overflow, sources route, Fr classifies), so their manual tools went away —
      //water authoring is "a lake and a height", plus springs. River spline hints may
      //return later as solve overrides.
      { id: "body", label: "Bodies", tools: [
        { id: "seaLevel",    icon: "Sea",       label: "Sea Level" },
        { id: "lake",        icon: "Lake",      label: "Lake" },
        { id: "lakePaint",   icon: "Mask",      label: "Lake Paint" },
        { id: "waterSource", icon: "Waterfall", label: "Water Source" },
        { id: "dryZone",     icon: "Eraser",    label: "Dry Zone" },
      ]},
      { id: "look", label: "Look & Energy", tools: [
        { id: "waterType", icon: "Droplet",   label: "Water Type" },
        { id: "flowPaint", icon: "Flow",      label: "Flow Paint" },
      ]},
    ],
  },
  // ── Paths ── roads/trails/stairs/bridges with a blendable mesh. Walls deferred.
  { id: "paths", label: "Paths", icon: "Paths",
    sections: [
      { id: "route", label: "Routes", tools: [
        { id: "road",       icon: "Road",   label: "Road / Trail" },
        { id: "stairs",     icon: "Stairs", label: "Stairs / Switchback" },
        { id: "autoBridge", icon: "Bridge", label: "Bridge" },
      ]},
      // Same gesture engine as Objects/Sound/Light ▸ Selection (SEL.paths provider in the
      // bridge). Pick a node sphere to grab it; pick the centerline to select the route;
      // the inspector retargets material/kit/width on whatever is selected.
      { id: "xf", label: "Selection", tools: [
        { id: "select",    icon: "Select",    label: "Pick Route" },
        { id: "marquee",   icon: "Marquee",   label: "Marquee" },
        { id: "move",      icon: "Move",      label: "Move" },
        { id: "rotate",    icon: "Rotate",    label: "Rotate" },
        { id: "duplicate", icon: "Duplicate", label: "Duplicate" },
      ]},
    ],
  },
  // ── Light ── real-time three.js lights (placed now) + GI sources / emissive tags recorded
  // for the deferred path-traced GI bake. Sun is a-starry-sky's; attach → Objects Link.
  { id: "lighting", label: "Light", icon: "Lighting",
    sections: [
      { id: "lights", label: "Lights", tools: [
        { id: "rtLight",  icon: "Lighting", label: "Real-time Light" },
        { id: "giSource", icon: "GiSource", label: "GI Source" },
      ]},
      // Same gesture engine as Objects/Sound ▸ Selection (shared SEL providers in the
      // bridge). Scale resizes each light's natural size (spot cone / area panel / GI shape);
      // Attach anchors the selected light(s) to the next object clicked (lantern-on-a-post).
      { id: "xf", label: "Selection", tools: [
        { id: "select",    icon: "Select",    label: "Pick Light" },
        { id: "marquee",   icon: "Marquee",   label: "Marquee" },
        { id: "move",      icon: "Move",      label: "Move" },
        { id: "rotate",    icon: "Rotate",    label: "Rotate" },
        { id: "scale",     icon: "Scale",     label: "Scale" },
        { id: "duplicate", icon: "Duplicate", label: "Duplicate" },
        { id: "attach",    icon: "Link",      label: "Attach to Object" },
      ]},
    ],
  },
  // ── Navmesh ── its own painted field (visible live as a draped overlay while in this
  // mode — green walkable rescue / red blocked / violet sink). Objects bring their own
  // collision; this is the terrain surface + hand-painted overrides + spawn markers →
  // the walkable (physics) bake.
  { id: "navmesh", label: "Navmesh", icon: "Navmesh",
    sections: [
      { id: "paint", label: "Navmesh", tools: [
        { id: "walkPaint",  icon: "Walk",    label: "Walkable Paint" },
        { id: "blockPaint", icon: "Block",   label: "Block Paint" },
        { id: "sinkPaint",  icon: "Droplet", label: "Sink Paint" },
        { id: "spawn",      icon: "Pin",     label: "Spawn" },
      ]},
    ],
  },
];

// ── World workspace ── the whole map painted flat (see editor/src/world-painter.js). Only the
// chunks that ARE a painted 2D map come along, each with the tools that make sense on a grid;
// Selection is marquee/lasso as masks only (no move/rotate/scale on a 4 m lattice).
const _mt = (mode, id) => {
  const m = MODES.find(x => x.id === mode);
  for (const sec of (m ? m.sections : [])) { const t = sec.tools.find(x => x.id === id); if (t) return t; }
  return null;
};
const WORLD_SELECT = { id: "xf", label: "Selection", tools: [
  { id: "marquee", icon: "Marquee", label: "Marquee Select" },
  { id: "lasso",   icon: "Lasso",   label: "Lasso Select" },
  { id: "move",    icon: "Move",    label: "Move Selection" },
  { id: "rotate",  icon: "Rotate",  label: "Rotate Selection" },
  { id: "scale",   icon: "Scale",   label: "Scale Selection" },
]};
const WORLD_TOOLS = {
  geom: [
    { id: "sculpt", label: "Sculpt", tools: [
      _mt("geom", "raise"), _mt("geom", "lower"), _mt("geom", "smooth"), _mt("geom", "flatten"),
      _mt("geom", "ridge"), _mt("geom", "erode"), _mt("geom", "noise"), _mt("geom", "stamp"),
      { id: "heightBrush", icon: "HeightBrush", label: "Height Brush" },
      { id: "heightFill",  icon: "Bucket",      label: "Height Fill" },
      { id: "worldPick",   icon: "Dropper",     label: "Eyedropper" },
    ]},
    WORLD_SELECT,
  ],
  paint: [
    { id: "draw", label: "Brushes", tools: [_mt("paint", "brush"), _mt("paint", "bucket"), _mt("paint", "eraser"), _mt("paint", "smudge")] },
    WORLD_SELECT,
  ],
  ambience: [
    { id: "paintbeds", label: "Brushes", tools: [_mt("ambience", "bedPaint"), _mt("ambience", "bedFill"), _mt("ambience", "bedErase")] },
    WORLD_SELECT,
  ],
};
// World-only tools, and the shared ones whose behaviour differs on the flat map (a bucket fills
// the selection or a similar-valued area instead of the whole layer; feather is in metres).
// PICKING IS SHIFT-CLICK, the same gesture the 3D viewport uses for Flatten and Clone, on every
// tool that has nothing to invert (Linux window managers eat Alt-drag, so Alt is only an alias).
const WORLD_TOOL_OPTS = {
  heightBrush: { title: "Height Brush", sub: "WORLD·01", fields: ["size","strength","flow","brush"],
                 info: "White is high ground, black is low. Shift-click the map to pick its height." },
  heightFill:  { title: "Height Fill",  sub: "WORLD·02", fields: ["tolMetres"],
                 info: "Fills the selection with the Height value, or with nothing selected, the connected area within Tolerance of the click. Shift-click the map to pick its height." },
  worldPick:   { title: "Eyedropper",   sub: "WORLD·03", fields: [],
                 info: "Click the map to pick its height. Shift-click does the same with Flatten, Height Brush and Height Fill." },
  flatten:     { title: "Flatten",      sub: "GEOM·04", fields: ["size","strength","flatTarget","flatDir","brush"],
                 info: "Flattens toward the Height value. Shift-click the map (or arm the eyedropper) to pick it." },
  move:        { title: "Move Selection",   sub: "SEL·01", fields: [],
                 info: "Drag to move what the selection covers. The ground it leaves takes the height around its edge." },
  rotate:      { title: "Rotate Selection", sub: "SEL·02", fields: [],
                 info: "Hold Shift while dragging to snap to 15° steps." },
  scale:       { title: "Scale Selection",  sub: "SEL·03", fields: [] },
  bucket:      { title: "Fill",         sub: "PAINT·02", fields: ["strength","tolPct"],
                 info: "Fills the selection, or with nothing selected, the connected area of similar coverage. Shift-click empties instead." },
  bedFill:     { title: "Fill",         sub: "AMB·02",   fields: ["strength","tolPct"],
                 info: "Fills the selection, or with nothing selected, the connected area of similar coverage. Shift-click empties instead." },
  marquee:     { title: "Marquee",      sub: "SEL·04",   fields: ["mode","featherM"],
                 info: "Shift adds, Ctrl subtracts, Esc clears. Painting stays inside the selection." },
  lasso:       { title: "Lasso",        sub: "SEL·05",   fields: ["mode","featherM"],
                 info: "Shift adds, Ctrl subtracts, Esc clears." },
};

const TOOL_OPTS = {
  raise:   { title: "Raise",   sub: "GEOM·01", fields: ["size","strength","flow","brush"] },
  lower:   { title: "Lower",   sub: "GEOM·02", fields: ["size","strength","flow","brush"] },
  smooth:  { title: "Smooth",  sub: "GEOM·03", fields: ["size","strength","iter","brush"] },
  flatten: { title: "Flatten", sub: "GEOM·04", fields: ["size","strength","flatTarget","levelM","flatDir","brush"],
             info: "Shift-click the ground (or arm the eyedropper) to pick its height as the target." },
  ridge:   { title: "Ridge",   sub: "GEOM·05", fields: ["size","strength","sharpness","brush"] },
  erode:   { title: "Erode",   sub: "GEOM·06", fields: ["size","strength","iter","sediment"] },
  noise:   { title: "Noise",   sub: "GEOM·07", fields: ["size","strength","frequency","octaves","seed"] },
  stamp:   { title: "Clone",   sub: "GEOM·08", fields: ["size","strength"], info: "Shift-click to set the source (blue crosshair), then drag to copy from it. Switching tools clears the source." },

  brush:   { title: "Brush",   sub: "PAINT·01", fields: ["size","strength","flow","brush"] },
  bucket:  { title: "Paint Bucket", sub: "PAINT·02",
             fields: ["fillType","strength","gradient","pattern","fillRegion","fillHint"],
             info: "Click to fill the active layer (inside the selection, if any). Gradient: drag from start to end. Shift empties instead. For height or slope limits, use the layer's mask." },
  eraser:  { title: "Eraser",  sub: "PAINT·03", fields: ["size","strength","flow","brush"] },
  smudge:  { title: "Blur",    sub: "PAINT·04", fields: ["size","strength","brush"] },

  place:    { title: "Place Object", sub: "OBJ·01", fields: ["asset","objScale","scaleVar","tilt","alignNorm"] },
  scatter:  { title: "Scatter",      sub: "OBJ·02", fields: ["palette","size","brush","fillMode","density","spacingCm","avoid","scaleVar","rotVar","groupScale"], info: "Drag to scatter inside the brush, or hold still and Fill packs the patch. Spacing overrides Density, in metres. Avoid: Existing fills gaps instead of stacking. An empty palette uses the picked asset." },
  line:     { title: "Line",         sub: "OBJ·03", fields: ["palette","objScale","scaleVar","spacing","jitter","tilt","rotVar","alignPath"], info: "Drag a straight run; objects are laid along it at Spacing. Add palette members to mix species. Scale multiplies the whole palette." },
  path:     { title: "Path",         sub: "OBJ·04", fields: ["palette","objScale","scaleVar","spacing","jitter","tilt","rotVar","alignPath"], info: "Click to drop points; double-click or Enter finishes, Esc cancels. Add palette members to mix species." },
  scaleref: { title: "Scale Marker", sub: "OBJ·05", fields: ["refShape","height","width","depth","showLabel","clearRefs"], info: "Click to leave a size reference. Markers aren't placed objects; they stay across layers until you Clear markers." },
  erase:    { title: "Erase Objects",sub: "OBJ·06", fields: ["size","brush"], info: "Drag to delete every object under the brush." },

  move:    { title: "Move Selection",    sub: "SEL·01", fields: ["snap","axis"] },
  rotate:  { title: "Rotate Selection",  sub: "SEL·02", fields: ["angleSnap","angle","angleStart","pivot"],
             info: "Shift-click the ground to place the pivot cursor (amber) and turn about it. Pivot switches back to Center any time." },
  scale:   { title: "Scale Selection",   sub: "SEL·03", fields: ["snap","scaleAxes","pivot"],
             info: "Shift-click the ground to place the pivot cursor (amber) and grow from it. Pivot switches back to Center any time." },
  select:  { title: "Pick",     sub: "SEL·00", fields: ["mode"] },
  marquee: { title: "Marquee",  sub: "SEL·04", fields: ["mode","feather","snap"] },
  lasso:   { title: "Lasso",    sub: "SEL·05", fields: ["mode","feather","smooth"] },
  duplicate:{ title: "Duplicate", sub: "SEL·07", fields: ["snap","axis"], info: "Drag the selection to stamp copies; the originals stay put." },

  // ── Navmesh — a painted walkability field (normally-invisible overlay) ──
  walkPaint:  { title: "Walkable Paint",sub: "NAV·01", fields: ["size","strength","brush"] },
  blockPaint: { title: "Block Paint",   sub: "NAV·02", fields: ["size","strength","brush"] },
  sinkPaint:  { title: "Sink Paint",    sub: "NAV·03", fields: ["size","sinkDepth","brush"] },
  spawn:      { title: "Spawn",         sub: "NAV·04", fields: ["mlabel"] },

  // ── Link (Objects → Selection) — compound objects, no options ─────────
  link:       { title: "Link / Unlink", sub: "SEL·06", fields: [], info: "With several objects selected (lights and sounds too), links them into one compound object. With one linked object selected, unlinks it." },

  // ── Attach (Light → Selection) — anchor lights to an object ───────────
  attach:     { title: "Attach to Object", sub: "SEL·08", fields: [], info: "Select the light(s), then click an object: the light rides it, like a lantern on a post. Click empty ground to cancel. Detach from the Light inspector." },

  // ── Sound — emitters (echo-engine). Click places; click an existing marker to select +
  // drag it. Loudness/range are the CLIP's config (Sound Library ▸ Configure); Volume is a
  // per-emitter trim on top. The ground ring previews how far the sound carries.
  point:     { title: "Point Emitter",   sub: "SND·01", fields: ["clip","volume","trigger","condition"],
               info: "Click to place. Click a placed marker to select it; drag to move. The ring shows its audible range." },
  lineEmit:  { title: "Line / Spline",    sub: "SND·02", fields: ["clip","lineKind","volume","trigger","condition"],
               info: "Click to drop points along a sounding line (shore, river, wind edge); double-click or Enter finishes, Esc cancels. Drag a node to reshape." },
  // (Global / Listener retired — see the Sound MODES entry. Kept out of TOOL_OPTS too so it
  // can't be reached by a stale saved tool id; the inspector still edits existing ones.)
  // ── Ambience — paint where a bed / playlist can be heard ──────────────
  // Same brush fields as texture paint, so the tip picker + Hardness/Squareness are the SAME
  // component doing the same thing. Hardness IS the edge softness (it used to be a layer-wide
  // setting, which re-feathered every stroke at once); Strength paints partial coverage, which
  // for a bed means it is quieter there. No Flow: coverage is MAX-blended, so repeated passes
  // reinforce rather than accumulate, and a flow slider would promise a build-up that can't happen.
  bedPaint:  { title: "Paint",            sub: "AMB·01", fields: ["size","strength","brush"],
               info: "Paint where this layer's sounds are audible; Shift-drag erases. The active layer is drawn brightest. Sounds grow louder the deeper inside the painted area you are." },
  bedFill:   { title: "Fill",             sub: "AMB·02", fields: ["strength"],
               info: "Click to make this layer audible everywhere, like a title theme. Shift-click clears it. You can still erase holes afterwards." },
  bedErase:  { title: "Erase",            sub: "AMB·03", fields: ["size","strength","brush"],
               info: "Cuts this layer's region back. Erase always wins over paint, so you can carve a clearing out of a forest bed." },

  // ── Water — author parameters for a-water ─────────────────────────────
  seaLevel:  { title: "Sea Level",        sub: "WTR·01", fields: ["seaLevelV"],
               info: "Ocean height in metres. Moving the slider turns the ocean on; Solve Water floods every coast open to the world's edge." },
  lake:      { title: "Lake",             sub: "WTR·02", fields: ["lakeLevel","lakeSettings"],
               info: "Click to set a water level here. The level always wins: if the basin can't hold it, the overflow pours off the lower edges as rivers. Blue = contained, amber = overflowing. Drag the slider to adjust live, click the marker to commit, Shift-click it to delete." },
  river:     { title: "River / Channel",  sub: "WTR·03", fields: ["mWidth","carve"],
               info: "Not built yet. Rivers come from Sources, overflowing Lakes and gravity for now." },
  waterSource:{ title: "Water Source",    sub: "WTR·04", fields: ["flowVolume","direction","mWidth","mHeight","mDepth","ttl","spray"],
               info: "Click to place a spring that flows forever at Flow Volume (20% ≈ brook, 50% ≈ creek, 100% = a 100 m³/s river). The solve routes it downhill, pools it, and marks falls and whitewater." },
  waterSink: { title: "Drain / Absorb",   sub: "WTR·05", fields: ["absorbRate"],
               info: "Click to place a drain: rivers passing through lose Absorb Rate of their flow." },
  lakePaint: { title: "Lake Paint",       sub: "WTR·09", fields: ["size","lakeMode"],
               info: "Paint a lake's shape by hand; its water can't leave it. One painted lake per water layer: paint it, then drop a Lake marker inside for the level. Where the edge dips below the level, rivers pour out. Shift-drag erases." },
  dryZone:   { title: "Dry Zone",         sub: "WTR·08", fields: ["size","dryMode"],
               info: "Paint where still water can't stand, for the ocean and lakes alike (a strip across a bay mouth drains the bay). Flowing water still crosses. Shift-drag restores. Solve Water applies it; the sea updates live." },
  waterType: { title: "Water Type",       sub: "WTR·06", fields: ["jerlov","turbidity","scattering","absorbColor","scatterColor","size","brush"] },
  flowPaint: { title: "Flow Paint",       sub: "WTR·07", fields: ["direction","flowSpeed","size","brush"] },

  // ── Paths — each route type shapes terrain itself; grade/blend are per-route settings ──
  road:      { title: "Road / Trail",       sub: "PTH·01", fields: ["pathWidth","surfaceMode","pathMaterial","texRot","kit","pathGrade","cutBias","surfaceOffset","pathShoulder","endFade","pathSink","autoStairs","stepRise","autoBridge","maxDeck","pathBlend"],
               info: "Click to drop route points; double-click or Enter finishes, Esc cancels. The route levels the ground under it, paints its material and lays its kit. With Stairs on, too-steep spans become steps. Bridges are off by default; turn them on for a kit with Bridge pieces. Drag a point to reshape; Shift-click one to delete the route." },
  stairs:    { title: "Stairs / Switchback", sub: "PTH·02", fields: ["mWidth","mesh","stepRise","grade"],
               info: "Not built yet. For stairs now, draw a Road / Trail with Stairs: Auto and steep spans become steps." },
  autoBridge:{ title: "Bridge",              sub: "PTH·03", fields: ["mWidth","deck","pierSpacing","spanTrigger"],
               info: "Not built yet. For bridges now, set Bridges: Auto on a Road / Trail whose kit has Bridge pieces; drops become decks." },

  // ── Lighting — real-time lights + (deferred) baked GI ─────────────────
  // Physical units throughout: candela (what THREE point/spot intensity IS at decay 2),
  // kelvin × tint for colour. Presets seed intensity+temperature; spot/area sub-fields
  // show only for their type. Click places; click a placed gizmo to grab it instead.
  rtLight:   { title: "Real-time Light", sub: "LGT·01",
               fields: ["lightType","lightPreset","intensityCd","temperature","tint","range",
                        "spotAngle","penumbra","cookie","areaShape","areaW","areaH",
                        "castShadow","shadowQ","staticLight","condition"],
               info: "Click to place. Click a marker to select and drag it; drag a spotlight's tip to aim it. Static lights also feed the light bake." },
  giSource:  { title: "GI Source",       sub: "LGT·02",
               fields: ["shape","giAsset","lcolor","giIntensity","bounce","condition"],
               info: "Lights the scene through the light bake only. Custom mesh makes every placed copy of the picked asset glow." },
};

// `onChange` fires continuously (during a drag + each click). Pass the optional `onCommit`
// to get a single fire on drag-release / type-commit too: callers that want a live PREVIEW
// while dragging but ONE undoable result (the Objects transform inspector) wire onChange→
// preview and onCommit→file. Omitting onCommit keeps the original behaviour for every other
// caller (a harmless extra onChange on release).
// `step` is the value quantum (default 1 = the whole-number behaviour every existing caller
// relies on). Pass a fractional step where sub-unit values are meaningful — the Objects
// transform inspector uses 0.01 m, because whole-metre-only Position/Height fields meant an
// object could never be typed to a fractional coordinate no matter what the snap grid said.
// Dragging one of those sliders still won't be precise (they span the entire world), so the
// gizmo remains the precision instrument; this is what makes TYPED entry honest.
//`log`: the thumb's travel is logarithmic in the value (min must be > 0) — for ranges that span
//orders of magnitude, like a brush that goes from a 1 m pebble to the whole world. The VALUE is
//still the real number (metres), so nothing downstream changes; only where the thumb sits does.
function Slider({ label, value, onChange, onCommit, min = 0, max = 100, unit = "", step = 1, log = false }) {
  const ref = useRef(null);
  const [editing, setEditing] = useState(false);
  const live = onChange || (() => {});
  const done = onCommit || onChange || (() => {});
  //Quantize to the step, then strip the float dust a division/multiplication leaves behind
  //(0.1 steps otherwise produce 12.300000000000001 in the readout).
  const decimals = (step < 1) ? Math.min(6, Math.ceil(-Math.log10(step))) : 0;
  const quant = (n) => +(Math.round(n / step) * step).toFixed(decimals);
  const toVal = (t) => log ? min * Math.pow(max / min, t) : t * (max - min) + min;
  const toPos = (v) => log ? Math.log(Math.max(min, v) / min) / Math.log(max / min) : (v - min) / (max - min);
  const onDown = (e) => {
    if (editing) return;
    let last = value;
    const upd = (ev) => {
      const r = ref.current.getBoundingClientRect();
      const x = Math.max(0, Math.min(r.width, ev.clientX - r.left));
      last = Math.max(min, Math.min(max, quant(toVal(x / r.width))));
      live(last);
    };
    upd(e);
    const move = (ev) => upd(ev);
    const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); done(last); };
    window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
  };
  const commit = (e) => {
    const n = parseFloat(e.target.value);
    if (!Number.isNaN(n)) done(Math.max(min, Math.min(max, quant(n))));
    setEditing(false);
  };
  const shown = quant(value);
  const pct = Math.max(0, Math.min(1, toPos(value))) * 100;
  return (
    <div className="field">
      <div className="lbl">
        <span title={abbrTitle(label)}>{abbrText(label)}</span>
        {editing ? (
          <input className="v-input" autoFocus
                 defaultValue={shown}
                 onBlur={commit}
                 onKeyDown={(e) => { if (e.key === "Enter") e.target.blur(); if (e.key === "Escape") setEditing(false); }} />
        ) : (
          <span className="v" title="Click to edit" onClick={() => setEditing(true)}>{shown}{unit}</span>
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

// A small "i" that reveals an explanation on hover or click. The popup is position:FIXED at the
// button's screen rect, so a scrolling ancestor (the rail's .opts-scroll) can't clip it; it
// opens to the right and flips left if that would run off the window.
function InfoTip({ children }) {
  const [at, setAt] = useState(null);
  const btn = useRef(null);
  const W = 250;
  const show = () => {
    const r = btn.current && btn.current.getBoundingClientRect(); if (!r) return;
    const left = (r.right + 6 + W > window.innerWidth - 8) ? Math.max(8, r.left - 6 - W) : r.right + 6;
    setAt({ left, top: Math.max(8, r.top - 6) });
  };
  return (
    <span style={{ display: "inline-flex" }} onMouseEnter={show} onMouseLeave={() => setAt(null)}>
      <button type="button" ref={btn} onClick={() => (at ? setAt(null) : show())} aria-label="More information"
              style={{ width: 14, height: 14, padding: 0, borderRadius: "50%", border: "1px solid var(--border)", background: "var(--bg-panel-2)", color: "var(--text-dim)", fontSize: 9, fontStyle: "italic", fontFamily: "serif", lineHeight: "12px", cursor: "help" }}>i</button>
      {at && (
        <div style={{ position: "fixed", left: at.left, top: at.top, width: W, zIndex: 1000, padding: "8px 10px", background: "var(--bg-panel)", border: "1px solid var(--border)", borderRadius: 3, boxShadow: "0 4px 14px rgba(0,0,0,.4)", fontSize: 10, lineHeight: 1.5, color: "var(--text-dim)", textTransform: "none", letterSpacing: 0, fontStyle: "normal", fontWeight: "normal", pointerEvents: "none" }}>
          {children}
        </div>
      )}
    </span>
  );
}

// ABBREVIATIONS — one spelling across the editor: no trailing dot ("Vert", not "Vert."), and
// the full name on hover. abbrTitle() expands every known short word in a label, so a label
// or pill only needs to use the short form; anything with nothing to expand gets no tooltip.
const ABBR = {
  Sub: "Subtract", Isect: "Intersect", Contig: "Contiguous", Vert: "Vertex",
  Var: "Variation", Temp: "Temperature", Int: "Intensity", Rough: "Roughness", Metal: "Metalness",
  AO: "Ambient occlusion",
};
const abbrText = (t) => (typeof t === "string" ? t.replace(/\.$/, "") : t);
function abbrTitle(t) {
  if (typeof t !== "string") return undefined;
  let hit = false;
  const full = abbrText(t).split(" ").map(w => (ABBR[w] ? (hit = true, ABBR[w]) : w)).join(" ");
  return hit ? full : undefined;
}
// A Seg/CheckSet option is a plain string, or { value, label?, title? } when the stored value
// and the pill text differ. Legacy stored values with a trailing dot still match their pill.
const optValue = (o) => (typeof o === "string" ? o : o.value);
const optLabel = (o) => abbrText(typeof o === "string" ? o : (o.label ?? o.value));
const optTitle = (o) => (typeof o === "string" ? abbrTitle(o) : (o.title ?? abbrTitle(o.label ?? o.value)));
const sameOpt = (a, b) => abbrText(a) === abbrText(b);

function Seg({ label, options, value, onChange }) {
  return (
    <div className="field">
      <div className="lbl"><span title={abbrTitle(label)}>{abbrText(label)}</span></div>
      <div className="seg">
        {options.map(o => (
          <div key={optValue(o)} title={optTitle(o)} className={`opt ${sameOpt(value, optValue(o)) ? "active" : ""}`} onClick={() => onChange && onChange(optValue(o))}>{optLabel(o)}</div>
        ))}
      </div>
    </div>
  );
}

// Multi-active version of Seg — every clicked pill toggles independently. Empty `values`
// means "unconstrained" (matches everything) everywhere it's used for conditions.
function CheckSet({ label, options, values, onChange }) {
  const vals = values || [];
  // Checking every option means the same thing as checking none (both are "unconstrained" —
  // see ConditionEditor's semantics comment), so collapse back to [] rather than leaving the
  // redundant all-checked state sitting there looking different from the equivalent default.
  const toggle = (o) => {
    const next = vals.includes(o) ? vals.filter(x => x !== o) : [...vals, o];
    onChange(next.length === options.length ? [] : next);
  };
  return (
    <div className="field">
      <div className="lbl"><span>{label}</span></div>
      <div className="seg">
        {options.map(o => (
          <div key={o} title={abbrTitle(o)} className={`opt ${vals.includes(o) ? "active" : ""}`} onClick={() => toggle(o)}>{abbrText(o)}</div>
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

// Fallback brush-tip list for when the runtime bridge isn't present (the sketch
// rendered standalone). At runtime BrushPicker reads the canonical list from
// bridge.js (window.ALandEditor.getBrushTips) instead — uploaded tips append
// there. Indices are the brushIdx: 0/1 procedural (Soft/Hard → hardness), 2+ are
// imported PNGs under editor/tips/. Scatter was culled (it duplicated Noise).
const BRUSHES = [
  { id: "round",    name: "Round",      kind: "Procedural", hardness: 0 },
  { id: "splatter", name: "Splatter",   kind: "Imported",   url: "/editor/tips/splatter.png" },
  { id: "cliff",    name: "Cliff",      kind: "Imported",   url: "/editor/tips/cliff.png" },
  { id: "crack",    name: "Crack",      kind: "Imported",   url: "/editor/tips/crack.png" },
];

const PAINT_PALETTE = ["#6b8a4a", "#8a6f4a", "#9a8a6f", "#c4b894", "#5a4a3a", "#3a4a5a", "#789a8a", "#404040"];

// Cosmetic gradient per material name (until real thumbnails exist) — mirrors modals.
const MAT_PICK_GRAD = {
  grass: "linear-gradient(135deg,#3a5a3a,#6b8a4a)", dirt: "linear-gradient(135deg,#8a7a5a,#c4b894)",
  rock: "linear-gradient(135deg,#4a4a48,#8a8580)", sand: "linear-gradient(135deg,#5a4a3a,#c9b78f)",
};
// Real dropdown for the new chunks (biome, optical type, cross-section profile, deck,
// parent, …). Click opens a VPopover (defined in viewport.jsx — loaded before this script
// via a-land.html, shared as a plain global) listing every option; click a row to select.
function SelectOpts({ label, options, value, onChange }) {
  const [open, setOpen] = useState(false);
  const cur = options.indexOf(value) >= 0 ? value : options[0];
  return (
    <div className="field">
      <div className="lbl"><span>{label}</span></div>
      <div className="vt-wrap">
        <div className="select" style={{ cursor: "pointer" }} title="Click to choose" onClick={() => setOpen(o => !o)}>
          <span>{cur}</span><span className="chev"><I.Chev /></span>
        </div>
        {open && (
          <VPopover onClose={() => setOpen(false)}>
            {options.map(o => (
              <div key={o} className={`vt-row ${cur === o ? "sel" : ""}`}
                   onClick={() => { onChange(o); setOpen(false); }}>
                <span className="ck">{cur === o ? <I.Check /> : null}</span>
                <span className="l">{o}</span>
              </div>
            ))}
          </VPopover>
        )}
      </div>
    </div>
  );
}

// Real colour picker — lights & water can be any colour, so a native <input type=color>
// beats a fixed swatch palette. Stores a hex string.
function ColorPicker({ label, value, onChange }) {
  return (
    <div className="field">
      <div className="lbl"><span>{label}</span><span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{value}</span></div>
      <div className="select" style={{ padding: 0, overflow: "hidden", height: 28 }}>
        <input type="color" value={value} onChange={(e) => onChange(e.target.value)}
               style={{ width: "100%", height: 28, border: 0, background: "transparent", cursor: "pointer", padding: 0 }} />
      </div>
    </div>
  );
}

// Numeric-range condition: unchecked = ignored entirely (not a 0..0 range). Mirrors the
// mask-editor's min/max Slider pair (rightpanel.jsx wind-exposure fields) rather than a
// dual-handle slider.
function RangeCond({ label, enabled, onToggle, min, max, onMinChange, onMaxChange, lo = 0, hi = 100, unit = "" }) {
  return (
    <div className="field cond-range">
      <label className="cond-gate" title={`Enable ${label} condition`}>
        <input type="checkbox" checked={!!enabled} onChange={(e) => onToggle(e.target.checked)} />
        <span>{label}</span>
      </label>
      {enabled && (
        <>
          <Slider label="Min" value={min} min={lo} max={hi} unit={unit}
                  onChange={(x) => onMinChange(Math.min(x, max))} />
          <Slider label="Max" value={max} min={lo} max={hi} unit={unit}
                  onChange={(x) => onMaxChange(Math.max(x, min))} />
        </>
      )}
    </div>
  );
}

const COND_TIME_OPTS    = ["Dawn", "Day", "Dusk", "Night"];
const COND_WEATHER_OPTS = ["Clear", "Cloudy", "Rain", "Snow"];
const COND_WATER_OPTS   = ["Above water", "Below water"];

const DEFAULT_CONDITION = {
  timeOfDay: [], weather: [], waterZone: [],   // [] = unconstrained/"always matches"
  windEnabled: false, windMin: 0,  windMax: 40,
};
// NOTE: a "Distance from listener" gate used to live here and was REMOVED. Audible distance
// is already authored once, on the clip (refDistance/maxDistance/distanceModel), and drawn
// in the viewport as the emitter's range ring — a second, independent distance gate could
// only ever disagree with the ring the author is looking at. Old projects carrying
// distEnabled/distMin/distMax still load; the keys are simply ignored and never exported.

// Shared "simple programming" block for Sound emitters AND Light sources — one editor, one
// data shape, so both tool families get identical condition semantics. These semantics are
// no longer aspirational: for SOUND they are enforced at runtime by echo's core/conditions,
// which SoundscapeExport.normalizeCondition feeds. (Lights still ride the same shape without
// a consumer yet.)
//   • within a category (timeOfDay / weather / waterZone), checked options OR together —
//     matches if the current situation is ANY checked value.
//   • a category with nothing checked is unconstrained — always matches.
//   • windEnabled gates its own min/max range independently; disabled = ignored. Wind needs
//     the HOST to report a speed (echo-soundscape.setContext); hosts that don't are permissive.
//   • all enabled categories/ranges AND together for the final "is this active right now" test.
//   • the world situation comes from the game at runtime; in the editor it's the Listen
//     panel's "Preview as" selectors (see ListenBlock).
// How often a source sounds, and how much it varies. Everything here maps straight onto
// echo's ecotope pool machinery — intervals, probability, position scatter, volume/pitch
// ranges have all shipped for a while; a-land just never authored a pool.
//
// Default is Continuous, which is exactly the old behaviour with no key written at all.
const DEFAULT_TRIGGER = {
  mode: "loop",
  minInterval: 4, maxInterval: 12,   // seconds between firings
  probability: 1,                    // chance it actually fires when due (rests)
  jitterR: [0, 6],                   // metres of horizontal scatter around the marker
  jitterY: [0, 0],                   // degrees of elevation scatter
  volumeVar: null, pitchVar: null,   // null = no variation
};

function TriggerEditor({ value, onChange }) {
  const t = { ...DEFAULT_TRIGGER, ...(value || {}) };
  const patch = (p) => onChange({ ...t, ...p });
  const interval = t.mode === "interval";
  return (
    <>
      <Seg label="Plays" options={["Continuous", "Every so often"]}
           value={interval ? "Every so often" : "Continuous"}
           onChange={(x) => patch({ mode: x === "Every so often" ? "interval" : "loop" })} />
      {interval && (
        <>
          <div className="opt-note" style={{ marginTop: 6, opacity: .7, fontSize: 10, lineHeight: 1.4 }}>
            Fires once every {t.minInterval}–{t.maxInterval}s, somewhere within {t.jitterR[1]}m
            of the marker.
          </div>
          <Slider label="Gap — shortest" value={t.minInterval} min={0} max={120} unit="s"
                  onChange={(x) => patch({ minInterval: x, maxInterval: Math.max(x, t.maxInterval) })} />
          <Slider label="Gap — longest" value={t.maxInterval} min={0} max={120} unit="s"
                  onChange={(x) => patch({ maxInterval: x, minInterval: Math.min(x, t.minInterval) })} />
          <Slider label="Chance it plays" value={Math.round(t.probability * 100)} min={0} max={100} unit="%"
                  onChange={(x) => patch({ probability: x / 100 })} />
          <Slider label="Wander" value={t.jitterR[1]} min={0} max={60} unit="m"
                  onChange={(x) => patch({ jitterR: [Math.min(t.jitterR[0], x), x] })} />
          <Slider label="Height wander" value={t.jitterY[1]} min={0} max={80} unit="°"
                  onChange={(x) => patch({ jitterY: [0, x] })} />
          <Slider label="Pitch variation" value={t.pitchVar ? Math.round((t.pitchVar[1] - 1) * 100) : 0}
                  min={0} max={50} unit="%"
                  onChange={(x) => patch({ pitchVar: x > 0 ? [1 - x / 100, 1 + x / 100] : null })} />
        </>
      )}
    </>
  );
}

function ConditionEditor({ value, onChange }) {
  const c = { ...DEFAULT_CONDITION, ...(value || {}) };
  const patch = (p) => onChange({ ...c, ...p });
  return (
    <>
      <div className="opt-note" style={{ marginTop: 8, opacity: .7, textTransform: "uppercase", letterSpacing: ".08em", fontSize: 10 }}>
        Conditions · active when
      </div>
      <CheckSet label="Time of day" options={COND_TIME_OPTS}    values={c.timeOfDay} onChange={(v) => patch({ timeOfDay: v })} />
      <CheckSet label="Weather"     options={COND_WEATHER_OPTS} values={c.weather}   onChange={(v) => patch({ weather: v })} />
      <CheckSet label="Water zone"  options={COND_WATER_OPTS}   values={c.waterZone} onChange={(v) => patch({ waterZone: v })} />
      <RangeCond label="Wind velocity" enabled={c.windEnabled} onToggle={(b) => patch({ windEnabled: b })}
                 min={c.windMin} max={c.windMax} lo={0} hi={120} unit=" km/h"
                 onMinChange={(x) => patch({ windMin: x })} onMaxChange={(x) => patch({ windMax: x })} />
    </>
  );
}

function matPickGrad(name) {
  const k = (name || "").toLowerCase();
  for (const key in MAT_PICK_GRAD) if (k.indexOf(key) >= 0) return MAT_PICK_GRAD[key];
  return "linear-gradient(135deg,#3a5a3a,#6b8a4a)";
}
function openImporter() { window.dispatchEvent(new CustomEvent("aland:open-import")); }

function MaterialPicker({ active = 0, onChange }) {
  // Prefer the real project materials; fall back to the static mock when the bridge
  // isn't ready. The "Browse" tile opens the material importer/browser.
  const B = window.ALandEditor;
  const real = (B && B.getMaterials) ? B.getMaterials() : [];
  const list = real.length
    ? real.map(m => ({ id: m.name, name: m.name, kind: `PBR${m.hasHeight ? " · height" : ""}`, grad: matPickGrad(m.name) }))
    : MATERIALS;
  const cur = list[active] || list[0] || { name: "—", kind: "", grad: matPickGrad(null) };
  const visible = list.slice(0, 11);
  return (
    <div className="field">
      <div className="lbl"><span>Material</span><span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{visible.length} / {list.length}</span></div>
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
        <div className="m more" title="Browse materials" onClick={openImporter}><I.More /></div>
      </div>
    </div>
  );
}

// Route surface material — swatch strip over the real project materials with their REAL
// preview balls (lazily rendered via getMaterialThumb; gradient fallback until then).
// Carries the material NAME (what the route def stores). "None" = no ribbon texture.
// value/onChange so both the road tool (tool value) and the RouteInspector (retarget
// selected routes) drive the same strip. The Library button opens the material modal.
function PathMaterialField({ value, onChange }) {
  const B = window.ALandEditor;
  const [thumbs, setThumbs] = React.useState({});
  const real = (B && B.getMaterials) ? B.getMaterials() : [];
  React.useEffect(() => {
    if (!B || !B.getMaterialThumb) return;
    const next = {};
    real.forEach((m) => { const t = m.thumb || B.getMaterialThumb(m.index); if (t) next[m.name] = t; });
    setThumbs(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [real.length]);
  const cur = value || null;
  const sw = (m) => thumbs[m.name]
    ? { backgroundImage: `url(${thumbs[m.name]})`, backgroundSize: "cover", backgroundPosition: "center" }
    : { background: matPickGrad(m.name) };
  return (
    <div className="field">
      <div className="lbl"><span>Surface Material</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{cur || "none"}</span></div>
      <div className="mat-strip">
        <div className={`m ${!cur ? "active" : ""}`} title="No ribbon texture"
             style={{ background: "#20242c", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-faint)", fontSize: 9 }}
             onClick={() => onChange && onChange(null)}>—</div>
        {real.slice(0, 10).map((m) => (
          <div key={m.name} className={`m ${cur === m.name ? "active" : ""}`} title={m.name}
               style={sw(m)}
               onClick={() => onChange && onChange(m.name)} />
        ))}
        <div className="m more" title="Open the material library" onClick={openImporter}><I.More /></div>
      </div>
    </div>
  );
}

// Can this route actually BUILD a bridge? Mirrors the gate in _ensureRouteSolve: a deck
// needs mesh geometry, so a texture-only route or a kit with no Bridge bits never gets
// bridge spans no matter what the toggle says. Without this the "deck" is just the
// texture strip flying on the solved chord, skirt and all.
function hasDeckBits(surfaceMode, kitId) {
  const B = window.ALandEditor;
  if ((surfaceMode ?? "Texture") === "Texture") return false;
  return !!(B && B._kitHasState && B._kitHasState(kitId, "bridge"));
}

// Path KIT picker + inline editor. A kit is the Paths chunk's mesh set — pieces that CHAIN
// end-to-end along the route (authored length along +Z). This compact editor covers v1:
// pick a kit (or None), create one, add pieces from the object library strip (click = add
// as a repeating piece), click a piece's badge to cycle its role (repeat → start → end),
// Shift-click a piece to remove it (Alt-click is an alias; Linux window managers eat it).
function PathKitField({ v, set }) {
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  // Which STATE's bits are being edited: road pieces lay today; stair/bridge bits are
  // stored now and consumed when those states land (they'll stretch/step to fit spans).
  const [kitState, setKitState] = React.useState("surface");
  const STATE_LABELS = { surface: "Road", stairs: "Stairs", bridge: "Bridge" };
  const STATE_IDS = { Road: "surface", Stairs: "stairs", Bridge: "bridge" };
  React.useEffect(() => {
    if (!B || !B.pathKits || !B.pathKits.subscribe) return;
    return B.pathKits.subscribe(force);
  }, []);
  React.useEffect(() => {
    if (!B || !B.objects || !B.objects.subscribe) return;
    return B.objects.subscribe(force);
  }, []);
  const kits = (B && B.pathKits) ? B.pathKits.getKits() : [];
  const kit = (B && B.pathKits && v.kit) ? B.pathKits.getKit(v.kit) : null;
  const assets = (B && B.objects && B.objects.getAssets) ? B.objects.getAssets() : [];
  const assetOf = (id) => assets.find((a) => a.id === id);
  const ROLES = ["repeat", "start", "end"];
  // Pieces of the ACTIVE state, carrying their index in the full list so edits land right.
  const statePieces = kit
    ? kit.pieces.map((p, i) => ({ p, i })).filter((e) => (e.p.state || "surface") === kitState)
    : [];
  const cycleRole = (i) => {
    const pieces = kit.pieces.slice();
    const r = ROLES[(ROLES.indexOf(pieces[i].role || "repeat") + 1) % ROLES.length];
    pieces[i] = { ...pieces[i], role: r };
    B.pathKits.setPieces(kit.id, pieces);
  };
  const removePiece = (i) => {
    const pieces = kit.pieces.slice(); pieces.splice(i, 1);
    B.pathKits.setPieces(kit.id, pieces);
  };
  const addPiece = (assetId) => {
    if (!kit) return;
    B.pathKits.setPieces(kit.id, kit.pieces.concat([{ assetId, role: "repeat", weight: 1, state: kitState }]));
  };
  const newKit = () => { const id = B.pathKits.createKit("Kit " + (kits.length + 1), []); set("kit", id); };
  const openBrowser = () => window.dispatchEvent(new CustomEvent("aland:open-objects"));
  const tile = (on) => ({
    position: "relative", aspectRatio: "1 / 1", borderRadius: 5, cursor: "pointer",
    border: `1px solid ${on ? "var(--accent, #6b8aff)" : "var(--border)"}`,
    background: "#0e1014", overflow: "hidden",
  });
  return (
    <div className="field">
      <div className="lbl"><span>Mesh Kit</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{kit ? kit.name : "none"}</span></div>
      <div style={{ display: "flex", gap: 6, marginBottom: 6, alignItems: "flex-end" }}>
        <div style={{ flex: 1 }}>
          <SelectOpts label="Kit" options={["None (texture only)", ...kits.map((k) => k.name)]}
                      value={kit ? kit.name : "None (texture only)"}
                      onChange={(x) => { const k = kits.find((q) => q.name === x); set("kit", k ? k.id : null); }} />
        </div>
        <button type="button" className="btn sm" onClick={newKit} title="Create an empty kit" style={{ marginBottom: 10 }}>＋</button>
      </div>
      {kit && (
        <>
          <Seg label="Bits" options={["Road", "Stairs", "Bridge"]} value={STATE_LABELS[kitState]}
               onChange={(x) => setKitState(STATE_IDS[x] || "surface")} />
          {statePieces.length > 0 && (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 5, marginBottom: 6 }}>
              {statePieces.map(({ p, i }) => {
                const a = assetOf(p.assetId);
                return (
                  <div key={i} style={tile(false)} title={`${a ? a.name : "missing"}: click to cycle role, Shift-click to remove`}
                       onClick={(e) => { if (e.shiftKey || e.altKey) removePiece(i); else cycleRole(i); }}>
                    {a && a.thumbnail
                      ? <img src={a.thumbnail} alt="" style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }} />
                      : <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-faint)", fontSize: 9 }}>✕</div>}
                    <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, padding: "1px 3px", fontSize: 8,
                                  background: "rgba(0,0,0,.6)", color: (p.role || "repeat") === "repeat" ? "var(--text)" : "var(--accent, #6b8aff)",
                                  textTransform: "uppercase", letterSpacing: ".05em" }}>{p.role || "repeat"}</div>
                  </div>
                );
              })}
            </div>
          )}
          {kitState !== "surface" && (
            <div className="opt-note" style={{ margin: "0 0 4px" }}>
              {STATE_LABELS[kitState]} bits are stored now; the {STATE_LABELS[kitState].toLowerCase()} state lays them next round.</div>
          )}
          <div className="opt-note" style={{ margin: "0 0 4px" }}>Add pieces (length runs along the model's Z):</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 5, maxHeight: 130, overflowY: "auto" }}>
            {assets.map((a) => (
              <div key={a.id} style={tile(false)} title={`Add ${a.name} to ${kit.name} (${STATE_LABELS[kitState]})`} onClick={() => addPiece(a.id)}>
                {a.thumbnail
                  ? <img src={a.thumbnail} alt="" style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }} />
                  : <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-faint)", fontSize: 9 }}>…</div>}
              </div>
            ))}
          </div>
          <button type="button" className="btn sm" onClick={openBrowser}
                  title="Open the object library to browse, import, configure and split pieces"
                  style={{ marginTop: 6, width: "100%", display: "flex", alignItems: "center", justifyContent: "center", gap: 6 }}>
            <I.Objects /> Object Library
          </button>
          {assets.length === 0 && (
            <div style={{ marginTop: 6, padding: "10px 8px", fontSize: 11, color: "var(--text-faint)", textAlign: "center", border: "1px dashed var(--border)", borderRadius: 6 }}>
              No objects imported yet — kits pull pieces from the Object Library.</div>
          )}
        </>
      )}
    </div>
  );
}

// Shared chrome for the rail's asset grids: a folder/group filter, a search box, and a CAPPED
// scroller. Both rail pickers used to render every asset in one uncapped grid, which pushed the
// rest of the rail off-screen once a project had more than a couple of dozen objects — and
// ignored the folders the Object Library modal already lets you build.
//
// The filter rule is lifted from that modal (modals.jsx, `visible`) so the two agree: a group
// filter takes precedence, else the folder, but a SEARCH QUERY GOES GLOBAL across both. Callers
// pass the full asset list and render their own tiles from the filtered one.
function AssetStrip({ assets, children, maxHeight = 240 }) {
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  const [pick, setPick] = useState("all");   // "all" | "f:<folderId>" | "g:<groupId>"
  const [query, setQuery] = useState("");
  React.useEffect(() => {
    const subs = [];
    if (B && B.objectFolders && B.objectFolders.subscribe) subs.push(B.objectFolders.subscribe(force));
    if (B && B.objectGroups && B.objectGroups.subscribe) subs.push(B.objectGroups.subscribe(force));
    return () => subs.forEach((u) => u && u());
  }, []);
  const folders = (B && B.objectFolders && B.objectFolders.getFolders) ? B.objectFolders.getFolders() : [];
  const groups = (B && B.objectGroups && B.objectGroups.getGroups) ? B.objectGroups.getGroups() : [];

  // A folder or group deleted from the modal must not leave the strip filtering on a ghost —
  // fall back to All rather than silently showing an empty grid.
  // "f:" with an empty id is the Unfiled bucket, which is always valid.
  const known = pick === "all"
    || (pick.startsWith("f:") && (pick === "f:" || folders.some((f) => f.id === pick.slice(2))))
    || (pick.startsWith("g:") && groups.some((g) => g.id === pick.slice(2)));
  const sel = known ? pick : "all";

  const q = query.trim().toLowerCase();
  const visible = assets.filter((a) => {
    if (q) return (a.name || "").toLowerCase().includes(q);
    if (sel.startsWith("g:")) {
      const g = groups.find((x) => x.id === sel.slice(2));
      return !!g && (g.assetIds || []).indexOf(a.id) >= 0;
    }
    if (sel.startsWith("f:")) return (a.folder || null) === (sel.slice(2) || null);
    return true;
  });
  const countIn = (fn) => assets.filter(fn).length;

  return (
    <React.Fragment>
      {(folders.length > 0 || groups.length > 0 || assets.length > 12) && (
        <div className="asset-strip-head">
          <select value={sel} onChange={(e) => setPick(e.target.value)} title="Filter by folder or group">
            <option value="all">All ({assets.length})</option>
            {folders.length > 0 && (
              <optgroup label="Folders">
                {folders.map((f) => (
                  <option key={f.id} value={"f:" + f.id}>{f.name} ({countIn((a) => (a.folder || null) === f.id)})</option>
                ))}
                <option value="f:">Unfiled ({countIn((a) => !a.folder)})</option>
              </optgroup>
            )}
            {groups.length > 0 && (
              <optgroup label="Groups">
                {groups.map((g) => (
                  <option key={g.id} value={"g:" + g.id}>{g.name} ({(g.assetIds || []).length})</option>
                ))}
              </optgroup>
            )}
          </select>
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search…"
                 title="Search every folder" />
        </div>
      )}
      <div className="asset-strip" style={{ maxHeight: maxHeight }}>
        {children(visible)}
        {visible.length === 0 && assets.length > 0 && (
          <div style={{ padding: "10px 6px", fontSize: 11, color: "var(--text-faint)", textAlign: "center" }}>
            {q ? "No matches." : "Nothing here yet."}
          </div>
        )}
      </div>
    </React.Fragment>
  );
}

// Object asset picker — thumbnail grid of imported GLB/GLTF models + an Import button.
// Reads the real ObjectLibrary via the bridge; selecting sets the tool's asset id.
// (Placement/scatter rendering is a later pass — this is the browse + import surface.)
function ObjectPicker({ v, set }) {
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  React.useEffect(() => {
    if (!B || !B.objects || !B.objects.subscribe) return;
    return B.objects.subscribe(force);
  }, []);
  const assets = (B && B.objects && B.objects.getAssets) ? B.objects.getAssets() : [];
  const activeId = v.asset;
  // The compact strip is the quick in-tool library; the + opens the full browser (which
  // owns import). Picking there sets this tool's asset via app's useObjectAsset handler.
  const openBrowser = () => window.dispatchEvent(new CustomEvent("aland:open-objects"));
  const tile = (set_) => ({
    position: "relative", aspectRatio: "1 / 1", borderRadius: 5, cursor: "pointer",
    border: `1px solid ${set_ ? "var(--accent, #6b8aff)" : "var(--border)"}`,
    background: "#0e1014", overflow: "hidden",
  });
  return (
    <div className="field">
      <div className="lbl">
        <span>Asset</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{assets.length}</span>
      </div>
      <AssetStrip assets={assets}>
        {(visible) => (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 6 }}>
            {visible.map(a => (
              <div key={a.id} style={tile(a.id === activeId)} title={a.name} onClick={() => set("asset", a.id)}>
                {a.thumbnail
                  ? <img src={a.thumbnail} alt={a.name} style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }} />
                  : <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-faint)", fontSize: 9 }}>{a._failed ? "✕" : "…"}</div>}
                <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, padding: "2px 4px", fontSize: 9,
                              background: "rgba(0,0,0,.55)", color: "var(--text)", whiteSpace: "nowrap",
                              overflow: "hidden", textOverflow: "ellipsis" }}>{a.name}</div>
              </div>
            ))}
          </div>
        )}
      </AssetStrip>
      <button type="button" className="btn sm" onClick={openBrowser}
              title="Open the object library to browse, import, configure and split objects"
              style={{ marginTop: 8, width: "100%", display: "flex", alignItems: "center", justifyContent: "center", gap: 6 }}>
        <I.Objects /> Object Library
      </button>
      {assets.length === 0 && (
        <div style={{ marginTop: 8, padding: "12px 10px", fontSize: 11, lineHeight: 1.5, color: "var(--text-faint)", textAlign: "center", border: "1px dashed var(--border)", borderRadius: 6 }}>No objects yet — open the Object Library to import.</div>
      )}
    </div>
  );
}

// Sound clip picker — the audio sibling of ObjectPicker. Waveform tiles from the real
// SoundLibrary (B.sounds); click a tile to set the tool's clip, ▶ to audition it, and the
// Sound Library button opens the full browse/import/configure modal. The FIRST imported clip
// is the implicit default (the bridge's _activeSoundId falls back to it), so placing works
// the moment anything is imported.
function SoundClipPicker({ v, set }) {
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  const [playingId, setPlayingId] = useState(null);
  React.useEffect(() => {
    if (!B || !B.sounds || !B.sounds.subscribe) return;
    return B.sounds.subscribe(force);
  }, []);
  React.useEffect(() => () => { if (B && B.sounds && B.sounds.stopPreview) B.sounds.stopPreview(); }, []);
  const assets = (B && B.sounds && B.sounds.getAssets) ? B.sounds.getAssets() : [];
  const activeId = v.clip || (assets[0] && assets[0].id);   // mirror the bridge's fallback
  const openBrowser = () => window.dispatchEvent(new CustomEvent("aland:open-sounds"));
  const audition = (e, a) => {
    e.stopPropagation();
    if (!B || !B.sounds || !B.sounds.preview) return;
    if (playingId === a.id) { B.sounds.stopPreview(); return; }   // stop fires onEnd → reset
    setPlayingId(a.id);
    if (!B.sounds.preview(a.id, () => setPlayingId(null))) setPlayingId(null);
  };
  return (
    <div className="field">
      <div className="lbl">
        <span>Sound Clip</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{assets.length}</span>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {assets.map(a => (
          <div key={a.id} title={a.name} onClick={() => set("clip", a.id)}
               style={{ position: "relative", display: "flex", alignItems: "center", gap: 8, padding: 5,
                        borderRadius: 5, cursor: "pointer", background: "#0e1014", overflow: "hidden",
                        border: `1px solid ${a.id === activeId ? "var(--accent, #6b8aff)" : "var(--border)"}` }}>
            <button type="button" title={playingId === a.id ? "Stop" : "Play"}
                    onClick={(e) => audition(e, a)}
                    style={{ flex: "0 0 auto", width: 22, height: 22, borderRadius: 11, cursor: "pointer",
                             border: "1px solid var(--border)", background: "var(--bg2)", color: "var(--text)",
                             display: "flex", alignItems: "center", justifyContent: "center", fontSize: 9, padding: 0 }}>
              {playingId === a.id ? "■" : "▶"}
            </button>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 11, color: "var(--text)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{a.name}</div>
              <div style={{ height: 16, marginTop: 2 }}>
                {a.thumbnail
                  ? <img src={a.thumbnail} alt="" style={{ height: "100%", width: "100%", objectFit: "fill", display: "block", opacity: .8 }} />
                  : <div style={{ fontSize: 9, color: "var(--text-faint)" }}>{a._failed ? "decode failed" : "decoding…"}</div>}
              </div>
            </div>
            <span style={{ flex: "0 0 auto", fontFamily: "var(--font-mono)", fontSize: 9, color: "var(--text-faint)" }}>
              {a.duration != null ? `${a.duration.toFixed(1)}s` : "…"}
            </span>
          </div>
        ))}
      </div>
      <button type="button" className="btn sm" onClick={openBrowser}
              title="Open the sound library to import, audition and configure clips (loudness, range, loop)"
              style={{ marginTop: 8, width: "100%", display: "flex", alignItems: "center", justifyContent: "center", gap: 6 }}>
        <I.Sound /> Sound Library
      </button>
      {assets.length === 0 && (
        <div style={{ marginTop: 8, padding: "12px 10px", fontSize: 11, lineHeight: 1.5, color: "var(--text-faint)", textAlign: "center", border: "1px dashed var(--border)", borderRadius: 6 }}>No clips yet — open the Sound Library to import audio.</div>
      )}
    </div>
  );
}

// Spot-cookie picker — projection textures for spot lights (B.cookies, the image sibling of
// B.sounds). Renders nothing until the cookie store exists (it lands with the cookie library);
// "None" clears the projection. Tiles show the image itself.
function CookiePicker({ v, set }) {
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  React.useEffect(() => {
    if (!B || !B.cookies || !B.cookies.subscribe) return;
    return B.cookies.subscribe(force);
  }, []);
  if (!B || !B.cookies) return null;
  const assets = (B.cookies.getAssets && B.cookies.getAssets()) || [];
  const openBrowser = () => window.dispatchEvent(new CustomEvent("aland:open-cookies"));
  return (
    <div className="field">
      <div className="lbl">
        <span>Cookie</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{assets.length}</span>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 6 }}>
        <div title="No cookie" onClick={() => set("cookie", null)}
             style={{ position: "relative", aspectRatio: "1", borderRadius: 5, cursor: "pointer",
                      background: "#0e1014", display: "flex", alignItems: "center", justifyContent: "center",
                      fontSize: 10, color: "var(--text-faint)",
                      border: `1px solid ${!v.cookie ? "var(--accent, #6b8aff)" : "var(--border)"}` }}>None</div>
        {assets.map(a => (
          <div key={a.id} title={a.name} onClick={() => set("cookie", a.id)}
               style={{ position: "relative", aspectRatio: "1", borderRadius: 5, cursor: "pointer",
                        background: "#0e1014", overflow: "hidden",
                        border: `1px solid ${a.id === v.cookie ? "var(--accent, #6b8aff)" : "var(--border)"}` }}>
            {a.thumbnail
              ? <img src={a.thumbnail} alt={a.name} style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
              : <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-faint)", fontSize: 9 }}>…</div>}
          </div>
        ))}
      </div>
      <button type="button" className="btn sm" onClick={openBrowser}
              title="Open the cookie library to import projection textures (gobo/window/leaf masks)"
              style={{ marginTop: 8, width: "100%", display: "flex", alignItems: "center", justifyContent: "center", gap: 6 }}>
        <I.Lighting /> Cookie Library
      </button>
    </div>
  );
}

// Composite thumbnail for an object group: up to 3 member thumbnails side by side, so the tile
// reads as "a set" at a glance. Empty group → a faint placeholder.
function GroupThumb({ group, assets }) {
  const members = (group.assetIds || []).map((id) => assets.find((a) => a.id === id)).filter(Boolean).slice(0, 3);
  return (
    <div style={{ width: "100%", height: "100%", display: "flex", gap: 1, background: "#0e1014" }}>
      {members.length === 0
        ? <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-faint)", fontSize: 9 }}>empty</div>
        : members.map((a, i) => (
            <div key={i} style={{ flex: 1, minWidth: 0 }}>
              {a.thumbnail
                ? <img src={a.thumbnail} alt="" style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }} />
                : <div style={{ width: "100%", height: "100%" }} />}
            </div>
          ))}
    </div>
  );
}

// Scatter palette — the active objects layer's weighted set of entries. Each entry is a single
// ASSET (click a thumbnail) or a GROUP (click a group tile; resolves to a random member per drawn
// instance). Each member gets a weight slider. Empty palette → Scatter falls back to the single
// picked asset. Groups are created in the Object Library (multi-select). Reads/writes layer store.
function ScatterPalette() {
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  React.useEffect(() => {
    const subs = [];
    if (B && B.objects && B.objects.subscribe) subs.push(B.objects.subscribe(force));
    if (B && B.objectGroups && B.objectGroups.subscribe) subs.push(B.objectGroups.subscribe(force));
    if (B && B.layers && B.layers.subscribe) subs.push(B.layers.subscribe(force));
    return () => subs.forEach((u) => u && u());
  }, []);
  const assets = (B && B.objects && B.objects.getAssets) ? B.objects.getAssets() : [];
  const groups = (B && B.objectGroups && B.objectGroups.getGroups) ? B.objectGroups.getGroups() : [];
  const layer = (B && B.layers && B.layers.getActiveLayer) ? B.layers.getActiveLayer() : null;
  const isObjLayer = !!(layer && layer.kind === "objects");
  const palette = (isObjLayer && layer.objects && layer.objects.palette) || [];
  const inPal = (id) => palette.some((e) => e.assetId === id);
  const inPalGroup = (gid) => palette.some((e) => e.groupId === gid);
  const nameOf = (id) => { const a = assets.find((x) => x.id === id); return a ? a.name : id; };
  const thumbOf = (id) => { const a = assets.find((x) => x.id === id); return a ? a.thumbnail : null; };
  const groupOf = (gid) => groups.find((g) => g.id === gid) || null;
  const toggle = (id) => layer && B.layers.togglePalette && B.layers.togglePalette(layer.id, id);
  const toggleGroup = (gid) => layer && B.layers.togglePaletteGroup && B.layers.togglePaletteGroup(layer.id, gid);
  const setW = (key, w) => layer && B.layers.setPaletteWeight && B.layers.setPaletteWeight(layer.id, key, w);
  const openBrowser = () => window.dispatchEvent(new CustomEvent("aland:open-objects"));
  const tile = (on) => ({
    position: "relative", aspectRatio: "1 / 1", borderRadius: 5, cursor: "pointer",
    border: `2px solid ${on ? "var(--accent, #6b8aff)" : "var(--border)"}`,
    background: "#0e1014", overflow: "hidden", opacity: on ? 1 : 0.7,
  });
  const badge = (
    <div style={{ position: "absolute", top: 2, right: 2, width: 14, height: 14, borderRadius: 7, background: "var(--accent,#6b8aff)", color: "#fff", fontSize: 10, lineHeight: "14px", textAlign: "center" }}>✓</div>
  );
  return (
    <div className="field">
      <div className="lbl">
        <span>Scatter Palette</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{palette.length} / {assets.length + groups.length}</span>
      </div>
      {!isObjLayer && (
        <div style={{ fontSize: 11, color: "var(--text-faint)", marginBottom: 6 }}>Select an Objects layer to build its palette.</div>
      )}
      {groups.length > 0 && (
        <>
          <div style={{ fontSize: 10, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em", margin: "2px 0 4px" }}>Groups</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 6, marginBottom: 8 }}>
            {groups.map((g) => (
              <div key={g.id} style={tile(inPalGroup(g.id))} title={`${g.name} (${(g.assetIds || []).length})${inPalGroup(g.id) ? " — in palette" : ""}`} onClick={() => toggleGroup(g.id)}>
                <GroupThumb group={g} assets={assets} />
                <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, fontSize: 9, padding: "1px 3px", background: "rgba(0,0,0,.55)", color: "#fff", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{g.name}</div>
                {inPalGroup(g.id) && badge}
              </div>
            ))}
          </div>
        </>
      )}
      {assets.length > 0 && groups.length > 0 && (
        <div style={{ fontSize: 10, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em", margin: "2px 0 4px" }}>Objects</div>
      )}
      <AssetStrip assets={assets}>
        {(visible) => (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 6 }}>
            {visible.map((a) => (
              <div key={a.id} style={tile(inPal(a.id))} title={`${a.name}${inPal(a.id) ? " — in palette" : ""}`} onClick={() => toggle(a.id)}>
                {a.thumbnail
                  ? <img src={a.thumbnail} alt={a.name} style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }} />
                  : <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-faint)", fontSize: 9 }}>{a._failed ? "✕" : "…"}</div>}
                {inPal(a.id) && badge}
              </div>
            ))}
          </div>
        )}
      </AssetStrip>
      {palette.length > 0 && (
        <div className="asset-strip" style={{ marginTop: 8, maxHeight: 200 }}>
          {palette.map((e) => {
            const key = e.assetId || e.groupId;
            const g = e.groupId ? groupOf(e.groupId) : null;
            return (
              <div key={key} style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 4 }}>
                <div style={{ width: 22, height: 22, borderRadius: 4, background: "#0e1014", overflow: "hidden", flex: "0 0 auto" }}>
                  {e.groupId
                    ? (g && <GroupThumb group={g} assets={assets} />)
                    : (thumbOf(e.assetId) && <img src={thumbOf(e.assetId)} alt="" style={{ width: "100%", height: "100%", objectFit: "contain" }} />)}
                </div>
                <span style={{ flex: 1, fontSize: 11, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                  {e.groupId ? (g ? `${g.name} ⚘` : "(missing group)") : nameOf(e.assetId)}
                </span>
                <Slider label="" value={Math.round((e.weight ?? 1) * 100)} min={0} max={300} unit="%" onChange={(x) => setW(key, x / 100)} />
              </div>
            );
          })}
        </div>
      )}
      <button type="button" className="btn sm" onClick={openBrowser}
              style={{ marginTop: 8, width: "100%", display: "flex", alignItems: "center", justifyContent: "center", gap: 6 }}>
        <I.Objects /> Object Library
      </button>
      {assets.length === 0 && (
        <div style={{ marginTop: 8, padding: "12px 10px", fontSize: 11, lineHeight: 1.5, color: "var(--text-faint)", textAlign: "center", border: "1px dashed var(--border)", borderRadius: 6 }}>No objects yet — open the Object Library to import.</div>
      )}
    </div>
  );
}

// Live brush-tip thumbnail. Draws the ACTUAL weight field the engine paints with,
// so the preview is always truthful: procedural tips render their shape via the
// runtime's rasterizer, updating live with the Hardness + Squareness sliders;
// imported/uploaded tips sample their decoded BrushTip. Black while one decodes.
function TipThumb({ desc, hardness, squareness, size }) {
  const ref = React.useRef(null);
  React.useEffect(() => {
    const cv = ref.current; if (!cv) return;
    const n = size; cv.width = n; cv.height = n;
    const g = cv.getContext("2d");
    const im = g.createImageData(n, n);
    const T = window.ALand && window.ALand.runtime && window.ALand.runtime.tools;
    const proc = desc.kind !== "Imported";
    // One shared rasterizer feeds both this swatch and the 3D on-terrain cursor, so
    // they stay truthful to each other. Imported tip not decoded yet → stays black.
    if (T && (proc || desc.tip))
      T.rasterizeBrushField(im.data, { size: n, hardness, squareness: squareness || 0, tip: proc ? null : desc.tip, mode: "gray" });
    g.putImageData(im, 0, 0);
  }, [desc, desc.tip, hardness, squareness, size]);
  return <canvas ref={ref} style={{ width: "100%", height: "100%", display: "block", borderRadius: 4, background: "#0e1014" }} />;
}

function BrushPicker({ v, set, kind = "terrain", tileMode = false }) {
  const active = v.brushIdx ?? 0;
  // Re-render when the bridge's tip registry changes (async decode / upload).
  const [, force] = React.useReducer((x) => x + 1, 0);
  React.useEffect(() => {
    const B = window.ALandEditor; if (!B) return;
    B.onTipsChanged = force;
    return () => { if (B.onTipsChanged === force) B.onTipsChanged = null; };
  }, []);
  const fileRef = React.useRef(null);

  // Tips are scoped per kind ('terrain' sculpt vs 'texture' paint) so each tool family
  // has its own palette + import button. Reset brushIdx if it overruns this set.
  const B = window.ALandEditor;
  const tips = (B && B.getBrushTips && B.getBrushTips(kind)) || BRUSHES;
  const cur = tips[active] || tips[0];
  const procedural = cur.kind !== "Imported";
  const liveHardness = procedural ? (v.hardness ?? Math.round((cur.hardness || 0) * 100)) : 0;
  const liveSquare = procedural ? (v.square ?? 0) : 0;

  // Pick a tip; for procedural presets, seed the Hardness slider from the preset.
  const pick = (i) => {
    set("brushIdx", i);
    const d = tips[i];
    if (d && d.kind !== "Imported") set("hardness", Math.round((d.hardness || 0) * 100));
  };
  const onFiles = (e) => {
    const files = e.target.files;
    if (B && B.importBrushFiles && files && files.length) B.importBrushFiles(files, kind);
    e.target.value = "";   // allow re-selecting the same file
  };

  return (
    <div className="field">
      <div className="lbl"><span>Brush Tip</span><span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{cur.kind}</span></div>
      <div className="brush-pick">
        <div className="preview" style={{ background: "#0e1014" }}>
          <div className="blob"><TipThumb desc={cur} hardness={liveHardness / 100} squareness={liveSquare / 100} size={56} /></div>
        </div>
        <div className="meta">
          <div className="n">{cur.name}</div>
          <div className="k">Tap to swap</div>
        </div>
        <div className="acts">
          <button className="bb" title="Import image(s) as brush tip" onClick={() => fileRef.current && fileRef.current.click()}><I.Import /></button>
          <input ref={fileRef} type="file" accept="image/*" multiple style={{ display: "none" }} onChange={onFiles} />
        </div>
      </div>
      {procedural && (
        <Slider label="Hardness" value={liveHardness} unit="%" onChange={(x) => set("hardness", x)} />
      )}
      {procedural && !tileMode && (
        <Slider label="Squareness" value={liveSquare} unit="%" onChange={(x) => set("square", x)} />
      )}
      {!procedural && (
        <Slider label="Rotation" value={v.rotate ?? 0} min={0} max={360} onChange={(x) => set("rotate", x)} unit="°" />
      )}
      {!procedural && !tileMode && (
        <Slider label="Rotation Jitter" value={v.jitter ?? 0} unit="%" onChange={(x) => set("jitter", x)} />
      )}
      <div className="brush-strip">
        {tips.map((b, i) => (
          <div key={b.id}
               className={`b ${i === active ? "active" : ""}`}
               title={b.name}
               onClick={() => pick(i)}>
            <div className="tile">
              <TipThumb desc={b} hardness={(b.hardness || 0)} size={40} />
            </div>
            <div className="meta">
              <div className="n">{b.name}</div>
              <div className="k">{b.kind}</div>
            </div>
            <div className="tag">{b.kind === "Imported" ? "IMG" : "PROC"}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

// Axis selector for the Objects Move tool. Drops the Y option for a Relative selection (a
// ground-glued object can't move vertically — Y only makes sense once it's Absolute). Polls the
// bridge selection (editor-session state) like the Transform inspector.
function ObjectAxisField({ value, onChange }) {
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  React.useEffect(() => { const id = setInterval(force, 300); return () => clearInterval(id); }, []);
  const ids = (B && B._objSelectionIds && B._objSelectionIds()) || [];
  const insts = (ids.length && B._objectInstancesByIds) ? B._objectInstancesByIds(ids) : [];
  const anyAbs = insts.some((i) => i.yMode === "absolute");
  const opts = anyAbs ? ["Free", "X", "Y", "Z"] : ["Free", "X", "Z"];
  const val = (!anyAbs && value === "Y") ? "Free" : value;   // Y not offered → show Free
  return <Seg label="Axis" options={opts} value={val} onChange={onChange} />;
}

// INSTANCE-mode selection tools (objects / sound / lighting) get their OWN option sets — the
// shared TOOL_OPTS entries are tuned for PIXEL selection (geom/paint). Instances are discrete,
// so: no feather, snap is Off/Grid only, scale is In-place/Group (not per-axis), and the dead
// pivot Seg / lasso are gone.
const INST_SEL_MODES = { objects: 1, sound: 1, lighting: 1 };
const INST_SEL_OPTS = {
  select:    { title: "Pick",    fields: ["mode"] },
  marquee:   { title: "Marquee", fields: ["mode"] },
  move:      { title: "Move",    fields: ["axis", "space", "snap", "gridSize", "gridOffset"],
               info: "Hold Ctrl while dragging to ignore the grid for that drag." },
  rotate:    { title: "Rotate",  fields: ["rotAxis", "angleSnap", "angle", "angleStart", "pivot"],
               info: "Shift-click empty ground (or drag the amber knob) to place the pivot cursor and turn about it. Pivot switches back to Center any time." },
  scale:     { title: "Scale",   fields: ["scaleMode", "pivot"],
               info: "In place grows each object about its own centre. Group spreads them about the pivot: Shift-click empty ground (or drag the amber knob) to place the pivot cursor." },
};
// Lighting's Scale has no In-place/Group choice — it resizes each light's own natural size
// (cone angle / panel / GI radius / point range), it doesn't spread positions about a pivot.
const LGT_SEL_OPTS = Object.assign({}, INST_SEL_OPTS, {
  scale: { title: "Scale", fields: [], info: "Drag out from the light to resize it: spot → cone angle, area & GI panel → width/height, GI sphere → radius, point → range." },
});

// Selection combine mode (New/Add/Sub/Intersect). The button reflects a held modifier LIVE —
// Shift shows Add, Ctrl shows Sub — matching what the next action will do; clicking sets the
// default for when no modifier is held.
// Rotate/Scale pivot. "Cursor" is the amber marker Shift-click drops (B._pivotCursor); before
// one is placed it falls back to the centre. The old "3D Cursor" value reads as Cursor, the
// never-wired "Origin" as Center.
// Paint Bucket Region / Sample, with what each one means on hover.
const FILL_REGIONS = [
  { value: "All",        title: "The whole selection, or the whole world with nothing selected" },
  { value: "Contiguous", title: "The connected area around the click that's within Tolerance of it" },
  { value: "Similar",    title: "Everywhere within Tolerance of the click, connected or not" },
];
const FILL_SAMPLES = [
  { value: "Layer", title: "Compare this layer's own coverage" },
  { value: "All",   title: "Compare what you see: the mix of every visible texture layer" },
];

// A tool's passing message from the bridge (B.hint), shown for a few seconds.
function ToolHint() {
  const [h, setH] = React.useState(null);
  React.useEffect(() => {
    const B = window.ALandEditor; if (!B) return;
    let timer = 0;
    const show = (x) => { setH(x); clearTimeout(timer); timer = setTimeout(() => setH(null), 3200); };
    B.onHint = show;
    return () => { clearTimeout(timer); if (B.onHint === show) B.onHint = null; };
  }, []);
  if (!h) return null;
  return <div style={{ marginTop: 8, padding: "6px 8px", fontSize: 11, lineHeight: 1.4, color: "var(--text)", background: "var(--bg-2, rgba(255,255,255,.04))", border: "1px solid var(--border)", borderRadius: 6 }}>{h.msg}</div>;
}

const PIVOT_OPTS = [
  { value: "Center", title: "The selection's centre" },
  { value: "Cursor", title: "The pivot cursor — Shift-click the ground to place it" },
];
const SCALE_AXES = [
  { value: "XYZ", title: "Footprint and height together" },
  { value: "XZ",  title: "Footprint only" },
  { value: "X",   title: "Stretch along X" },
  { value: "Z",   title: "Stretch along Z" },
  { value: "Y",   title: "Height of the relief only" },
];

// The modifier keys held right now, live (cleared when the window loses focus). Shared by the
// Mode pills and the World painter's eyedropper cursor.
function useHeldMods() {
  const [mods, setMods] = React.useState({ shift: false, ctrl: false, alt: false });
  React.useEffect(() => {
    const upd = (e) => setMods({ shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey });
    const clear = () => setMods({ shift: false, ctrl: false, alt: false });
    window.addEventListener("keydown", upd); window.addEventListener("keyup", upd); window.addEventListener("blur", clear);
    return () => { window.removeEventListener("keydown", upd); window.removeEventListener("keyup", upd); window.removeEventListener("blur", clear); };
  }, []);
  return mods;
}

function ModeField({ value, onChange, noIntersect }) {
  const mods = useHeldMods();
  const effective = mods.shift ? "Add" : (mods.ctrl ? "Sub" : value);
  // Intersect is meaningless for a single click-pick, so the Pick tool drops it.
  // Pills are short (four must fit the rail); the full name + modifier shows on hover.
  const all = [
    { value: "New", title: "New selection" },
    { value: "Add", title: "Add to selection (hold Shift)" },
    { value: "Sub", title: "Subtract from selection (hold Ctrl)" },
    { value: "Intersect", label: "Isect", title: "Intersect with selection" },
  ];
  const opts = noIntersect ? all.slice(0, 3) : all;
  return <Seg label="Mode" options={opts} value={effective} onChange={onChange} />;
}

// Tools whose Strength slider is an AMPLITUDE (log-mapped metres per dab) rather than
// a blend fraction. Must match the kernels that read ctx.amplitude — see raise.js.
const AMPLITUDE_TOOLS = { raise: 1, lower: 1, ridge: 1, noise: 1 };

// Slider percent -> the metres one dab actually moves. Reads the curve from the runtime
// so the label can never drift from the engine's own mapping, and includes flow because
// flow linearly scales the deposit (see param-map).
//What one dab really does: strength metres × dab gain, capped by brush size (dabMetres), × flow.
function fmtBrushMetres(pct, flowPct, sizeM) {
  const T = window.ALand?.runtime?.tools;
  if (!T || !T.strengthToMetres) return "—";
  const r = Math.max(1, (sizeM ?? 64) * 0.5);
  const m = (T.dabMetres ? T.dabMetres((pct ?? 60) / 100, T.DAB_GAIN, r) : T.strengthToMetres((pct ?? 60) / 100)) * ((flowPct ?? 100) / 100);
  if (m < 0.1)  return `${(m * 100).toFixed(1)} cm`;
  if (m < 10)   return `${m.toFixed(2)} m`;
  if (m < 100)  return `${m.toFixed(1)} m`;
  return `${Math.round(m)} m`;
}

//The world's vertical range in metres (Flatten's height slider spans it).
function worldVerticalRange() {
  const B = window.ALandEditor;
  const b = B && B.director && B.director.mapJson && B.director.mapJson.bounds;
  return (b && (b.verticalRange || b.heightEncoding)) || [-200, 4000];
}

//Largest brush DIAMETER: the world's longest side (512 m before a map has loaded).
function brushSizeMax() {
  const B = window.ALandEditor;
  const sz = B && B.director && B.director.mapJson && B.director.mapJson.bounds && B.director.mapJson.bounds.size;
  return sz ? Math.max(sz[0], sz[1]) : 512;
}

function ToolOptions({ toolId, state, setState }) {
  const instMode = !!INST_SEL_MODES[state.mode];
  const selOpts = state.mode === "lighting" ? LGT_SEL_OPTS : INST_SEL_OPTS;
  const def = (state.workspace === "world" && WORLD_TOOL_OPTS[toolId]) || (instMode && selOpts[toolId]) || TOOL_OPTS[toolId];
  if (!def) return <div className="tool-opts"><div className="title"><span>—</span></div></div>;
  const v = state.toolValues[toolId] || {};
  // Brush tips are scoped per type: Paint mode paints textures, everything else terrain.
  const brushKind = state.mode === "paint" ? "texture" : "terrain";
  const set = (k, val) => setState(s => ({
    ...s,
    toolValues: { ...s.toolValues, [toolId]: { ...(s.toolValues[toolId] || {}), [k]: val } }
  }));

  const renderField = (f) => {
    switch (f) {
      //Logarithmic, 1 m → the world's longest side: equal travel per doubling, so a pebble and
      //a mountain range are both a short drag away. Still a DIAMETER in metres (paramMap.radius).
      case "size":      return <Slider key={f} label="Size"       value={v.size      ?? 64}  min={1} max={brushSizeMax()} log onChange={(x) => set("size", x)} unit="m" />;
      // Strength means two different things depending on the tool, so it reads two ways.
      // SCULPT tools (raise/lower/ridge/noise) map it logarithmically to absolute METRES
      // per dab — the number that actually tells you what will happen, and the reason the
      // slider is usable at both ends. MIX tools (smooth/flatten/stamp) and the paint
      // brushes genuinely mean "how much", so they stay a plain percentage.
      case "strength":  return AMPLITUDE_TOOLS[toolId]
        ? <div key={f}>
            <Slider label="Strength" value={v.strength ?? 60} onChange={(x) => set("strength", x)} unit="%" />
            <div style={{ fontSize: 9.5, color: "var(--text-faint)", marginTop: -2, fontFamily: "var(--font-mono)" }}>
              {fmtBrushMetres(v.strength ?? 60, v.flow, v.size)} per dab
            </div>
          </div>
        : <Slider key={f} label="Strength"   value={v.strength  ?? (toolId === "bucket" ? 100 : 60)}  onChange={(x) => set("strength", x)} unit="%" />;
      case "flow":      return <Slider key={f} label="Flow"       value={v.flow      ?? 80}  onChange={(x) => set("flow", x)} unit="%" />;
      case "brush":     return <BrushPicker key={`${f}-${brushKind}`} v={v} set={set} kind={brushKind} />;
      case "material":  return <MaterialPicker key={f} active={v.matIdx ?? 0} onChange={(x) => set("matIdx", x)} />;
      case "iter":      return <Slider key={f} label="Iterations" value={v.iter      ?? 4}   min={1} max={32} onChange={(x) => set("iter", x)} />;
      case "level":     return <Slider key={f} label="Target Level" value={v.level   ?? 32}  min={0} max={255} onChange={(x) => set("level", x)} />;
      //Flatten: what to flatten toward, and which way. The height is in METRES over the world's
      //own vertical range, and only shows when it's the target.
      //Target pills + an EYEDROPPER pill: arm it, click the ground, and that height becomes the
      //target (Height). Shift-click does the same without arming. The bridge disarms it.
      case "flatTarget": return (
        <div key={f} className="field">
          <div className="lbl"><span>Target</span></div>
          <div className="seg">
            {["Average", "Height"].map(o => (
              <div key={o} className={`opt ${(v.flatTarget ?? "Average") === o ? "active" : ""}`} onClick={() => set("flatTarget", o)}>{o}</div>
            ))}
            <div className={`opt ${v.flatPick ? "active" : ""}`} title="Pick a height: click the ground (Shift-click works any time)"
                 style={{ flex: "0 0 auto", display: "flex", alignItems: "center", justifyContent: "center", padding: "0 8px" }}
                 onClick={() => set("flatPick", !v.flatPick)}><I.Dropper /></div>
          </div>
        </div>
      );
      case "levelM":    if ((v.flatTarget ?? "Average") !== "Height") return null;
                        { const vr = worldVerticalRange();
                          return <Slider key={f} label="Height" value={v.levelM ?? 0} min={vr[0]} max={vr[1]} step={0.5} unit="m" onChange={(x) => set("levelM", x)} />; }
      case "flatDir":   return <Seg key={f} label="Direction" options={["Both", "Lower only", "Raise only"]} value={v.flatDir ?? "Both"} onChange={(x) => set("flatDir", x)} />;
      case "sharpness": return <Slider key={f} label="Sharpness"  value={v.sharpness ?? 70}  onChange={(x) => set("sharpness", x)} unit="%" />;
      case "frequency": return <Slider key={f} label="Frequency"  value={v.frequency ?? 12}  min={1} max={64} onChange={(x) => set("frequency", x)} />;
      case "octaves":   return <Slider key={f} label="Octaves"    value={v.octaves   ?? 4}   min={1} max={8}  onChange={(x) => set("octaves", x)} />;
      case "seed":      return <Slider key={f} label="Seed"       value={v.seed      ?? 1024} min={0} max={9999} onChange={(x) => set("seed", x)} />;
      case "sediment":  return <Slider key={f} label="Sediment"   value={v.sediment  ?? 40}  onChange={(x) => set("sediment", x)} unit="%" />;
      case "stamp":     return <Select key={f} label="Stamp"      value={v.stamp     ?? "Cliff face 02"} />;
      case "rotation":  return <Slider key={f} label="Rotation"   value={v.rotation  ?? 0}   min={0} max={360} onChange={(x) => set("rotation", x)} unit="°" />;
      case "objScale":  return <Slider key={f} label="Scale"      value={v.objScale  ?? 100} min={10} max={400} onChange={(x) => set("objScale", x)} unit="%" />;
      case "tilt":      return <Slider key={f} label="Tilt Jitter" value={v.tilt     ?? 0}   min={0} max={45} onChange={(x) => set("tilt", x)} unit="°" />;
      case "refShape":  return <Seg key={f} label="Reference" options={["Box", "Human", "Tree"]} value={v.refShape ?? "Human"}
                          onChange={(x) => {
                            // Picking a reference shape seeds real-world dimensions (cm) for it; the
                            // sliders below stay adjustable. A tree should read as a tree, not 1.8 m.
                            const D = { Box: { height: 100, width: 100, depth: 100 },
                                        Human: { height: 180, width: 50, depth: 30 },
                                        Tree: { height: 800, width: 500, depth: 500 } }[x] || {};
                            set("refShape", x); set("height", D.height); set("width", D.width); set("depth", D.depth);
                          }} />;
      case "height":    return <Slider key={f} label="Height"     value={v.height    ?? 180} min={10} max={5000} onChange={(x) => set("height", x)} unit="cm" />;
      case "width":     return <Slider key={f} label="Width"      value={v.width     ?? 50}  min={10} max={5000} onChange={(x) => set("width", x)} unit="cm" />;
      case "depth":     return <Slider key={f} label="Depth"      value={v.depth     ?? 25}  min={10} max={5000} onChange={(x) => set("depth", x)} unit="cm" />;
      case "showLabel": return <Seg key={f} label="Label" options={["Off", "Inline", "Floating"]} value={v.showLabel ?? "Floating"} onChange={(x) => set("showLabel", x)} />;
      case "clearRefs": return (
        <button key={f} type="button" className="btn sm" style={{ marginTop: 6, width: "100%", justifyContent: "center" }}
                title="Remove all reference markers from the scene"
                onClick={() => { const B = window.ALandEditor; if (B && B._clearScaleRef) B._clearScaleRef(); }}>
          Clear markers
        </button>
      );
      case "color":     return null;
      case "blend":     return <Slider key={f} label="Blend Width" value={v.blend ?? 6} min={0} max={40} onChange={(x) => set("blend", x)} unit="m" />;
      case "tolerance": return <Slider key={f} label="Tolerance"  value={v.tolerance ?? 30}  onChange={(x) => set("tolerance", x)} unit="%" />;
      case "contig":    return <Seg key={f} label="Region" options={["Contig", "Global"]} value={v.contig ?? "Contig"} onChange={(x) => set("contig", x)} />;
      case "sample":    return <Seg key={f} label="Sample" options={["Layer", "All"]} value={v.sample ?? "All"} onChange={(x) => set("sample", x)} />;
      case "align":     return <Seg key={f} label="Align" options={["Aligned", "Each"]} value={v.align ?? "Aligned"} onChange={(x) => set("align", x)} />;
      case "radius":    return <Slider key={f} label="Radius"     value={v.radius    ?? 3}   min={1} max={16} onChange={(x) => set("radius", x)} unit="px" />;
      case "invert":    return <Seg key={f} label="Mode" options={["Mask", "Invert"]} value={v.invert ?? "Mask"} onChange={(x) => set("invert", x)} />;
      case "asset":     return <ObjectPicker key={f} v={v} set={set} />;
      case "palette":   return <ScatterPalette key={f} />;
      case "density":   return <Slider key={f} label="Density"    value={v.density   ?? 45}  onChange={(x) => set("density", x)} unit="%" />;
      // Scatter's own spacing override, in CENTIMETRES because the slider is integer-only and
      // grass wants sub-metre spacing. 0 = auto, i.e. derived from the asset footprint + Density.
      case "spacingCm": return <Slider key={f} label={`Spacing${(v.spacingCm ?? 0) > 0 ? "" : " (auto)"}`}
                                       value={v.spacingCm ?? 0} min={0} max={600}
                                       onChange={(x) => set("spacingCm", x)} unit="cm" />;
      // Fill re-dabs on a timer while the pointer is held, so a clearing thickens as you hover;
      // Sprinkle is the old one-dab-per-move behaviour.
      case "fillMode":  return <Seg key={f} label="Paint" options={["Fill", "Sprinkle"]} value={v.fillMode ?? "Fill"} onChange={(x) => set("fillMode", x)} />;
      // Existing = respect instances already on the ground, so repainting fills gaps instead of
      // stacking. Stroke only = the old behaviour, for deliberately interleaving two species.
      case "avoid":     return <Seg key={f} label="Avoid" options={["Existing", "Stroke only"]} value={v.avoid ?? "Existing"} onChange={(x) => set("avoid", x)} />;
      case "scaleVar":  return <Slider key={f} label="Scale Var" value={v.scaleVar  ?? 30}  onChange={(x) => set("scaleVar", x)} unit="%" />;
      case "rotVar":    return <Slider key={f} label="Rotation Var" value={v.rotVar ?? 90}  min={0} max={360} onChange={(x) => set("rotVar", x)} unit="°" />;
      case "jitter":    return <Slider key={f} label="Jitter"     value={v.jitter    ?? 20}  onChange={(x) => set("jitter", x)} unit="%" />;
      case "spacing":   return <Slider key={f} label="Spacing"    value={v.spacing   ?? 8}   min={1} max={200} onChange={(x) => set("spacing", x)} unit="m" />;
      case "groupScale":return <Slider key={f} label="Group Scale" value={v.groupScale ?? 100} min={10} max={400} onChange={(x) => set("groupScale", x)} unit="%" />;
      case "alignNorm": return <Seg key={f} label="Align" options={["World", "Normal"]} value={v.alignNorm ?? "Normal"} onChange={(x) => set("alignNorm", x)} />;
      case "alignPath": return <Seg key={f} label="Align" options={["Path", "World"]} value={v.alignPath ?? "Path"} onChange={(x) => set("alignPath", x)} />;
      case "scale":     return <Slider key={f} label="Scale"      value={v.scale     ?? 100} min={10} max={400} onChange={(x) => set("scale", x)} unit="%" />;
      case "snap":      return state.mode === "objects"
                          ? <Seg key={f} label="Snap" options={["Off", "Grid"]} value={v.snap ?? "Off"} onChange={(x) => set("snap", x)} />
                          : <Seg key={f} label="Snap" options={["Off", "Grid", "Vert"]} value={v.snap ?? "Grid"} onChange={(x) => set("snap", x)} />;
      case "gridSize":  return v.snap === "Grid" ? <Slider key={f} label="Grid Size" value={v.gridSize ?? 4} min={1} max={64} onChange={(x) => set("gridSize", x)} unit="m" /> : null;
      case "gridOffset":return v.snap === "Grid" ? <Slider key={f} label="Grid Offset" value={v.gridOffset ?? 0} min={0} max={64} onChange={(x) => set("gridOffset", x)} unit="m" /> : null;
      case "angleSnap": return <Seg key={f} label="Snap to Angle" options={["Off", "On"]} value={v.angleSnap ?? "Off"} onChange={(x) => set("angleSnap", x)} />;
      case "angleStart":return v.angleSnap === "On" ? <Slider key={f} label="Angle Start" value={v.angleStart ?? 0} min={0} max={359} onChange={(x) => set("angleStart", x)} unit="°" /> : null;
      case "scaleMode": return <Seg key={f} label="Scale" options={["In place", "Group"]} value={v.scaleMode ?? "In place"} onChange={(x) => set("scaleMode", x)} />;
      // World = the gizmo's arrows lie on the world axes; Local = they lie on the object's own
      // axes. Only MOVE offers the choice: dx/dz/dy are world deltas, so either frame can be
      // expressed. Rotate arcs follow the object's own Space (Object/World, in the Transform
      // panel below) because that is where tiltX/tiltZ actually compose, and scale is always
      // local because a world-axis stretch of a rotated object is a shear the instance matrix
      // (T·R·S) cannot hold. A multi-selection has no single local frame, so it stays world.
      case "space": return <Seg key={f} label="Space" options={["World", "Local"]} value={v.space ?? "World"} onChange={(x) => set("space", x)} />;
      case "angle":     return (v.angleSnap !== "On") ? null : <Slider key={f} label="Angle Step" value={v.angle ?? 15} min={1} max={90} onChange={(x) => set("angle", x)} unit="°" />;
      // Which axis the Rotate drag spins about. Objects/emitters have a yaw + an off-vertical
      // Euler tilt; a LIGHT instead has an aim (yaw + pitch) and a panel roll about that aim —
      // so lighting names them Yaw/Pitch/Roll, and the bridge maps those onto the right fields.
      case "rotAxis":   return state.mode === "lighting"
                          ? <Seg key={f} label="Axis" options={["Yaw", "Pitch", "Roll"]} value={v.rotAxis ?? "Yaw"} onChange={(x) => set("rotAxis", x)} />
                          : <Seg key={f} label="Axis" options={["Y", "X", "Z"]} value={v.rotAxis ?? "Y"} onChange={(x) => set("rotAxis", x)} />;
      case "uniform":   return <Seg key={f} label="Mode" options={["Uniform", "Per-axis"]} value={v.uniform ?? "Uniform"} onChange={(x) => set("uniform", x)} />;
      // Terrain/paint Scale Selection: which axes the drag grows. X/Z stretch the footprint,
      // Y the relief's height over the base. Paint has no height, so Y is not offered there.
      // What the drag grows. The hover titles carry what the removed note used to say.
      case "scaleAxes": return state.mode === "paint"
                          ? <Seg key={f} label="Axes" options={SCALE_AXES.filter(o => o.value !== "XYZ" && o.value !== "Y")} value={(v.scaleAxes && v.scaleAxes !== "XYZ" && v.scaleAxes !== "Y") ? v.scaleAxes : "XZ"} onChange={(x) => set("scaleAxes", x)} />
                          : <Seg key={f} label="Axes" options={SCALE_AXES} value={v.scaleAxes ?? "XYZ"} onChange={(x) => set("scaleAxes", x)} />;
      case "mask":      return <Select key={f} label="Slope Mask" value={v.mask ?? "None"} />;
      case "mode":      return <ModeField key={f} value={v.mode ?? "New"} onChange={(x) => set("mode", x)} noIntersect={toolId === "select"} />;
      case "axis":      return state.mode === "objects"
                          ? <ObjectAxisField key={f} value={v.axis ?? "Free"} onChange={(x) => set("axis", x)} />
                          : <Seg key={f} label="Axis" options={["Free", "X", "Y", "Z"]} value={v.axis ?? "Free"} onChange={(x) => set("axis", x)} />;
      // ONE pivot cursor for every selection world (B._setPivotCursor). Instance Scale only
      // has a pivot in Group mode — In place grows each object about its own centre.
      case "pivot":     if (instMode && toolId === "scale" && (v.scaleMode ?? "In place") !== "Group") return null;
                        return <Seg key={f} label="Pivot" options={PIVOT_OPTS} value={(v.pivot === "Cursor" || v.pivot === "3D Cursor") ? "Cursor" : "Center"} onChange={(x) => set("pivot", x)} />;
      case "feather":   return <Slider key={f} label="Feather" value={v.feather ?? 12} min={0} max={128} onChange={(x) => set("feather", x)} unit="px" />;
      // World workspace (metres on the flat map).
      case "featherM":  return <Slider key={f} label="Feather" value={v.featherM ?? 8} min={0} max={256} onChange={(x) => set("featherM", x)} unit="m" />;
      case "tolMetres": return <Slider key={f} label="Tolerance" value={v.tolMetres ?? 2} min={0} max={200} onChange={(x) => set("tolMetres", x)} unit="m" />;
      // ── Paint Bucket ──
      case "fillType":  return <Seg key={f} label="Fill" options={["Solid", "Gradient", "Pattern"]} value={v.fillType ?? "Solid"} onChange={(x) => set("fillType", x)} />;
      case "gradient":  if ((v.fillType ?? "Solid") !== "Gradient") return null;
                        return (
                          <div key={f}>
                            <Seg label="Shape" options={["Linear", "Radial"]} value={v.gradShape ?? "Linear"} onChange={(x) => set("gradShape", x)} />
                            <Slider label="Start" value={v.gradFrom ?? 100} unit="%" onChange={(x) => set("gradFrom", x)} />
                            <Slider label="End"   value={v.gradTo ?? 0}     unit="%" onChange={(x) => set("gradTo", x)} />
                          </div>
                        );
      case "pattern":   if ((v.fillType ?? "Solid") !== "Pattern") return null;
                        return (
                          <div key={f}>
                            <Seg label="Pattern" options={["Noise", "Image"]} value={v.patKind ?? "Noise"} onChange={(x) => set("patKind", x)} />
                            <Slider label="Scale" value={v.patScale ?? 8} min={0.5} max={Math.max(64, brushSizeMax() / 4)} log step={0.5} unit="m" onChange={(x) => set("patScale", x)} />
                            {(v.patKind ?? "Noise") === "Noise" ? (<>
                              <Slider label="Cover" value={v.patCover ?? 50} unit="%" onChange={(x) => set("patCover", x)} />
                              <Slider label="Softness" value={v.patSoft ?? 20} min={1} unit="%" onChange={(x) => set("patSoft", x)} />
                              <Slider label="Seed" value={v.patSeed ?? 1} min={0} max={9999} onChange={(x) => set("patSeed", x)} />
                            </>) : (
                              <BrushPicker v={v} set={set} kind="texture" tileMode />
                            )}
                          </div>
                        );
      case "fillRegion": return (
                          <div key={f}>
                            <Seg label="Region" options={FILL_REGIONS} value={v.fillRegion ?? "All"} onChange={(x) => set("fillRegion", x)} />
                            {(v.fillRegion ?? "All") !== "All" && (<>
                              <Slider label="Tolerance" value={v.tolPct ?? 5} min={0} max={100} onChange={(x) => set("tolPct", x)} unit="%" />
                              <Seg label="Sample" options={FILL_SAMPLES} value={v.sample ?? "All"} onChange={(x) => set("sample", x)} />
                            </>)}
                          </div>
                        );
      case "fillHint":  return <ToolHint key={f} />;
      case "tolPct":    return <Slider key={f} label="Tolerance" value={v.tolPct ?? 5} min={0} max={100} onChange={(x) => set("tolPct", x)} unit="%" />;
      case "smooth":    return <Slider key={f} label="Smoothing" value={v.smooth ?? 30} onChange={(x) => set("smooth", x)} unit="%" />;
      case "offsetX":   return <Slider key={f} label="Offset X" value={v.offsetX ?? 64} min={-512} max={512} onChange={(x) => set("offsetX", x)} unit="px" />;
      case "offsetY":   return <Slider key={f} label="Offset Y" value={v.offsetY ?? 0} min={-512} max={512} onChange={(x) => set("offsetY", x)} unit="px" />;

      // ── Metre-scale extents (emitter volume, water/path width) ─────────
      case "mWidth":    return <Slider key={f} label="Width"  value={v.mWidth  ?? 8} min={1} max={80}  onChange={(x) => set("mWidth", x)} unit="m" />;
      case "mHeight":   return <Slider key={f} label="Height" value={v.mHeight ?? 4} min={1} max={200} onChange={(x) => set("mHeight", x)} unit="m" />;
      case "mDepth":    return <Slider key={f} label="Depth"  value={v.mDepth  ?? 8} min={1} max={200} onChange={(x) => set("mDepth", x)} unit="m" />;
      case "mesh":      return <SelectOpts key={f} label="Mesh" options={["Auto", "Dirt deck", "Plank deck", "Stone slab", "Gravel"]} value={v.mesh ?? "Auto"} onChange={(x) => set("mesh", x)} />;

      // ── Navmesh ──────────────────────────────────────────────────────
      case "mlabel":    return <Seg key={f} label="Label" options={["Off", "On"]} value={v.mlabel ?? "On"} onChange={(x) => set("mlabel", x)} />;
      case "sinkDepth": return <Slider key={f} label="Sink Depth" value={v.sinkDepth ?? 20} min={0} max={200} onChange={(x) => set("sinkDepth", x)} unit="cm" />;

      // ── Sound ────────────────────────────────────────────────────────
      // Real clip picker (SoundLibrary) — loudness/range live on the clip's config; the
      // per-emitter Volume is a trim (100% = the clip as configured).
      case "clip":      return <SoundClipPicker key={f} v={v} set={set} />;
      case "volume":    return <Slider key={f} label="Volume" value={v.volume ?? 100} min={0} max={200} onChange={(x) => set("volume", x)} unit="%" />;
      // Line/Spline emitter shape: Straight connects the clicked points; Curve lays a smooth
      // Catmull-Rom through them (same densifier at render + export).
      case "lineKind":  return <Seg key={f} label="Shape" options={["Straight", "Curve"]} value={v.lineKind ?? "Straight"} onChange={(x) => set("lineKind", x)} />;
      // Situational conditions — a small extensible block pinned to the bottom. Key ones shown
      // inline; the full set (cloud cover, snow, wind level, sunlight, …) grows here later, and
      // could graduate into its own condition-graph section. Replaces the old Medium Zone tool.
      // How OFTEN the source sounds. "Continuous" is the loop everyone starts with; "Every
      // so often" turns it into a one-shot that fires on a random interval and lands a little
      // differently each time — the difference between a droning bird and a bird.
      case "trigger":   return <TriggerEditor key={f} value={v.trigger} onChange={(t) => set("trigger", t)} />;
      case "condition": return <ConditionEditor key={f} value={v.condition} onChange={(c) => set("condition", c)} />;

      // ── Water ────────────────────────────────────────────────────────
      // Level sliders span the world's elevation range (bounds.heightEncoding) — the same
      // limit terrain itself clamps to, so a water level is always reachable. Falls back
      // to a generic band when the map declares none.
      case "seaLevelV": {
        const vr = window.ALandEditor?.getHeightEncoding?.() || null;
        const lo = vr ? Math.floor(vr[0]) : -50, hi = vr ? Math.ceil(vr[1]) : 200;
        return <Slider key={f} label="Sea Level" value={v.seaLevelV ?? Math.min(12, hi)} min={lo} max={hi} onChange={(x) => set("seaLevelV", x)} unit="m" />;
      }
      case "lakeLevel": {
        const vr = window.ALandEditor?.getHeightEncoding?.() || null;
        const lo = vr ? Math.floor(vr[0]) : -50, hi = vr ? Math.ceil(vr[1]) : 200;
        return <Slider key={f} label="Water Level" value={v.lakeLevel ?? Math.min(8, hi)} min={lo} max={hi} onChange={(x) => set("lakeLevel", x)} unit="m" />;
      }
      case "lakeSettings":return <SelectOpts key={f} label="Settings" options={["Calm tarn", "Murky pond", "Clear lake"]} value={v.lakeSettings ?? "Calm tarn"} onChange={(x) => set("lakeSettings", x)} />;
      case "flowSpeed": return <Slider key={f} label="Flow Speed" value={v.flowSpeed ?? 2} min={0} max={12} onChange={(x) => set("flowSpeed", x)} unit=" m/s" />;
      case "carve":     return <Seg key={f} label="Bed" options={["Carve", "None"]} value={v.carve ?? "Carve"} onChange={(x) => set("carve", x)} />;
      case "dryMode":   return <Seg key={f} label="Mode" options={["Hide water", "Restore"]} value={v.dryMode ?? "Hide water"} onChange={(x) => set("dryMode", x)} />;
      case "lakeMode":  return <Seg key={f} label="Mode" options={["Paint lake", "Erase"]} value={v.lakeMode ?? "Paint lake"} onChange={(x) => set("lakeMode", x)} />;
      case "spray":     return <Slider key={f} label="Spray" value={v.spray ?? 60} onChange={(x) => set("spray", x)} unit="%" />;
      case "flowVolume":return <Slider key={f} label="Flow Volume" value={v.flowVolume ?? 50} onChange={(x) => set("flowVolume", x)} unit="%" />;
      case "absorbRate":return <Slider key={f} label="Absorb Rate" value={v.absorbRate ?? 50} onChange={(x) => set("absorbRate", x)} unit="%" />;
      case "ttl":       return <Slider key={f} label="Particle Life" value={v.ttl ?? 4} min={0.2} max={30} onChange={(x) => set("ttl", x)} unit="s" />;
      case "jerlov":    return <SelectOpts key={f} label="Optical Type" options={["I clear", "II", "III", "1C coastal", "3C murky"]} value={v.jerlov ?? "II"} onChange={(x) => set("jerlov", x)} />;
      case "turbidity": return <Slider key={f} label="Turbidity" value={v.turbidity ?? 20} onChange={(x) => set("turbidity", x)} unit="%" />;
      case "scattering":return <Slider key={f} label="Scattering" value={v.scattering ?? 30} onChange={(x) => set("scattering", x)} unit="%" />;
      case "absorbColor":return <ColorPicker key={f} label="Absorption Colour" value={v.absorbColor ?? "#2e5a6e"} onChange={(x) => set("absorbColor", x)} />;
      case "scatterColor":return <ColorPicker key={f} label="Scattering Colour" value={v.scatterColor ?? "#9fc6d6"} onChange={(x) => set("scatterColor", x)} />;
      case "direction": return <Slider key={f} label="Direction" value={v.direction ?? 90} min={0} max={359} onChange={(x) => set("direction", x)} unit="°" />;

      // ── Paths ────────────────────────────────────────────────────────
      // Route fields (road tool): width/grade/indent/blend feed PathSolve (the def snapshots
      // them at commit); material drives the ribbon texture layer; kit picks the mesh set.
      case "pathWidth": return <Slider key={f} label="Width" value={v.pathWidth ?? 3} min={0.5} max={30} onChange={(x) => set("pathWidth", x)} unit="m" />;
      case "pathGrade": return <Slider key={f} label="Max Grade" value={v.pathGrade ?? 8} min={0} max={40} onChange={(x) => set("pathGrade", x)} unit="%" />;
      // 100% = pure cut (the roadbed only ever digs into rises); 0% = pure fill (banks
      // over every dip). Worn paths live high on this slider — dirt gets dug and worn
      // away far more than it gets hauled in.
      case "cutBias":   return <Slider key={f} label="Cut ▸ Fill" value={v.cutBias ?? 75} min={0} max={100} onChange={(x) => set("cutBias", x)} unit="% cut" />;
      // SIGNED. Below grade is a dirt path worn into a hollow; above grade is a road or
      // sidewalk crowned on its own bed (the strip grows a kerb face to match). This used to
      // be a 0..50 "Indent" that could only ever dig.
      case "surfaceOffset": return <Slider key={f} label="Surface Height" value={v.surfaceOffset ?? -8} min={-50} max={50} onChange={(x) => set("surfaceOffset", x)} unit="cm" />;
      // The earthworks bank — the cut bank when sunk, the embankment when raised. Separate
      // from Blend (the paint feather) so a wide embankment doesn't smear paint out with it.
      case "pathShoulder": return <Slider key={f} label="Shoulder" value={v.pathShoulder ?? 2} min={0.5} max={12} onChange={(x) => set("pathShoulder", x)} unit="m" />;
      // The road runs out under the grass over this distance instead of ending on a blunt
      // full-width edge. 0 = the old hard stop.
      case "endFade": return <Slider key={f} label="End Fade" value={v.endFade ?? 3} min={0} max={20} onChange={(x) => set("endFade", x)} unit="m" />;
      // How buried the surface reads: kit meshes settle bodily into the bed by this much;
      // a texture strip keeps its surface on the ground and tucks its EDGES this much
      // deeper instead (dirt rolled in from the sides).
      case "pathSink":  return <Slider key={f} label="Sink" value={v.pathSink ?? 4} min={0} max={30} onChange={(x) => set("pathSink", x)} unit="cm" />;
      case "pathBlend": return <Slider key={f} label="Blend" value={v.pathBlend ?? 2} min={0} max={10} onChange={(x) => set("pathBlend", x)} unit="m" />;
      // Auto-states, each its own opt-in. Bridges default OFF: the gap test is a local one
      // and on rolling ground every ordinary dale clears it, so a grassland road came back
      // as five viaducts. Stairs default Auto — they only fire above 45% ground grade.
      // Max Deck / Step Rise only mean anything while their state is on.
      case "autoBridge": return (
        <React.Fragment key={f}>
          <Seg label="Bridges" options={["Off", "Auto"]} value={v.autoBridge ?? "Off"} onChange={(x) => set("autoBridge", x)} />
          {(v.autoBridge ?? "Off") === "Auto" && !hasDeckBits(v.surfaceMode, v.kit) && (
            <div className="opt-note" style={{ color: "var(--warn, #d8a657)" }}>
              No deck geometry — bridges stay off. A deck needs Surface: Mesh or Both and a kit with Bridge bits, or the road would just fly on its texture strip.</div>
          )}
        </React.Fragment>
      );
      case "autoStairs": return <Seg key={f} label="Stairs" options={["Auto", "Off"]} value={v.autoStairs ?? "Auto"} onChange={(x) => set("autoStairs", x)} />;
      case "maxDeck":   return (v.autoBridge ?? "Off") === "Off" ? null : <Slider key={f} label="Max Deck" value={v.maxDeck ?? 120} min={10} max={300} onChange={(x) => set("maxDeck", x)} unit="m" />;
      // What the route's SURFACE is: a texture ribbon, a mesh kit, or both layered
      // (dirt blend under bricks). The pickers below show/hide to match.
      case "surfaceMode": return <Seg key={f} label="Surface" options={["Texture", "Mesh", "Both"]} value={v.surfaceMode ?? "Texture"} onChange={(x) => set("surfaceMode", x)} />;
      case "pathMaterial": return (v.surfaceMode ?? "Texture") === "Mesh" ? null : <PathMaterialField key={f} value={v.pathMaterial} onChange={(m) => set("pathMaterial", m)} />;
      // Strip UV orientation: Along = texture V runs down the road (our authoring
      // convention); 90° serves materials authored across. Roads don't come at 45°.
      case "texRot":    return (v.surfaceMode ?? "Texture") === "Mesh" ? null : <Seg key={f} label="Tex Rotate" options={["0°", "90°"]} value={v.texRot ?? "0°"} onChange={(x) => set("texRot", x)} />;
      case "kit":       return (v.surfaceMode ?? "Texture") === "Texture" ? null : <PathKitField key={f} v={v} set={set} />;
      case "grade":     return <Slider key={f} label="Max Grade" value={v.grade ?? 25} min={0} max={60} onChange={(x) => set("grade", x)} unit="°" />;
      case "stepRise":  return (v.autoStairs ?? "Auto") === "Off" ? null : <Slider key={f} label="Step Rise" value={v.stepRise ?? 16} min={5} max={40} onChange={(x) => set("stepRise", x)} unit="cm" />;
      case "deck":      return <SelectOpts key={f} label="Deck" options={["Boardwalk", "Truss bridge", "Stone arch"]} value={v.deck ?? "Boardwalk"} onChange={(x) => set("deck", x)} />;
      case "pierSpacing":return <Slider key={f} label="Pier Spacing" value={v.pierSpacing ?? 10} min={2} max={40} onChange={(x) => set("pierSpacing", x)} unit="m" />;
      case "spanTrigger":return <Slider key={f} label="Span when grade >" value={v.spanTrigger ?? 35} min={10} max={60} onChange={(x) => set("spanTrigger", x)} unit="°" />;

      // ── Lighting — physical units (cd / K); spot & area sub-fields are type-gated ──
      case "lightType": return <Seg key={f} label="Type" options={["Point", "Spot", "Area"]} value={v.lightType ?? "Point"} onChange={(x) => set("lightType", x)} />;
      case "lightPreset": {
        const presets = (window.ALand && ALand.core.lights && ALand.core.lights.PRESETS) || [];
        if (!presets.length) return null;
        // Picking a preset SEEDS intensity + temperature (then either can be trimmed freely).
        return <SelectOpts key={f} label="Preset" options={["Custom", ...presets.map((p) => p.label)]}
                           value={v.lightPreset ?? "Custom"}
                           onChange={(x) => { set("lightPreset", x);
                                              const p = presets.find((q) => q.label === x);
                                              if (p) { set("intensityCd", p.cd); set("temperature", p.K); } }} />;
      }
      case "intensityCd": return <Slider key={f} label="Intensity" value={v.intensityCd ?? 100} min={0} max={5000}
                                         onChange={(x) => set("intensityCd", x)} unit={v.lightType === "Area" ? " nt" : " cd"} />;
      case "temperature":return <Slider key={f} label="Temp" value={v.temperature ?? 5200} min={2000} max={10000} onChange={(x) => set("temperature", x)} unit=" K" />;
      case "tint":      return <ColorPicker key={f} label="Tint" value={v.tint ?? "#ffffff"} onChange={(x) => set("tint", x)} />;
      case "range":     return <Slider key={f} label="Range" value={v.range ?? 40} min={1} max={200} onChange={(x) => set("range", x)} unit="m" />;
      case "spotAngle": return v.lightType === "Spot" ? <Slider key={f} label="Cone Angle" value={v.spotAngle ?? 45} min={1} max={90} onChange={(x) => set("spotAngle", x)} unit="°" /> : null;
      case "penumbra":  return v.lightType === "Spot" ? <Slider key={f} label="Penumbra" value={v.penumbra ?? 30} min={0} max={100} onChange={(x) => set("penumbra", x)} unit="%" /> : null;
      case "cookie":    return v.lightType === "Spot" ? <CookiePicker key={f} v={v} set={set} /> : null;
      case "areaShape": return v.lightType === "Area" ? <Seg key={f} label="Shape" options={["Rect", "Disc"]} value={v.areaShape ?? "Rect"} onChange={(x) => set("areaShape", x)} /> : null;
      case "areaW":     return v.lightType === "Area" ? <Slider key={f} label="Width" value={v.areaW ?? 1} min={1} max={50} onChange={(x) => set("areaW", x)} unit="m" /> : null;
      case "areaH":     return v.lightType === "Area" ? <Slider key={f} label="Height" value={v.areaH ?? 1} min={1} max={50} onChange={(x) => set("areaH", x)} unit="m" /> : null;
      case "castShadow":return <Seg key={f} label="Shadows" options={["Off", "On"]} value={v.castShadow ?? "Off"} onChange={(x) => set("castShadow", x)} />;
      case "shadowQ":   return v.castShadow === "On" ? <Seg key={f} label="Shadow Quality" options={["Low", "Medium", "High"]} value={v.shadowQ ?? "Medium"} onChange={(x) => set("shadowQ", x)} /> : null;
      case "staticLight":return <Seg key={f} label="GI" options={["Static", "Dynamic"]} value={v.staticLight ?? "Static"} onChange={(x) => set("staticLight", x)} />;
      case "lcolor":    return <ColorPicker key={f} label="Colour" value={v.lcolor ?? "#fff1d6"} onChange={(x) => set("lcolor", x)} />;
      case "giIntensity":return <Slider key={f} label="Emissive" value={v.giIntensity ?? 100} min={0} max={1000} onChange={(x) => set("giIntensity", x)} unit=" nt" />;
      case "bounce":    return <Slider key={f} label="GI Bounce" value={v.bounce ?? 100} min={0} max={200} onChange={(x) => set("bounce", x)} unit="%" />;
      case "shape":     return <SelectOpts key={f} label="Shape" options={["Sphere", "Rect", "Disc", "Custom mesh"]} value={v.shape ?? "Sphere"} onChange={(x) => set("shape", x)} />;
      case "giAsset":   return v.shape === "Custom mesh" ? <ObjectPicker key={f} v={v} set={set} /> : null;
      default: return null;
    }
  };

  return (
    <div className="tool-opts">
      <div className="title">
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          {def.title}
          {def.info && <InfoTip>{def.info}</InfoTip>}
        </span>
      </div>
      {def.fields.map(renderField)}
    </div>
  );
}

// Live transform inspector for the current Objects selection. Selection is editor-session
// state on the bridge (not the React store), so we poll + force a re-render. Reads the mean
// of the folded instances and files an xform DELTA on edit — so typing a value, dragging a
// slider, and dragging the 3D gizmo share one undoable commit path. The fields shown are
// SPECIFIC to the active transform tool (Move→position/height, Rotate→rotation axes + pivot,
// Scale→scale + pivot); Select/Marquee/Duplicate get the general place fields.
function TransformInspector({ tool }) {
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  React.useEffect(() => { const id = setInterval(force, 250); return () => clearInterval(id); }, []);
  if (!B || !B.objSelection || !B.objSelection.ids || !B.objSelection.ids.length) return null;
  const ids = B.objSelection.ids;
  const insts = (B._objectInstancesByIds && B._objectInstancesByIds(ids)) || [];
  if (!insts.length) return null;

  let sx = 0, sz = 0, sy = 0, sr = 0, stx = 0, stz = 0, ss = 0, nAbs = 0;
  //Per-axis stretch (inst.scaleXYZ) is an optional multiplier ON TOP of the uniform scalar and
  //is absent on anything nobody has stretched, so it reads as [1,1,1] when missing.
  let sxx = 0, sxy = 0, sxz = 0;
  for (const it of insts) {
    sx += it.x; sz += it.z; sy += (it.yMode === "absolute" && it.yAbs != null ? it.yAbs : (it.yOffset || 0));
    sr += (it.rotationY || 0); stx += (it.tiltX || 0); stz += (it.tiltZ || 0);
    ss += (it.scale != null ? it.scale : 1); if (it.yMode === "absolute") nAbs++;
    const m = it.scaleXYZ || [1, 1, 1];
    sxx += m[0]; sxy += m[1]; sxz += m[2];
  }
  const n = insts.length, mx = sx / n, mz = sz / n, my = sy / n;
  const mrot = (sr / n) * 180 / Math.PI, mtx = (stx / n) * 180 / Math.PI, mtz = (stz / n) * 180 / Math.PI, mscale = ss / n;
  const mstx = sxx / n, msty = sxy / n, mstz = sxz / n;
  const piv = B.objSelection.pivot || { x: mx, z: mz };
  const size = (B.getWorldSize && B.getWorldSize()) || [1024, 1024];
  const deg = (a) => ((a % 360) + 360) % 360;
  // Shortest-path delta (radians) from a current angle to a target, both in degrees — so
  // dragging a rotation slider past 360°/0° turns the short way instead of spinning backward.
  const degDelta = (target, cur) => { let d = deg(target - cur); if (d > 180) d -= 360; return d * Math.PI / 180; };
  const multi = n > 1;
  const yMode = nAbs > 0 ? "Absolute" : "Relative";
  const tiltSpace = (insts[0] && insts[0].tiltSpace === "world") ? "World" : "Object";

  const pivY = (piv.y != null) ? piv.y : my;
  const full = (patch) => Object.assign(
    { ids: ids, dx: 0, dz: 0, dy: 0, dAngle: 0, dScale: 1, pivotX: piv.x, pivotZ: piv.z, pivotY: pivY }, patch);
  const preview = (patch) => { if (B._previewObjectTransform) B._previewObjectTransform(ids, full(patch)); };
  const file = (patch) => { if (B._fileObjectTransform) B._fileObjectTransform(full(patch)); };
  // Sets the shared pivot CURSOR (Pivot → Cursor), so the hotspot survives the next commit.
  const setPivot = (px, py, pz) => { if (B._setPivotCursor) B._setPivotCursor(px, pz, py); else B.objSelection.pivot = { x: px, y: py, z: pz }; force(); };
  const armed = !!B._objPivotArmed;

  // The reusable field blocks, picked per active tool below.
  const fPos = (
    <React.Fragment>
      <Slider label="Position X" value={mx} min={0} max={Math.round(size[0])} unit="m" step={0.01}
              onChange={(x) => preview({ dx: x - mx })} onCommit={(x) => file({ dx: x - mx })} />
      <Slider label="Position Z" value={mz} min={0} max={Math.round(size[1])} unit="m" step={0.01}
              onChange={(x) => preview({ dz: x - mz })} onCommit={(x) => file({ dz: x - mz })} />
    </React.Fragment>
  );
  const fHeight = (
    <React.Fragment>
      <Seg label="Y Mode" options={["Relative", "Absolute"]} value={yMode}
           onChange={(m) => { if (B._setObjectsYMode) B._setObjectsYMode(ids, m === "Absolute" ? "absolute" : "relative"); if (B._updateObjGizmo) B._updateObjGizmo(); force(); }} />
      {/* Relative = glued to the ground (no manual height); only Absolute exposes a Y value.
          The Drop-to-ground button re-seats a relative object flush (yOffset→0) — a rescue if a
          stray lift sent it flying. */}
      {yMode === "Absolute" ? (
        <Slider label="Height (world)" value={my} min={-200} max={400} unit="m" step={0.01}
                onChange={(x) => preview({ dy: x - my })} onCommit={(x) => file({ dy: x - my })} />
      ) : (
        <button type="button" className="btn sm" style={{ marginTop: 6, width: "100%", justifyContent: "center" }}
                title="Re-seat the selection flush on the ground (clear any vertical offset)"
                onClick={() => { if (B._setObjectsYMode) B._setObjectsYMode(ids, "relative"); force(); }}>
          Drop to ground
        </button>
      )}
    </React.Fragment>
  );
  const fRot = (
    <React.Fragment>
      <Slider label="Rotation X" value={Math.round(deg(mtx))} min={0} max={360} unit="°"
              onChange={(x) => preview({ dTiltX: degDelta(x, mtx) })} onCommit={(x) => file({ dTiltX: degDelta(x, mtx) })} />
      <Slider label={multi ? "Rotation Y (orbit)" : "Rotation Y"} value={Math.round(deg(mrot))} min={0} max={360} unit="°"
              onChange={(x) => preview({ dAngle: degDelta(x, mrot), keepFacing: multi })}
              onCommit={(x) => file({ dAngle: degDelta(x, mrot), keepFacing: multi })} />
      <Slider label="Rotation Z" value={Math.round(deg(mtz))} min={0} max={360} unit="°"
              onChange={(x) => preview({ dTiltZ: degDelta(x, mtz) })} onCommit={(x) => file({ dTiltZ: degDelta(x, mtz) })} />
      <Seg label="Space" options={["Object", "World"]} value={tiltSpace}
           onChange={(sp) => { if (B._setObjectsTiltSpace) B._setObjectsTiltSpace(ids, sp === "World" ? "world" : "object"); force(); }} />
    </React.Fragment>
  );
  // In place (default) scales each object about its own centre; Group spreads about the pivot.
  const scaleInPlace = !(B.ui && B.ui.toolValues && B.ui.toolValues.scaleMode === "Group");
  // Uniform scale, then the three per-axis STRETCH multipliers. They're deliberately separate
  // numbers rather than three absolute sizes: "Scale" is the one figure every other system
  // reads (acoustic boxes, nav boxes, the bake — see ObjectLibrary.scaleAxesOf), and Stretch is
  // an optional multiplier on top that stays absent until someone actually uses it. A stretch
  // is always in place; only the uniform scale honours the Group setting.
  const stretch = (label, axis, cur) => (
    <Slider label={label} value={Math.round(cur * 100)} min={10} max={400} unit="%"
            onChange={(x) => preview({ [axis]: (x / 100) / (cur || 1) })}
            onCommit={(x) => file({ [axis]: (x / 100) / (cur || 1) })} />
  );
  const fScale = (
    <React.Fragment>
      <Slider label="Scale" value={Math.round(mscale * 100)} min={10} max={400} unit="%"
              onChange={(x) => preview({ dScale: (x / 100) / (mscale || 1), scaleInPlace })}
              onCommit={(x) => file({ dScale: (x / 100) / (mscale || 1), scaleInPlace })} />
      {stretch("Stretch X", "dScaleX", mstx)}
      {stretch("Stretch Y", "dScaleY", msty)}
      {stretch("Stretch Z", "dScaleZ", mstz)}
    </React.Fragment>
  );
  const fPivot = (
    <React.Fragment>
      <Slider label="Pivot X" value={Math.round(piv.x)} min={0} max={Math.round(size[0])} unit="m" onChange={(x) => setPivot(x, pivY, piv.z)} />
      <Slider label="Pivot Y" value={Math.round(pivY)} min={-200} max={400} unit="m" onChange={(y) => setPivot(piv.x, y, piv.z)} />
      <Slider label="Pivot Z" value={Math.round(piv.z)} min={0} max={Math.round(size[1])} unit="m" onChange={(z) => setPivot(piv.x, pivY, z)} />
      <button type="button" className={`btn sm ${armed ? "active" : ""}`} style={{ marginTop: 6, width: "100%", justifyContent: "center" }}
              title="Click here, then click in the viewport to drop the rotation/scale hotspot — selection is kept"
              onClick={() => { if (B._armObjPivotMove) B._armObjPivotMove(); force(); }}>
        {armed ? "Click in viewport…" : "Move hotspot"}
      </button>
    </React.Fragment>
  );

  // Y mode + height ride along with EVERY tool (it's a per-object property, and the gizmo's
  // vertical axis shows for absolute objects regardless of tool — so the slider must too, else
  // the arrow is the only way to set absolute Y).
  let body;
  if (tool === "rotate") body = <React.Fragment>{fRot}{fPivot}{fHeight}</React.Fragment>;
  else if (tool === "scale") body = <React.Fragment>{fScale}{fPivot}{fHeight}</React.Fragment>;
  else body = <React.Fragment>{fPos}{fHeight}</React.Fragment>;   // move / select / marquee / duplicate

  return (
    <div className="tool-opts" style={{ marginTop: 8 }}>
      <div className="title">
        <span>Transform</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{n} selected</span>
      </div>
      {body}
    </div>
  );
}

// Objects-mode SELECTION/transform tools — the Transform inspector only belongs to these,
// not the placement tools (Place/Scatter/Line/Path/Ruler/Erase).
const OBJ_XF_TOOLS = { select: 1, marquee: 1, move: 1, rotate: 1, scale: 1 };

// Sound-mode selection/transform tools (mirrors OBJ_XF_TOOLS; no Scale — see SND_SELECT_TOOLS
// in the bridge). Gates the SoundInspector below.
const SND_XF_TOOLS = { select: 1, marquee: 1, move: 1, rotate: 1, duplicate: 1 };

// Sound selection inspector — the emitter sibling of TransformInspector. Two blocks:
// Transform (position/height-offset/rotate/pivot through the shared xform payload, so the
// sliders and the viewport gizmo file identical ops) and Emitter (clip reassign, volume trim,
// line curve mode, conditions — all per-instance edits via _patchSoundInstances = one undo
// step each). Selection may span sound layers; commits scope ops per layer.
// The bed inspector. Reads the ACTIVE LAYER, because one bed is one layer now — there is no
// bed marker to select. Shown under the Ambience paint tools.
//
// This used to BE the playlist editor: a stack of <select> dropdowns, a Mix/Sequence toggle,
// a raw hue slider and an "↑ move up" button. All of that has moved into the Playlist Library
// (ambience.jsx), because a playlist is a reusable asset now — a layer references one rather
// than owning a loose pile of clips, and a 184px rail is the wrong place to reorder a dozen
// tracks or audition a crossfade.
//
// What is left is the one thing that genuinely belongs beside the brush: which playlist this
// painted region plays, and a way to get at it.
function BedInspector() {
  const B = window.ALandEditor;
  const snap = useStore();
  const A = B && B.layers;
  const active = (A && A.getActiveLayer && A.getActiveLayer()) || null;
  if (!active || active.kind !== "bed") {
    return (
      <div className="opt-note" style={{ fontSize: 10, opacity: .7, lineHeight: 1.4, marginTop: 8 }}>
        Select a bed layer to paint, or add one with <b>+</b> in the Ambience layers.
      </div>
    );
  }
  const p = (active.bed && active.bed.params) || {};
  const entry = (B.ambience && B.ambience.forLayer) ? B.ambience.forLayer(active) : null;
  // A stream entry has a url where a playlist has tracks. Tested inline rather than through
  // ambience.jsx's helper: this file loads BEFORE that one, and a two-line predicate is not
  // worth a backwards load-order dependency.
  const isStream = !!(entry && entry.url !== undefined);
  const color = (window.ALand && ALand.runtime && ALand.runtime.layers.bedColor)
    ? ALand.runtime.layers.bedColor(p, entry) : "#7d8a99";
  const open = () => window.dispatchEvent(new CustomEvent("aland:open-ambience", { detail: { layerId: active.id } }));

  return (
    <>
      <div className="opt-note" style={{ marginTop: 10, opacity: .7, textTransform: "uppercase", letterSpacing: ".08em", fontSize: 10 }}>
        Plays
      </div>

      {entry ? (
        <div onDoubleClick={open} title="Double-click to edit"
             style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4, padding: "6px 8px",
                      borderRadius: 3, background: "var(--bg-panel-2)", border: "1px solid var(--border)",
                      cursor: "pointer" }}>
          <span style={{ width: 10, height: 10, borderRadius: 2, flex: "0 0 auto", background: color }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 11, color: "var(--text)", whiteSpace: "nowrap",
                          overflow: "hidden", textOverflow: "ellipsis" }}>{entry.name}</div>
            <div style={{ fontSize: 9.5, color: "var(--text-faint)", fontFamily: "var(--font-mono)" }}>
              {isStream
                ? "live stream"
                : `${entry.tracks.length} track${entry.tracks.length === 1 ? "" : "s"} · ${entry.mode === "through" ? "through" : "together"}${entry.acoustics ? " · acoustic" : ""}`}
            </div>
          </div>
        </div>
      ) : (
        <div style={{ fontSize: 10, color: "var(--text-faint)", padding: "6px 0", lineHeight: 1.4 }}>
          Nothing yet — this region is painted but silent.
        </div>
      )}

      <button type="button" className="btn sm" style={{ marginTop: 6, width: "100%", justifyContent: "center" }}
              onClick={open}>
        {entry ? "Edit playlist…" : "Choose a playlist…"}
      </button>

      {/* No "Edge softness" here any more. It was a LAYER setting that re-feathered every
          stroke on the layer at once, so a hard cave mouth and a soft forest fringe could not
          coexist. Softness is the brush's Hardness now, per stroke; the layer-level control
          that actually makes sense is Opacity, which is already in the Layers panel.
          Colour, playback mode, acoustics and the situations gate have all moved onto the
          PLAYLIST, so that two layers painting the same bed cannot describe it differently. */}
      <div className="opt-note" style={{ fontSize: 10, opacity: .6, lineHeight: 1.4, marginTop: 8 }}>
        Paint where this can be heard. Strength paints partial coverage — quieter there.
        Opacity, in the Layers panel, sets the whole bed's level.
      </div>
    </>
  );
}

function SoundInspector({ tool }) {
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  React.useEffect(() => { const id = setInterval(force, 250); return () => clearInterval(id); }, []);
  const sel = B && B.soundSelection;
  if (!B || !sel || !sel.items || !sel.items.length) return null;
  const items = sel.items;
  // Group per layer once — instance reads, patches and transform commits all follow it.
  const groups = [];
  {
    const seen = {};
    for (const it of items) {
      const k = String(it.layerId);
      if (!seen[k]) { seen[k] = { layerId: it.layerId, ids: [] }; groups.push(seen[k]); }
      seen[k].ids.push(it.id);
    }
  }
  const insts = [];
  for (const g of groups) {
    const got = (B._soundInstancesByIds && B._soundInstancesByIds(g.layerId, g.ids)) || [];
    for (const it of got) insts.push(it);
  }
  if (!insts.length) return null;

  let sx = 0, sz = 0, syo = 0, sr = 0, sv = 0, nLine = 0, nCurve = 0;
  for (const it of insts) {
    sx += it.x; sz += it.z; syo += (it.yOffset || 0); sr += (it.rotationY || 0);
    sv += (it.volume != null ? it.volume : 1);
    if (it.emitterKind === "line") { nLine++; if (it.curve === "curve") nCurve++; }
  }
  const n = insts.length, mx = sx / n, mz = sz / n, myo = syo / n, mvol = sv / n;
  const mrot = (sr / n) * 180 / Math.PI;
  const piv = sel.pivot || { x: mx, z: mz };
  const pivY = (piv.y != null) ? piv.y : 0;
  const size = (B.getWorldSize && B.getWorldSize()) || [1024, 1024];
  const deg = (a) => ((a % 360) + 360) % 360;
  const degDelta = (target, cur) => { let d = deg(target - cur); if (d > 180) d -= 360; return d * Math.PI / 180; };
  const multi = n > 1;

  const full = (patch) => Object.assign(
    { ids: items.map((i) => i.id), dx: 0, dz: 0, dy: 0, dAngle: 0, dScale: 1, pivotX: piv.x, pivotZ: piv.z, pivotY: pivY }, patch);
  const preview = (patch) => { if (B._previewSoundTransform) B._previewSoundTransform(items, { xform: full(patch) }); };
  const file = (patch) => { if (B._fileSoundTransformItems) B._fileSoundTransformItems(items, full(patch)); };
  const patchAll = (fn) => { for (const g of groups) if (B._patchSoundInstances) B._patchSoundInstances(g.layerId, g.ids, fn); };
  const setPivot = (px, py, pz) => { sel.pivot = { x: px, y: py, z: pz }; if (B._updateObjGizmo) B._updateObjGizmo(); force(); };
  const armed = !!B._objPivotArmed;

  const fPos = (
    <React.Fragment>
      <Slider label="Position X" value={mx} min={0} max={Math.round(size[0])} unit="m" step={0.01}
              onChange={(x) => preview({ dx: x - mx })} onCommit={(x) => file({ dx: x - mx })} />
      <Slider label="Position Z" value={mz} min={0} max={Math.round(size[1])} unit="m" step={0.01}
              onChange={(x) => preview({ dz: x - mz })} onCommit={(x) => file({ dz: x - mz })} />
      <Slider label="Height offset" value={myo} min={-10} max={60} unit="m" step={0.01}
              onChange={(x) => preview({ dy: x - myo })} onCommit={(x) => file({ dy: x - myo })} />
    </React.Fragment>
  );
  const fRot = (
    <Slider label={multi ? "Rotate (orbit)" : "Rotate"} value={Math.round(deg(mrot))} min={0} max={360} unit="°"
            onChange={(x) => preview({ dAngle: degDelta(x, mrot) })}
            onCommit={(x) => file({ dAngle: degDelta(x, mrot) })} />
  );
  const fPivot = (
    <React.Fragment>
      <Slider label="Pivot X" value={Math.round(piv.x)} min={0} max={Math.round(size[0])} unit="m" onChange={(x) => setPivot(x, pivY, piv.z)} />
      <Slider label="Pivot Z" value={Math.round(piv.z)} min={0} max={Math.round(size[1])} unit="m" onChange={(z) => setPivot(piv.x, pivY, z)} />
      <button type="button" className={`btn sm ${armed ? "active" : ""}`} style={{ marginTop: 6, width: "100%", justifyContent: "center" }}
              title="Click here, then click in the viewport to drop the rotation hotspot — selection is kept"
              onClick={() => { if (B._armObjPivotMove) B._armObjPivotMove(); force(); }}>
        {armed ? "Click in viewport…" : "Move hotspot"}
      </button>
    </React.Fragment>
  );

  // Clip reassign reuses the tool's picker UI, but writes the SELECTION's assetId (not the
  // tool value): common clip shown when every selected emitter agrees, else no highlight.
  const commonClip = insts.every((i) => i.assetId === insts[0].assetId) ? insts[0].assetId : null;
  const fEmitter = (
    <React.Fragment>
      <Slider label="Volume trim" value={Math.round(mvol * 100)} min={0} max={200} unit="%"
              onCommit={(x) => patchAll((c) => { if (x === 100) delete c.volume; else c.volume = x / 100; })} />
      {nLine > 0 && (
        <Seg label="Line shape" options={["Straight", "Curve"]} value={nCurve > 0 ? "Curve" : "Straight"}
             onChange={(m) => patchAll((c) => { if (c.emitterKind === "line") c.curve = (m === "Curve" ? "curve" : "line"); })} />
      )}
      <SoundClipPicker v={{ clip: commonClip }} set={(k, id) => patchAll((c) => { c.assetId = id; })} />
      {/* Listener beds have no position to scatter around, so periodicity only makes sense
          for placed sources. Setting it back to Continuous DELETES the key rather than
          writing mode:"loop", so an emitter that was never made periodic stays byte-identical
          to one that was and got reverted. */}
      {/* (Beds are no longer emitter instances — one bed is one LAYER, edited by BedInspector
          under the Paint Region tool.) */}
      {insts.some((c) => c.emitterKind !== "listener") && (
        <TriggerEditor value={insts[0].trigger}
                       onChange={(t) => patchAll((c) => {
                         if (c.emitterKind === "listener") return;
                         if (t && t.mode === "interval") c.trigger = t; else delete c.trigger;
                       })} />
      )}
      <ConditionEditor value={insts[0].condition} onChange={(cond) => patchAll((c) => { c.condition = cond; })} />
      <button type="button" className="btn sm" style={{ marginTop: 8, width: "100%", justifyContent: "center" }}
              title="Delete the selected emitters (one undoable erase per layer) — same as Delete/Backspace"
              onClick={() => { if (B._deleteSoundItems) B._deleteSoundItems(items); if (B._clearSoundSelection) B._clearSoundSelection(); }}>
        Delete {n > 1 ? `${n} emitters` : "emitter"}
      </button>
    </React.Fragment>
  );

  const body = (tool === "rotate")
    ? <React.Fragment>{fRot}{fPivot}{fEmitter}</React.Fragment>
    : <React.Fragment>{fPos}{nLine > 0 ? fRot : null}{fEmitter}</React.Fragment>;

  return (
    <div className="tool-opts" style={{ marginTop: 8 }}>
      <div className="title">
        <span>Emitter{multi ? "s" : ""}</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{n} selected</span>
      </div>
      {body}
    </div>
  );
}

// Route selection inspector — the Paths sibling of SoundInspector. Every edit RETARGETS
// the selected routes ("make this path this texture / mesh set instead"): a change merges
// into each route's stored params and re-files the whole spine (path op + grouped carve +
// ribbon), so it's one undo step per route. Multi-select shows the common value (or the
// first route's, when mixed) and applies to all.
const PTH_XF_TOOLS = { select: 1, marquee: 1, move: 1, rotate: 1, duplicate: 1 };
function RouteInspector() {
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  React.useEffect(() => { const id = setInterval(force, 250); return () => clearInterval(id); }, []);
  const sel = B && B.routeSelection;
  if (!B || !sel || !sel.list || !sel.list.length) return null;
  const defs = (B._routeDefs && B._routeDefs()) || {};
  const routes = sel.list.map((id) => defs[id]).filter(Boolean);
  if (!routes.length) return null;
  const ids = routes.map((r) => r.pathId);
  const n = routes.length, multi = n > 1;
  const p0 = routes[0].params || {};
  const common = (key) => p0[key];   // mixed multi-select shows (and re-seeds from) the first route's value
  const patch = (pt) => { if (B._patchRouteParams) B._patchRouteParams(ids, pt); force(); };
  const kits = (B.pathKits && B.pathKits.getKits && B.pathKits.getKits()) || [];
  const curKit = kits.find((k) => k.id === common("kitId")) || null;
  // Surface mode: stored explicitly (params.surface) on newer routes, derived from what's
  // assigned on older ones. Delete-route lives on the Delete key, not a button.
  const surfMode = ({ texture: "Texture", mesh: "Mesh", both: "Both" })[common("surface")] ||
    (curKit ? (common("materialId") ? "Both" : "Mesh") : "Texture");
  // Single selection: length + per-state span summary straight off the def.
  let info = null;
  if (!multi && routes[0].spans && routes[0].spans.length) {
    const sp = routes[0].spans, per = {};
    for (const s of sp) per[s.state] = (per[s.state] || 0) + (s.s1 - s.s0);
    info = `${Math.round(sp[sp.length - 1].s1)} m — ` +
      Object.keys(per).map((k) => `${k} ${Math.round(per[k])} m`).join(" · ");
  }
  return (
    <div className="tool-opts" style={{ marginTop: 8 }}>
      <div className="title">
        <span>Route{multi ? "s" : ""}</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{n} selected</span>
      </div>
      {info && <div className="opt-note">{info}</div>}
      {!multi && sel.nodeIndex != null && routes[0].points && routes[0].points[sel.nodeIndex] && (() => {
        // A picked node (white sphere) edits its own control point: Height = authored
        // rise/sink vs the solved roadbed, applied AFTER grade/budgets (survives them).
        const idx = sel.nodeIndex, pts = routes[0].points, pt = pts[idx];
        return (
          <>
            <div className="opt-note" style={{ marginTop: 4 }}>
              Node {idx + 1} of {pts.length} — at {Math.round(pt.x)}, {Math.round(pt.z)}
            </div>
            <Slider label="Node Height" value={Math.round((pt.y || 0) * 100)} min={-1000} max={1000} unit="cm"
                    onCommit={(x) => { if (B._patchRouteNode) B._patchRouteNode(routes[0].pathId, idx, { y: x / 100 }); force(); }} />
          </>
        );
      })()}
      {/* A ring instead of a line. Shape, not a param: the solver wraps its grade envelopes
          and skips endpoint anchoring, and the surface tiling quantizes so the pattern meets
          itself at the seam. Needs 3+ nodes; you can also close a route while drawing it by
          clicking back on its first point. */}
      {routes.length === 1 && (routes[0].points || []).length >= 3 && (
        <Seg label="Shape" options={["Line", "Loop"]}
             value={routes[0].closed ? "Loop" : "Line"}
             onChange={(x) => { if (B._setRouteClosed) B._setRouteClosed([routes[0].pathId], x === "Loop"); force(); }} />
      )}
      <Slider label="Width" value={common("widthM") ?? 3} min={1} max={30} unit="m" onCommit={(x) => patch({ widthM: x })} />
      <Slider label="Max Grade" value={common("maxGradePct") ?? 8} min={0} max={40} unit="%" onCommit={(x) => patch({ maxGradePct: x })} />
      <Slider label="Cut ▸ Fill" value={Math.round((common("cutBias") ?? 0.75) * 100)} min={0} max={100} unit="% cut" onCommit={(x) => patch({ cutBias: x / 100 })} />
      <Slider label="Surface Height" value={Math.round((common("surfaceOffsetM") ?? -(common("carveDepthM") ?? 0.08)) * 100)} min={-50} max={50} unit="cm" onCommit={(x) => patch({ surfaceOffsetM: x / 100 })} />
      <Slider label="Shoulder" value={common("shoulderM") ?? common("featherM") ?? 2} min={0.5} max={12} unit="m" onCommit={(x) => patch({ shoulderM: x })} />
      <Slider label="End Fade" value={common("endFadeM") ?? 3} min={0} max={20} unit="m" onCommit={(x) => patch({ endFadeM: x })} />
      <Slider label="Sink" value={Math.round((common("sinkM") ?? 0.04) * 100)} min={0} max={30} unit="cm" onCommit={(x) => patch({ sinkM: x / 100 })} />
      {/* Auto-states, each its own opt-in — see the road tool's field renderers for why
          bridges default off. Their tuning sliders only show while the state is on. */}
      <Seg label="Stairs" options={["Auto", "Off"]} value={common("autoStairs") === false ? "Off" : "Auto"}
           onChange={(x) => patch({ autoStairs: x === "Auto" })} />
      {common("autoStairs") !== false && (
        <Slider label="Step Rise" value={Math.round((common("stepRiseM") ?? 0.17) * 100)} min={10} max={40} unit="cm" onCommit={(x) => patch({ stepRiseM: x / 100 })} />
      )}
      <Seg label="Bridges" options={["Off", "Auto"]} value={common("autoBridge") === true ? "Auto" : "Off"}
           onChange={(x) => patch({ autoBridge: x === "Auto" })} />
      {common("autoBridge") === true && !hasDeckBits(surfMode, common("kitId")) && (
        <div className="opt-note" style={{ color: "var(--warn, #d8a657)" }}>
          No deck geometry — bridges stay off. A deck needs Surface: Mesh or Both and a kit with Bridge bits, or the road would just fly on its texture strip.</div>
      )}
      {common("autoBridge") === true && (
        <Slider label="Max Deck" value={common("maxDeckM") ?? 120} min={10} max={300} unit="m" onCommit={(x) => patch({ maxDeckM: x })} />
      )}
      <Slider label="Blend" value={common("blendM") ?? 2} min={0} max={10} unit="m" onCommit={(x) => patch({ blendM: x, featherM: x })} />
      <Seg label="Surface" options={["Texture", "Mesh", "Both"]} value={surfMode}
           onChange={(x) => {
             if (x === "Texture") patch({ surface: "texture", kitId: null });
             else if (x === "Mesh") patch({ surface: "mesh", materialId: null });
             else patch({ surface: "both" });
           }} />
      {surfMode !== "Mesh" && <PathMaterialField value={common("materialId")} onChange={(m) => patch({ materialId: m })} />}
      {surfMode !== "Mesh" && (
        <Seg label="Tex Rotate" options={["0°", "90°"]} value={common("uvRot") === 90 ? "90°" : "0°"}
             onChange={(x) => patch({ uvRot: x === "90°" ? 90 : 0 })} />
      )}
      {surfMode !== "Mesh" && (() => {
        // High Relief on the surface material makes the ground under the strip undulate
        // (GPU displacement), forcing the strip to float that much higher to clear it.
        const mat = common("materialId") && B.getMaterials ? B.getMaterials().find((m) => m.name === common("materialId")) : null;
        return (mat && mat.displacementScale > 0.05)
          ? <div className="opt-note" style={{ color: "var(--warn, #d8a657)" }}>
              This material's Relief is {Math.round(mat.displacementScale * 100)} cm — the strip floats half that to clear the displaced ground. Set Relief near 0 (Assets ▸ material) for a tight-hugging road.</div>
          : null;
      })()}
      {surfMode !== "Texture" && (
        <SelectOpts label="Mesh Kit" options={["None", ...kits.map((k) => k.name)]}
                    value={curKit ? curKit.name : "None"}
                    onChange={(x) => { const k = kits.find((q) => q.name === x); patch({ kitId: k ? k.id : null }); }} />
      )}
    </div>
  );
}

const LGT_XF_TOOLS = { select: 1, marquee: 1, move: 1, rotate: 1, scale: 1, duplicate: 1, attach: 1 };

// Light selection inspector — the light sibling of SoundInspector. Transform block files
// xform deltas (shared with the viewport gizmo); every light property edits per-instance via
// _patchLightInstances = one undo step each. Mixed selections show only the fields every
// selected light has (spot fields need a spot, GI fields a GI source, …).
function LightInspector({ tool }) {
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  React.useEffect(() => { const id = setInterval(force, 250); return () => clearInterval(id); }, []);
  const sel = B && B.lightSelection;
  if (!B || !sel || !sel.items || !sel.items.length) return null;
  const items = sel.items;
  const groups = [];
  {
    const seen = {};
    for (const it of items) {
      const k = String(it.layerId);
      if (!seen[k]) { seen[k] = { layerId: it.layerId, ids: [] }; groups.push(seen[k]); }
      seen[k].ids.push(it.id);
    }
  }
  const insts = [];
  for (const g of groups) {
    const got = (B._lightInstancesByIds && B._lightInstancesByIds(g.layerId, g.ids)) || [];
    for (const it of got) insts.push(it);
  }
  if (!insts.length) return null;

  let sx = 0, sz = 0, syo = 0, sr = 0, si = 0, st = 0, srg = 0;
  let nRt = 0, nGi = 0, nSpot = 0, nArea = 0, nShadow = 0, nStatic = 0;
  for (const it of insts) {
    sx += it.x; sz += it.z; sr += (it.rotationY || 0);
    syo += (it.yMode === "absolute" ? (it.yAbs || 0) : (it.yOffset || 0));
    si += (it.intensity != null ? it.intensity : 100);
    st += (it.temperature || 5200); srg += (it.range != null ? it.range : 40);
    if (it.lightKind === "gi") nGi++; else nRt++;
    if (it.kind === "spot") nSpot++;
    if (it.kind === "area") nArea++;
    if (it.castShadow) nShadow++;
    if (it.static) nStatic++;
  }
  const n = insts.length, mx = sx / n, mz = sz / n, myo = syo / n;
  const mrot = (sr / n) * 180 / Math.PI;
  const mcd = si / n, mK = st / n, mrange = srg / n;
  const piv = sel.pivot || { x: mx, z: mz };
  const pivY = (piv.y != null) ? piv.y : 0;
  const size = (B.getWorldSize && B.getWorldSize()) || [1024, 1024];
  const deg = (a) => ((a % 360) + 360) % 360;
  const degDelta = (target, cur) => { let d = deg(target - cur); if (d > 180) d -= 360; return d * Math.PI / 180; };
  const multi = n > 1;
  const allRt = nGi === 0, allGi = nRt === 0, allSpot = nSpot === n;

  const full = (patch) => Object.assign(
    { ids: items.map((i) => i.id), dx: 0, dz: 0, dy: 0, dAngle: 0, dScale: 1, pivotX: piv.x, pivotZ: piv.z, pivotY: pivY }, patch);
  const preview = (patch) => { if (B._previewLightTransform) B._previewLightTransform(items, { xform: full(patch) }); };
  const file = (patch) => { if (B._fileLightTransformItems) B._fileLightTransformItems(items, full(patch)); };
  const patchAll = (fn) => { for (const g of groups) if (B._patchLightInstances) B._patchLightInstances(g.layerId, g.ids, fn); };
  const setPivot = (px, py, pz) => { sel.pivot = { x: px, y: py, z: pz }; if (B._updateObjGizmo) B._updateObjGizmo(); force(); };
  const armed = !!B._objPivotArmed;

  const fPos = (
    <React.Fragment>
      <Slider label="Position X" value={mx} min={0} max={Math.round(size[0])} unit="m" step={0.01}
              onChange={(x) => preview({ dx: x - mx })} onCommit={(x) => file({ dx: x - mx })} />
      <Slider label="Position Z" value={mz} min={0} max={Math.round(size[1])} unit="m" step={0.01}
              onChange={(x) => preview({ dz: x - mz })} onCommit={(x) => file({ dz: x - mz })} />
      <Slider label="Height offset" value={myo} min={-10} max={120} unit="m" step={0.01}
              onChange={(x) => preview({ dy: x - myo })} onCommit={(x) => file({ dy: x - myo })} />
    </React.Fragment>
  );
  const fRot = (
    <Slider label={multi ? "Rotate (orbit)" : "Yaw"} value={Math.round(deg(mrot))} min={0} max={360} unit="°"
            onChange={(x) => preview({ dAngle: degDelta(x, mrot) })}
            onCommit={(x) => file({ dAngle: degDelta(x, mrot) })} />
  );
  const fPivot = (
    <React.Fragment>
      <Slider label="Pivot X" value={Math.round(piv.x)} min={0} max={Math.round(size[0])} unit="m" onChange={(x) => setPivot(x, pivY, piv.z)} />
      <Slider label="Pivot Z" value={Math.round(piv.z)} min={0} max={Math.round(size[1])} unit="m" onChange={(z) => setPivot(piv.x, pivY, z)} />
      <button type="button" className={`btn sm ${armed ? "active" : ""}`} style={{ marginTop: 6, width: "100%", justifyContent: "center" }}
              title="Click here, then click in the viewport to drop the rotation hotspot — selection is kept"
              onClick={() => { if (B._armObjPivotMove) B._armObjPivotMove(); force(); }}>
        {armed ? "Click in viewport…" : "Move hotspot"}
      </button>
    </React.Fragment>
  );

  // Real-time light properties (candela/kelvin/tint/range + spot aim/cone + shadows + static).
  const first = insts[0];
  const mpitch = ((first.aimPitch != null ? first.aimPitch : -1.0) * 180 / Math.PI);
  const commonCookie = allSpot && insts.every((i) => (i.spot && i.spot.cookieId) === (first.spot && first.spot.cookieId))
    ? (first.spot && first.spot.cookieId) : null;
  const fRtLight = allRt && (
    <React.Fragment>
      <Slider label="Intensity" value={Math.round(mcd)} min={0} max={5000} unit={nArea === n ? " nt" : " cd"}
              onCommit={(x) => patchAll((c) => { c.intensity = x; })} />
      <Slider label="Temp" value={Math.round(mK)} min={2000} max={10000} unit=" K"
              onCommit={(x) => patchAll((c) => { c.temperature = x; })} />
      <ColorPicker label="Tint" value={first.tint || "#ffffff"} onChange={(x) => patchAll((c) => { c.tint = x; })} />
      <Slider label="Range" value={Math.round(mrange)} min={1} max={200} unit="m"
              onCommit={(x) => patchAll((c) => { c.range = x; })} />
      {allSpot && (
        <React.Fragment>
          <Slider label="Aim pitch" value={Math.round(mpitch)} min={-89} max={89} unit="°"
                  onCommit={(x) => patchAll((c) => { c.aimPitch = x * Math.PI / 180; })} />
          <Slider label="Cone Angle" value={Math.round((first.spot && first.spot.angleDeg) || 45)} min={1} max={90} unit="°"
                  onCommit={(x) => patchAll((c) => { c.spot = Object.assign({}, c.spot, { angleDeg: x }); })} />
          <Slider label="Penumbra" value={Math.round(((first.spot && first.spot.penumbra) ?? 0.3) * 100)} min={0} max={100} unit="%"
                  onCommit={(x) => patchAll((c) => { c.spot = Object.assign({}, c.spot, { penumbra: x / 100 }); })} />
          <CookiePicker v={{ cookie: commonCookie }} set={(k, id) => patchAll((c) => { c.spot = Object.assign({}, c.spot, { cookieId: id }); })} />
        </React.Fragment>
      )}
      {nArea === n && (
        // A panel light aims along its normal (Yaw above via Rotate + Pitch here) and can spin
        // about that normal (Roll) — three axes, so it sits at any angle. See #6.
        <React.Fragment>
          <Slider label="Aim pitch" value={Math.round((first.aimPitch != null ? first.aimPitch : -1.0) * 180 / Math.PI)} min={-89} max={89} unit="°"
                  onCommit={(x) => patchAll((c) => { c.aimPitch = x * Math.PI / 180; })} />
          <Slider label="Roll" value={Math.round(((first.roll || 0) * 180 / Math.PI))} min={-180} max={180} unit="°"
                  onCommit={(x) => patchAll((c) => { c.roll = x * Math.PI / 180; })} />
          <Slider label="Width" value={Math.round((first.area && first.area.width) || 1)} min={1} max={50} unit="m"
                  onCommit={(x) => patchAll((c) => { c.area = Object.assign({}, c.area, { width: x }); })} />
          <Slider label="Height" value={Math.round((first.area && first.area.height) || 1)} min={1} max={50} unit="m"
                  onCommit={(x) => patchAll((c) => { c.area = Object.assign({}, c.area, { height: x }); })} />
        </React.Fragment>
      )}
      <Seg label="Shadows" options={["Off", "On"]} value={nShadow === n ? "On" : "Off"}
           onChange={(m) => patchAll((c) => { c.castShadow = (m === "On"); })} />
      {nShadow > 0 && (
        <Seg label="Shadow Quality" options={["Low", "Medium", "High"]}
             value={({ low: "Low", med: "Medium", high: "High" })[first.shadowPreset] || "Medium"}
             onChange={(m) => patchAll((c) => { c.shadowPreset = ({ Low: "low", Medium: "med", High: "high" })[m] || "med"; })} />
      )}
      <Seg label="GI" options={["Static", "Dynamic"]} value={nStatic === n ? "Static" : "Dynamic"}
           onChange={(m) => patchAll((c) => { c.static = (m === "Static"); })} />
    </React.Fragment>
  );

  // GI-source properties (emissive colour/intensity + bounce — bake-time data, marker only).
  const giShape = first.gi && first.gi.shape;
  const fGiLight = allGi && (
    <React.Fragment>
      <ColorPicker label="Emissive" value={(first.gi && first.gi.emissive) || "#ffffff"}
                   onChange={(x) => patchAll((c) => { c.gi = Object.assign({}, c.gi, { emissive: x }); })} />
      <Slider label="Emissive Int" value={Math.round((first.gi && first.gi.emissiveIntensity != null) ? first.gi.emissiveIntensity : 100)} min={0} max={1000} unit=" nt"
              onCommit={(x) => patchAll((c) => { c.gi = Object.assign({}, c.gi, { emissiveIntensity: x }); })} />
      {(giShape === "rect" || giShape === "disc") && (
        // GI panels orient + size just like area lights (all three axes; #6).
        <React.Fragment>
          <Slider label="Aim pitch" value={Math.round((first.aimPitch != null ? first.aimPitch : -1.0) * 180 / Math.PI)} min={-89} max={89} unit="°"
                  onCommit={(x) => patchAll((c) => { c.aimPitch = x * Math.PI / 180; })} />
          <Slider label="Roll" value={Math.round(((first.roll || 0) * 180 / Math.PI))} min={-180} max={180} unit="°"
                  onCommit={(x) => patchAll((c) => { c.roll = x * Math.PI / 180; })} />
          <Slider label="Width" value={Math.round((first.area && first.area.width) || 1)} min={1} max={50} unit="m"
                  onCommit={(x) => patchAll((c) => { c.area = Object.assign({}, c.area, { width: x }); })} />
          <Slider label="Height" value={Math.round((first.area && first.area.height) || 1)} min={1} max={50} unit="m"
                  onCommit={(x) => patchAll((c) => { c.area = Object.assign({}, c.area, { height: x }); })} />
        </React.Fragment>
      )}
      {giShape === "sphere" && (
        <Slider label="Radius" value={Math.round((first.gi && first.gi.radius) || 1)} min={1} max={50} unit="m"
                onCommit={(x) => patchAll((c) => { c.gi = Object.assign({}, c.gi, { radius: x }); })} />
      )}
      <Slider label="GI Bounce" value={Math.round((first.bounce != null ? first.bounce : 1) * 100)} min={0} max={200} unit="%"
              onCommit={(x) => patchAll((c) => { c.bounce = x / 100; })} />
    </React.Fragment>
  );

  // Anything with a direction (spot / area / GI panel) can be re-aimed; point lights are
  // isotropic so "align" is meaningless for them.
  const orientable = nSpot > 0 || nArea > 0 || nGi > 0;
  const attach = first.attach;
  const fCommon = (
    <React.Fragment>
      <ConditionEditor value={first.condition} onChange={(cond) => patchAll((c) => { c.condition = cond; })} />
      {orientable && B._terrainNormal && B._aimFromDir && (
        <button type="button" className="btn sm" style={{ marginTop: 6, width: "100%", justifyContent: "center" }}
                title="Point each selected light along the terrain surface normal under it (emit away from the ground)"
                onClick={() => patchAll((c) => { const aim = B._aimFromDir(B._terrainNormal(c.x, c.z)); c.rotationY = aim.rotationY; c.aimPitch = aim.aimPitch; })}>
          Align aim to surface
        </button>
      )}
      {/* Attach now lives in Selection ▸ Attach to Object. Detach stays here (it's the inverse,
          and has no tool) — shown only when the selection is actually attached. */}
      {attach && (
        <button type="button" className="btn sm" style={{ marginTop: 6, width: "100%", justifyContent: "center" }}
                title="Detach — the light keeps its own position again"
                onClick={() => patchAll((c) => { c.attach = null; })}>
          Detach from object
        </button>
      )}
    </React.Fragment>
  );

  const body = (tool === "rotate")
    ? <React.Fragment>{fRot}{fPivot}{fRtLight}{fGiLight}{fCommon}</React.Fragment>
    : <React.Fragment>{fPos}{(nSpot > 0 || nArea > 0) ? fRot : null}{fRtLight}{fGiLight}{fCommon}</React.Fragment>;

  return (
    <div className="tool-opts" style={{ marginTop: 8 }}>
      <div className="title">
        <span>Light{multi ? "s" : ""}</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{n} selected</span>
      </div>
      {body}
    </div>
  );
}

// Listen-here audition (Sound mode) — the REAL echo-engine runtime with the listener bound
// to the editor camera (B.audition, editor/src/audition.js). The button click is the user
// gesture that unlocks the AudioContext. Shows live voice count + whether baked acoustics
// drive the reverb, a bake button with progress, and an amber "stale" chip when the world
// has drifted from what the last probe bake saw (emitter edits hot-reload — never stale).
// The world situation emitter Conditions are auditioned against. At runtime the GAME owns
// this (echo-soundscape.setContext); the editor has no game, so the author picks it here.
// "Any" leaves a category unconstrained, which is exactly how echo reads a missing value —
// so the default preview hears everything, and narrowing is an explicit act.
const PREVIEW_CATS = [
  { key: "timeOfDay", label: "Time",    opts: [["dawn", "Dawn"], ["day", "Day"], ["dusk", "Dusk"], ["night", "Night"]] },
  { key: "weather",   label: "Weather", opts: [["clear", "Clear"], ["cloudy", "Cloudy"], ["rain", "Rain"], ["snow", "Snow"]] },
  { key: "waterZone", label: "Water",   opts: [["above", "Above"], ["below", "Below"]] },
];

function PreviewContext({ A, onChange }) {
  const ctx = A.previewCtx || {};
  const set = (k, v) => { A.setPreviewContext({ [k]: v || null }); if (onChange) onChange(); };
  return (
    <div style={{ marginTop: 10 }}>
      <div className="opt-note" style={{ opacity: .7, textTransform: "uppercase", letterSpacing: ".08em", fontSize: 10 }}>
        Preview as
      </div>
      <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
        {PREVIEW_CATS.map((c) => (
          <select key={c.key} className="inp sm" title={`Audition emitters as if it were ${c.label.toLowerCase()}: …`}
                  style={{ flex: 1, minWidth: 0 }}
                  value={ctx[c.key] || ""} onChange={(e) => set(c.key, e.target.value)}>
            <option value="">{c.label}: any</option>
            {c.opts.map(([v, lbl]) => <option key={v} value={v}>{lbl}</option>)}
          </select>
        ))}
      </div>
    </div>
  );
}

// Bake quality. The two dials cost completely different things and the UI says so, because
// the intuition "turn everything up" is wrong here: rays are paid in BAKE SECONDS and the
// artifact is byte-identical however many you cast, while probe density is paid in SHIPPED
// MEGABYTES, cubically, in a file the player downloads.
const QUALITY_ORDER = [
  ["draft",  "Draft",  "Fast, coarse — for checking a bake lands at all"],
  ["normal", "Normal", "The default balance"],
  ["high",   "High",   "4× the rays; finer probes"],
  ["ultra",  "Ultra",  "16× the rays and 6 bounces — slow, but the artifact stays sane"],
];

function fmtBytes(b) {
  if (b == null) return "—";
  return b >= 1e6 ? (b / 1e6).toFixed(1) + " MB" : (b / 1e3).toFixed(0) + " kB";
}
function fmtDur(ms) {
  if (ms == null) return null;
  if (ms < 1000) return Math.round(ms) + " ms";
  if (ms < 90000) return (ms / 1000).toFixed(1) + " s";
  return (ms / 60000).toFixed(1) + " min";
}

function BakeQuality({ onChange }) {
  const B = window.ALandEditor;
  const q = B.acousticQuality || "normal";
  const plan = B.planAcousticBake ? B.planAcousticBake(q) : null;
  const set = (k) => { B.acousticQuality = k; if (onChange) onChange(); };
  return (
    <div style={{ marginTop: 10 }}>
      <div className="opt-note" style={{ opacity: .7, textTransform: "uppercase", letterSpacing: ".08em", fontSize: 10 }}>
        Bake quality
      </div>
      <div style={{ display: "flex", gap: 4, marginTop: 4 }}>
        {QUALITY_ORDER.map(([k, label, tip]) => (
          <button key={k} type="button" className={`btn sm ${q === k ? "active" : ""}`} title={tip}
                  style={{ flex: 1, minWidth: 0, justifyContent: "center", padding: "4px 2px", fontSize: 10 }}
                  onClick={() => set(k)}>{label}</button>
        ))}
      </div>
      {plan && (
        <div style={{ marginTop: 6, fontSize: 10, color: "var(--text-faint)", fontFamily: "var(--font-mono)", lineHeight: 1.5 }}>
          <div>{plan.rayCount} rays · {plan.maxBounces} bounces — bake time only</div>
          <div>{plan.nx}×{plan.ny}×{plan.nz} probes · {fmtBytes(plan.bytes)} shipped</div>
          <div>{plan.spacingX.toFixed(1)}m apart, {plan.spacingY.toFixed(1)}m vertically</div>
          {plan.estimateMs != null && <div>≈ {fmtDur(plan.estimateMs)} on this machine</div>}
        </div>
      )}
      {plan && plan.clampedXZ && (
        // Say the CONSEQUENCE first, in something the author can picture, then the reason.
        // The trap being surfaced is that probeSpacing is advisory — on a big world, asking
        // for finer spacing changes nothing, which otherwise reads as a broken setting.
        // Only the HORIZONTAL cap is worth a warning: vertical layers are coarse by design
        // (acoustics change far less with height than across ground), and mentioning both
        // produced a scary number that described nothing the author would ever paint.
        <div style={{ marginTop: 5, fontSize: 10, color: "#e8b04a", lineHeight: 1.45 }}>
          Caves or dips narrower than {Math.round(plan.spacingX)}m won’t be heard — this world
          is too wide to sample any finer without a huge download, so finer settings won’t
          change it.
        </div>
      )}
    </div>
  );
}

// One line per painted bed, saying whether it is audible and — when it is not — why.
// A silent region looks identical whether nothing is assigned to it, its playlist is empty,
// its clips have gone missing or you are simply standing outside it. Guessing between those
// is the whole of the "ambience doesn't work" experience, so name the cause instead.
function BedAudibility({ A }) {
  const beds = (A && A.describeBeds) ? A.describeBeds() : [];
  if (!beds.length) return null;
  return (
    <div style={{ marginTop: 8, paddingTop: 8, borderTop: "1px solid var(--border-soft)" }}>
      <div style={{ fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase",
                    letterSpacing: ".06em", marginBottom: 4 }}>
        Ambience · {beds.length} bed{beds.length === 1 ? "" : "s"}
      </div>
      {beds.map(b => (
        <div key={b.id} style={{ display: "flex", alignItems: "baseline", gap: 6, fontSize: 10, lineHeight: 1.6 }}>
          <span style={{ width: 6, height: 6, borderRadius: 3, flex: "0 0 auto",
                         background: b.live ? "var(--good, #7fae8c)" : (b.why === "loading…" ? "var(--warn, #c9a86a)" : "var(--text-faint)") }} />
          <span style={{ flex: "0 1 auto", minWidth: 0, color: "var(--text-dim)",
                         whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{b.name}</span>
          <span style={{ flex: 1, textAlign: "right", color: b.live ? "var(--text-dim)" : "var(--text-faint)",
                         fontFamily: "var(--font-mono)", whiteSpace: "nowrap" }}>
            {b.why ? b.why : (b.coverage != null ? `audible · ${Math.round(b.coverage * 100)}%` : "audible")}
          </span>
        </div>
      ))}
    </div>
  );
}

function ListenBlock() {
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  const [bakeProg, setBakeProg] = useState(0);   // 0 = idle, else 0..1
  React.useEffect(() => { const id = setInterval(force, 500); return () => clearInterval(id); }, []);
  const A = B && B.audition;
  if (!A) return null;
  const d = A.describe();
  const hasBake = !!(B._acousticBake && B._acousticBake.result);
  const stale = !!(B._acousticBakeStale && B._acousticBakeStale());
  const toggle = () => { (A.active ? Promise.resolve(A.stop()) : A.start()).then(force); };
  const bake = () => {
    if (bakeProg) return;
    setBakeProg(0.01);
    B.generateAcousticBake(null, (frac) => setBakeProg(Math.max(0.01, Math.min(1, frac))))
      .then(() => setBakeProg(0), () => setBakeProg(0));
  };
  // A failed bake used to look identical to a bake never attempted. Show the reason.
  const bakeErr = B._acousticBakeError || null;
  const status = A.state === "error" ? (A.error || "audio unavailable")
    : A.active ? `${d.voices} playing · ${d.baked ? "baked acoustics" : "distance only"}`
    : hasBake ? "ready · bake loaded"
    : bakeErr ? `bake failed — ${bakeErr}`
    : "no acoustic bake — distance preview only";
  return (
    <div className="tool-section">
      <div className="head">
        <span>Listen</span>
        {stale && <span title="Terrain/objects/materials changed since the last acoustic bake"
                        style={{ color: "#e8b04a", fontSize: 10, textTransform: "uppercase", letterSpacing: ".06em" }}>bake stale</span>}
      </div>
      <div style={{ padding: "0 10px 10px" }}>
        <button type="button" className={`btn sm ${A.active ? "active" : ""}`}
                title="Hear the world from the editor camera — echo-engine's real spatializer (HRTF + baked reverb/occlusion)"
                style={{ width: "100%", justifyContent: "center" }}
                onClick={toggle}>
          {A.active ? "■ Stop listening" : "▶ Listen"}
        </button>
        <div style={{ marginTop: 6, fontSize: 10, color: (A.state === "error" || bakeErr) ? "#e07a6a" : "var(--text-faint)", fontFamily: "var(--font-mono)" }}>
          {status}
        </div>
        {A.active && (
          <Slider label="Volume" value={Math.round((A.volume ?? 1) * 100)} min={0} max={200} unit="%"
                  onChange={(x) => { A.setVolume(x / 100); }} />
        )}
        <BedAudibility A={A} />
        <PreviewContext A={A} onChange={force} />
        <BakeQuality onChange={force} />
        <button type="button" className="btn sm" disabled={!!bakeProg}
                title="Voxelize the world + cast the acoustic probe rays (runs in a worker; feeds reverb/occlusion here and in soundscape.json)"
                style={{ marginTop: 8, width: "100%", justifyContent: "center", opacity: bakeProg ? 0.7 : 1 }}
                onClick={bake}>
          {bakeProg ? `Baking… ${Math.round(bakeProg * 100)}%` : (hasBake ? (stale ? "Re-bake acoustics (stale)" : "Re-bake acoustics") : "Bake acoustics")}
        </button>
      </div>
    </div>
  );
}

// World workspace: the height the Height Brush / Height Fill paint, on a black→white track
// spanning the map's Black…White range. The value is metres and snaps to the closest of the
// 256 greys the map can show (painting itself stores floats — only the display is 8-bit).
function worldRangeOf(state) {
  const WP = window.ALandEditor && window.ALandEditor.worldPainter;
  return state.worldRange || (WP ? WP.defaultRange() : [0, 500]);
}
function snapToGrey(m, range) {
  const span = (range[1] - range[0]) || 1;
  const g = Math.max(0, Math.min(255, Math.round((m - range[0]) / span * 255)));
  return +(range[0] + g / 255 * span).toFixed(2);
}
// Does the active tool read the Height value? Only these do; everything else hides the
// Height slider and the canvas's Black/White bar, which would just be clutter.
function worldUsesHeight(state) {
  if ({ heightBrush: 1, heightFill: 1, worldPick: 1 }[state.tool]) return true;
  return state.tool === "flatten" && ((state.toolValues.flatten || {}).flatTarget === "Height");
}
function worldHeightOf(state) {
  const r = worldRangeOf(state);
  return state.worldHeightM != null ? state.worldHeightM : snapToGrey((r[0] + r[1]) / 2, r);
}
function HeightSlider({ state, setState }) {
  const ref = useRef(null);
  const [editing, setEditing] = useState(false);
  const range = worldRangeOf(state);
  const m = worldHeightOf(state);
  const span = (range[1] - range[0]) || 1;
  const pct = Math.max(0, Math.min(1, (m - range[0]) / span)) * 100;
  const setM = (x) => setState(s => ({ ...s, worldHeightM: snapToGrey(x, range) }));
  const onDown = (e) => {
    if (editing) return;
    const upd = (ev) => {
      const r = ref.current.getBoundingClientRect();
      setM(range[0] + Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)) * span);
    };
    upd(e);
    const up = () => { window.removeEventListener("mousemove", upd); window.removeEventListener("mouseup", up); };
    window.addEventListener("mousemove", upd); window.addEventListener("mouseup", up);
  };
  const commit = (e) => { const n = parseFloat(e.target.value); if (!Number.isNaN(n)) setM(n); setEditing(false); };
  return (
    <div className="world-height">
      <div className="field" style={{ margin: 0 }}>
        <div className="lbl">
          <span>Height</span>
          {editing
            ? <input className="v-input" autoFocus defaultValue={m} onBlur={commit}
                     onKeyDown={(e) => { if (e.key === "Enter") e.target.blur(); if (e.key === "Escape") setEditing(false); }} />
            : <span className="v" title="Click to type a height (snaps to the closest grey)" onClick={() => setEditing(true)}>{m} m</span>}
        </div>
        <div className="slider world-height-track" ref={ref} onMouseDown={onDown}
             title="Paint height: black is the map's Black, white its White">
          <div className="thumb" style={{ left: `calc(${pct}% - 1px)` }} />
        </div>
      </div>
    </div>
  );
}

function LeftRail({ state, setState }) {
  const world = state.workspace === "world";
  const mode = MODES.find(m => m.id === state.mode);
  const sections = (world && WORLD_TOOLS[state.mode]) || mode.sections;
  const collapsed = state.collapsedSections || {};
  const toggleSection = (key) => setState(s => {
    const c = s.collapsedSections || {};
    return { ...s, collapsedSections: { ...c, [key]: !c[key] } };
  });
  return (
    <div className="leftrail">
      <div className="mode-tabs">
        {MODES.filter(m => !world || WORLD_TOOLS[m.id]).map(m => {
          const on = state.mode === m.id;
          // Mode follows the active layer's chunk — you don't pick a mode directly, you select/add
          // a layer of that type. So the inactive tabs are shown disabled with a hint, rather than
          // looking clickable.
          const noun = { geom: "Terrain", paint: "Texture", objects: "Objects", sound: "Sound", water: "Water", paths: "Paths", lighting: "Lighting", navmesh: "Navmesh" }[m.id] || m.label;
          return (
            <div key={m.id} className={`mode-tab ${on ? "active" : "disabled"}`}
                 title={on ? m.label : `Select or add a ${noun} layer to work in ${m.label}`}>
              {m.label}
            </div>
          );
        })}
      </div>

      {/* Listen + the acoustic bake belong to BOTH sound chunks. Ambience beds are spatialized
          by the same engine, ride the same probe field when `acoustics` is on, and are exactly
          the thing you most want to walk around inside while painting — gating this on `sound`
          meant you had to switch chunks to hear the region you were painting, and switching
          chunks means selecting a different layer. */}
      {!world && (state.mode === "sound" || state.mode === "ambience") && <ListenBlock />}

      {sections.map(sec => {
        const key = (world ? "world." : "") + state.mode + '.' + sec.id;
        const isCollapsed = !!collapsed[key];
        return (
          <div key={sec.id} className="tool-section">
            <div className="head" onClick={() => toggleSection(key)} style={{ cursor: "pointer" }}>
              <span>{sec.label}</span>
              <span className="chev" style={{ transform: isCollapsed ? "rotate(-90deg)" : "rotate(0)" }}><I.Chev /></span>
            </div>
            {!isCollapsed && (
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
            )}
          </div>
        );
      })}

      {/* One scroll region so the tool options + Transform inspector stack flush at the top
          (each is natural-height inside the block), instead of both grabbing flex and leaving
          a gap. Inspector shows only for the Objects selection/transform tools. */}
      {world && state.mode === "geom" && worldUsesHeight(state) && <HeightSlider state={state} setState={setState} />}

      <div className="opts-scroll">
        <ToolOptions toolId={state.tool} state={state} setState={setState} />
        {world ? null : <>
        {state.mode === "objects" && OBJ_XF_TOOLS[state.tool] && <TransformInspector tool={state.tool} />}
        {state.mode === "sound" && SND_XF_TOOLS[state.tool] && <SoundInspector tool={state.tool} />}
        {/* Ambience has no selection: the bed IS the active layer, so its inspector is always
            up in this mode rather than gated on a transform tool. */}
        {state.mode === "ambience" && <BedInspector />}
        {state.mode === "lighting" && LGT_XF_TOOLS[state.tool] && <LightInspector tool={state.tool} />}
        {state.mode === "paths" && PTH_XF_TOOLS[state.tool] && <RouteInspector />}
        </>}
      </div>
    </div>
  );
}

window.LeftRail = LeftRail;
window.MODES = MODES;
window.TOOL_OPTS = TOOL_OPTS;
window.WORLD_TOOLS = WORLD_TOOLS;
window.worldRangeOf = worldRangeOf;
window.worldHeightOf = worldHeightOf;
window.worldUsesHeight = worldUsesHeight;
window.snapToGrey = snapToGrey;
