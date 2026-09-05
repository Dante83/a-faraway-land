# a-land v0.1.0 — Plan of Action

## Overview

a-land is an A-Frame terrain library with a **hybrid two-toolchain layout**:

- **Runtime + core** authored as plain JS under `src/js/` and concat-built to `dist/a-land.v0.1.0.js` via `src/python/make-combined.py`. Matches the sibling-project toolchain (a-starry-sky, a-water). Consumed via `<script src="dist/a-land.v0.1.0.js">` after A-Frame — no npm at use-site.
- **Editor** is a standalone pnpm/Vite app at `editor/`, wrapped in Electron for cross-platform desktop packaging in Phase F.

The runtime is a local "pull server": it reads `map.json`, then streams heightmap tiles, mask tiles, and PBR materials by camera distance, loading and unloading as needed.

**v0.1.0 targets desktop web only.** Forward renderer. Flat world.

## Repo shape

```
a-faraway-land/
  src/
    js/                       ← runtime + core, sibling-style plain JS
      ALand.js                ← namespace root, defines window.ALand
      runtime/
        components/land-terrain.js
        primitives/a-land-terrain.js
      core/                   ← Phase B: schema, tile math, custom-mip, history
    glsl/                     ← Phase D: terrain shader sources
    native/                   ← Future: WASM modules (accelerated mip gen, erosion,
                                   sandboxed scripting runtime, etc.) — empty for now
    python/
      make-combined.py        ← concatenates src/js/ → dist/a-land.vX.Y.Z.js
      create-shader.py        ← Phase D: YAML-driven GLSL → JS stamper
      shader-file-structure.yaml
  dist/
    a-land.v0.1.0.js          ← built bundle, <script>-include in consumer HTML
  editor/                     ← standalone pnpm/Vite app (Electron shell in Phase F)
  examples/
    hello-world/index.html    ← plain HTML loading A-Frame + dist/ via <script>
```

Tooling: **runtime + core** = plain JS, no bundler, python concat build. **Editor** = pnpm + Vite (Electron in Phase F). Consumer HTML loads A-Frame then `dist/a-land.vX.Y.Z.js` via plain `<script>` tags — no module loader needed at use-site.

## Runtime

### World coordinates and camera-driven streaming

The land **is** the world coordinate frame, not an object placed within it. `<a-land-terrain>` sits at the scene origin and represents the entire (eventually) world. The user's position in the world is the **A-Frame camera position** — moving the camera moves the user through the terrain.

Consequence: the `position` attribute on `<a-land-terrain>` is normally omitted (or `0 0 0`). Setting it would offset the entire world relative to the scene root, which is rarely what you want. Movement happens via the camera/rig, not by translating the terrain entity.

Tile streaming is **camera-driven**: each tick, the bucket-hashed grid reads the camera's world-space XZ, computes which tiles fall into which LOD distance band, and loads/unloads accordingly. Painted material/heightmap data streams in as the user moves through it — "we just get textures that paint onto it as we go."

**Bounds in v0.1.0:** the world is finite — `map.json`'s `bounds.size` defines the painted region. Outside the painted bounds the terrain is flat at a default height (exact behaviour TBD — flat-plane fallback vs. clamp-to-edge vs. fade-out — pick during Phase C eye-testing).

**Future: extended/infinite worlds.** Later versions may extend beyond the painted bounds via:

- **Wrap** — tiles tile periodically beyond `bounds`
- **Procedural extension** — heightmap synthesised from a noise field where no painted data exists
- **Streaming chains** — adjacent `map.json` files chained together as the user moves out of one painted region into another

None of this is built in v0.1; it's a forward-looking note so the v0.1 design doesn't paint into a corner. The bucket-hash and the per-tile lookup table naturally accommodate any of the above — a "missing tile" is just a different load path, not a different geometry path.

### Geometry
Grid of CDLOD patches over a flat plane. One reusable 32×32 patch mesh; vertex shader handles morph factor + height displacement. CDLOD's morph eliminates T-junctions; 1-cell skirts as a safety net for async tile loads.

### Tile management — bucket-hashed grid
Tiles live in a hash keyed by `(lod, x, y)`. Each frame, for each LOD level, walk the band of tiles around the camera within that LOD's distance range and ensure they're loaded; tiles outside any range are evicted to an LRU cache. Square grid means no KD-tree — straight range queries on integer tile coords, O(small) per frame.

