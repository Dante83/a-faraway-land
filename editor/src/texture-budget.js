/* texture-budget.js — how big the EDITOR lets textures get on the GPU (classic script).
 *
 * The editor's hard crashes (2026-11-29) were the GPU's allocations overflowing a 24 GB card
 * into system RAM until the kernel killed Firefox. Most of that was object textures at
 * their native size (sunken-shores: 5.1 GB of GLBs; one ship = 20 × 4096² maps ≈ 1.8 GB of
 * VRAM). The editor only needs to show you WHAT is where, so it previews them smaller.
 *
 * Editor only: compiled worlds never load this file, so the runtime code it steers
 * (ObjectLibrary, MaterialLibrary) behaves exactly as before there. Compile Land reads the
 * original files from disk and is unaffected; Save swaps the originals back in before any
 * re-export (ALand.runtime.withFullTextures).
 *
 *   mode      objects  terrain colour/normal/ORM
 *   preview     512        1024
 *   balanced   1024        2048
 *   full        —           —   (as before)
 *
 * Sun shadows are deliberately NOT touched: half-float moments (window.ALAND_CSM_STORAGE =
 * 'half', ≈ −650 MB) are still unreviewed for acne on the worlds that matter (core/csm.js).
 *
 * Stored in localStorage['aland.editorTextures']; read at load, so a change needs a reload.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined') return;
  var MODES = {
    preview:  {objectCap: 512,  terrainCap: 1024},
    balanced: {objectCap: 1024, terrainCap: 2048},
    full:     {objectCap: 0,    terrainCap: 0}
  };
  var KEY = 'aland.editorTextures';
  var mode = 'preview';
  try { var m = localStorage.getItem(KEY); if (m && MODES[m]) mode = m; } catch (e) { /* private mode */ }
  var cfg = MODES[mode];
  window.ALandTextureBudget = {
    mode: mode,
    modes: Object.keys(MODES),
    objectCap: cfg.objectCap,
    terrainCap: cfg.terrainCap,
    set: function (m) {
      if (!MODES[m]) return false;
      try { localStorage.setItem(KEY, m); } catch (e) { return false; }
      return true;   // takes effect on reload
    }
  };
})();
