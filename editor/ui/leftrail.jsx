/* Left rail — mode tabs + tool grid + tool options */
import React, { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { I } from "./icons.jsx";
import { tn } from "./i18n.js";
import { VPopover } from "./viewport.jsx";
import { useHotkeys, withKey } from "./hotkey-ui.jsx";

const MODES = [
  { id: "geom",    label: tn("Geometry"), icon: "Geometry",
    sections: [
      { id: "sculpt", label: tn("Sculpt"), tools: [
        { id: "raise",   icon: "Raise",   label: tn("Raise") },
        { id: "lower",   icon: "Lower",   label: tn("Lower") },
        { id: "smooth",  icon: "Smooth",  label: tn("Smooth") },
        { id: "flatten", icon: "Flatten", label: tn("Flatten") },
        { id: "ridge",   icon: "Ridge",   label: tn("Ridge") },
        { id: "erode",   icon: "Erode",   label: tn("Erode") },
        { id: "noise",   icon: "Noise",   label: tn("Noise") },
        { id: "stamp",   icon: "Stamp",   label: tn("Stamp") },
      ]},
      { id: "xf", label: tn("Selection"), tools: [
        { id: "marquee", icon: "Marquee",   label: tn("Marquee Select") },
        { id: "lasso",   icon: "Lasso",     label: tn("Lasso Select") },
        { id: "move",    icon: "Move",      label: tn("Move Selection") },
        { id: "rotate",  icon: "Rotate",    label: tn("Rotate Selection") },
        { id: "scale",   icon: "Scale",     label: tn("Scale Selection") },
      ]},
    ],
  },
  { id: "paint",   label: tn("Paint"), icon: "Paint",
    sections: [
      { id: "draw", label: tn("Brushes"), tools: [
        { id: "brush",   icon: "Brush",   label: tn("Brush") },
        { id: "bucket",  icon: "Bucket",  label: tn("Bucket") },
        { id: "eraser",  icon: "Eraser",  label: tn("Eraser") },
        { id: "smudge",  icon: "Blur",    label: tn("Blur") },
      ]},
      { id: "xf", label: tn("Selection"), tools: [
        { id: "marquee", icon: "Marquee", label: tn("Marquee Select") },
        { id: "lasso",   icon: "Lasso",   label: tn("Lasso Select") },
        { id: "move",    icon: "Move",    label: tn("Move Selection") },
        { id: "rotate",  icon: "Rotate",    label: tn("Rotate Selection") },
        { id: "scale",   icon: "Scale",     label: tn("Scale Selection") },
      ]},
    ],
  },
  { id: "objects", label: tn("Objects"), icon: "Objects",
    sections: [
      { id: "place", label: tn("Placement"), tools: [
        { id: "place",    icon: "Place",    label: tn("Single") },
        { id: "scatter",  icon: "Scatter",  label: tn("Scatter") },
        { id: "line",     icon: "Line",     label: tn("Line") },
        { id: "path",     icon: "Path",     label: tn("Path") },
        { id: "scaleref", icon: "Ruler",    label: tn("Scale Marker") },
        { id: "erase",    icon: "Eraser",   label: tn("Erase") },
      ]},
      // Link lives in Selection: it picks like Pick, and its panel's Link button bundles the
      // selected objects into one compound object (SL-style linked mesh, a shared linkId);
      // Unlink breaks it back into its parts. Lights ride objects via Light ▸ Attach.
      { id: "xf", label: tn("Selection"), tools: [
        { id: "select",  icon: "Select",  label: tn("Pick Object") },
        { id: "marquee", icon: "Marquee", label: tn("Marquee") },
        { id: "move",    icon: "Move",    label: tn("Move") },
        { id: "rotate",  icon: "Rotate",  label: tn("Rotate") },
        { id: "scale",   icon: "Scale",   label: tn("Scale") },
        { id: "link",    icon: "Link",    label: tn("Link / Unlink") },
      ]},
    ],
  },
  // ── Sound ── emitters ride the Objects placement/fold path (emitter = object with a
  // position). Acoustics live on Materials (Material editor ▸ Acoustics), loudness/range on
  // the CLIP (Sound Library ▸ Configure); the emitter carries clip + volume trim + conditions.
  // Area/Volume + ecotope brushes are deferred (see next-wave design notes).
  { id: "sound", label: tn("Sound"), icon: "Sound",
    sections: [
      { id: "emit", label: tn("Emitters"), tools: [
        { id: "point",    icon: "PointEmit", label: tn("Point Emitter") },
        { id: "lineEmit", icon: "Line",      label: tn("Line / Spline") },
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
      { id: "xf", label: tn("Selection"), tools: [
        { id: "select",    icon: "Select",    label: tn("Pick Emitter") },
        { id: "marquee",   icon: "Marquee",   label: tn("Marquee") },
        { id: "move",      icon: "Move",      label: tn("Move") },
        { id: "rotate",    icon: "Rotate",    label: tn("Rotate") },
        { id: "duplicate", icon: "Duplicate", label: tn("Duplicate") },
      ]},
    ],
  },
  // ── Ambience ── the Texture chunk's shape, for sound. A layer is one ambient bed or music
  // playlist; the tools PAINT WHERE IT IS AUDIBLE exactly the way texture tools paint where a
  // material shows. There is deliberately no "place a bed" tool: the bed is the layer.
  { id: "ambience", label: tn("Ambience"), icon: "AreaEmit",
    sections: [
      { id: "paintbeds", label: tn("Brushes"), tools: [
        { id: "bedPaint",  icon: "Brush",  label: tn("Paint") },
        { id: "bedFill",   icon: "Bucket", label: tn("Fill") },
        { id: "bedErase",  icon: "Eraser", label: tn("Erase") },
      ]},
    ],
  },
  // ── Masks ── the saved, reusable masks (their own chunk in the Layers panel). The Paint
  // brushes aimed at the SELECTED mask: white lets a layer through, black hides it. No Move /
  // Rotate / Scale — selection transforms are layer-scoped and a mask is not a layer.
  { id: "mask", label: tn("Masks"), icon: "Mask",
    sections: [
      { id: "draw", label: tn("Brushes"), tools: [
        { id: "brush",   icon: "Brush",   label: tn("Brush") },
        { id: "bucket",  icon: "Bucket",  label: tn("Fill") },
        { id: "eraser",  icon: "Eraser",  label: tn("Eraser") },
      ]},
      { id: "xf", label: tn("Selection"), tools: [
        { id: "marquee", icon: "Marquee", label: tn("Marquee Select") },
        { id: "lasso",   icon: "Lasso",   label: tn("Lasso Select") },
      ]},
    ],
  },
  // ── Water ── authors a-water's parameters + (future) depth bake. Underwater is a-ocean's;
  // we only query above/below. Audition section dropped.
  { id: "water", label: tn("Water"), icon: "Water",
    sections: [
      //Slimmed on browser feedback: rivers/falls/absorption all FALL OUT of the solve
      //(lakes overflow, sources route, Fr classifies), so their manual tools went away —
      //water authoring is "a lake and a height", plus springs. River spline hints may
      //return later as solve overrides.
      { id: "body", label: tn("Bodies"), tools: [
        { id: "lake",        icon: "Lake",      label: tn("Lake") },
        { id: "lakePaint",   icon: "Brush",     label: tn("Lake Paint") },
        { id: "waterSource", icon: "Spring",    label: tn("Water Source") },
        { id: "dryZone",     icon: "Eraser",    label: tn("Dry Zone") },
      ]},
      // Same gesture engine as Sound/Light ▸ Selection (SEL.water provider in the bridge). No
      // Rotate/Scale: a marker is a point. Level / flow / absorb live in the Water inspector.
      { id: "xf", label: tn("Selection"), tools: [
        { id: "select",    icon: "Select",    label: tn("Pick Water") },
        { id: "marquee",   icon: "Marquee",   label: tn("Marquee") },
        { id: "move",      icon: "Move",      label: tn("Move") },
        { id: "duplicate", icon: "Duplicate", label: tn("Duplicate") },
      ]},
    ],
  },
  // ── Paths ── roads/trails/stairs/bridges with a blendable mesh. Walls deferred.
  { id: "paths", label: tn("Paths"), icon: "Paths",
    sections: [
      { id: "route", label: tn("Routes"), tools: [
        { id: "road",       icon: "Road",   label: tn("Road / Trail") },
        { id: "stairs",     icon: "Stairs", label: tn("Stairs") },
        { id: "autoBridge", icon: "Bridge", label: tn("Bridge") },
      ]},
      // Same gesture engine as Objects/Sound/Light ▸ Selection (SEL.paths provider in the
      // bridge). Pick a node sphere to grab it; pick the centerline to select the route;
      // the inspector retargets material/kit/width on whatever is selected.
      { id: "xf", label: tn("Selection"), tools: [
        { id: "select",    icon: "Select",    label: tn("Pick Route") },
        { id: "marquee",   icon: "Marquee",   label: tn("Marquee") },
        { id: "move",      icon: "Move",      label: tn("Move") },
        { id: "rotate",    icon: "Rotate",    label: tn("Rotate") },
        { id: "duplicate", icon: "Duplicate", label: tn("Duplicate") },
      ]},
    ],
  },
  // ── Light ── real-time three.js lights (placed now) + GI sources / emissive tags recorded
  // for the deferred path-traced GI bake. Sun is a-starry-sky's; attach → Objects Link.
  { id: "lighting", label: tn("Light"), icon: "Lighting",
    sections: [
      { id: "lights", label: tn("Lights"), tools: [
        { id: "rtLight",  icon: "Lighting", label: tn("Real-time Light") },
        { id: "giSource", icon: "GiSource", label: tn("GI Source") },
      ]},
      // Same gesture engine as Objects/Sound ▸ Selection (shared SEL providers in the
      // bridge). Scale resizes each light's natural size (spot cone / area panel / GI shape);
      // Attach anchors the selected light(s) to the next object clicked (lantern-on-a-post).
      { id: "xf", label: tn("Selection"), tools: [
        { id: "select",    icon: "Select",    label: tn("Pick Light") },
        { id: "marquee",   icon: "Marquee",   label: tn("Marquee") },
        { id: "move",      icon: "Move",      label: tn("Move") },
        { id: "rotate",    icon: "Rotate",    label: tn("Rotate") },
        { id: "scale",     icon: "Scale",     label: tn("Scale") },
        { id: "duplicate", icon: "Duplicate", label: tn("Duplicate") },
        { id: "attach",    icon: "Link",      label: tn("Attach to Object") },
      ]},
    ],
  },
  // ── Navmesh ── its own painted field (visible live as a draped overlay while in this
  // mode — green walkable rescue / red blocked / violet sink). Objects bring their own
  // collision; this is the terrain surface + hand-painted overrides + spawn markers →
  // the walkable (physics) bake.
  { id: "navmesh", label: tn("Navmesh"), icon: "Navmesh",
    sections: [
      { id: "paint", label: tn("Navmesh"), tools: [
        { id: "walkPaint",  icon: "Walk",    label: tn("Walkable Paint") },
        { id: "blockPaint", icon: "Block",   label: tn("Block Paint") },
        { id: "sinkPaint",  icon: "Footprint", label: tn("Sink Paint") },
        { id: "spawn",      icon: "Pin",     label: tn("Spawn") },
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
const WORLD_SELECT = { id: "xf", label: tn("Selection"), tools: [
  { id: "marquee", icon: "Marquee", label: tn("Marquee Select") },
  { id: "lasso",   icon: "Lasso",   label: tn("Lasso Select") },
  { id: "move",    icon: "Move",    label: tn("Move Selection") },
  { id: "rotate",  icon: "Rotate",  label: tn("Rotate Selection") },
  { id: "scale",   icon: "Scale",   label: tn("Scale Selection") },
]};
const WORLD_TOOLS = {
  geom: [
    { id: "sculpt", label: tn("Sculpt"), tools: [
      _mt("geom", "raise"), _mt("geom", "lower"), _mt("geom", "smooth"), _mt("geom", "flatten"),
      _mt("geom", "ridge"), _mt("geom", "erode"), _mt("geom", "noise"), _mt("geom", "stamp"),
      { id: "heightBrush", icon: "HeightBrush", label: tn("Height Brush") },
      { id: "heightFill",  icon: "Bucket",      label: tn("Height Fill") },
      { id: "worldPick",   icon: "Dropper",     label: tn("Eyedropper") },
    ]},
    WORLD_SELECT,
  ],
  paint: [
    { id: "draw", label: tn("Brushes"), tools: [_mt("paint", "brush"), _mt("paint", "bucket"), _mt("paint", "eraser"), _mt("paint", "smudge")] },
    WORLD_SELECT,
  ],
  ambience: [
    { id: "paintbeds", label: tn("Brushes"), tools: [_mt("ambience", "bedPaint"), _mt("ambience", "bedFill"), _mt("ambience", "bedErase")] },
    WORLD_SELECT,
  ],
  mask: [
    { id: "draw", label: tn("Brushes"), tools: [_mt("mask", "brush"), _mt("mask", "bucket"), _mt("mask", "eraser")] },
    WORLD_SELECT,
  ],
};
// Masks-mode overrides: the mask brush has no region fill (contiguous / similar) — it fills the
// selection or the whole mask — so the bucket drops those fields.
const MASK_TOOL_OPTS = {
  brush:  { title: tn("Mask Brush"), sub: "MASK·01", fields: ["size","strength","flow","brush"],
            info: tn("Paints white: the layers using this mask come through here. Shift paints black.") },
  bucket: { title: tn("Mask Fill"),  sub: "MASK·02", fields: ["fillType","strength","gradient","pattern"],
            info: tn("Click to fill the mask white (inside the selection, if any). Gradient: drag from start to end. Shift fills black.") },
  eraser: { title: tn("Mask Eraser"), sub: "MASK·03", fields: ["size","strength","flow","brush"],
            info: tn("Paints black: the layers using this mask are hidden here. Shift paints white.") },
};
// World-only tools, and the shared ones whose behaviour differs on the flat map (a bucket fills
// the selection or a similar-valued area instead of the whole layer; feather is in metres).
// PICKING IS SHIFT-CLICK, the same gesture the 3D viewport uses for Flatten and Clone, on every
// tool that has nothing to invert (Linux window managers eat Alt-drag, so Alt is only an alias).
const WORLD_TOOL_OPTS = {
  heightBrush: { title: tn("Height Brush"), sub: "WORLD·01", fields: ["size","strength","flow","brush"],
                 info: tn("White is high ground, black is low. Shift-click the map to pick its height.") },
  heightFill:  { title: tn("Height Fill"),  sub: "WORLD·02", fields: ["tolMetres"],
                 info: tn("Fills the selection with the Height value, or with nothing selected, the connected area within Tolerance of the click. Shift-click the map to pick its height.") },
  worldPick:   { title: tn("Eyedropper"),   sub: "WORLD·03", fields: [],
                 info: tn("Click the map to pick its height. Shift-click does the same with Flatten, Height Brush and Height Fill.") },
  flatten:     { title: tn("Flatten"),      sub: "GEOM·04", fields: ["size","strength","flatTarget","flatDir","brush"],
                 info: tn("Flattens toward the Height value. Shift-click the map (or arm the eyedropper) to pick it.") },
  move:        { title: tn("Move Selection"),   sub: "SEL·01", fields: [],
                 info: tn("Drag to move what the selection covers. The ground it leaves takes the height around its edge.") },
  rotate:      { title: tn("Rotate Selection"), sub: "SEL·02", fields: [],
                 info: tn("Hold Shift while dragging to snap to 15° steps.") },
  scale:       { title: tn("Scale Selection"),  sub: "SEL·03", fields: [] },
  bucket:      { title: tn("Fill"),         sub: "PAINT·02", fields: ["strength","tolPct"],
                 info: tn("Fills the selection, or with nothing selected, the connected area of similar coverage. Shift-click empties instead.") },
  bedFill:     { title: tn("Fill"),         sub: "AMB·02",   fields: ["strength"],
                 info: tn("Fills the whole bed, so it plays everywhere. Shift-click empties it instead. Erase strokes painted afterwards still cut holes in it.") },
  marquee:     { title: tn("Marquee"),      sub: "SEL·04",   fields: ["mode","featherM"],
                 info: tn("Shift adds, Ctrl subtracts, Esc clears. Painting stays inside the selection.") },
  lasso:       { title: tn("Lasso"),        sub: "SEL·05",   fields: ["mode","featherM"],
                 info: tn("Shift adds, Ctrl subtracts, Esc clears.") },
};

const TOOL_OPTS = {
  raise:   { title: tn("Raise"),   sub: "GEOM·01", fields: ["size","strength","flow","brush"] },
  lower:   { title: tn("Lower"),   sub: "GEOM·02", fields: ["size","strength","flow","brush"] },
  smooth:  { title: tn("Smooth"),  sub: "GEOM·03", fields: ["size","strength","iter","brush"] },
  flatten: { title: tn("Flatten"), sub: "GEOM·04", fields: ["size","strength","flatTarget","levelM","flatDir","brush"],
             info: tn("Shift-click the ground (or arm the eyedropper) to pick its height as the target.") },
  ridge:   { title: tn("Ridge"),   sub: "GEOM·05", fields: ["size","strength","sharpness","brush"] },
  erode:   { title: tn("Erode"),   sub: "GEOM·06", fields: ["size","strength","iter","sediment"] },
  noise:   { title: tn("Noise"),   sub: "GEOM·07", fields: ["size","strength","frequency","octaves","seed"] },
  stamp:   { title: tn("Clone"),   sub: "GEOM·08", fields: ["size","strength"], info: tn("Shift-click to set the source (blue crosshair), then drag to copy from it. Switching tools clears the source.") },

  brush:   { title: tn("Brush"),   sub: "PAINT·01", fields: ["size","strength","flow","brush"] },
  bucket:  { title: tn("Paint Bucket"), sub: "PAINT·02",
             fields: ["fillType","strength","gradient","pattern","fillRegion"],
             info: tn("Click to fill the active layer (inside the selection, if any). Gradient: drag from start to end. Shift empties instead. For height or slope limits, use the layer's mask.") },
  eraser:  { title: tn("Eraser"),  sub: "PAINT·03", fields: ["size","strength","flow","brush"] },
  smudge:  { title: tn("Blur"),    sub: "PAINT·04", fields: ["size","strength","brush"] },

  place:    { title: tn("Place Object"), sub: "OBJ·01", fields: ["asset","objScale","scaleVar","rotation","rotVar","tilt","alignNorm"], info: tn("Rotation is the facing every drop starts from; Rotation Var turns each one by up to that much either way. Set Var to 0 and every object faces exactly Rotation.") },
  scatter:  { title: tn("Scatter"),      sub: "OBJ·02", fields: ["palette","size","brush","fillMode","density","spacingCm","avoid","scaleVar","rotVar","groupScale"], info: tn("Drag to scatter inside the brush, or hold still and Fill packs the patch. Spacing overrides Density, in metres. Avoid: Existing fills gaps instead of stacking. An empty palette uses the picked asset.") },
  line:     { title: tn("Line"),         sub: "OBJ·03", fields: ["palette","objScale","scaleVar","endToEnd","wallFollow","spacing","jitter","tilt","rotation","rotVar","alignPath"], info: tn("Drag a straight run; objects are laid along it at Spacing. End to end ignores Spacing and Scale Var and sets each piece against the last, for walls and fences. It lays each model's long side along the run itself; Rotation is only a trim on top of that. Ground: Follow pitches each piece to the slope under it, so walls climb hills. Add palette members to mix species. Scale multiplies the whole palette.") },
  path:     { title: tn("Path"),         sub: "OBJ·04", fields: ["palette","objScale","scaleVar","endToEnd","wallFollow","spacing","jitter","tilt","rotation","rotVar","alignPath"], info: tn("Click to drop points; double-click or Enter finishes, Esc cancels. End to end sets each piece against the last, for walls and fences; Rotation is a trim on top of the path direction. Add palette members to mix species.") },
  scaleref: { title: tn("Scale Marker"), sub: "OBJ·05", fields: ["refShape","height","width","depth","showLabel","clearRefs"], info: tn("Click to leave a size reference. Markers aren't placed objects; they stay across layers until you Clear markers.") },
  erase:    { title: tn("Erase Objects"),sub: "OBJ·06", fields: ["size","brush"], info: tn("Drag to delete every object under the brush.") },

  move:    { title: tn("Move Selection"),    sub: "SEL·01", fields: ["snap","axis"] },
  rotate:  { title: tn("Rotate Selection"),  sub: "SEL·02", fields: ["angleSnap","angle","angleStart","pivot"],
             info: tn("Shift-click the ground to place the pivot cursor (amber) and turn about it. Pivot switches back to Center any time.") },
  scale:   { title: tn("Scale Selection"),   sub: "SEL·03", fields: ["snap","scaleAxes","pivot"],
             info: tn("Shift-click the ground to place the pivot cursor (amber) and grow from it. Pivot switches back to Center any time.") },
  select:  { title: tn("Pick"),     sub: "SEL·00", fields: ["mode"] },
  marquee: { title: tn("Marquee"),  sub: "SEL·04", fields: ["mode","feather","snap"] },
  lasso:   { title: tn("Lasso"),    sub: "SEL·05", fields: ["mode","feather","smooth"] },
  duplicate:{ title: tn("Duplicate"), sub: "SEL·07", fields: ["snap","axis"], info: tn("Drag the selection to stamp copies; the originals stay put.") },

  // ── Navmesh — a painted walkability field (normally-invisible overlay) ──
  walkPaint:  { title: tn("Walkable Paint"),sub: "NAV·01", fields: ["size","strength","brush"] },
  blockPaint: { title: tn("Block Paint"),   sub: "NAV·02", fields: ["size","strength","brush"] },
  sinkPaint:  { title: tn("Sink Paint"),    sub: "NAV·03", fields: ["size","sinkDepth","brush"] },
  spawn:      { title: tn("Spawn"),         sub: "NAV·04", fields: ["mlabel"] },

  // ── Link (Objects → Selection) — compound objects, no options ─────────
  link:       { title: tn("Link / Unlink"), sub: "SEL·06", fields: [], info: tn("Click objects to select them (Shift adds, Ctrl removes), then press Link: they become one object that moves, turns and scales together, and clicking any part selects all of it. Unlink breaks it apart again, leaving every part where it is. To hang a light on an object, use Light ▸ Attach to Object.") },

  // ── Attach (Light → Selection) — anchor lights to an object ───────────
  attach:     { title: tn("Attach to Object"), sub: "SEL·08", fields: [], info: tn("Select the light(s), then click an object: the light rides it, like a lantern on a post. Click empty ground to cancel. Detach from the Light inspector.") },

  // ── Sound — emitters (echo-engine). Click places; click an existing marker to select +
  // drag it. Loudness/range are the CLIP's config (Sound Library ▸ Configure); Volume is a
  // per-emitter trim on top. The ground ring previews how far the sound carries.
  point:     { title: tn("Point Emitter"),   sub: "SND·01", fields: ["clip","volume","trigger","condition"],
               info: tn("Click to place. Click a placed marker to select it; drag to move. The ring shows its audible range.") },
  lineEmit:  { title: tn("Line / Spline"),    sub: "SND·02", fields: ["clip","lineKind","volume","trigger","condition"],
               info: tn("Click to drop points along a sounding line (shore, river, wind edge); double-click or Enter finishes, Esc cancels. Drag a node to reshape.") },
  // (Global / Listener retired — see the Sound MODES entry. Kept out of TOOL_OPTS too so it
  // can't be reached by a stale saved tool id; the inspector still edits existing ones.)
  // ── Ambience — paint where a bed / playlist can be heard ──────────────
  // Same brush fields as texture paint, so the tip picker + Hardness/Squareness are the SAME
  // component doing the same thing. Hardness IS the edge softness (it used to be a layer-wide
  // setting, which re-feathered every stroke at once); Strength paints partial coverage, which
  // for a bed means it is quieter there. No Flow: coverage is MAX-blended, so repeated passes
  // reinforce rather than accumulate, and a flow slider would promise a build-up that can't happen.
  bedPaint:  { title: tn("Paint"),            sub: "AMB·01", fields: ["size","strength","brush"],
               info: tn("Paint where this layer's sounds are audible; Shift-drag erases. The active layer is drawn brightest. Outside the paint it is silent; inside it plays at an even level, fading in across a soft brush edge.") },
  bedFill:   { title: tn("Fill"),             sub: "AMB·02", fields: ["strength"],
               info: tn("Click to make this layer audible everywhere, like a title theme. Shift-click clears it. You can still erase holes afterwards.") },
  bedErase:  { title: tn("Erase"),            sub: "AMB·03", fields: ["size","strength","brush"],
               info: tn("Cuts this layer's region back. Erase always wins over paint, so you can carve a clearing out of a forest bed.") },

  // ── Water — author parameters for a-water ─────────────────────────────
  lake:      { title: tn("Lake"),             sub: "WTR·02", fields: ["lakeLevel","lakeSettings"],
               info: tn("Click to set a water level here. Blue = contained, amber = overflowing. Select the marker to set its Outflow: Quiet ends whatever flows in, Pours sends streams over every low edge below the level. Min Lake Width only shows on a lake that pours. Drag the slider to adjust live, click the marker to commit, Shift-click it to delete.") },
  waterSource:{ title: tn("Water Source"),    sub: "WTR·04", fields: ["flowVolume","direction","mWidth","mHeight","mDepth","ttl","spray"],
               info: tn("Click to place a spring that flows forever at Flow Volume (20% ≈ brook, 50% ≈ creek, 100% = a 100 m³/s river). The solve routes it downhill, pools it, and marks falls and whitewater.") },
  waterSink: { title: tn("Drain / Absorb"),   sub: "WTR·05", fields: ["absorbRate"],
               info: tn("Click to place a drain: rivers passing through lose Absorb Rate of their flow.") },
  lakePaint: { title: tn("Lake Paint"),       sub: "WTR·09", fields: ["size","lakeMode"],
               info: tn("Paint a lake's shape by hand; its water can't leave it. One painted lake per water layer: paint it, then drop a Lake marker inside for the level. Where the edge dips below the level, rivers pour out. Shift-drag erases.") },
  dryZone:   { title: tn("Dry Zone"),         sub: "WTR·08", fields: ["size","dryMode"],
               info: tn("Paint where still water can't stand, for the ocean and lakes alike (a strip across a bay mouth drains the bay). Flowing water still crosses. Shift-drag restores. Solve Water applies it; the sea updates live.") },

  // ── Paths — each route type shapes terrain itself; grade/blend are per-route settings ──
  road:      { title: tn("Road / Trail"),       sub: "PTH·01", fields: ["pathWidth","surfaceMode","pathMaterial","texRot","texAs","kit","pathGrade","cutBias","surfaceOffset","pathShoulder","endFade","pathSink","autoStairs","stepRise","autoBridge","maxDeck","pathBlend"],
               info: tn("Click to drop route points; double-click or Enter finishes, Esc cancels. The route levels the ground under it, paints its material and lays its kit. With Stairs on, too-steep spans become steps. Bridges are off by default; turn them on for a kit with Bridge pieces. Drag a point to reshape; Shift-click one to delete the route.") },
  stairs:    { title: tn("Stairs"),              sub: "PTH·02", fields: ["pathWidth","surfaceMode","pathMaterial","texRot","kit","stepRise","surfaceOffset","pathShoulder","pathBlend"],
               info: tn("Click points from the bottom of the climb to the top (or the other way); double-click or Enter finishes. The whole route becomes one flight of steps, cut into the slope, starting and ending on the ground where you clicked. Stair bits in the kit lay one per step.") },
  autoBridge:{ title: tn("Bridge"),              sub: "PTH·03", fields: ["pathWidth","kit","pierSpacing"],
               info: tn("Click one bank, then the other (add points between to curve it); double-click or Enter finishes. The deck runs straight from bank to bank and leaves the ground under it alone. Bridge bits stretch to fit; a Pier bit stands under the deck every Pier Spacing.") },

  // ── Lighting — real-time lights + (deferred) baked GI ─────────────────
  // Physical units throughout: candela (what THREE point/spot intensity IS at decay 2),
  // kelvin × tint for colour. Presets seed intensity+temperature; spot/area sub-fields
  // show only for their type. Click places; click a placed gizmo to grab it instead.
  rtLight:   { title: tn("Real-time Light"), sub: "LGT·01",
               fields: ["lightType","lightPreset","intensityCd","temperature","tint","range",
                        "spotAngle","penumbra","cookie","areaShape","areaW","areaH",
                        "flicker","flickerAmount","flickerSpeed",
                        "castShadow","shadowQ","staticLight","condition"],
               info: tn("Click to place. Click a marker to select and drag it; drag a spotlight's tip to aim it. Static lights also feed the light bake.") },
  giSource:  { title: tn("GI Source"),       sub: "LGT·02",
               fields: ["shape","giAsset","lcolor","giIntensity","bounce","condition"],
               info: tn("Lights the scene through the light bake only. Custom mesh makes every placed copy of the picked asset glow.") },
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
function Slider({ label, value, onChange, onCommit, min = 0, max = 100, unit = "", step = 1, log = false, fmt }) {
  const { t: tr } = useTranslation();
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
        <span title={tt(tr, label)}>{tl(tr, label)}</span>
        {editing ? (
          <input className="v-input" autoFocus
                 defaultValue={shown}
                 onBlur={commit}
                 onKeyDown={(e) => { if (e.key === "Enter") e.target.blur(); if (e.key === "Escape") setEditing(false); }} />
        ) : (
          <span className="v" title={tr("Click to edit")} onClick={() => setEditing(true)}>{fmt ? fmt(value) : <>{shown}{unit}</>}</span>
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
  const { t } = useTranslation();
  return (
    <div className="field">
      <div className="lbl"><span>{tl(t, label)}</span></div>
      <div className="select"><span>{value}</span><span className="chev"><I.Chev /></span></div>
    </div>
  );
}

// A small "i" that reveals an explanation on hover or click. The popup is position:FIXED at the
// button's screen rect, so a scrolling ancestor (the rail's .opts-scroll) can't clip it; it
// opens to the right and flips left if that would run off the window.
function InfoTip({ children }) {
  const { t } = useTranslation();
  const [at, setAt] = useState(null);
  const btn = useRef(null);
  const pop = useRef(null);
  const W = 250;
  // Keep the whole tip on screen: it opens beside the button, then slides up if it would run off the bottom.
  useLayoutEffect(() => {
    if (!at || !pop.current) return;
    const h = pop.current.offsetHeight;
    const top = Math.max(8, Math.min(at.top, window.innerHeight - 8 - h));
    if (top !== at.top) setAt({ ...at, top });
  }, [at]);
  const show = () => {
    const r = btn.current && btn.current.getBoundingClientRect(); if (!r) return;
    const left = (r.right + 6 + W > window.innerWidth - 8) ? Math.max(8, r.left - 6 - W) : r.right + 6;
    setAt({ left, top: Math.max(8, r.top - 6) });
  };
  return (
    <span style={{ display: "inline-flex", flex: "none" }} onMouseEnter={show} onMouseLeave={() => setAt(null)}>
      <button type="button" ref={btn} onClick={() => (at ? setAt(null) : show())} aria-label={t("More information")}
              style={{ width: 14, height: 14, padding: 0, borderRadius: "50%", border: "1px solid var(--border)", background: "var(--bg-panel-2)", color: "var(--text-dim)", fontSize: 9, fontStyle: "italic", fontFamily: "serif", lineHeight: "12px", cursor: "help" }}>i</button>
      {at && createPortal(
        <div ref={pop} style={{ position: "fixed", left: at.left, top: at.top, width: W, zIndex: 100000, padding: "8px 10px", background: "var(--bg-panel)", border: "1px solid var(--border)", borderRadius: 3, boxShadow: "0 4px 14px rgba(0,0,0,.4)", fontSize: 10, lineHeight: 1.5, color: "var(--text-dim)", textTransform: "none", letterSpacing: 0, fontStyle: "normal", fontWeight: "normal", pointerEvents: "none" }}>
          {children}
        </div>,
        document.body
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
// What the shared controls show. The stored VALUE of an option stays English (it is saved in the
// project and read by the bridge); only its display goes through t(). Tooltips that are the
// expansion of an abbreviation ("Var" -> "Variation") are translated as the expanded phrase.
const tl = (t, s) => (typeof s === "string" && s ? t(abbrText(s)) : s);
const tt = (t, s) => { const x = abbrTitle(s); return x ? t(x) : undefined; };

function Seg({ label, options, value, onChange }) {
  const { t } = useTranslation();
  return (
    <div className="field">
      <div className="lbl"><span title={tt(t, label)}>{tl(t, label)}</span></div>
      <div className="seg">
        {options.map(o => (
          <div key={optValue(o)} title={optTitle(o) && t(optTitle(o))} className={`opt ${sameOpt(value, optValue(o)) ? "active" : ""}`} onClick={() => onChange && onChange(optValue(o))}>{t(optLabel(o))}</div>
        ))}
      </div>
    </div>
  );
}

// Multi-active version of Seg — every clicked pill toggles independently. Empty `values`
// means "unconstrained" (matches everything) everywhere it's used for conditions.
function CheckSet({ label, options, values, onChange }) {
  const { t } = useTranslation();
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
      <div className="lbl"><span>{tl(t, label)}</span></div>
      <div className="seg">
        {options.map(o => (
          <div key={o} title={tt(t, o)} className={`opt ${vals.includes(o) ? "active" : ""}`} onClick={() => toggle(o)}>{tl(t, o)}</div>
        ))}
      </div>
    </div>
  );
}

// Cosmetic swatch per material name until real thumbnails exist. Shared with modals.jsx
// (one global scope): a name CONTAINING a key gets that key's gradient.
const MAT_GRAD = {
  grass: "linear-gradient(135deg,#3a5a3a,#6b8a4a)", dirt: "linear-gradient(135deg,#8a7a5a,#c4b894)",
  rock: "linear-gradient(135deg,#4a4a48,#8a8580)", sand: "linear-gradient(135deg,#5a4a3a,#c9b78f)",
};
function matGrad(name) {
  const k = (name || "").toLowerCase();
  for (const key in MAT_GRAD) if (k.indexOf(key) >= 0) return MAT_GRAD[key];
  return "linear-gradient(135deg,#3a5a3a,#6b8a4a)";
}
// Real dropdown for the new chunks (biome, optical type, cross-section profile, deck,
// parent, …). Click opens a VPopover (defined in viewport.jsx, which loads AFTER this script —
// fine, it's only read at render time via the shared global scope) listing every option; click a row to select.
// Flicker style id ⇄ dropdown label (core/lights.FLICKER_STYLES; "Off" = none).
function flickerOptions() {
  const S = (window.ALand && ALand.core.lights && ALand.core.lights.FLICKER_STYLES) || {};
  return ["Off", ...Object.keys(S).map((k) => S[k].label)];
}
function flickerLabel(id) {
  const S = (window.ALand && ALand.core.lights && ALand.core.lights.FLICKER_STYLES) || {};
  return (id && S[id]) ? S[id].label : "Off";
}
function flickerId(label) {
  const S = (window.ALand && ALand.core.lights && ALand.core.lights.FLICKER_STYLES) || {};
  return Object.keys(S).find((k) => S[k].label === label) || "off";
}

function SelectOpts({ label, options, value, onChange }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const cur = options.indexOf(value) >= 0 ? value : options[0];
  return (
    <div className="field">
      <div className="lbl"><span>{tl(t, label)}</span></div>
      <div className="vt-wrap">
        <div className="select" style={{ cursor: "pointer" }} title={t("Click to choose")} onClick={() => setOpen(o => !o)}>
          <span title={tl(t, cur)}>{tl(t, cur)}</span><span className="chev"><I.Chev /></span>
        </div>
        {open && (
          <VPopover onClose={() => setOpen(false)}>
            {options.map(o => (
              <div key={o} className={`vt-row ${cur === o ? "sel" : ""}`}
                   onClick={() => { onChange(o); setOpen(false); }}>
                <span className="ck">{cur === o ? <I.Check /> : null}</span>
                <span className="l">{tl(t, o)}</span>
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
  const { t } = useTranslation();
  return (
    <div className="field">
      <div className="lbl"><span>{tl(t, label)}</span><span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{value}</span></div>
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
  const { t } = useTranslation();
  return (
    <div className="field cond-range">
      <label className="cond-gate" title={t("Enable {label} condition", { label: tl(t, label) })}>
        <input type="checkbox" checked={!!enabled} onChange={(e) => onToggle(e.target.checked)} />
        <span>{tl(t, label)}</span>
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
const COND_WATER_OPTS   = ["Above water", "Below water"];

// The wind Situation, shown in km/h (what people read off a forecast) but STORED in metres per
// second, the unit echo judges it in (AmbienceLibrary.WIND_UNIT, core/wind-field.js). Both
// condition editors used to label the raw value km/h, so "10–40 km/h" gated on 10–40 m/s: a
// gale to a hurricane. Converted here, at the one boundary, so nothing downstream changes.
const KMH_PER_MS = 3.6;
function WindCond({ c, onPatch }) {
  const toKmh = (ms) => Math.round((+ms || 0) * KMH_PER_MS);
  const toMs = (kmh) => Math.round((+kmh || 0) / KMH_PER_MS * 100) / 100;
  return (
    <RangeCond label="Wind velocity" enabled={c.windEnabled} onToggle={(b) => onPatch({ windEnabled: b })}
               min={toKmh(c.windMin)} max={toKmh(c.windMax)} lo={0} hi={120} unit=" km/h"
               onMinChange={(x) => onPatch({ windMin: toMs(x) })} onMaxChange={(x) => onPatch({ windMax: toMs(x) })} />
  );
}

const DEFAULT_CONDITION = {
  timeOfDay: [], weather: [], waterZone: [],   // [] = unconstrained/"always matches"
  windEnabled: false, windMin: 0,  windMax: 20,   // m/s (72 km/h), as AmbienceLibrary.defaultCondition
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
//     panel's "Preview as" selectors (see ListenBody, rightpanel.jsx).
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
  const { t: tr } = useTranslation();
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
            {tr("Fires once every {min}–{max}s, somewhere within {radius}m of the marker.", { min: t.minInterval, max: t.maxInterval, radius: t.jitterR[1] })}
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
  const { t } = useTranslation();
  const c = { ...DEFAULT_CONDITION, ...(value || {}) };
  const patch = (p) => onChange({ ...c, ...p });
  return (
    <>
      <div style={{ marginTop: 8, paddingBottom: 3, marginBottom: 8, borderBottom: "1px solid var(--border-soft)", color: "var(--text-dim)",
                    textTransform: "uppercase", letterSpacing: ".08em", fontSize: 9.5, fontWeight: 600 }}
           title={t("This applies only when the conditions below match")}>
        {t("Conditions")}
      </div>
      <CheckSet label="Time of day" options={COND_TIME_OPTS}    values={c.timeOfDay} onChange={(v) => patch({ timeOfDay: v })} />
      <CheckSet label="Water zone"  options={COND_WATER_OPTS}   values={c.waterZone} onChange={(v) => patch({ waterZone: v })} />
      <WindCond c={c} onPatch={patch} />
    </>
  );
}

function openImporter() { window.dispatchEvent(new CustomEvent("aland:open-import")); }

function MaterialPicker({ active = 0, onChange }) {
  const { t } = useTranslation();
  // The project's materials (empty until the bridge has loaded them). The "Browse" tile
  // opens the material importer/browser.
  const B = window.ALandEditor;
  const real = (B && B.getMaterials) ? B.getMaterials() : [];
  const list = real.length
    ? real.map(m => ({ id: m.name, name: m.name, kind: m.hasHeight ? t("PBR · height") : "PBR", grad: matGrad(m.name) }))
    : [];
  const cur = list[active] || list[0] || { name: "—", kind: "", grad: matGrad(null) };
  const visible = list.slice(0, 11);
  return (
    <div className="field">
      <div className="lbl"><span>{t("Material")}</span><span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{visible.length} / {list.length}</span></div>
      <div className="mat-pick">
        <div className="sw" style={{ background: cur.grad }} />
        <div className="meta">
          <div className="n">{cur.name}</div>
          <div className="k">{cur.kind}</div>
        </div>
      </div>
      <div className="mat-strip" data-pickgrid tabIndex={0}>
        {visible.map((m, i) => (
          <div key={m.id} data-pick={i === active ? "on" : "off"}
               className={`m ${i === active ? "active" : ""}`}
               title={m.name}
               style={{ background: m.grad }}
               onClick={() => onChange && onChange(i)} />
        ))}
        <div className="m more" title={t("Browse materials")} onClick={openImporter}><I.More /></div>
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
  const { t } = useTranslation();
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
  // The first ten, plus the current pick when it lives further down the library — otherwise a
  // material chosen from the library would show as selected nowhere on the strip.
  const shown = real.slice(0, 10);
  if (cur && !shown.some((m) => m.name === cur)) {
    const m = real.find((x) => x.name === cur);
    if (m) shown[shown.length ? shown.length - 1 : 0] = m;
  }
  const sw = (m) => thumbs[m.name]
    ? { backgroundImage: `url(${thumbs[m.name]})`, backgroundSize: "cover", backgroundPosition: "center" }
    : { background: matGrad(m.name) };
  return (
    <div className="field">
      <div className="lbl"><span>{t("Surface Material")}</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{cur || t("none")}</span></div>
      <div className="mat-strip" data-pickgrid tabIndex={0}>
        <div className={`m ${!cur ? "active" : ""}`} data-pick={!cur ? "on" : "off"} title={t("No ribbon texture")}
             style={{ background: "#20242c", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-faint)", fontSize: 9 }}
             onClick={() => onChange && onChange(null)}>—</div>
        {shown.map((m) => (
          <div key={m.name} className={`m ${cur === m.name ? "active" : ""}`} data-pick={cur === m.name ? "on" : "off"} title={m.name}
               style={sw(m)}
               onClick={() => onChange && onChange(m.name)} />
        ))}
        {/* The library opens in PICK mode: double-click (or select + Use) hands the name back
            here. It used to open the plain browser, which could only edit materials — so any
            material past the first ten could never be chosen for a road. */}
        <div className="m more" title={t("Choose from the material library")}
             onClick={() => window.dispatchEvent(new CustomEvent("aland:open-import", { detail: {
               onPick: (name) => onChange && onChange(name), pickLabel: t("Use for Road") } }))}><I.More /></div>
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
  return !!(B && B.kitHasState && B.kitHasState(kitId, "bridge"));
}

// Path KIT picker + inline editor. A kit is the Paths chunk's mesh set — pieces that CHAIN
// end-to-end along the route (authored length along +Z). This compact editor covers v1:
// pick a kit (or None), create one, add pieces from the object library strip (click = add
// as a repeating piece), click a piece's badge to cycle its role (repeat → start → end),
// Shift-click a piece to remove it (Alt-click is an alias; Linux window managers eat it).
function PathKitField({ v, set, initialState = "surface" }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  // Which STATE's bits are being edited. Road bits tile along the route; Stairs bits lay one
  // per step; Bridge bits stretch to fit the deck. The Stairs and Bridge tools open on theirs.
  const [kitState, setKitState] = React.useState(initialState);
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
  // Bridge bits have one more role: a PIER stands under the deck every Pier Spacing.
  const rolesFor = (state) => (state === "bridge" ? ["repeat", "start", "end", "pier"] : ["repeat", "start", "end"]);
  // Pieces of the ACTIVE state, carrying their index in the full list so edits land right.
  const statePieces = kit
    ? kit.pieces.map((p, i) => ({ p, i })).filter((e) => (e.p.state || "surface") === kitState)
    : [];
  const cycleRole = (i) => {
    const pieces = kit.pieces.slice();
    const ROLES = rolesFor(pieces[i].state || "surface");
    const r = ROLES[(Math.max(0, ROLES.indexOf(pieces[i].role || "repeat")) + 1) % ROLES.length];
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
      <div className="lbl"><span>{t("Mesh Kit")}</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{kit ? kit.name : t("none")}</span></div>
      <div style={{ display: "flex", gap: 6, marginBottom: 6, alignItems: "flex-end" }}>
        <div style={{ flex: 1 }}>
          <SelectOpts label="Kit" options={["None (texture only)", ...kits.map((k) => k.name)]}
                      value={kit ? kit.name : "None (texture only)"}
                      onChange={(x) => { const k = kits.find((q) => q.name === x); set("kit", k ? k.id : null); }} />
        </div>
        <button type="button" className="btn sm" onClick={newKit} title={t("Create an empty kit")} style={{ marginBottom: 10 }}>＋</button>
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
                  <div key={i} style={tile(false)} title={t("{name}: click to cycle role, Shift-click to remove", { name: a ? a.name : t("missing") })}
                       onClick={(e) => { if (e.shiftKey || e.altKey) removePiece(i); else cycleRole(i); }}>
                    {a && a.thumbnail
                      ? <img src={a.thumbnail} alt="" style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }} />
                      : <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-faint)", fontSize: 9 }}>✕</div>}
                    <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, padding: "1px 3px", fontSize: 8,
                                  background: "rgba(0,0,0,.6)", color: (p.role || "repeat") === "repeat" ? "var(--text)" : "var(--accent, #6b8aff)",
                                  textTransform: "uppercase", letterSpacing: ".05em" }}>{t(p.role || "repeat")}</div>
                  </div>
                );
              })}
            </div>
          )}
          <div className="opt-note" style={{ margin: "0 0 4px" }}>{t("Add pieces (length runs along the model's Z):")}</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 5, maxHeight: 130, overflowY: "auto" }}>
            {assets.map((a) => (
              <div key={a.id} style={tile(false)} title={t("Add {asset} to {kit} ({state})", { asset: a.name, kit: kit.name, state: t(STATE_LABELS[kitState]) })} onClick={() => addPiece(a.id)}>
                {a.thumbnail
                  ? <img src={a.thumbnail} alt="" style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }} />
                  : <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-faint)", fontSize: 9 }}>…</div>}
              </div>
            ))}
          </div>
          <button type="button" className="btn sm" onClick={openBrowser}
                  title={t("Open the object library to browse, import, configure and split pieces")}
                  style={{ marginTop: 6, width: "100%", display: "flex", alignItems: "center", justifyContent: "center", gap: 6 }}>
            <I.Objects /> {t("Object Library")}
          </button>
          {assets.length === 0 && (
            <div style={{ marginTop: 6, padding: "10px 8px", fontSize: 11, color: "var(--text-faint)", textAlign: "center", border: "1px dashed var(--border)", borderRadius: 6 }}>
              {t("No objects imported yet — kits pull pieces from the Object Library.")}</div>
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
  const { t } = useTranslation();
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
          <select className="dd sm" value={sel} onChange={(e) => setPick(e.target.value)} title={t("Filter by folder or group")}>
            <option value="all">{t("All ({count})", { count: assets.length })}</option>
            {folders.length > 0 && (
              <optgroup label={t("Folders")}>
                {folders.map((f) => (
                  <option key={f.id} value={"f:" + f.id}>{f.name} ({countIn((a) => (a.folder || null) === f.id)})</option>
                ))}
                <option value="f:">{t("Unfiled ({count})", { count: countIn((a) => !a.folder) })}</option>
              </optgroup>
            )}
            {groups.length > 0 && (
              <optgroup label={t("Groups")}>
                {groups.map((g) => (
                  <option key={g.id} value={"g:" + g.id}>{g.name} ({(g.assetIds || []).length})</option>
                ))}
              </optgroup>
            )}
          </select>
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("Search…")}
                 title={t("Search every folder")} />
        </div>
      )}
      <div className="asset-strip" style={{ maxHeight: maxHeight }}>
        {children(visible)}
        {visible.length === 0 && assets.length > 0 && (
          <div style={{ padding: "10px 6px", fontSize: 11, color: "var(--text-faint)", textAlign: "center" }}>
            {q ? t("No matches.") : t("Nothing here yet.")}
          </div>
        )}
      </div>
    </React.Fragment>
  );
}

// Object asset picker — thumbnail grid of imported GLB/GLTF models + an Import button.
// Reads the real ObjectLibrary via the bridge; selecting sets the tool's asset id.
// (Placement/scatter rendering is a later pass — this is the browse + import surface.)
function ObjectPicker({ v, set, toolId }) {
  const { t } = useTranslation();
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
        <span>{t("Asset")}</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{assets.length}</span>
      </div>
      <AssetStrip assets={assets}>
        {(visible) => (
          <div data-pickgrid tabIndex={0} style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 6 }}>
            {visible.map(a => (
              <div key={a.id} data-pick={a.id === activeId ? "on" : "off"} style={tile(a.id === activeId)} title={a.name} onClick={() => set("asset", a.id)}>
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
      {toolId === "place" && <LinkedSetTiles B={B} activeId={activeId} set={set} tile={tile} />}
      <button type="button" className="btn sm" onClick={openBrowser}
              title={t("Open the object library to browse, import, configure and split objects")}
              style={{ marginTop: 8, width: "100%", display: "flex", alignItems: "center", justifyContent: "center", gap: 6 }}>
        <I.Objects /> {t("Object Library")}
      </button>
      {assets.length === 0 && (
        <div style={{ marginTop: 8, padding: "12px 10px", fontSize: 11, lineHeight: 1.5, color: "var(--text-faint)", textAlign: "center", border: "1px dashed var(--border)", borderRadius: 6 }}>{t("No objects yet — open the Object Library to import.")}</div>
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
  const { t } = useTranslation();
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
        <span>{t("Sound Clip")}</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{assets.length}</span>
      </div>
      <div data-pickgrid tabIndex={0} style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 280, overflowY: "auto", paddingRight: 2 }}>
        {assets.map(a => (
          <div key={a.id} data-pick={a.id === activeId ? "on" : "off"} title={a.name} onClick={() => set("clip", a.id)}
               style={{ position: "relative", display: "flex", alignItems: "center", gap: 8, padding: 5,
                        flex: "0 0 auto",   // the list scrolls; rows must not shrink to fit it
                        borderRadius: 5, cursor: "pointer", background: "#0e1014", overflow: "hidden",
                        border: `1px solid ${a.id === activeId ? "var(--accent, #6b8aff)" : "var(--border)"}` }}>
            <button type="button" title={playingId === a.id ? t("Stop") : t("Play")}
                    onClick={(e) => audition(e, a)}
                    style={{ flex: "0 0 auto", width: 22, height: 22, borderRadius: 11, cursor: "pointer",
                             border: "1px solid var(--border)", background: "var(--bg-panel-2)", color: "var(--text)",
                             display: "flex", alignItems: "center", justifyContent: "center", fontSize: 9, padding: 0 }}>
              {playingId === a.id ? "■" : "▶"}
            </button>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 11, color: "var(--text)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{a.name}</div>
              <div style={{ height: 16, marginTop: 2 }}>
                {a.thumbnail
                  ? <img src={a.thumbnail} alt="" style={{ height: "100%", width: "100%", objectFit: "fill", display: "block", opacity: .8 }} />
                  : <div style={{ fontSize: 9, color: "var(--text-faint)" }}>{a._failed ? t("decode failed") : t("decoding…")}</div>}
              </div>
            </div>
            <span style={{ flex: "0 0 auto", fontFamily: "var(--font-mono)", fontSize: 9, color: "var(--text-faint)" }}>
              {a.duration != null ? `${a.duration.toFixed(1)}s` : "…"}
            </span>
          </div>
        ))}
      </div>
      <button type="button" className="btn sm" onClick={openBrowser}
              title={t("Open the sound library to import, audition and configure clips (loudness, range, loop)")}
              style={{ marginTop: 8, width: "100%", display: "flex", alignItems: "center", justifyContent: "center", gap: 6 }}>
        <I.Sound /> {t("Sound Library")}
      </button>
      {assets.length === 0 && (
        <div style={{ marginTop: 8, padding: "12px 10px", fontSize: 11, lineHeight: 1.5, color: "var(--text-faint)", textAlign: "center", border: "1px dashed var(--border)", borderRadius: 6 }}>{t("No clips yet — open the Sound Library to import audio.")}</div>
      )}
    </div>
  );
}

// Spot-cookie picker — projection textures for spot lights (B.cookies, the image sibling of
// B.sounds). Renders nothing until the cookie store exists (it lands with the cookie library);
// "None" clears the projection. Tiles show the image itself.
function CookiePicker({ v, set }) {
  const { t } = useTranslation();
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
        <span>{t("Cookie")}</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{assets.length}</span>
      </div>
      <div data-pickgrid tabIndex={0} style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 6 }}>
        <div title={t("No cookie")} data-pick={!v.cookie ? "on" : "off"} onClick={() => set("cookie", null)}
             style={{ position: "relative", aspectRatio: "1", borderRadius: 5, cursor: "pointer",
                      background: "#0e1014", display: "flex", alignItems: "center", justifyContent: "center",
                      fontSize: 10, color: "var(--text-faint)",
                      border: `1px solid ${!v.cookie ? "var(--accent, #6b8aff)" : "var(--border)"}` }}>{t("None")}</div>
        {assets.map(a => (
          <div key={a.id} data-pick={a.id === v.cookie ? "on" : "off"} title={a.name} onClick={() => set("cookie", a.id)}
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
              title={t("Open the cookie library to import projection textures (gobo/window/leaf masks)")}
              style={{ marginTop: 8, width: "100%", display: "flex", alignItems: "center", justifyContent: "center", gap: 6 }}>
        <I.Lighting /> {t("Cookie Library")}
      </button>
    </div>
  );
}

// Composite thumbnail for an object group: up to 3 member thumbnails side by side, so the tile
// reads as "a set" at a glance. Empty group → a faint placeholder.
function GroupThumb({ group, assets }) {
  const { t } = useTranslation();
  const members = (group.assetIds || []).map((id) => assets.find((a) => a.id === id)).filter(Boolean).slice(0, 3);
  return (
    <div style={{ width: "100%", height: "100%", display: "flex", gap: 1, background: "#0e1014" }}>
      {members.length === 0
        ? <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-faint)", fontSize: 9 }}>{t("empty")}</div>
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
function ScatterPalette({ toolId }) {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  React.useEffect(() => {
    const subs = [];
    if (B && B.objects && B.objects.subscribe) subs.push(B.objects.subscribe(force));
    if (B && B.objectGroups && B.objectGroups.subscribe) subs.push(B.objectGroups.subscribe(force));
    if (B && B.linkedSets && B.linkedSets.subscribe) subs.push(B.linkedSets.subscribe(force));
    if (B && B.layers && B.layers.subscribe) subs.push(B.layers.subscribe(force));
    return () => subs.forEach((u) => u && u());
  }, []);
  // Saved linked objects join the palette for Line/Path only (each spot stamps the whole thing);
  // Scatter skips them, so it doesn't offer them.
  const sets = (toolId === "line" || toolId === "path") && B && B.linkedSets ? B.linkedSets.getSets() : [];
  const inPalSet = (sid) => palette.some((e) => e.setId === sid);
  const toggleSet = (sid) => layer && B.layers.togglePaletteSet && B.layers.togglePaletteSet(layer.id, sid);
  const setOf = (sid) => (B && B.linkedSets) ? B.linkedSets.getSet(sid) : null;
  const setThumb = (s) => {
    for (const p of (s && s.parts) || []) { const a = assets.find((x) => x.id === p.assetId); if (a && a.thumbnail) return a.thumbnail; }
    return null;
  };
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
        <span>{t("Scatter Palette")}</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{palette.length} / {assets.length + groups.length}</span>
      </div>
      {!isObjLayer && (
        <div style={{ fontSize: 11, color: "var(--text-faint)", marginBottom: 6 }}>{t("Select an Objects layer to build its palette.")}</div>
      )}
      {groups.length > 0 && (
        <>
          <div style={{ fontSize: 10, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em", margin: "2px 0 4px" }}>{t("Groups")}</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 6, marginBottom: 8 }}>
            {groups.map((g) => (
              <div key={g.id} style={tile(inPalGroup(g.id))} title={inPalGroup(g.id) ? t("{name} ({count}) — in palette", { name: g.name, count: (g.assetIds || []).length }) : `${g.name} (${(g.assetIds || []).length})`} onClick={() => toggleGroup(g.id)}>
                <GroupThumb group={g} assets={assets} />
                <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, fontSize: 9, padding: "1px 3px", background: "rgba(0,0,0,.55)", color: "#fff", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{g.name}</div>
                {inPalGroup(g.id) && badge}
              </div>
            ))}
          </div>
        </>
      )}
      {sets.length > 0 && (
        <>
          <div style={{ fontSize: 10, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em", margin: "2px 0 4px" }}>{t("Saved linked objects")}</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 6, marginBottom: 8 }}>
            {sets.map((s) => (
              <div key={s.id} style={tile(inPalSet(s.id))} onClick={() => toggleSet(s.id)}
                   title={inPalSet(s.id) ? t("{name} — in palette", { name: s.name }) : s.name}>
                {setThumb(s)
                  ? <img src={setThumb(s)} alt={s.name} style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }} />
                  : <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-faint)" }}><I.Link /></div>}
                <div style={{ position: "absolute", top: 2, left: 3, fontSize: 9, color: "#fff", background: "rgba(0,0,0,.55)", borderRadius: 3, padding: "0 3px", display: "flex", alignItems: "center", gap: 2 }}>
                  <I.Link />{(s.parts || []).length}
                </div>
                <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, fontSize: 9, padding: "1px 3px", background: "rgba(0,0,0,.55)", color: "#fff", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{s.name}</div>
                {inPalSet(s.id) && badge}
              </div>
            ))}
          </div>
        </>
      )}
      {assets.length > 0 && groups.length > 0 && (
        <div style={{ fontSize: 10, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em", margin: "2px 0 4px" }}>{t("Objects")}</div>
      )}
      <AssetStrip assets={assets}>
        {(visible) => (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 6 }}>
            {visible.map((a) => (
              <div key={a.id} style={tile(inPal(a.id))} title={inPal(a.id) ? t("{name} — in palette", { name: a.name }) : a.name} onClick={() => toggle(a.id)}>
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
            const key = e.assetId || e.groupId || e.setId;
            const g = e.groupId ? groupOf(e.groupId) : null;
            const ls = e.setId ? setOf(e.setId) : null;
            return (
              <div key={key} style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 4 }}>
                <div style={{ width: 22, height: 22, borderRadius: 4, background: "#0e1014", overflow: "hidden", flex: "0 0 auto" }}>
                  {e.setId
                    ? (setThumb(ls) && <img src={setThumb(ls)} alt="" style={{ width: "100%", height: "100%", objectFit: "contain" }} />)
                    : e.groupId
                    ? (g && <GroupThumb group={g} assets={assets} />)
                    : (thumbOf(e.assetId) && <img src={thumbOf(e.assetId)} alt="" style={{ width: "100%", height: "100%", objectFit: "contain" }} />)}
                </div>
                <span style={{ flex: 1, fontSize: 11, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                  {e.setId ? (ls ? `${ls.name} ⛓` : t("(missing linked object)"))
                    : e.groupId ? (g ? `${g.name} ⚘` : t("(missing group)")) : nameOf(e.assetId)}
                </span>
                <Slider label="" value={Math.round((e.weight ?? 1) * 100)} min={0} max={300} unit="%" onChange={(x) => setW(key, x / 100)} />
              </div>
            );
          })}
        </div>
      )}
      <button type="button" className="btn sm" onClick={openBrowser}
              style={{ marginTop: 8, width: "100%", display: "flex", alignItems: "center", justifyContent: "center", gap: 6 }}>
        <I.Objects /> {t("Object Library")}
      </button>
      {assets.length === 0 && (
        <div style={{ marginTop: 8, padding: "12px 10px", fontSize: 11, lineHeight: 1.5, color: "var(--text-faint)", textAlign: "center", border: "1px dashed var(--border)", borderRadius: 6 }}>{t("No objects yet — open the Object Library to import.")}</div>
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
  const { t } = useTranslation();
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
  // The bridge owns the canonical tip list (B.getBrushTips); Round is the only safe stand-in.
  const tips = (B && B.getBrushTips && B.getBrushTips(kind)) || [{ id: "round", name: "Round", kind: "Procedural", hardness: 0 }];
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
  // Only tips you imported can go; the selection steps back to Round.
  const remove = () => {
    if (B && B.removeBrushTip && B.removeBrushTip(kind, cur.id)) set("brushIdx", 0);
  };

  return (
    <div className="field">
      <div className="lbl"><span>{t("Brush Tip")}</span><span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{t(cur.kind)}</span></div>
      <div className="brush-pick">
        <div className="preview" style={{ background: "#0e1014" }}>
          <div className="blob"><TipThumb desc={cur} hardness={liveHardness / 100} squareness={liveSquare / 100} size={56} /></div>
        </div>
        <div className="meta">
          <div className="n">{t(cur.name)}</div>
          <div className="k">{t("Tap to swap")}</div>
        </div>
        <div className="acts">
          {cur.user && (
            <button className="bb" title={t("Remove this tip from the project")} onClick={remove}><I.Trash /></button>
          )}
          <button className="bb" title={t("Import image(s) as brush tip")} onClick={() => fileRef.current && fileRef.current.click()}><I.Import /></button>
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
               title={t(b.name)}
               onClick={() => pick(i)}>
            <div className="tile">
              <TipThumb desc={b} hardness={(b.hardness || 0)} size={40} />
            </div>
            <div className="meta">
              <div className="n">{t(b.name)}</div>
              <div className="k">{t(b.kind)}</div>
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
  const ids = (B && B.objSelectionIds && B.objSelectionIds()) || [];
  const insts = (ids.length && B.objectInstancesByIds) ? B.objectInstancesByIds(ids) : [];
  const anyAbs = insts.some((i) => i.yMode === "absolute");
  const opts = anyAbs ? ["Free", "X", "Y", "Z"] : ["Free", "X", "Z"];
  const val = (!anyAbs && value === "Y") ? "Free" : value;   // Y not offered → show Free
  return <Seg label="Axis" options={opts} value={val} onChange={onChange} />;
}

// INSTANCE-mode selection tools (objects / sound / lighting) get their OWN option sets — the
// shared TOOL_OPTS entries are tuned for PIXEL selection (geom/paint). Instances are discrete,
// so: no feather, snap is Off/Grid only, scale is In-place/Group (not per-axis), and the dead
// pivot Seg / lasso are gone.
const INST_SEL_MODES = { objects: 1, sound: 1, lighting: 1, water: 1 };
const INST_SEL_OPTS = {
  select:    { title: tn("Pick"),    fields: ["mode"] },
  marquee:   { title: tn("Marquee"), fields: ["mode"] },
  move:      { title: tn("Move"),    fields: ["axis", "space", "snap", "gridSize", "gridOffset"],
               info: tn("Hold Ctrl while dragging to ignore the grid for that drag.") },
  rotate:    { title: tn("Rotate"),  fields: ["rotAxis", "angleSnap", "angle", "angleStart", "pivot"],
               info: tn("Shift-click empty ground (or drag the amber knob) to place the pivot cursor and turn about it. Pivot switches back to Center any time.") },
  scale:     { title: tn("Scale"),   fields: ["scaleMode", "pivot"],
               info: tn("In place grows each object about its own centre. Group spreads them about the pivot: Shift-click empty ground (or drag the amber knob) to place the pivot cursor.") },
};
// Lighting's Scale has no In-place/Group choice — it resizes each light's own natural size
// (cone angle / panel / GI radius / point range), it doesn't spread positions about a pivot.
const LGT_SEL_OPTS = Object.assign({}, INST_SEL_OPTS, {
  scale: { title: tn("Scale"), fields: [], info: tn("Drag out from the light to resize it: spot → cone angle, area & GI panel → width/height, GI sphere → radius, point → range.") },
});

// Water markers are ground points: no vertical axis (a lake's height is its level, set in the
// inspector) and no local frame.
const WTR_SEL_OPTS = {
  select:    INST_SEL_OPTS.select,
  marquee:   INST_SEL_OPTS.marquee,
  move:      { title: tn("Move"), fields: ["snap", "gridSize", "gridOffset"], info: INST_SEL_OPTS.move.info },
  duplicate: { title: tn("Duplicate"), fields: ["snap", "gridSize", "gridOffset"], info: tn("Drag the selection to stamp copies; the originals stay put.") },
};

// Selection combine mode (New/Add/Sub/Intersect). The button reflects a held modifier LIVE —
// Shift shows Add, Ctrl shows Sub — matching what the next action will do; clicking sets the
// default for when no modifier is held.
// Rotate/Scale pivot. "Cursor" is the amber marker Shift-click drops (B.setPivotCursor); before
// one is placed it falls back to the centre. The old "3D Cursor" value reads as Cursor, the
// never-wired "Origin" as Center.
// Paint Bucket Region / Sample, with what each one means on hover.
const FILL_REGIONS = [
  { value: "All",        title: tn("The whole selection, or the whole world with nothing selected") },
  { value: "Contiguous", title: tn("The connected area around the click that's within Tolerance of it") },
  { value: "Similar",    title: tn("Everywhere within Tolerance of the click, connected or not") },
];
const FILL_SAMPLES = [
  { value: "Layer", title: tn("Compare this layer's own coverage") },
  { value: "All",   title: tn("Compare what you see: the mix of every visible texture layer") },
];

// A tool's passing message from the bridge (B.hint), shown for a few seconds.
function ToolHint() {
  const { t } = useTranslation();
  const [h, setH] = React.useState(null);
  React.useEffect(() => {
    const B = window.ALandEditor; if (!B) return;
    let timer = 0;
    const show = (x) => { setH(x); clearTimeout(timer); timer = setTimeout(() => setH(null), 3200); };
    B.onHint = show;
    return () => { clearTimeout(timer); if (B.onHint === show) B.onHint = null; };
  }, []);
  if (!h) return null;
  return <div style={{ marginTop: 8, padding: "6px 8px", fontSize: 11, lineHeight: 1.4, color: "var(--text)", background: "var(--bg-panel-2, rgba(255,255,255,.04))", border: "1px solid var(--border)", borderRadius: 6 }}>{t(h.msg)}</div>;
}

const PIVOT_OPTS = [
  { value: "Center", title: tn("The selection's centre") },
  { value: "Cursor", title: tn("The pivot cursor — Shift-click the ground to place it") },
];
const SCALE_AXES = [
  { value: "XYZ", title: tn("Footprint and height together") },
  { value: "XZ",  title: tn("Footprint only") },
  { value: "X",   title: tn("Stretch along X") },
  { value: "Z",   title: tn("Stretch along Z") },
  { value: "Y",   title: tn("Height of the relief only") },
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
    { value: "New", title: tn("New selection") },
    { value: "Add", title: tn("Add to selection (hold Shift)") },
    { value: "Sub", title: tn("Subtract from selection (hold Ctrl)") },
    { value: "Intersect", label: tn("Isect"), title: tn("Intersect with selection") },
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
  const { t } = useTranslation();
  const hk = useHotkeys();
  const toolKey = hk ? hk.label("tool." + state.mode + "." + toolId) : "";
  const instMode = !!INST_SEL_MODES[state.mode];
  const selOpts = state.mode === "lighting" ? LGT_SEL_OPTS : state.mode === "water" ? WTR_SEL_OPTS : INST_SEL_OPTS;
  const def = (state.workspace === "world" && WORLD_TOOL_OPTS[toolId]) || (instMode && selOpts[toolId])
              || (state.mode === "mask" && MASK_TOOL_OPTS[toolId]) || TOOL_OPTS[toolId];
  if (!def) return <div className="tool-opts"><div className="title"><span>—</span></div></div>;
  const v = state.toolValues[toolId] || {};
  // Brush tips are scoped per type: Paint mode paints textures, everything else terrain.
  const brushKind = (state.mode === "paint" || state.mode === "mask") ? "texture" : "terrain";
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
              {t("{amount} per dab", { amount: fmtBrushMetres(v.strength ?? 60, v.flow, v.size) })}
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
          <div className="lbl"><span>{t("Target")}</span></div>
          <div className="seg">
            {["Average", "Height"].map(o => (
              <div key={o} className={`opt ${(v.flatTarget ?? "Average") === o ? "active" : ""}`} onClick={() => set("flatTarget", o)}>{t(o)}</div>
            ))}
            <div className={`opt ${v.flatPick ? "active" : ""}`} title={t("Pick a height: click the ground (Shift-click works any time)")}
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
                title={t("Remove all reference markers from the scene")}
                onClick={() => { const B = window.ALandEditor; if (B && B.clearScaleRef) B.clearScaleRef(); }}>
          {t("Clear markers")}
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
      case "asset":     return <ObjectPicker key={f} v={v} set={set} toolId={toolId} />;
      case "palette":   return <ScatterPalette key={f} toolId={toolId} />;
      case "density":   return <Slider key={f} label="Density"    value={v.density   ?? 45}  onChange={(x) => set("density", x)} unit="%" />;
      // Scatter's own spacing override, in CENTIMETRES because the slider is integer-only and
      // grass wants sub-metre spacing. 0 = auto, i.e. derived from the asset footprint + Density.
      case "spacingCm": return <Slider key={f} label={(v.spacingCm ?? 0) > 0 ? "Spacing" : "Spacing (auto)"}
                                       value={v.spacingCm ?? 0} min={0} max={600}
                                       onChange={(x) => set("spacingCm", x)} unit="cm" />;
      // Fill re-dabs on a timer while the pointer is held, so a clearing thickens as you hover;
      // Sprinkle is the old one-dab-per-move behaviour.
      case "fillMode":  return <Seg key={f} label="Paint" options={["Fill", "Sprinkle"]} value={v.fillMode ?? "Fill"} onChange={(x) => set("fillMode", x)} />;
      // Existing = respect instances already on the ground, so repainting fills gaps instead of
      // stacking. Stroke only = the old behaviour, for deliberately interleaving two species.
      case "avoid":     return <Seg key={f} label="Avoid" options={["Existing", "Stroke only"]} value={v.avoid ?? "Existing"} onChange={(x) => set("avoid", x)} />;
      // End to end lays pieces at one size, against each other: Scale Var, Spacing and Jitter have
      // nothing to act on there, so they are not shown (the run reads its Scale slider only).
      case "scaleVar":  if (v.endToEnd && (toolId === "line" || toolId === "path")) return null;
                        return <Slider key={f} label="Scale Var" value={v.scaleVar  ?? 30}  onChange={(x) => set("scaleVar", x)} unit="%" />;
      // The shown default is the one the code uses: Place/Scatter spin freely; Line/Path hold the
      // path direction (or spin freely once Align is World).
      case "rotVar":    { const dflt = (toolId === "line" || toolId === "path") ? ((v.alignPath ?? "Path") === "Path" ? 0 : 180) : 360;
                          return <Slider key={f} label="Rotation Var" value={v.rotVar ?? dflt} min={0} max={360} onChange={(x) => set("rotVar", x)} unit="°" />; }
      case "endToEnd":  return <Seg key={f} label="Spacing" options={["Fixed", "End to end"]} value={v.endToEnd ? "End to end" : "Fixed"} onChange={(x) => {
        const on = x === "End to end";
        set("endToEnd", on);
        // Walls want straight, even pieces: zero the two variations that still apply, once, on switching.
        if (on) { set("tilt", 0); set("rotVar", 0); }
      }} />;
      case "jitter":    if (v.endToEnd) return null;
                        return <Slider key={f} label="Jitter"     value={v.jitter    ?? 20}  onChange={(x) => set("jitter", x)} unit="%" />;
      case "wallFollow": if (!v.endToEnd) return null;
                        return <Seg key={f} label="Ground" options={["Level", "Follow"]} value={v.wallFollow ? "Follow" : "Level"} onChange={(x) => set("wallFollow", x === "Follow")} />;
      case "spacing":   if (v.endToEnd) return null;
                        return <Slider key={f} label="Spacing"    value={v.spacing   ?? 8}   min={1} max={200} onChange={(x) => set("spacing", x)} unit="m" />;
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
      // ONE pivot cursor for every selection world (B.setPivotCursor). Instance Scale only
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
      case "tolPct":    return <Slider key={f} label="Tolerance" value={v.tolPct ?? 5} min={0} max={100} onChange={(x) => set("tolPct", x)} unit="%" />;
      case "smooth":    return <Slider key={f} label="Smoothing" value={v.smooth ?? 30} onChange={(x) => set("smooth", x)} unit="%" />;
      case "offsetX":   return <Slider key={f} label="Offset X" value={v.offsetX ?? 64} min={-512} max={512} onChange={(x) => set("offsetX", x)} unit="px" />;
      case "offsetY":   return <Slider key={f} label="Offset Y" value={v.offsetY ?? 0} min={-512} max={512} onChange={(x) => set("offsetY", x)} unit="px" />;

      // ── Metre-scale extents (emitter volume, water/path width) ─────────
      case "mWidth":    return <Slider key={f} label="Width"  value={v.mWidth  ?? 8} min={1} max={80}  onChange={(x) => set("mWidth", x)} unit="m" />;
      case "mHeight":   return <Slider key={f} label="Height" value={v.mHeight ?? 4} min={1} max={200} onChange={(x) => set("mHeight", x)} unit="m" />;
      case "mDepth":    return <Slider key={f} label="Depth"  value={v.mDepth  ?? 8} min={1} max={200} onChange={(x) => set("mDepth", x)} unit="m" />;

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
      // (Sea level is a project setting — Project Properties — not a tool.)
      // Level sliders span the world's elevation range (bounds.heightEncoding) — the same
      // limit terrain itself clamps to, so a water level is always reachable. Falls back
      // to a generic band when the map declares none.
      case "lakeLevel": {
        const vr = window.ALandEditor?.getHeightEncoding?.() || null;
        const lo = vr ? Math.floor(vr[0]) : -50, hi = vr ? Math.ceil(vr[1]) : 200;
        return <Slider key={f} label="Water Level" value={v.lakeLevel ?? Math.min(8, hi)} min={lo} max={hi} onChange={(x) => set("lakeLevel", x)} unit="m" />;
      }
      case "lakeSettings":return <SelectOpts key={f} label="Settings" options={["Calm tarn", "Murky pond", "Clear lake"]} value={v.lakeSettings ?? "Calm tarn"} onChange={(x) => set("lakeSettings", x)} />;
      case "dryMode":   return <Seg key={f} label="Mode" options={["Hide water", "Restore"]} value={v.dryMode ?? "Hide water"} onChange={(x) => set("dryMode", x)} />;
      case "lakeMode":  return <Seg key={f} label="Mode" options={["Paint lake", "Erase"]} value={v.lakeMode ?? "Paint lake"} onChange={(x) => set("lakeMode", x)} />;
      case "spray":     return <Slider key={f} label="Spray" value={v.spray ?? 60} onChange={(x) => set("spray", x)} unit="%" />;
      case "flowVolume":return <Slider key={f} label="Flow Volume" value={v.flowVolume ?? 50} onChange={(x) => set("flowVolume", x)} unit="%"
                                          fmt={(x) => { const W = window.ALandEditor; return W && W.sourceDischarge ? `${Math.round(x)}% · ${+W.sourceDischarge(x).toPrecision(2)} m³/s` : `${Math.round(x)}%`; }} />;
      case "absorbRate":return <Slider key={f} label="Absorb Rate" value={v.absorbRate ?? 50} onChange={(x) => set("absorbRate", x)} unit="%" />;
      case "ttl":       return <Slider key={f} label="Particle Life" value={v.ttl ?? 4} min={0.2} max={30} onChange={(x) => set("ttl", x)} unit="s" />;
      case "direction": return <Slider key={f} label="Direction" value={v.direction ?? 90} min={0} max={359} onChange={(x) => set("direction", x)} unit="°" />;

      // ── Paths ────────────────────────────────────────────────────────
      // Route fields (road tool): width/grade/indent/blend feed PathSolve (the def snapshots
      // them at commit); material drives the ribbon texture layer; kit picks the mesh set.
      case "pathWidth": return <Slider key={f} label="Width" value={v.pathWidth ?? 3} min={0.5} max={30} onChange={(x) => set("pathWidth", x)} unit="m" />;
      case "pathGrade": return <Slider key={f} label="Max Grade" value={v.pathGrade ?? 8} min={0} max={40} onChange={(x) => set("pathGrade", x)} unit="%" />;
      // 100% = pure cut (the roadbed only ever digs into rises); 0% = pure fill (banks
      // over every dip). Worn paths live high on this slider — dirt gets dug and worn
      // away far more than it gets hauled in.
      case "cutBias":   return <Slider key={f} label="Cut ▸ Fill" value={v.cutBias ?? 75} min={0} max={100} onChange={(x) => set("cutBias", x)} unit={"% " + t("cut")} />;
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
      case "pathBlend": return <Slider key={f} label="Blend" value={v.pathBlend ?? 2} min={0} max={10} onChange={(x) => set("pathBlend", x)} unit="m" step={0.1} />;
      // Auto-states, each its own opt-in. Bridges default OFF: the gap test is a local one
      // and on rolling ground every ordinary dale clears it, so a grassland road came back
      // as five viaducts. Stairs default Auto — they only fire above 45% ground grade.
      // Max Deck / Step Rise only mean anything while their state is on.
      case "autoBridge": return (
        <React.Fragment key={f}>
          <Seg label="Bridges" options={["Off", "Auto"]} value={v.autoBridge ?? "Off"} onChange={(x) => set("autoBridge", x)} />
          {(v.autoBridge ?? "Off") === "Auto" && !hasDeckBits(v.surfaceMode, v.kit) && (
            <div className="opt-note" style={{ color: "var(--warn, #d8a657)" }}>
              {t("No deck geometry — bridges stay off. A deck needs Surface: Mesh or Both and a kit with Bridge bits, or the road would just fly on its texture strip.")}</div>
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
      case "texAs": {
        // Paint = the texture is painted into the terrain only; Strip = also a raised strip mesh
        // with skirts (the old Texture look). Both defaults to Paint: the pavers are the surface.
        const sm = v.surfaceMode ?? "Texture";
        if (sm === "Mesh") return null;
        return <Seg key={f} label="Texture As" options={["Paint", "Strip"]} value={v.texAs ?? (sm === "Both" ? "Paint" : "Strip")} onChange={(x) => set("texAs", x)} />;
      }
      case "texRot":    return (v.surfaceMode ?? "Texture") === "Mesh" ? null : <Seg key={f} label="Tex Rotate" options={["0°", "90°", "180°", "270°"]} value={v.texRot ?? "0°"} onChange={(x) => set("texRot", x)} />;
      // The Bridge tool has no Surface field: a deck is always mesh, so its kit always shows.
      case "kit":       return (v.surfaceMode ?? (toolId === "autoBridge" ? "Mesh" : "Texture")) === "Texture" ? null : (
        <React.Fragment key={f}>
          <PathKitField v={v} set={set} initialState={toolId === "stairs" ? "stairs" : toolId === "autoBridge" ? "bridge" : "surface"} />
          {toolId === "autoBridge" && !(window.ALandEditor && window.ALandEditor.kitHasState && v.kit &&
             (window.ALandEditor.kitHasState(v.kit, "bridge") || window.ALandEditor.kitHasState(v.kit, "surface"))) && (
            <div className="opt-note" style={{ color: "var(--warn, #d8a657)" }}>
              {t("Pick a kit with Bridge (or Road) bits. Without one there is no deck to lay.")}</div>
          )}
        </React.Fragment>
      );
      case "stepRise":  return (v.autoStairs ?? "Auto") === "Off" ? null : <Slider key={f} label="Step Rise" value={v.stepRise ?? 16} min={5} max={40} onChange={(x) => set("stepRise", x)} unit="cm" />;
      case "pierSpacing":return <Slider key={f} label="Pier Spacing" value={v.pierSpacing ?? 12} min={2} max={40} onChange={(x) => set("pierSpacing", x)} unit="m" />;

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
                                              if (p) { set("intensityCd", p.cd); set("temperature", p.K);
                                                       set("flicker", flickerLabel(p.flicker)); } }} />;
      }
      case "intensityCd": return <Slider key={f} label="Intensity" value={v.intensityCd ?? 100} min={0} max={5000}
                                         onChange={(x) => set("intensityCd", x)} unit={v.lightType === "Area" ? " nt" : " cd"} />;
      case "temperature":return <Slider key={f} label="Temp" value={v.temperature ?? 5200} min={1000} max={10000} onChange={(x) => set("temperature", x)} unit=" K" />;
      // Flame flicker: dims around the set intensity (mean preserved, so the bake still matches).
      // Point/Spot only — an area light's output is baked, so it has no live intensity to wobble.
      case "flicker":   return v.lightType === "Area" ? null : <SelectOpts key={f} label="Flicker" options={flickerOptions()}
                                         value={v.flicker ?? "Off"} onChange={(x) => set("flicker", x)} />;
      case "flickerAmount": return (v.lightType === "Area" || (v.flicker ?? "Off") === "Off") ? null :
        <Slider key={f} label="Flicker Amount" value={v.flickerAmount ?? 100} min={0} max={200} onChange={(x) => set("flickerAmount", x)} unit="%" />;
      case "flickerSpeed": return (v.lightType === "Area" || (v.flicker ?? "Off") === "Off") ? null :
        <Slider key={f} label="Flicker Speed" value={v.flickerSpeed ?? 100} min={25} max={400} onChange={(x) => set("flickerSpeed", x)} unit="%" />;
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
          {t(def.title)}
          {(def.info || toolKey) && (
            <InfoTip>
              {def.info && t(def.info)}
              {toolKey && <div style={{ marginTop: def.info ? 6 : 0 }}>{t("Shortcut:")} <strong style={{ color: "var(--text)" }}>{toolKey}</strong></div>}
            </InfoTip>
          )}
        </span>
      </div>
      {def.fields.map(renderField)}
      <ToolHint />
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
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  React.useEffect(() => { const id = setInterval(force, 250); return () => clearInterval(id); }, []);
  if (!B || !B.objSelection || !B.objSelection.ids || !B.objSelection.ids.length) return null;
  const ids = B.objSelection.ids;
  const insts = (B.objectInstancesByIds && B.objectInstancesByIds(ids)) || [];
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
  // A selection made only of Line/Path run pieces or linked objects turns as one rigid body
  // (see gizmo _gzApplyRot).
  const runOnly = n > 1 && !!(B.rigidSelection ? B.rigidSelection(ids) : (B.allRunPieces && B.allRunPieces(ids)));
  const multi = n > 1 && !runOnly;
  const yMode = nAbs > 0 ? "Absolute" : "Relative";
  const tiltSpace = (insts[0] && insts[0].tiltSpace === "world") ? "World" : "Object";

  const pivY = (piv.y != null) ? piv.y : my;
  // A linked object (or run) TILTS as one body too: X/Z turn every part about the pivot, with each
  // part's world height carried in the op (see ObjectCompositor.rigidRotate).
  const full = (patch) => {
    const p = Object.assign({ ids: ids, dx: 0, dz: 0, dy: 0, dAngle: 0, dScale: 1, pivotX: piv.x, pivotZ: piv.z, pivotY: pivY }, patch);
    if (runOnly && (p.dTiltX || p.dTiltZ) && B.objectWorldYs) {
      p.rigid = true; p.partY = B.objectWorldYs(ids);
      if (piv.y == null) { const ys = Object.values(p.partY); p.pivotY = ys.reduce((a, b) => a + b, 0) / (ys.length || 1); }
    }
    return p;
  };
  const preview = (patch) => { if (B.previewObjectTransform) B.previewObjectTransform(ids, full(patch)); };
  const file = (patch) => { if (B.fileObjectTransform) B.fileObjectTransform(full(patch)); };
  // Sets the shared pivot CURSOR (Pivot → Cursor), so the hotspot survives the next commit.
  const setPivot = (px, py, pz) => { B.setPivotCursor(px, pz, py); force(); };
  const armed = B.isPivotArmed();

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
           onChange={(m) => { if (B.setObjectsYMode) B.setObjectsYMode(ids, m === "Absolute" ? "absolute" : "relative"); if (B.updateSelectionGizmo) B.updateSelectionGizmo(); force(); }} />
      {/* Relative = glued to the ground (no manual height); only Absolute exposes a Y value.
          The Drop-to-ground button re-seats a relative object flush (yOffset→0) — a rescue if a
          stray lift sent it flying. */}
      {yMode === "Absolute" ? (
        <Slider label="Height (world)" value={my} min={-200} max={400} unit="m" step={0.01}
                onChange={(x) => preview({ dy: x - my })} onCommit={(x) => file({ dy: x - my })} />
      ) : (
        <button type="button" className="btn sm" style={{ marginTop: 6, width: "100%", justifyContent: "center" }}
                title={t("Re-seat the selection flush on the ground (clear any vertical offset)")}
                onClick={() => { if (B.setObjectsYMode) B.setObjectsYMode(ids, "relative"); force(); }}>
          {t("Drop to ground")}
        </button>
      )}
    </React.Fragment>
  );
  const fRot = (
    <React.Fragment>
      <Slider label="Rotation X" value={Math.round(deg(mtx))} min={0} max={360} unit="°"
              onChange={(x) => preview({ dTiltX: degDelta(x, mtx) })} onCommit={(x) => file({ dTiltX: degDelta(x, mtx) })} />
      <Slider label={multi ? "Rotation Y (orbit)" : "Rotation Y"} value={Math.round(deg(mrot))} min={0} max={360} unit="°"
              onChange={(x) => preview({ dAngle: degDelta(x, mrot), keepFacing: multi, rigid: runOnly })}
              onCommit={(x) => file({ dAngle: degDelta(x, mrot), keepFacing: multi, rigid: runOnly })} />
      <Slider label="Rotation Z" value={Math.round(deg(mtz))} min={0} max={360} unit="°"
              onChange={(x) => preview({ dTiltZ: degDelta(x, mtz) })} onCommit={(x) => file({ dTiltZ: degDelta(x, mtz) })} />
      <Seg label="Space" options={["Object", "World"]} value={tiltSpace}
           onChange={(sp) => { if (B.setObjectsTiltSpace) B.setObjectsTiltSpace(ids, sp === "World" ? "world" : "object"); force(); }} />
    </React.Fragment>
  );
  // In place (default) scales each object about its own centre; Group spreads about the pivot.
  // A linked object always scales as one body (see gizmo _linkedSel).
  const scaleInPlace = !(B.ui && B.ui.toolValues && B.ui.toolValues.scaleMode === "Group") && !(B.allLinked && B.allLinked(ids));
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
              title={t("Click here, then click in the viewport to drop the rotation/scale hotspot — selection is kept")}
              onClick={() => { if (B.armObjPivotMove) B.armObjPivotMove(); force(); }}>
        {armed ? t("Click in viewport…") : t("Move hotspot")}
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
        <span>{t("Transform")}</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{t("{count} selected", { count: n })}</span>
      </div>
      {tool === "link" && <LinkFields B={B} ids={ids} force={force} />}
      {body}
      <AnimationFields B={B} ids={ids} insts={insts} force={force} />
      {(() => { const ls = B.librarySaveState ? B.librarySaveState(ids) : null;
                return ls ? <SaveLinkedSet B={B} ids={ids} kind={ls.kind} /> : null; })()}
      {tool !== "link" && insts.some((it) => it.linkId != null && !it.pathId) && (
        <button type="button" className="btn sm" style={{ marginTop: 6, width: "100%", justifyContent: "center" }}
                title={t("Break the linked object back into its separate objects. Each stays exactly where it is.")}
                onClick={() => { if (B.unlinkObjects) B.unlinkObjects(ids); force(); }}>
          {t("Unlink")}
        </button>
      )}
      {insts.some((it) => it.pathId) && (
        <button type="button" className="btn sm" style={{ marginTop: 6, width: "100%", justifyContent: "center" }}
                title={t("Turn the pieces of a Line/Path run into ordinary objects you can select one at a time. They stay where they are; the run's path is dropped.")}
                onClick={() => { if (B.detachRuns) B.detachRuns(ids); force(); }}>
          {t("Detach from run")}
        </button>
      )}
    </div>
  );
}

// Animation clip for the selected objects — only when every selected object is the SAME asset
// and that asset carries clips (a mixed selection has no shared list of names to offer).
// "Default" follows the asset (Object Library ▸ Configure ▸ "Plays in the world", else its first
// clip); None or a named clip overrides it for these objects. An animated object is drawn as its
// own animated copy (ObjectInstancer "animated instances"); a still one goes back on the fast
// instanced path. One undo step per change.
function AnimationFields({ B, ids, insts, force }) {
  const { t } = useTranslation();
  const assetId = insts[0] && insts[0].assetId;
  if (!assetId || !insts.every((it) => it.assetId === assetId)) return null;
  const assets = (B.objects && B.objects.getAssets) ? B.objects.getAssets() : [];
  const asset = assets.find((a) => a.id === assetId);
  const clips = (asset && asset.animations) || [];
  if (!clips.length) return null;
  const names = clips.map((c, i) => c.name || `clip ${i + 1}`);
  const dflt = assetDefaultAnim(asset);
  const DEF = t("Default ({clip})", { clip: dflt && dflt.clip ? dflt.clip : t("None") });
  const own = insts[0].anim || null;
  const key = (it) => (it.anim ? (it.anim.clip || "\u0000none") : "\u0000default");
  const same = insts.every((it) => key(it) === key(insts[0]));
  const value = !same || !own ? DEF : (own.clip || "None");
  const cur = own || dflt;                        // what plays now: its speed/start show below
  const apply = (patch) => {
    if (!B.setObjectsAnimation) return;
    if (patch === null) B.setObjectsAnimation(ids, null);
    else B.setObjectsAnimation(ids, Object.assign({ clip: names[0], speed: 1, sync: false }, cur || {}, patch));
    force();
  };
  return (
    <React.Fragment>
      <div className="title" style={{ marginTop: 10 }}><span>{t("Animation")}</span></div>
      <SelectOpts label="Clip" options={[DEF, "None", ...names]} value={value}
                  onChange={(x) => apply(x === DEF ? null : x === "None" ? { clip: null } : { clip: x })} />
      {cur && cur.clip && (
        <React.Fragment>
          <Slider label="Speed" value={Math.round(((cur.speed ?? 1)) * 100)} min={0} max={300} unit="%"
                  onCommit={(x) => apply({ speed: x / 100 })} />
          <Seg label="Start" options={["Staggered", "In step"]} value={cur.sync ? "In step" : "Staggered"}
               onChange={(m) => apply({ sync: m === "In step" })} />
        </React.Fragment>
      )}
    </React.Fragment>
  );
}

// What an asset's placed copies play when they don't say otherwise (mirrors ObjectInstancer
// _animOf): config.anim, else the first clip. {clip: null} = they stand still.
function assetDefaultAnim(asset) {
  if (!asset) return null;
  const c = asset.config && asset.config.anim;
  if (c) return c;
  const a = asset.animations || [];
  return a.length ? { clip: a[0].name || "clip 1", speed: 1, sync: false } : null;
}

// Objects-mode SELECTION/transform tools — the Transform inspector only belongs to these,
// not the placement tools (Place/Scatter/Line/Path/Ruler/Erase).
const OBJ_XF_TOOLS = { select: 1, marquee: 1, move: 1, rotate: 1, scale: 1, link: 1 };

// Objects ▸ Link: what the selection is (loose objects / linked objects / run pieces) and the
// two actions. Link merges everything linkable into ONE linked object (two linked objects
// selected → one); Unlink breaks every linked object in the selection back into its parts.
function LinkFields({ B, ids, force }) {
  const { t } = useTranslation();
  const st = B.linkState ? B.linkState(ids) : null;
  if (!st) return null;
  const btn = { marginTop: 6, width: "100%", justifyContent: "center" };
  return (
    <div style={{ marginBottom: 6 }}>
      <div style={{ fontSize: 11, color: "var(--text-dim)", display: "flex", alignItems: "center", gap: 6 }}>
        <I.Link />
        <span>{st.groups === 1 && !st.canLink ? t("One linked object ({count} parts)", { count: st.linkable })
             : st.groups > 0 ? t("{count} objects, {groups} of them linked", { count: st.linkable, groups: st.groups })
             : t("{count} separate objects", { count: st.linkable })}</span>
      </div>
      {st.runPieces > 0 && (
        <div style={{ fontSize: 10, color: "#e8b04a", marginTop: 4 }}>
          {t("Line/Path pieces can't be linked; Detach them from their run first.")}
        </div>
      )}
      <button type="button" className="btn sm" style={btn} disabled={!st.canLink}
              title={t("Bundle the selected objects into one. Clicking any part then selects the whole, and it moves, turns and scales as one.")}
              onClick={() => { if (B.linkObjects) B.linkObjects(ids); force(); }}>
        {t("Link")}
      </button>
      <button type="button" className="btn sm" style={btn} disabled={!st.canUnlink}
              title={t("Break the linked object back into its separate objects. Each stays exactly where it is.")}
              onClick={() => { if (B.unlinkObjects) B.unlinkObjects(ids); force(); }}>
        {t("Unlink")}
      </button>
    </div>
  );
}

// Save the selected linked object to the library as a reusable STAMP: it then shows under
// "Saved linked objects" in Single's picker, and each placement is a new, independent linked
// object (editing or deleting the saved one never changes what is already placed).
// kind: "linked" = one linked object; "withLights" = one plain object with lights attached to it
// (a lantern and its flame), which Link can't bundle on its own (Link needs two objects).
function SaveLinkedSet({ B, ids, kind }) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const [, force] = React.useReducer((x) => x + 1, 0);
  React.useEffect(() => (B && B.linkedSets && B.linkedSets.subscribe) ? B.linkedSets.subscribe(force) : undefined, []);
  // Link files the entry itself; this renames it, or refreshes it after parts were moved.
  const entry = B.linkedSetFor ? B.linkedSetFor(ids) : null;
  const save = () => {
    if (!B.saveLinkedSet) return;
    const first = kind === "withLights" && B.objectInstancesByIds ? (B.objectInstancesByIds(ids) || [])[0] : null;
    const asset = first && B.objects && B.objects.getAsset ? B.objects.getAsset(first.assetId) : null;
    const n = name.trim() || (entry ? ""
      : asset ? t("{name} with light", { name: asset.name })
      : t("Linked object {n}", { n: ((B.linkedSets && B.linkedSets.list.length) || 0) + 1 }));
    if (B.saveLinkedSet(ids, n || null)) setName("");
  };
  return (
    <div style={{ marginTop: 10, paddingTop: 8, borderTop: "1px solid var(--border)" }}>
      <div style={{ display: "flex", gap: 6 }}>
        <input type="text" value={name} placeholder={entry ? entry.name : t("Name")} onChange={(e) => setName(e.target.value)}
               onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter") save(); }}
               style={{ flex: 1, minWidth: 0 }} />
        <button type="button" className="btn sm" onClick={save}
                title={entry
                  ? t("Save this linked object's current parts and name over its library entry. Copies already placed stay as they are.")
                  : kind === "withLights"
                  ? t("Save this object and the lights attached to it to the library. Place copies with Objects ▸ Single; each copy brings its own lights.")
                  : t("Save this linked object to the library. Place copies of it with Objects ▸ Single; each copy is its own linked object.")}>
          {entry ? t("Update in Library") : t("Save to Library")}
        </button>
      </div>
      {entry && <div style={{ fontSize: 10, color: "var(--text-dim)", marginTop: 4 }}>{t("In the library as \"{name}\". Place copies with Single.", { name: entry.name })}</div>}
    </div>
  );
}

// Saved linked objects in Single's picker: a tile per entry (first part's thumbnail + a part
// count), click to pick it, × to delete the saved entry (placed copies are never touched).
function LinkedSetTiles({ B, activeId, set, tile }) {
  const { t } = useTranslation();
  const [, force] = React.useReducer((x) => x + 1, 0);
  React.useEffect(() => (B && B.linkedSets && B.linkedSets.subscribe) ? B.linkedSets.subscribe(force) : undefined, []);
  const sets = (B && B.linkedSets) ? B.linkedSets.getSets() : [];
  if (!sets.length) return null;
  const thumbOf = (s) => {
    for (const p of s.parts || []) { const a = B.objects.getAsset(p.assetId); if (a && a.thumbnail) return a.thumbnail; }
    return null;
  };
  const del = (e, s) => {
    e.stopPropagation();
    if (!window.confirm(t("Delete the saved linked object \"{name}\"? Copies already placed stay as they are.", { name: s.name }))) return;
    if (activeId === s.id) set("asset", null);
    B.linkedSets.remove(s.id);
  };
  return (
    <div style={{ marginTop: 8 }}>
      <div className="lbl"><span>{t("Saved linked objects")}</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{sets.length}</span></div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 6 }}>
        {sets.map((s) => {
          const th = thumbOf(s);
          return (
            <div key={s.id} style={tile(s.id === activeId)} title={s.name} onClick={() => set("asset", s.id)}>
              {th ? <img src={th} alt={s.name} style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }} />
                  : <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-faint)" }}><I.Link /></div>}
              <div style={{ position: "absolute", top: 2, left: 3, fontSize: 9, color: "var(--text)", background: "rgba(0,0,0,.55)",
                            borderRadius: 3, padding: "0 3px", display: "flex", alignItems: "center", gap: 2 }}
                   title={t("{count} parts", { count: (s.parts || []).length })}>
                <I.Link />{(s.parts || []).length}
              </div>
              <button type="button" onClick={(e) => del(e, s)} title={t("Delete this saved linked object")}
                      style={{ position: "absolute", top: 1, right: 1, width: 16, height: 16, padding: 0, lineHeight: "14px",
                               fontSize: 11, border: "none", borderRadius: 3, background: "rgba(0,0,0,.55)", color: "var(--text)", cursor: "pointer" }}>×</button>
              <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, padding: "2px 4px", fontSize: 9,
                            background: "rgba(0,0,0,.55)", color: "var(--text)", whiteSpace: "nowrap",
                            overflow: "hidden", textOverflow: "ellipsis" }}>{s.name}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// Sound-mode selection/transform tools (mirrors OBJ_XF_TOOLS; no Scale — see SND_SELECT_TOOLS
// in the bridge). Gates the SoundInspector below.
const SND_XF_TOOLS = { select: 1, marquee: 1, move: 1, rotate: 1, duplicate: 1 };

// Sound selection inspector — the emitter sibling of TransformInspector. Two blocks:
// Transform (position/height-offset/rotate/pivot through the shared xform payload, so the
// sliders and the viewport gizmo file identical ops) and Emitter (clip reassign, volume trim,
// line curve mode, conditions — all per-instance edits via _patchSoundInstances = one undo
// step each). Selection may span sound layers; commits scope ops per layer.
function SoundInspector({ tool }) {
  const { t } = useTranslation();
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
    const got = (B.soundInstancesByIds && B.soundInstancesByIds(g.layerId, g.ids)) || [];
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
  const preview = (patch) => { if (B.previewSoundTransform) B.previewSoundTransform(items, { xform: full(patch) }); };
  const file = (patch) => { if (B.fileSoundTransformItems) B.fileSoundTransformItems(items, full(patch)); };
  const patchAll = (fn) => { for (const g of groups) if (B.patchSoundInstances) B.patchSoundInstances(g.layerId, g.ids, fn); };
  const setPivot = (px, py, pz) => { B.setSelectionPivot("sound", px, py, pz); force(); };
  const armed = B.isPivotArmed();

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
              title={t("Click here, then click in the viewport to drop the rotation hotspot — selection is kept")}
              onClick={() => { if (B.armObjPivotMove) B.armObjPivotMove(); force(); }}>
        {armed ? t("Click in viewport…") : t("Move hotspot")}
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
          in the right panel's layer properties.) */}
      {insts.some((c) => c.emitterKind !== "listener") && (
        <TriggerEditor value={insts[0].trigger}
                       onChange={(t) => patchAll((c) => {
                         if (c.emitterKind === "listener") return;
                         if (t && t.mode === "interval") c.trigger = t; else delete c.trigger;
                       })} />
      )}
      <ConditionEditor value={insts[0].condition} onChange={(cond) => patchAll((c) => { c.condition = cond; })} />
      <button type="button" className="btn sm" style={{ marginTop: 8, width: "100%", justifyContent: "center" }}
              title={t("Delete the selected emitters (one undoable erase per layer) — same as Delete/Backspace")}
              onClick={() => { if (B.deleteSoundItems) B.deleteSoundItems(items); if (B.clearSoundSelection) B.clearSoundSelection(); }}>
        {n > 1 ? t("Delete {count} emitters", { count: n }) : t("Delete emitter")}
      </button>
    </React.Fragment>
  );

  const body = (tool === "rotate")
    ? <React.Fragment>{fRot}{fPivot}{fEmitter}</React.Fragment>
    : <React.Fragment>{fPos}{nLine > 0 ? fRot : null}{fEmitter}</React.Fragment>;

  return (
    <div className="tool-opts" style={{ marginTop: 8 }}>
      <div className="title">
        <span>{multi ? t("Emitters") : t("Emitter")}</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{t("{count} selected", { count: n })}</span>
      </div>
      {body}
    </div>
  );
}

// Water selection inspector — lakes, sources and sinks picked with the Water ▸ Selection tools.
// Position through the shared xform payload (the gizmo files the same op); level / flow /
// absorb are per-instance retunes (B.patchWaterItems = one undo step per layer). A mixed
// selection shows each kind's control for the markers of that kind only.
const WTR_XF_TOOLS = { select: 1, marquee: 1, move: 1, duplicate: 1 };
function WaterInspector() {
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  React.useEffect(() => { const id = setInterval(force, 250); return () => clearInterval(id); }, []);
  const sel = B && B.waterSelection;
  if (!B || !sel || !sel.items || !sel.items.length || !B.waterItemsByLayer) return null;
  const items = sel.items;
  const insts = [];
  for (const g of B.waterItemsByLayer(items)) for (const it of B.waterInstancesByIds(g.layerId, g.ids)) insts.push(it);
  if (!insts.length) return null;
  const n = insts.length;
  let sx = 0, sz = 0;
  for (const it of insts) { sx += it.x; sz += it.z; }
  const mx = sx / n, mz = sz / n;
  const piv = sel.pivot || { x: mx, z: mz };
  const size = (B.getWorldSize && B.getWorldSize()) || [1024, 1024];
  const full = (patch) => Object.assign({ ids: items.map((i) => i.id), dx: 0, dz: 0, dy: 0, dAngle: 0, dScale: 1,
                                          pivotX: piv.x, pivotZ: piv.z, pivotY: piv.y || 0 }, patch);
  const preview = (patch) => B.previewWaterTransform && B.previewWaterTransform(items, full(patch));
  const file = (patch) => { if (B.endWaterTransformPreview) B.endWaterTransformPreview(); if (B.fileWaterTransformItems) B.fileWaterTransformItems(items, full(patch)); };
  const ofKind = (k) => insts.filter((i) => i.waterKind === k);
  const lakes = ofKind("lake"), srcs = ofKind("source"), sinks = ofKind("sink");
  const itemsOf = (list) => { const ids = {}; for (const i of list) ids[i.id] = 1; return items.filter((it) => ids[it.id]); };
  const vr = B.getHeightEncoding ? B.getHeightEncoding() : null;
  const lo = vr ? Math.floor(vr[0]) : -50, hi = vr ? Math.ceil(vr[1]) : 200;
  const KIND = { lake: t("Lake"), source: t("Water source"), sink: t("Drain") };
  const title = n === 1 ? KIND[insts[0].waterKind] || t("Water") : t("Water markers");
  const lakeLv = lakes.length ? (lakes[0].levelM != null ? lakes[0].levelM : Math.round(B.waterMarkerY(lakes[0]))) : 0;
  return (
    <div className="tool-opts" style={{ marginTop: 8 }}>
      <div className="title">
        <span>{title}</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{t("{count} selected", { count: n })}</span>
      </div>
      <Slider label="Position X" value={mx} min={0} max={Math.round(size[0])} unit="m" step={0.01}
              onChange={(x) => preview({ dx: x - mx })} onCommit={(x) => file({ dx: x - mx })} />
      <Slider label="Position Z" value={mz} min={0} max={Math.round(size[1])} unit="m" step={0.01}
              onChange={(x) => preview({ dz: x - mz })} onCommit={(x) => file({ dz: x - mz })} />
      {lakes.length > 0 && (
        <Slider label={lakes.length > 1 ? "Water Level (all lakes)" : "Water Level"} value={lakeLv} min={lo} max={hi} unit="m" step={0.1}
                onCommit={(x) => B.patchWaterItems(itemsOf(lakes), (c) => { c.levelM = x; })} />
      )}
      {lakes.length > 0 && (
        <Seg label="Outflow" value={lakes[0].pours ? "Pours" : "Quiet"}
             options={[{ value: "Quiet", title: "The lake ends whatever flows into it. Nothing leaves it." },
                       { value: "Pours", title: "The lake sends streams over every low edge below its level." }]}
             onChange={(x) => B.patchWaterItems(itemsOf(lakes), (c) => { if (x === "Pours") c.pours = true; else delete c.pours; })} />
      )}
      {lakes.length > 0 && lakes[0].pours && (
        <Slider label="Min Lake Width" value={lakes[0].minWidthM || 0} min={0} max={200} unit="m" step={1}
                onCommit={(x) => B.patchWaterItems(itemsOf(lakes), (c) => { if (x > 0) c.minWidthM = x; else delete c.minWidthM; })} />
      )}
      {srcs.length > 0 && (
        <Slider label="Flow Volume" value={srcs[0].flowVolume != null ? srcs[0].flowVolume : 50} unit="%"
                fmt={(v) => B.sourceDischarge ? `${Math.round(v)}% · ${+B.sourceDischarge(v).toPrecision(2)} m³/s` : `${Math.round(v)}%`}
                onCommit={(x) => B.patchWaterItems(itemsOf(srcs), (c) => { c.flowVolume = x; })} />
      )}
      {sinks.length > 0 && (
        <Slider label="Absorb Rate" value={sinks[0].absorbRate != null ? sinks[0].absorbRate : 50} unit="%"
                onCommit={(x) => B.patchWaterItems(itemsOf(sinks), (c) => { c.absorbRate = x; })} />
      )}
      <button type="button" className="btn sm" style={{ marginTop: 8, width: "100%", justifyContent: "center" }}
              title={t("Delete the selected water markers (one undoable erase per layer) — same as Delete/Backspace")}
              onClick={() => { if (B.deleteWaterItems) B.deleteWaterItems(items); if (B.clearWaterSelection) B.clearWaterSelection(); }}>
        {n > 1 ? t("Delete {count} markers", { count: n }) : t("Delete marker")}
      </button>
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
  const { t } = useTranslation();
  const B = window.ALandEditor;
  const [, force] = React.useReducer((x) => x + 1, 0);
  React.useEffect(() => { const id = setInterval(force, 250); return () => clearInterval(id); }, []);
  const sel = B && B.routeSelection;
  if (!B || !sel || !sel.list || !sel.list.length) return null;
  const defs = (B.routeDefs && B.routeDefs()) || {};
  const routes = sel.list.map((id) => defs[id]).filter(Boolean);
  if (!routes.length) return null;
  const ids = routes.map((r) => r.pathId);
  const n = routes.length, multi = n > 1;
  const p0 = routes[0].params || {};
  const common = (key) => p0[key];   // mixed multi-select shows (and re-seeds from) the first route's value
  const patch = (pt) => { if (B.patchRouteParams) B.patchRouteParams(ids, pt); force(); };
  const kits = (B.pathKits && B.pathKits.getKits && B.pathKits.getKits()) || [];
  const curKit = kits.find((k) => k.id === common("kitId")) || null;
  const forced = common("forceState") || null;   // "stairs" | "bridge" | null (a Road)
  const KIND_LABEL = { stairs: "Stairs", bridge: "Bridge" };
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
      Object.keys(per).map((k) => `${t(k)} ${Math.round(per[k])} m`).join(" · ");
  }
  return (
    <div className="tool-opts" style={{ marginTop: 8 }}>
      <div className="title">
        <span>{multi ? t("Routes") : t("Route")}</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{t("{count} selected", { count: n })}</span>
      </div>
      {info && <div className="opt-note">{info}</div>}
      {!multi && sel.nodeIndex != null && routes[0].points && routes[0].points[sel.nodeIndex] && (() => {
        // A picked node (white sphere) edits its own control point: Height = authored
        // rise/sink vs the solved roadbed, applied AFTER grade/budgets (survives them).
        const idx = sel.nodeIndex, pts = routes[0].points, pt = pts[idx];
        return (
          <>
            <div className="opt-note" style={{ marginTop: 4 }}>
              {t("Node {index} of {count} — at {x}, {z}", { index: idx + 1, count: pts.length, x: Math.round(pt.x), z: Math.round(pt.z) })}
            </div>
            <Slider label="Node Height" value={Math.round((pt.y || 0) * 100)} min={-1000} max={1000} unit="cm"
                    onCommit={(x) => { if (B.patchRouteNode) B.patchRouteNode(routes[0].pathId, idx, { y: x / 100 }); force(); }} />
            {/* How far the kit pieces sit INTO the ground around this node, on top of the
                route's Sink — blended to the neighbouring nodes. Negative lifts them. Moves the
                pieces only: the ground and the road's bed stay where they are. */}
            {(routes[0].params || {}).kitId && (
              <Slider label="Node Sink" value={Math.round((pt.sink || 0) * 100)} min={-20} max={20} unit="cm"
                      onCommit={(x) => { if (B.patchRouteNode) B.patchRouteNode(routes[0].pathId, idx, { sink: x / 100 }); force(); }} />
            )}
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
             onChange={(x) => { if (B.setRouteClosed) B.setRouteClosed([routes[0].pathId], x === "Loop"); force(); }} />
      )}
      {/* What the route IS. Road detects stairs and bridges by itself; Stairs and Bridge make the
          whole route one flight or one deck (what the Stairs and Bridge tools draw), so the
          grade and auto-state controls below only apply to a Road. */}
      {routes.every((r) => !r.closed) && (
        <Seg label="Kind" options={["Road", "Stairs", "Bridge"]} value={KIND_LABEL[forced] || "Road"}
             onChange={(x) => patch(x === "Road"
               ? { forceState: null, maxGradePct: 8, autoStairs: true }
               : { forceState: x === "Stairs" ? "stairs" : "bridge", maxGradePct: 0, autoStairs: false, autoBridge: false })} />
      )}
      <Slider label="Width" value={common("widthM") ?? 3} min={1} max={30} unit="m" onCommit={(x) => patch({ widthM: x })} />
      {forced === "stairs" && (
        <Slider label="Step Rise" value={Math.round((common("stepRiseM") ?? 0.17) * 100)} min={5} max={40} unit="cm" onCommit={(x) => patch({ stepRiseM: x / 100 })} />
      )}
      {forced === "bridge" && (
        <Slider label="Pier Spacing" value={common("pierSpacingM") ?? 12} min={2} max={40} unit="m" onCommit={(x) => patch({ pierSpacingM: x })} />
      )}
      {!forced && <Slider label="Max Grade" value={common("maxGradePct") ?? 8} min={0} max={40} unit="%" onCommit={(x) => patch({ maxGradePct: x })} />}
      {!forced && <Slider label="Cut ▸ Fill" value={Math.round((common("cutBias") ?? 0.75) * 100)} min={0} max={100} unit={"% " + t("cut")} onCommit={(x) => patch({ cutBias: x / 100 })} />}
      <Slider label="Surface Height" value={Math.round((common("surfaceOffsetM") ?? -(common("carveDepthM") ?? 0.08)) * 100)} min={-50} max={50} unit="cm" onCommit={(x) => patch({ surfaceOffsetM: x / 100 })} />
      <Slider label="Shoulder" value={common("shoulderM") ?? common("featherM") ?? 2} min={0.5} max={12} unit="m" onCommit={(x) => patch({ shoulderM: x })} />
      <Slider label="End Fade" value={common("endFadeM") ?? 3} min={0} max={20} unit="m" onCommit={(x) => patch({ endFadeM: x })} />
      <Slider label="Sink" value={Math.round((common("sinkM") ?? 0.04) * 100)} min={0} max={30} unit="cm" onCommit={(x) => patch({ sinkM: x / 100 })} />
      {/* Edge blend: a kit's flanks settle onto the ground beside it while the middle stays on
          the smooth bed. Falloff = how far in from each side vertices are affected. */}
      {/* The terrain's material relief (height-map displacement) under the road: Flatten draws
          the ground there as the smooth carved bed — thin stones neither drown in bumps nor hover
          over dips, a strip lies 2 cm over the ground, and a sunk trail reads as worn in. Keep
          leaves the relief as painted (and a strip rides high enough to clear it). */}
      <Seg label="Ground Relief" options={["Flatten", "Keep"]}
           value={common("flattenRelief") === false ? "Keep" : "Flatten"}
           onChange={(x) => patch({ flattenRelief: x === "Flatten" })} />
      {surfMode !== "Texture" && (
        <>
          {/* Ballast trough: the ground dug out under the pieces so a thin slab is never poked
              through by the terrain. Auto digs it only under pieces that are solid seen from
              above — under paving stones with gaps the pit shows and the stones look like they
              hover. */}
          <Seg label="Trough" options={["Auto", "On", "Off"]}
               value={({ on: "On", off: "Off" })[common("troughMode")] || "Auto"}
               onChange={(x) => patch({ troughMode: x.toLowerCase() })} />
          <Seg label="Blend Edges" options={["Off", "On"]} value={common("edgeBlend") ? "On" : "Off"}
               onChange={(x) => patch({ edgeBlend: x === "On" })} />
          {common("edgeBlend") && (
            <Slider label="Edge Falloff" value={Math.round((common("edgeBlendM") ?? 0.6) * 100)} min={10} max={200} unit="cm"
                    onCommit={(x) => patch({ edgeBlendM: x / 100 })} />
          )}
        </>
      )}
      {/* Auto-states, each its own opt-in — see the road tool's field renderers for why
          bridges default off. Their tuning sliders only show while the state is on. */}
      {!forced && (
        <>
          <Seg label="Stairs" options={["Auto", "Off"]} value={common("autoStairs") === false ? "Off" : "Auto"}
               onChange={(x) => patch({ autoStairs: x === "Auto" })} />
          {common("autoStairs") !== false && (
            <Slider label="Step Rise" value={Math.round((common("stepRiseM") ?? 0.17) * 100)} min={10} max={40} unit="cm" onCommit={(x) => patch({ stepRiseM: x / 100 })} />
          )}
          <Seg label="Bridges" options={["Off", "Auto"]} value={common("autoBridge") === true ? "Auto" : "Off"}
               onChange={(x) => patch({ autoBridge: x === "Auto" })} />
          {common("autoBridge") === true && !hasDeckBits(surfMode, common("kitId")) && (
            <div className="opt-note" style={{ color: "var(--warn, #d8a657)" }}>
              {t("No deck geometry — bridges stay off. A deck needs Surface: Mesh or Both and a kit with Bridge bits, or the road would just fly on its texture strip.")}</div>
          )}
          {common("autoBridge") === true && (
            <Slider label="Max Deck" value={common("maxDeckM") ?? 120} min={10} max={300} unit="m" onCommit={(x) => patch({ maxDeckM: x })} />
          )}
        </>
      )}
      <Slider label="Blend" value={common("blendM") ?? 2} min={0} max={10} unit="m" step={0.1} onCommit={(x) => patch({ blendM: x, featherM: x })} />
      <Seg label="Surface" options={["Texture", "Mesh", "Both"]} value={surfMode}
           onChange={(x) => {
             if (x === "Texture") patch({ surface: "texture", kitId: null });
             else if (x === "Mesh") patch({ surface: "mesh", materialId: null });
             else patch({ surface: "both" });
           }} />
      {surfMode !== "Mesh" && <PathMaterialField value={common("materialId")} onChange={(m) => patch({ materialId: m })} />}
      {surfMode !== "Mesh" && (
        <Seg label="Texture As" options={["Paint", "Strip"]}
             value={common("textureAs") === "paint" ? "Paint" : common("textureAs") === "strip" ? "Strip" : (surfMode === "Both" ? "Paint" : "Strip")}
             onChange={(x) => patch({ textureAs: x.toLowerCase() })} />
      )}
      {surfMode !== "Mesh" && (
        <>
        <Seg label="Tex Rotate" options={["0°", "90°", "180°", "270°"]} value={(common("uvRot") || 0) + "°"}
             onChange={(x) => patch({ uvRot: parseInt(x, 10) || 0 })} />
        {/* The PAINTED texture under the route: Follow turns it to run along the trail (and Tex
            Rotate turns it from there); World keeps the terrain's usual world-aligned tiling. */}
        <Seg label="Paint Direction" options={["Follow", "World"]}
             value={common("paintFollows") === false ? "World" : "Follow"}
             onChange={(x) => patch({ paintFollows: x === "Follow" })} />
        </>
      )}
      {surfMode !== "Mesh" && (() => {
        // High Relief on the surface material makes the ground under the strip undulate
        // (GPU displacement), forcing the strip to float that much higher to clear it.
        const mat = common("materialId") && B.getMaterials ? B.getMaterials().find((m) => m.name === common("materialId")) : null;
        return (mat && mat.displacementScale > 0.05)
          ? <div className="opt-note" style={{ color: "var(--warn, #d8a657)" }}>
              {t("This material's Relief is {cm} cm — the strip floats half that to clear the displaced ground. Set Relief near 0 (Assets ▸ material) for a tight-hugging road.", { cm: Math.round(mat.displacementScale * 100) })}</div>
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
  const { t } = useTranslation();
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
    const got = (B.lightInstancesByIds && B.lightInstancesByIds(g.layerId, g.ids)) || [];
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
  const preview = (patch) => { if (B.previewLightTransform) B.previewLightTransform(items, { xform: full(patch) }); };
  const file = (patch) => { if (B.fileLightTransformItems) B.fileLightTransformItems(items, full(patch)); };
  const patchAll = (fn) => { for (const g of groups) if (B.patchLightInstances) B.patchLightInstances(g.layerId, g.ids, fn); };
  const setPivot = (px, py, pz) => { B.setSelectionPivot("light", px, py, pz); force(); };
  const armed = B.isPivotArmed();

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
              title={t("Click here, then click in the viewport to drop the rotation hotspot — selection is kept")}
              onClick={() => { if (B.armObjPivotMove) B.armObjPivotMove(); force(); }}>
        {armed ? t("Click in viewport…") : t("Move hotspot")}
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
      <Slider label="Temp" value={Math.round(mK)} min={1000} max={10000} unit=" K"
              onCommit={(x) => patchAll((c) => { c.temperature = x; })} />
      <ColorPicker label="Tint" value={first.tint || "#ffffff"} onChange={(x) => patchAll((c) => { c.tint = x; })} />
      <Slider label="Range" value={Math.round(mrange)} min={1} max={200} unit="m"
              onCommit={(x) => patchAll((c) => { c.range = x; })} />
      {nArea === 0 && (
        <React.Fragment>
          <SelectOpts label="Flicker" options={flickerOptions()} value={flickerLabel(first.flicker && first.flicker.style)}
                      onChange={(x) => patchAll((c) => { c.flicker = Object.assign({}, c.flicker, { style: flickerId(x) }); })} />
          {first.flicker && first.flicker.style && first.flicker.style !== "off" && (
            <React.Fragment>
              <Slider label="Flicker Amount" value={Math.round(((first.flicker.amount ?? 1)) * 100)} min={0} max={200} unit="%"
                      onCommit={(x) => patchAll((c) => { c.flicker = Object.assign({}, c.flicker, { amount: x / 100 }); })} />
              <Slider label="Flicker Speed" value={Math.round(((first.flicker.speed ?? 1)) * 100)} min={25} max={400} unit="%"
                      onCommit={(x) => patchAll((c) => { c.flicker = Object.assign({}, c.flicker, { speed: x / 100 }); })} />
            </React.Fragment>
          )}
        </React.Fragment>
      )}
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
      {orientable && B.terrainNormal && B.aimFromDir && (
        <button type="button" className="btn sm" style={{ marginTop: 6, width: "100%", justifyContent: "center" }}
                title={t("Point each selected light along the terrain surface normal under it (emit away from the ground)")}
                onClick={() => patchAll((c) => { const aim = B.aimFromDir(B.terrainNormal(c.x, c.z)); c.rotationY = aim.rotationY; c.aimPitch = aim.aimPitch; })}>
          {t("Align aim to surface")}
        </button>
      )}
      {/* Attach now lives in Selection ▸ Attach to Object. Detach stays here (it's the inverse,
          and has no tool) — shown only when the selection is actually attached, under a line
          naming what it rides (or saying the object is gone, when the parent was deleted). */}
      {attach && (() => {
        const parent = B.resolveLightAttach ? B.resolveLightAttach(attach.layerId, attach.instanceId) : null;
        const asset = (parent && parent.assetId && B.objects && B.objects.getAsset) ? B.objects.getAsset(parent.assetId) : null;
        const name = (asset && asset.name) || (parent && parent.assetId) || "";
        return (
          <div style={{ marginTop: 6, fontSize: 11, display: "flex", alignItems: "center", gap: 6,
                        color: parent ? "var(--text-dim)" : "#e8b04a" }}>
            <I.Link />
            <span>{parent ? t("Attached to {name}", { name: name || t("an object") })
                          : t("Attached object is missing — the light stays at its own spot.")}</span>
          </div>
        );
      })()}
      {attach && (
        <button type="button" className="btn sm" style={{ marginTop: 6, width: "100%", justifyContent: "center" }}
                title={t("Detach — the light keeps its own position again")}
                onClick={() => patchAll((c) => { c.attach = null; })}>
          {t("Detach from object")}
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
        <span>{multi ? t("Lights") : t("Light")}</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-faint)" }}>{t("{count} selected", { count: n })}</span>
      </div>
      {body}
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
  const { t } = useTranslation();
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
          <span>{t("Height")}</span>
          {editing
            ? <input className="v-input" autoFocus defaultValue={m} onBlur={commit}
                     onKeyDown={(e) => { if (e.key === "Enter") e.target.blur(); if (e.key === "Escape") setEditing(false); }} />
            : <span className="v" title={t("Click to type a height (snaps to the closest grey)")} onClick={() => setEditing(true)}>{m} m</span>}
        </div>
        <div className="slider world-height-track" ref={ref} onMouseDown={onDown}
             title={t("Paint height: black is the map's Black, white its White")}>
          <div className="thumb" style={{ left: `calc(${pct}% - 1px)` }} />
        </div>
      </div>
    </div>
  );
}

// Sculpt tools by the active terrain layer's blend. A Replace layer holds ABSOLUTE height — the
// compositor swaps the ground below for it — so relative tools (Raise, Lower, Smooth, Ridge…)
// would sculpt the pristine base and wipe everything under the stroke. Replace gets only the
// tools that set a height (Height Brush / Fill + Eyedropper; Flatten-to-height in 3D) and
// Clone. Every other blend is relative, where the absolute height tools make no sense.
const REPLACE_SCULPT = { world: { heightBrush: 1, heightFill: 1, worldPick: 1, stamp: 1 }, view: { flatten: 1, stamp: 1 } };
const HEIGHT_ONLY = { heightBrush: 1, heightFill: 1 };
function useActiveTerrainBlend() {
  const B = window.ALandEditor;
  const subscribe = React.useCallback((cb) => (B && B.layers ? B.layers.subscribe(cb) : () => {}), []);
  const getSnapshot = React.useCallback(() => {
    const snap = B && B.layers ? B.layers.getState() : null;
    const st = snap && snap.stack;
    const l = st && snap.activeId != null ? st.find(snap.activeId) : null;
    if (!l || l.kind !== "terrain" || (st.chunkOf && st.chunkOf(l) !== "terrain")) return null;
    return l.blend || "add";
  }, []);
  return React.useSyncExternalStore(subscribe, getSnapshot);
}
function sculptFilter(sections, world, blend) {
  const replace = blend === "replace";
  const keep = (id) => replace ? !!REPLACE_SCULPT[world ? "world" : "view"][id] : !HEIGHT_ONLY[id];
  return sections.map(sec => sec.id === "sculpt" ? { ...sec, tools: sec.tools.filter(tl => keep(tl.id)) } : sec);
}

function LeftRail({ state, setState }) {
  const { t } = useTranslation();
  const hk = useHotkeys();
  const world = state.workspace === "world";
  const mode = MODES.find(m => m.id === state.mode);
  const blend = useActiveTerrainBlend();
  const rawSections = (world && WORLD_TOOLS[state.mode]) || mode.sections;
  const sections = state.mode === "geom" ? sculptFilter(rawSections, world, blend) : rawSections;
  // A tool the active layer's blend doesn't offer (picked earlier, or by hotkey) falls back to
  // the first one it does.
  const sculptIds = state.mode === "geom" ? sections.flatMap(sec => sec.tools.map(tl => tl.id)) : null;
  const toolOk = !sculptIds || sculptIds.includes(state.tool);
  React.useEffect(() => {
    if (!toolOk && sculptIds && sculptIds.length) setState(s => ({ ...s, tool: sculptIds[0] }));
  }, [toolOk, sculptIds && sculptIds[0]]);
  const collapsed = state.collapsedSections || {};
  const toggleSection = (key) => setState(s => {
    const c = s.collapsedSections || {};
    return { ...s, collapsedSections: { ...c, [key]: !c[key] } };
  });
  return (
    <div className="leftrail">
      <div className="mode-title">
        {mode.icon && I[mode.icon] && React.createElement(I[mode.icon])}
        <span>{t(mode.label)}</span>
      </div>

      {sections.map(sec => {
        const key = (world ? "world." : "") + state.mode + '.' + sec.id;
        const isCollapsed = !!collapsed[key];
        return (
          <div key={sec.id} className="tool-section">
            <div className="head" onClick={() => toggleSection(key)} style={{ cursor: "pointer" }}>
              <span>{t(sec.label)}</span>
              <span className="chev" style={{ transform: isCollapsed ? "rotate(-90deg)" : "rotate(0)" }}><I.Chev /></span>
            </div>
            {!isCollapsed && (
              <div className="tool-grid grid">
                {sec.tools.map(tl => {
                  const Ico = I[tl.icon];
                  return (
                    <button key={tl.id}
                            className={`tool-btn ${state.tool === tl.id ? "active" : ""}`}
                            title={withKey(t(tl.label), "tool." + state.mode + "." + tl.id, hk)}
                            onClick={() => setState(s => ({ ...s, tool: tl.id }))}>
                      <Ico />
                      {tl.hasMore && <span className="corner" />}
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
        {state.mode === "lighting" && LGT_XF_TOOLS[state.tool] && <LightInspector tool={state.tool} />}
        {state.mode === "water" && WTR_XF_TOOLS[state.tool] && <WaterInspector />}
        {state.mode === "paths" && PTH_XF_TOOLS[state.tool] && <RouteInspector />}
        </>}
      </div>
    </div>
  );
}

export { COND_TIME_OPTS, COND_WATER_OPTS, CheckSet, InfoTip, LeftRail, MODES, RangeCond, Seg, SelectOpts, Slider, TOOL_OPTS, WindCond, WORLD_TOOLS, matGrad, snapToGrey, useHeldMods, worldHeightOf, worldRangeOf, worldUsesHeight };