Distance bands:

- Bucket 0 (closest): LOD 0 (highest detail)
- Bucket 1: LOD 1
- ...
- Bucket N (farthest): LOD N (lowest detail)

A tile's bucket determines its LOD *and* its load priority.

### Streaming — progressive per-LOD

**Each LOD level is a separately downloadable file. No in-file mip chains.** The LOD pyramid *is* the mip system; an in-file mip chain on top of it would waste bandwidth on resolutions the runtime would never sample. KTX2 files contain a single base level per tile.

**Bake time vs runtime:**

- **Bake time (editor):** the full LOD pyramid is generated by `core`'s mip-generator using algorithm-per-layer-kind (heightmap = bilinear or max-pool; splatmap = max-channel-renormalize; index map = nearest-dominant). Each LOD level lands as a separate set of single-resolution tile files. This is the differentiator — nobody else in the three.js ecosystem does it correctly.
- **Runtime:** the renderer just samples whichever LOD level is currently loaded for each tile. No in-shader or runtime mip generation. Trilinear-equivalent smoothness between adjacent LOD tiles comes from cross-fade during LOD transition, not from per-tile mip chains.

**Progressive enhancement loop:**

1. **Coarse base always available.** When entering a new region, the *highest* LOD numbers (lowest detail, biggest world-area coverage) load first. The user always sees *something* immediately, even if low-fidelity.
2. **Distance-driven priority queue.** Tiles in the closest bucket get highest priority for upgrading to their target LOD. Mid-distance next. Far horizon stays at base unless idle bandwidth permits.
3. **Motion-modulated.** Fast camera motion suppresses high-detail loads — the user will be past that tile before the 8K texture decodes. Stationary camera = load everything visible at full detail ("arrived at endpoint" pattern).
4. **Bandwidth budget.** Configurable max concurrent downloads (default ~4–6). Idle slots fill from lower-priority queue items.

**Transport:** HTTP `fetch()` against tile URLs from `map.json`. LRU cache evicts tiles outside any active bucket band. Async load. Alpha fade-in to mask pop on arrival; cross-fade on LOD upgrade.

### Shading
**Raw GLSL throughout**, built via the smuggled `create-shader.py` YAML pipeline (consistent with a-starry-sky / a-water). Either a full custom PBR shader or `MeshStandardMaterial` extended via `onBeforeCompile` string-replacement against shader chunks — pick after spiking both in Phase D. RGBA splatmap + `DataArrayTexture` for 4-layer PBR (albedo / normal / ORM). Height-blend between layers (cheap, big visual win). Triplanar gated behind a quality flag (default on for desktop). Normals derived in the shader via Sobel on the heightmap — no CPU normal pass.

## Editor

Two modes (tabs):

- **Paint** — brush heights + masks on a live preview rendered by the same `runtime` package (dogfooding)
- **Import** — drag a heightmap in, becomes a stamp/stencil you paint down

Bake button runs `core`'s tiler over live state, emits the file tree below. Filesystem via Electron main-process API.

## Bake output

```
my-world/
  map.json
  tiles/
    height/{lod}/{x}_{y}.png      ← PNG16
    mask_0/{lod}/{x}_{y}.ktx2     ← UASTC, RGBA = 4 layers, custom mips
  materials/
    grass/{albedo,normal,orm}.ktx2
    rock/{albedo,normal,orm}.ktx2
    ...
```

## `map.json`

Structurally inspired by Cesium `tileset.json` + Mapbox `style.json`. **Versioned and additive — first-class fields, no `extensions` namespace.**

```json
{
  "version": "0.1.0",
  "bounds": { "size": [4096, 4096], "verticalRange": [0, 256] },
  "sources": {
    "height": { "type": "heightmap-png16", "url": "tiles/height/{lod}/{x}_{y}.png",
                "tileSize": 256, "maxLod": 6 },
    "mask_0": { "type": "splatmap-rgba",   "url": "tiles/mask_0/{lod}/{x}_{y}.ktx2",
                "tileSize": 256, "maxLod": 6 }
  },
  "materials": [
    { "name": "grass", "albedo": "materials/grass/albedo.ktx2",
      "normal": "materials/grass/normal.ktx2", "orm": "materials/grass/orm.ktx2",
      "tiling": 4.0, "heightBlend": 0.3 }
  ],
  "layers": [
    { "source": "mask_0",
      "channelMap": { "r": "grass", "g": "rock", "b": "dirt", "a": "sand" } }
  ]
}
```

