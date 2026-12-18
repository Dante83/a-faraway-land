/* English strings that come from OUTSIDE the UI files — the editor's engine layer (editor/src) and the
   runtime library (src/js) — and are shown through t() by the panels. They are listed here, as tn()
   markers, so the key extractor (scripts/check-i18n.mjs) can see them and a translator gets them.
   Nothing imports this file: it exists to be read. Keep each group next to the source that makes it,
   and add a line when one of those files gains a message the UI displays. */
import { tn } from "./i18n.js";

export const ENGINE_STRINGS = [
  // layer-bridge/water.js — the snackbar after a long Solve Water (ALandNotify, tr)
  tn("Water solved"), tn("Terrain changed while solving water"), tn("Solve Water again so the rivers fit the new ground."),

  // layer-bridge/boot.js — the loading screen's steps
  tn("Reading project (map.json)"), tn("Reading project file (.aland)"), tn("Loading grid assets"),
  tn("Loading layers (layers.json)"), tn("Loading objects / sounds / cookies"), tn("Recomputing terrain"),

  // bridge/placement.js, bridge/pointer.js — B.hint(), the pill that follows a tool
  tn("Import an object first (Object Library)."), tn("Import a sound clip first (Sound Library)."),
  tn("Select a bed layer first."), tn("Nothing to fill there. Try a looser Tolerance."),
  tn("That saved linked object has no parts left in the library."),
  tn("Attached: the light now rides that object. Detach from the Light panel."),
  tn("Pick a light first, then click the object to attach it to."),

  // audition.js describeBeds() — why a painted bed is silent
  tn("no playlist assigned"), tn("stream has no URL"), tn("playlist is empty"),
  tn("clips missing from the sound library"), tn("not listening"), tn("listener is outside the painted region"),
  tn("audible"),

  // core/lights.js PRESETS
  tn("Candle"), tn("Torch"), tn("Bulb"), tn("Lantern"), tn("Street lamp"), tn("Floodlight"), tn("Moonbeam"),
  tn("Campfire"), tn("Bonfire"), // light preset / flicker style labels (core/lights.js)

  // nav-debug.js — body presets and the capsule's movement state
  tn("Reference (75 kg · 1.75 m)"), tn("Kid (32 kg · 1.30 m)"), tn("Big man (136 kg · 1.90 m)"),
  tn("walk"), tn("swim"), tn("fall"), tn("tumble"), tn("slide"), tn("sit"),

  // bridge/core.js — brush tips
  tn("Round"), tn("Splatter"), tn("Cliff"), tn("Crack"), tn("Procedural"), tn("Imported"),

  // runtime/layers/Operation.js opLabel() — the History panel's rows, one segment at a time
  tn("World paint"), tn("Noise (flattened)"), tn("Shore bake"), tn("Object shaping"), tn("Route carve"),
  tn("Terrain import"), tn("Erosion bake"), tn("Shore material"), tn("Generate"), tn("Remove"),
  tn("Subtract"), tn("Multiply"), tn("Replace"), tn("Cut"), tn("Paste"), tn("Rotate"), tn("Move"),
  tn("Smooth"), tn("Clear"), tn("Fill"), tn("Noise"), tn("Max"), tn("Min"), tn("Add"),
  // Buoyancy tab density chips (src/js/core/buoyancy.js BU.PRESETS)
  tn("Cork"), tn("Hull"), tn("Pine"), tn("Oak"), tn("Ice"), tn("Steel"),
  // Recents list (timeAgo in i18n.js)
  tn("just now"),
  // Built-in layer-stack root names (src/js/runtime/layers/LayerStack.js) — Water, Paths, Navmesh etc. are already UI keys
  tn("Lighting"),
  // Default layer names (Layer.js _defaultName + LayerStack.js defaultStack), shown via layerName() in i18n.js
  tn("Terrain Layer"), tn("Texture Layer"), tn("Object Layer"), tn("Sound Layer"), tn("Ambient Bed"), tn("Water Layer"),
  tn("Paths Layer"), tn("Lighting Layer"), tn("Navmesh Layer"), tn("Base Heightmap"), tn("Rock"), tn("Dirt"), tn("Grass"),
  tn("Walkable"),
];