### Versioning policy

- The format is **additive**: new versions add new top-level fields; existing fields keep their semantics.
- A map with `version > runtime.version` loads but **emits a console warning** listing unknown fields — the runtime renders what it understands and ignores the rest.
- A map with `version <= runtime.version` loads silently.
- Users are expected to keep editor and runtime versions in sync; the warning is the safety net when they don't.

Future first-class fields (planned, not implemented in v0.1):

- `objects` — placed meshes with their own LOD pyramids
- `lighting` — baked AO / GI, programmable lights, lightmaps
- `simulation` — erosion, weathering, weather, water flow
- `nodeTextures` — moss-on-rocks-by-sunlight style derived textures
- `vegetation` — mesh-on-mesh growth (grass / trees / etc.)
- `physics` — collider hints, friction zones
- `scripts` — LSL-style sandboxed user scripts attached to objects/regions
- `dsl` — output of a future authoring DSL that compiles to (or alongside) `map.json`

## The differentiated piece

`core`'s **custom mask-mip generator**. Nobody in the three.js ecosystem ships this — they all reinvent it badly (bilinear-averaged masks → muddy distant terrain). We do it right once: max-channel + renormalize for weight splatmaps, nearest-dominant for any index maps. Reusable utility even outside this project.

## Architectural commitments (cross-cutting)

These shape the design from Phase A onward — not retrofits.

### History and undo/redo — per image

The editor is fundamentally a **drawing application** (terrain instead of canvas), so history is first-class. Each editable image — heightmap, each splat mask, each future mask type — owns its **own** undo/redo stack. Undoing on the heightmap does not unstroke a brush on a splat mask.

**Pattern: Command + before/after bbox patches.**

- Every paint operation goes through a `PaintCommand` interface: `apply(image)` records the bounding-box patch of pixels touched and stores both the *before* and *after* pixel data for that bbox.
- Per image: `image.history = { undo: [...], redo: [...] }`. Undo pops the top command, restores `before`, pushes onto `redo`. Redo is the mirror.
- Memory budget: for small brushes the bbox is tiny; for full-image operations (e.g., a "fill") store a snapshot. Capped LRU per image (configurable, default ~100 commands).
- Scaffolded in **`@a-land/core` during Phase B** as `PaintCommand` + `History` primitives. No paint commands exist yet — the API surface freezes early so Phase E's paint mode builds on it instead of inventing it.

**Deferred to Phase E (or later):** session-level history with named checkpoints across all images (save world state, return to it later). Per-image stacks compose into this trivially if we want it.

### Future-proofing: DSL + sandboxed scripting

a-land will eventually need two distinct things:

1. **A declarative DSL** — a higher-level authoring language for describing terrain features, weather, derived-texture node graphs, etc. Compiles down to `map.json` (and possibly script files). The DSL is an *authoring layer*, not a runtime concept.
2. **A LSL-style sandboxed scripting layer** — users attach scripts to objects/regions that mutate "reality" inside the world (move things, react to events, drive animations) but cannot escape the sandbox. No host filesystem, no network, no DOM access, no `eval` against host. The world is the only surface a script can touch.

**Design hooks placed now so Phase ∞ doesn't require a rewrite:**

- **`map.json` is versioned + additive.** When DSL output and scripts arrive they become new top-level fields (`dsl`, `scripts`, ...); older runtimes warn and ignore them. Already the format's stated policy — now explicitly extended to scripting.
- **Single "world authority" mutation API in `runtime`.** Anything that changes scene state (height at a point, material parameter, light intensity, object position) goes through one well-defined surface. Scripts hook here later; the streaming layer and editor preview already use it. Avoids the retrofit pain of "your scripts can mutate the world but only through these 5 hacky escape hatches."
- **No "static world" assumptions in the streaming/shading path.** Tiles can be invalidated and re-streamed at any time; the custom-mip generator can run on partial regions; the bucket-hash store accepts mid-session changes. Needed *anyway* for live editor preview, also opens the door for runtime mutation.

**Sandboxing approach (v0.3+ when scripting actually lands):**

- Run user scripts in a **dedicated Web Worker** (already DOM-isolated).
- Inside that worker, run scripts in a **capability-filtered runtime** — likely **QuickJS or Boa compiled to WASM**, so we control the entire global object (no `fetch`, no `XMLHttpRequest`, no `crypto`, no host `eval`).
- The script's only I/O is a typed message API to the world-authority on the main thread.
- Alternative: ship a small custom interpreter for a purpose-built DSL — slower to build, safest possible sandbox.

None of the sandbox is built in v0.1.0 — but the world-authority API and the additive `map.json` schema make sure when we *do* build it, we're not paying a tax for not having planned ahead.

### Inter-component integration

a-land is designed to live in a scene alongside other a-\* components (a-starry-sky, a-water, future siblings). They must combine cleanly: each holds its own state, but reads from siblings when present so they render coherently together — shared fog, consistent lighting, no double-rendered atmosphere, no conflicting sky.

**Mechanism (matches the a-starry-sky pattern):**

- Each component's wrapper instance exposes a public `api` property on the component itself. Siblings reach in via `sceneEl.components['land-terrain'].api?.getHeightAt(x, z)` etc. — same shape a-starry-sky uses with `SkyDirector`.
- All sibling lookups are **optional and null-safe** — a-land works standalone. If a sibling isn't present, fall back to sensible defaults (uniform sun, no atmospheric fog, no water-tinting of rock).
- **Scaffolded from Phase A:** `land-terrain`'s `init()` declares its `api` object up front (with stub implementations) so the surface exists from day one. See `src/js/runtime/components/land-terrain.js`.

**a-land owns its entire render path.**

- Custom terrain PBR shader (raw GLSL via `create-shader.py`). a-land owns fog, sun lighting, ambient, atmospheric attenuation — does not rely on three.js / A-Frame defaults for anything inside the world we want to control.
- Terrain shader exposes **string-replaceable injection points** (e.g., `// @inject:atmosphericFog`, `// @inject:waterClamp`) so siblings can substitute their own GLSL at registration time. Pattern is similar to three.js's `onBeforeCompile` chunk replacement, but on our own well-controlled shader.

**Material extensions are first-class.**

- a-land publishes reusable shader-chunk extensions (custom-mip mask sampling, height-blend splatmap blending) that other a-\* components can borrow and apply to their own materials.
- Conversely, a-land's terrain material accepts extensions from siblings — a-starry-sky can register an atmospheric-fog chunk that a-land's terrain shader auto-incorporates when a-starry-sky is present in the same scene.

**Phase implications:**

- Phase A: `api` surface scaffolded on the wrapper component (done).
- Phase B: `core` exposes a registry for siblings to publish material-extension chunks; defines the injection-point naming convention.
- Phase D: terrain shader uses the `// @inject:foo` convention from day one, even if no chunks are injected initially.

## Phasing

| Phase | Scope |
|---|---|
| A | Hybrid scaffold: sibling-style `src/js/` + python concat build → `dist/`, standalone Vite editor, hello-world script-tag example. **Done.** |
| B | `core`: map-file schema + validator, tile math, custom-mip utility, `PaintCommand` + per-image `History` primitives, world-authority mutation API surface, material-extensions registry. **Done.** |
| C | `runtime` MVP: CDLOD patch geometry with 1-cell skirts, bucket-hashed streaming with bounds filter + failed-fetch negative cache, edge-aligned heightmap bake, single-layer Lambert shading with Sobel normals, TerrainDirector wiring world-authority + api surface. **Done.** (CDLOD vertex-shader morph + LOD cross-fade deferred to D — folds naturally into the shader work.) |
| D | `runtime` shading: splatmap + DataArrayTexture + height-blend, custom-mip generator wired into bake pipeline, PBR materials, atmospheric-fog injection point. **Plus CDLOD vertex-shader morph + LOD cross-fade rolled in from C.2.** |
| E | `editor` MVP: paint mode (history-backed) + import-stamp mode + bake |
| F | Electron shell, packaging for Linux / Win / Mac, polish |

## Deferred

- Hex-tile / stochastic detiling (v0.2)
- More than 4 mask layers (revisit on need)
- WebGPU port (shader written portably for mechanical port)
- Mobile / WebXR (v0.2+)
- Triplanar-on-by-default vs flag (eye-test decision after Phase D)
- Session-level history (named checkpoints across all images) — per-image stacks compose into this when wanted
- Sandboxed scripting runtime (v0.3+: worker + QuickJS/Boa-in-WASM, capability-filtered)
- DSL authoring layer (v0.3+: compiles down to `map.json`)
- Baked mean-wind field, one steady solve per wind direction, sampled at runtime in place of
  `WindField.shelterAt`'s analytic terrain response — buys wakes, recirculation and two-way
  coupling that a procedural field cannot express. Same shape as the insolation bake. Rationale
  and measured costs in `WIND.md`; the socket is already cut, so this is additive.

## Smuggled from siblings

From `../A-Starry-Sky/src/python/` (also mirrored in `../a-water` and `../A-Terra-Incognito`):

- **`make-combined.py`** — adapted into `src/python/`. Concatenates `src/js/*` (in declared load order, `ALand.js` first) into `dist/a-land.v0.1.0.js`. Terser/minification stripped for v0.1; re-add in Phase F. Run as `python3 make-combined.py` from inside `src/python/`.
- **`create-shader.py`** — verbatim copy in `src/python/`. YAML-driven watcher that stamps GLSL vertex+fragment files into JS templates via `ConvertGLSLToStringArray`. Activated in Phase D when terrain shaders arrive; `shader-file-structure.yaml` is currently an empty stub.

To port later (algorithm, not file):

- **`star-mapper/bucket_grid.py`** — drop the galactic-coord math + sphere wrap; the `(x, y) → bucket_id` hash and 3×3 neighborhood walk are directly portable for terrain tile streaming (Phase C).

## Prior iteration: A-Terra-Incognito — scouted

`../A-Terra-Incognito/` is a prior take on this same project. **Decision: scouted once, building fresh.** The code is half-finished and riddled with syntax errors — treat it as pseudocode-with-typos.

**Borrow (the shape):**
- A-Frame primitive (`<a-world>`) + wrapper component + Director orchestrator split — clean idiom, matches a-starry-sky.
- Web Worker with **transferable typed arrays** for tile data (zero-copy main-thread ↔ worker).
- `region.json` (their early sketch of our `map.json`) — name aside, similar concept.
- Flask backend's path-traversal safety pattern (`is_relative_to(root_dir)` on every endpoint) translates directly to Electron IPC handlers.

**Avoid (the flesh):**
- `TerrainTile.js`'s manual per-edge LOD stitching with `top/right/bottom/left` flags + inline triangle math. Outdated; CDLOD morphing eliminates it.
- Two separate workers (Cartographer + Fetcher). One fetcher worker is sufficient for v0.1.
- Pre-allocated giant heightmap buffer (`Float16Array(2359296 * 8)`) baking in fixed world size. Allocate per-tile, upload into `DataArrayTexture`.
- `(i + 4 * Math.random()) % 20` modulo-random throttling. Use time/event-based scheduling.

## References

- CDLOD paper: https://aggrobird.com/files/cdlod_latest.pdf
- `felixpalmer/lod-terrain`: https://github.com/felixpalmer/lod-terrain
- `@interverse/three-terrain-lod` (TSL-based, current): https://www.npmjs.com/package/@interverse/three-terrain-lod
- `three-hex-tiling` (for v0.2 detiling): https://github.com/Ameobea/three-hex-tiling
- Mikkelsen hex-tiling paper: https://jcgt.org/published/0011/03/05/paper-lowres.pdf
- Mishkinis advanced terrain splatting (height-blend): https://www.gamedeveloper.com/programming/advanced-terrain-texture-splatting
- Cesium 3D Tiles spec: https://github.com/CesiumGS/3d-tiles
- Mapbox style spec: https://docs.mapbox.com/style-spec/reference/schema/
- KTX2 / Basis: https://github.com/BinomialLLC/basis_universal
- three.js TSL docs: https://threejs.org/docs/pages/TSL.html
