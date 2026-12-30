**Version 0.1.2**

**Windows**

* Cut every shader to **16 textures or fewer**. Browsers on Windows allow 16 per shader whatever
  the GPU, and the terrain wanted 25, so the ground could not draw there. The small maps
  (footprints, water, sky reflection, trails, moving shadows) now share two texture atlases
  (`FieldAtlas.js`), and splat weights and material ids share one array. The READMEs no longer
  ask for 32 texture units. Tested against a simulated 16-texture limit, not yet on Windows.
* On a 16-texture device, **some placed lights lose their shadow or cookie** when there are more
  than fit: 4 in total, 2 under a-starry-sky's clouds, fewer with the torch lit. The console says
  so once. Devices with 32 are not affected.
* A page that loads the source files one by one must now load `runtime/shading/FieldAtlas.js`
  before `TerrainMaterial.js`. The `dist` builds already include it.
* `test-sampler-budget` now fails above 16, and checks the worst case: fog, clouds, a torch, an
  area light and an object with every map.

**Version 0.1.1**

**Terrain and water**

* Fixed **Solve Water deleting strokes painted on the Channels layer**. Each solve now replaces
  only its own carve, and your strokes are kept in their own layer, **Channels (painted)**,
  under the new carve. The same goes for a layer that Channels was merged into.

**Walking on railways and bridges**

* Fixed walkers **popping up onto the rails** of a railway. An object or route kit now carries a
  body only where its surface is broad enough to stand on; slopes, stairs and deck edges
  carry as before, and a foot can still rest on a rail. The avatar must pass its support radius
  (`supportM`) to `getGroundAt`, so this needs an a-loveable-avatar version that does.
* Fixed walkers standing on the **underside of a kit bridge** when its deck was a little above
  step height.

**Footprints**

* Fixed a visitor sometimes leaving **two prints for one footstep**. The avatar was sending both, so the
  fix is in a-loveable-avatar and needs a version that has it; nothing changed here.

**Sun shadows**

* Fixed terrain that should cast a shadow being skipped when the sun is exactly on the horizon.

**Tests and checks**

* Fixed `check-bridge-parts` failing 5 checks over an undeclared road-change flag. The editor
  behaves the same.
* Added checks for painted Channels strokes, rail heads, kit bridge undersides and the sun on
  the horizon.
* The build now stamps `version.txt` into `ALand.VERSION`, the editor's `package.json` and the
  READMEs' script tags, so a release is one edit and one rebuild.


**Version 0.1.0**

**The editor: projects and workspace**

* Added the **Start Page** with recent projects, **Browse...** for a project anywhere on disk
  (a folder picker with Up and Home), and import-from-folder.
* Added **New Project** with World Width and Depth, Highest and Lowest possible elevation and
  a Starting elevation (the seabed floor). New worlds are flat and scaffolded by
  `new-world.sh`, which writes the 4095 tiles of an 8192 m world in about 4 s because every
  tile is identical.
* Added the **`.aland` project file**: `<name>/<name>.aland` is the document and the folder is
  the container. It stores identity, `formatVersion`, small per-project settings (water,
  insolation, bakes, sea level, loading image) and a session cursor. Layers, binaries and
  `map.json` stay separate, and a folder with only a `map.json` still opens.
* Added **Project Properties** for name, sea level, the elevation envelope and a loading-screen
  image.
* Split **Project Properties** into **General** and **Loading screen** tabs, saved together by
  one Apply.
* Added **Terms of use** and **credits** to the loading screen: plain-text terms behind a link
  under Enter, either as a notice or behind an **I agree** tick (remembered in one cookie
  holding the SHA-256 of the terms, so a revisit or another page isn't asked again until the
  terms change), and a **Show credits** toggle with hand-written lines (For, Name, Link) for people
  no library knows about. Saved as `settings.legal` in the `.aland`.
* Added **previews to the credits**: a small picture of every credited model, terrain material
  and light cookie, and a play button for every credited sound. Pictures are drawn in the page
  from what the world has already loaded, so a build carries no extra files for them.
* Added **project links** at the end of the credits (a-faraway-land, a-water, echo-engine,
  A-Starry-Sky, and a-loveable-avatar when its badge is on).
* Added **project display names**: the `.aland` name is shown in the title bar and the tab
  title, while the folder and file keep their slug.
* Added a **start camera**: the scene opens over the centre of the world, and the `.aland`
  session remembers where you left the camera (restored only if it is intact and inside the
  world).
* Added a **loading screen** with real boot-step progress (map, grid, layers, manifests,
  recompute) and a clear "Project failed to load" state.
* Made **sea level a project setting**, applied live, and added a viewport **Display water**
  toggle, remembered per project.
* Split the vertical range in two: `bounds.heightEncoding` is the immutable decode envelope
  and `bounds.verticalRange` is only an authoring clamp, so changing the range never
  amplifies existing terrain.
* Made projects live outside the repo (`~/Documents/webland/a-faraway-project/` by default,
  `ALAND_PROJECTS_ROOT` to move it), selected with `?project=`.
* Fixed Compile Land ignoring the bake panel's settings after a reload: bake settings now
  persist in the `.aland` file.

**Terrain sculpting and brushes**

* Added the **Raise, Lower, Smooth, Flatten, Ridge, Erode, Noise and Clone** brushes. Every
  stroke is an edit to the active terrain layer, never a permanent change to the world.
* Added shared **Size, Strength, Flow and Brush tip** controls. Strength is absolute metres
  per dab on a log curve, and Size is a log slider up to the size of the world.
* Added **Flatten** targets: a picked height (Shift-click the ground or use the eyedropper),
  a typed level in metres, or a direction.
* Added **Clone** in the style of PSP: the offset is fixed at the first dab and the source
  travels with the brush. Strokes record `cloneOffset` and replay from a frozen pre-op
  source, so clones survive a refold or reload.
* Added the **Erode brush** with Sediment and Iterations, moving only terrain steeper than
  the rest angle. Shift deposits instead.
* Added the **Noise brush** with Frequency, Octaves and Seed. The same seed makes the same
  bumps, and Shift subtracts them.
* Added **brush tips** with Hardness, Squareness, Rotation and Rotation Jitter. Procedural
  tips and the built-in Splatter, Cliff and Crack image tips pack a smooth ramp across the
  colour channels, so falloff has no 8-bit steps.
* Added **import and delete of your own greyscale tips**, saved with the project so a stroke
  looks the same after a reload. Strokes that used a deleted tip fall back to Round.
* Added **Shift as the one alternate action** across the editor (invert, subtract, deposit,
  empty the bucket, pick a source). Ctrl is used only where Shift is taken, and Alt is only
  an alias.
* Fixed **sculpting from far away**. The height journal is now dense, copy-on-write Float64
  tiles and dabs are spaced at 10% of the diameter. A 40-dab macro stroke on a 4 km world
  went from 5.8 s and 976 MB to 0.9 s and 124 MB, where it used to tear the ground and could
  crash the tab.
* Fixed terrain tears and spikes from smooth strokes that journalled non-resident tiles off
  the coarse pyramid.
* Labelled brush sizes in metres rather than pixels.

**Noise generator, erosion and layer operations**

* Added **Noise layers**: a normal terrain layer holding one live generator, so you keep
  editing its sliders until it looks right.
* Added **11 landscape archetypes**: sand dunes, rolling hills, mountains, mesas, canyons,
  karst, badlands, glacial valleys, volcanic field, terraces and stratovolcano, each with its
  own metre-scale sliders (wavelength, relief, ridge sharpness, plateau area...).
* Added a **GPU fast path** (`NoiseGenGPU`) with the CPU `NoiseField` as the authoritative
  fallback. Output is world-space per texel, so it is seam-free, and drags preview at a
  reduced resolution.
* Added **Flatten** for a noise layer, turning the live generator into a normal baked layer.
  Undo restores the generator.
* Added **Erosion bake...** with Rain, Strength, Depth, Valley carve (metres), Talus angle,
  Thermal passes, Seed and Resolution. It combines a hydraulic droplet pass, 8-neighbour
  thermal erosion and a stream-power valley carve, and runs in a worker with real progress.
  The algorithms are reimplemented from the maths.
* Added **Smooth...**, **Clear** and **Shore bake...** to the layer menu.
* Added **Raise / Lower...**, a popover that offsets a layer only where it has drawing, with
  a Cutoff and an inward Feather. It is one undo step, so an imported heightmap that came in
  too high can be sunk.
* Fixed cliffs and pits (-200 m) around edits after the first Bake or Compile, caused by a
  zero-filled coarse pristine derive.

**Selection tools and transforms**

* Added **Marquee and Lasso** selection with Feather and Smooth. Shift adds, Ctrl subtracts,
  Esc clears, and brushes, fills and transforms stay inside the selection.
* Added **Move, Rotate and Scale Selection** for terrain and paint, with Duplicate where it
  applies. An empty selection means select-all.
* Made transforms **layer-scoped**: they edit the active layer's own surface rather than the
  composite, so hiding a layer no longer reveals phantom heights.
* Added an **edge rule**: ground moved off the edge of the world holds its border value for
  8 m and fades over the next 16 m, so nudges are seamless.
* Added **per-axis Scale** (XYZ, XZ, X, Z and Y for terrain; XZ, X and Z for paint), and a
  tent filter for scale-down so shrinking no longer cross-hatches.
* Added a **Pivot: Center | Cursor** option, an amber pivot cursor dropped with Shift-click,
  and rotation that snaps to Angle Step and Start.
* Added **Cut, Copy and Paste** for selections: geometry carries paint along, paint copies
  move coverage, and Objects mode copies objects.
* Fixed the **last texel row and column** of the world never being recorded, which left walls
  along the far edges.

**Texture painting and materials**

* Added a **texture paint panel** with Brush, Bucket, Eraser and Blur.
* Added **8 materials per texel**. The splat keeps its 8-weight byte format and index tiles
  (`splatIdx`, `splatIdx2`) carry the material id per slot, so there is no longer an
  8-textures-per-map cap. Index bytes are never filtered: bilinear sampling, LOD morph and
  coarse downsampling merge by material id.
* Added the **Paint Bucket** with Solid, Gradient (linear or radial) and Pattern (noise or a
  tiled brush tip) fills and All, Contiguous and Similar regions with Tolerance and Sample
  (Layer or All). The region is decided once at click time and frozen as a grid asset, and
  fills honour the selection.
* Added a **GPU splat compositor and GPU masks** with live auto-texture, so painting goes
  through op-log coverage with no GPU readback.
* Added **material import** with PBR slots, normal and ORM settings, live previews and
  starter materials in every new project. The material editor also sets sound and movement
  per material.
* Added **per-material height blending** (on by default at 0.3 when a material has a height
  map) and **per-material Relief in metres**.
* Added **anisotropy up to the GPU maximum** (it was capped at 8) and a resettle gate that
  defers texture refolds while tiles are still streaming.
* Made the **height mask** slider work in metres of the project's authoring range.
* Fixed per-layer tiling overriding the material's own Tiling, and fixed blurry textures, lost
  edits and binary blending.
* Added **editor view modes**: Wire, Solid (red clay), Texture (unlit albedo) and Preview.
* Added a **Stochastic tiling** switch per material. On (the default) hides the repeat on natural
  ground; off tiles the texture plainly, for patterns that must line up, such as bricks, paving
  and floor tiles.

**Layers, folders and blend modes**

* Added **layers** as event-sourced op logs with a per-layer undo stack, starting from a new
  project's Sculpt and Base Heightmap terrain layers.
* Added the **Add, Replace, Raise only and Lower only** blend modes and a 0-100% Opacity.
* Added **folders** with Compose: Pass through or Isolate. A folder with a mask always
  isolates.
* Added layer rows you can rename (double-click), reorder (drag) and open (double-click a
  texture layer for its material). Delete, duplicate and move take the whole subtree.
* Added **live layer thumbnails** and a right panel that separates the layer list from a
  scrolling Properties pane.
* Added **incremental recompute** with a cache, scoping, append and undo checkpoints.
* Fixed hidden folders still shipping: Compile honours a layer's own eye and its ancestors'.

**Masks and the mask library**

* Added **layer and folder masks**, drawn in red where painted.
* Added a **mask library** (Edit > Mask Library...): saved masks are linked, so editing one
  updates everything that uses it, and **Make unique** forks it. Masks persist in a
  `masks.json` sidecar.
* Added **mask generator steps** (Noise, Height, Slope, Aspect, Curvature, Insolation, Wind
  exposure, Shoreline, Below water and Solid fill) combined with add, subtract, multiply,
  max, min or set, with amount, levels and invert. Paint goes on top and every step stays
  editable.
* Added a **Stale** marker on generators that read the terrain, which are snapshotted when
  added. Noise generators stay live.
* Added **painting masks in 3D and in the World workspace** with a rubylith overlay, Brush,
  Fill, Eraser and Marquee/Lasso, and Ctrl+Z that hits the mask.

**World painter workspace**

* Added a **World workspace**: a black and white painter at 4 m per cell (up to 2048 x 2048)
  for painting continents rather than hills, across terrain, texture, ambience and masks.
* Added the world tools: Raise, Lower, Smooth, Flatten, Noise, Height Brush, Height Fill and
  Eyedropper, plus Brush, Bucket, Eraser and Blur for paint.
* Added **push-on-leave**: leaving the workspace files one op per painted layer in a single
  undo group.
* Added a **minimap** that max-pools thin strokes and shows routes.
* Read world heights from the **pinned coarse pyramid**, because sampling the uniform grid
  took about five minutes.

**Undo, redo and history**

* Added a **fast undo path**: byte-revert of the freshest stroke, boundary checkpoints, and an
  off-thread replay worker. With 150 strokes, undo went from about 18 s per press to 0.15 s,
  and long undos show a progress overlay instead of tripping Firefox's "page unresponsive".
* Added **undo routing** by priority (World workspace, mask, active layer, global history).
* Added a **History panel** and a configurable **undo limit** (default 200) in the status bar.
* Fixed **cross-layer undo groups**, so undoing a tree no longer leaves its terrain mound
  behind, and the same for route carves and geometry cut and paste.

**Terrain import and export**

* Added **File > Import > Heightmap...** with decoders for PNG (1-16 bit), BMP, TIFF (none,
  LZW, Deflate, PackBits; strips or tiles; float), EXR (scanline) and headerless RAW,
  decoded off the main thread so 16-bit precision survives.
* Added **Second Life / OpenSim RAW** import, including var-regions of any multiple of 256 and
  a width guess from row-to-row smoothness.
* Added **placement rules**: one pixel is one metre, a larger file shrinks uniformly to fit,
  and Black/White [m] fields set the range of normalised files.
* Made each import a **region bake op** (imported minus pristine, Replace blend) just above
  Base Heightmap, so sculpting keeps folding over it and one Ctrl+Z removes it.
* Added **File > Export Heightmap...** in six formats: PNG 16-bit, RAW 16-bit, RAW 32-bit
  float, TIFF 32-bit float, EXR 32-bit float and Second Life/OpenSim RAW. Every export
  round-trips through the importer.

**Editor UX**

* Added **Preferences** with Language and Hotkeys sections.
* Added **rebindable hotkeys** from one registry (`editor/src/hotkeys.js`): bound on the
  physical key, with Ctrl and Cmd treated as one modifier, covering menu actions, view toggles
  and one action per mode and tool. The Preferences list is searchable, conflicts unbind the
  previous holder with a toast, and browser-owned combos are refused. Tooltips, menu labels,
  info tips and the docs table all read the registry live.
* Added a **keyboard and focus pass**: dialog focus trapping, visible focus outlines and
  arrow-key browsing in asset lists.
* Added **dark mode** with a toggle in the menu bar.
* Added **consistent controls**: one `.dd` dropdown class, grey pills for small option sets,
  a square `Slider`, and tool explanations moved into info tips instead of visible text.
* Added an **icon pass**: one icon per action and redrawn tool glyphs, with legible chevrons.
* Added **viewport centre controls**: a Snap popover (Free, 0.5, 1, 5, 10 m), view modes, a
  Camera popover (focal length, orthographic), navigation modes, numpad ortho, an axis gizmo
  and a mini-map. Snap defaults to Free.
* Added **Snapshot** with a shutter sound, a file written to disk and a bottom-left snackbar.
* Added **Help > About** showing the editor version.
* Fixed fly controls running away after a window blur.

**Internationalisation and documentation**

* Added **editor UI i18n** with i18next, where the English text is the key. Components use
  `t()`, module code uses `T()`, with `tn()`, `tp()` and `rich()` for markers, plurals and
  inline markup.
* Added **18 UI languages**: English, Bahasa Indonesia, Deutsch, Espanol, Francais, Italiano,
  Polski, Portugues, Tieng Viet, Russian, Urdu, Arabic, Hindi, Bengali, Thai, Chinese,
  Japanese and Korean, about 1,750 strings each. The 17 translations are machine-made
  (Haiku 5.5) and have not been reviewed by native speakers.
* Added **right-to-left layout** for Arabic and Urdu, localised relative times and translated
  default layer names.
* Added **`pnpm check-i18n`**, which fails on unwrapped JSX text, on `t()` with no binding in
  scope, and on placeholder or tag mismatches, plus a codemod (`scripts/i18n-wrap.mjs`) and
  `engine-strings.js` so engine-side strings are extracted too.
* Added a dev-only **pseudo-locale** (`xx`) that pads and accents strings to expose
  unextracted text and overflow.
* Added **Help > Documentation**, a searchable in-editor book of 34 chapters (getting started,
  panels, sculpting, painting, selection, layers, masks, textures, undo, projects, import and
  export, noise, bakes, lighting, navmesh, sound, a "use it in a page" chapter, hotkeys,
  troubleshooting and a glossary), with figures, code and link blocks and a live hotkeys
  table.
* Added the book in **all 18 languages**, falling back to English for any missing chapter,
  and **`pnpm check-docs`** to lint it.
* Added a **Credits and terms of use** chapter and brought the sound,
  import/export, roads, objects, projects, Compile and lighting chapters up to date, in all
  18 languages.

**Editor architecture and build**

* Promoted the editor UI from `editor-sketch/` to **`editor/ui/`** and swept dead code into a
  single stylesheet.
* Split `bridge.js` into `editor/src/bridge/*.js` and `layer-bridge.js` into
  `editor/src/layer-bridge/*.js` with no behaviour change, and replaced method wrapping with
  explicit extension points (`B.addUndoRoute`, `B.setStrokeFiler`, `B.afterSetMode`...).
* Added guard tests: `check-bridge-parts`, `check-no-overrides` and `check-ui-boundary`.
* Moved the UI from in-browser Babel to **ES modules compiled by Vite** with React from npm.
  UI on screen went from 2.4 s to 0.77 s, and project boot from 4.0 s to 2.35 s.
* Added a **production build**: `pnpm build` and `pnpm preview`, with the editor API,
  echo-engine mount and stream relay all working in preview.
* Hardened the **dev-server API**: a same-origin guard, a single write resolver, a stream proxy
  that refuses private and loopback targets, and a folder picker that no longer splices paths
  into a shell script.
* Added a **README and run scripts**: `editor/run.sh` and `editor/run.bat` install dependencies
  on first run (pnpm if present, else npm) and start the editor.

**Terrain renderer and streaming**

* Added a **PBR terrain shader** with triplanar mapping, hex anti-repeat tiling, parallax
  occlusion mapping, vertex displacement matching the fragment relief, height-blended splats,
  steep-slope shading and emissive maps.
* Added **CDLOD streaming**: a quadtree of patches over a flat plane with vertex-shader
  morphing and a skirt as a safety net. `lod-bands`, `min-lod` and `patch-resolution` tune it,
  with a console warning if the bands cannot cover the world.
* Added **LOD coherence**: a coarse texel equals the LOD-0 composite at the same position,
  with a two-stage morph, seam-aware macro normals and skirt shading, which ended the distant
  twitch and the seam lines.
* Added a **height pyramid** built with an edge-aligned binomial filter, so neighbouring tiles
  agree bit for bit.
* Added a **mask-aware mip generator** (max-channel and renormalise for weights, nearest
  dominant for index maps).
* Added `TileCache` (an LRU over a texture array with a free-list layer allocator) and
  `TileStreamer`, a priority downloader that negative-caches 404s, plus tile pinning for tiles
  the editor needs resident.
* Moved textures into **texture arrays**, cutting `terrain.frag` from 28 samplers to 16, the
  vertex shader from 15 to 7 and `ObjectMaterial` from about 17 to about 11. The base terrain
  pass fits the WebGL2 guarantee of 16; with every sibling feature on (caustics, surf, water
  light, impressions) the worst variant needs 21 to 23, so a-land presumes a GPU that exposes
  32. The `test-sampler-budget` gate floors at 32 and `ALand.debug.textureUnits()` reports
  the count.
* Optimised the terrain shader: a constant-indexed splat accumulator and dropping negligible
  triplanar and hex taps took the main pass from 19.0 ms to 8.6 ms at 4K.
* Fixed the splat pyramid never having been built above LOD 0, the height pyramid being derived
  from the render cache, and whole-world ops reaching only the tiles the camera had visited
  (192 of 256 tiles had exported flat).
* Added a **light-weight sun when there is no sky**: `sun="auto"` builds a directional and
  ambient light from `map.json` and stands down when `<a-starry-sky>` appears.

**Objects**

* Added **object import** for glTF/GLB, **FBX** and **OBJ+MTL**, with an orbit preview,
  animation clips, and splitting by node, spatial grid or connected parts.
* Added a **Configure inspector** and a **Materials tab** that hand-assigns PBR maps per
  material slot, keyed by a stamp that survives the GLB round trip.
* Added **LODs**, with custom LOD meshes ranked by triangle count.
* Made **Attach LOD mesh...** always visible in Import options. It used to appear only after
  setting Level of detail to Custom, which hid it from nearly everyone; attaching now switches
  the asset to Custom by itself.
* Added a **Credit** section at the bottom of every asset's settings (objects, sounds, light
  cookies and terrain materials): any number of authors, a free-text licence and a source
  link. Authors and licences used anywhere in the project are suggested again as you type,
  and a split model keeps its credit in every piece.
* Added a full **gizmo** (arrows, plane quads, rotate arcs, a uniform scale cage) with
  **per-axis scale**, ported from three-pivot-controls. Objects move freely and snap is off by
  default.
* Added **terrain conform** (`conform`, `conformBlendM`, `sinkM`): an object welds to the
  ground through one world-space function, so its shadows conform too. It includes
  fill-scatter and ground shaping.
* Added **draw distance** with a dither fade and prioritised loading.
* Added **alpha-to-coverage foliage edges** (`alphaEdge`, default on) with a mip chain that
  conserves the ink A2C draws, so grass stays full at a distance.
* Added **texture and program pre-warming**: new asset textures upload one per frame and
  shaders link ahead of first sight. A 68 ms frame on first look dropped to 11 to 16 ms.
* Added **Rapier collision** (`ObjectPhysics`) as queries only. Shapes are chosen
  automatically (convex hull for solids, trunk cylinder for trees, none for swaying grass),
  rocks are climbable below `walkSlopeDeg` 50, and **Collides** can be auto, solid or phantom
  per asset or folder.
* Added the **Collision tab** with Box, Plane, Cylinder, Capsule and Sphere primitives and a
  **Generate** option (box, hull or V-HACD pieces).
* Added a **Buoyancy tab** (density 0.05-1.5 kg/L) and a boat **Water mask**: buoyant
  objects ride a-restless-ocean through hidden proxies. The editor has no ocean, so nothing
  floats there, but a Sea view previews the mask.
* Fixed objects vanishing when the camera turned (the cull read the local quaternion), objects
  blown out to fog colour, and floating trees caused by a coarse height tile cached forever
  (3.41 m of error down to 0.05 m).
* Added **Underwater · current** to the object inspector, the wind toggle's twin for kelp and
  seagrass: the plant leans with a steady drift and swings with a travelling swell surge, the
  tip trailing the root. It needs no wind bake and works with wind off. A **Current
  flexibility** slider scales it per asset (`config.current`, `config.currentFlex`), and
  `ObjectMaterial.setCurrent({dirDeg, driftMs, surgeMs, surgePeriodS, enabled})` sets the
  world's current. Shadows sway with it. Each plant reads the water over it (the exported water
  solve, else the sea level): the swell fades with depth, the part above the surface stops
  bending, plants on dry ground stay still, and a river's solved flow streams weed downstream.
* Fixed objects near a bright lamp turning white or black after Compile Land: the shipped
  probe file wrote over-range light as +Infinity (the editor clamped it), and a NaN probe
  blacked out every object within a cell of it. Both now clamp or scrub to finite values.
* Fixed objects rendering solid white or solid black in a compiled world but not in the editor:
  Materials-tab maps (kept as loose files beside the GLB) were never shipped, and the build never
  applied the tab's maps, ORM routing or overrides, so it showed the bare GLB (white base colour,
  or an ORM's blue read as metalness: chrome-black). Compile Land now ships them and the runtime
  applies them through the same code as the editor.
* Added **KTX2 and meshopt import**: GLBs with compressed textures or meshes load in the editor
  as they are.
* Added **animated objects**: a placed model plays its own GLB or FBX clip. The asset sets what
  plays in the world, and each copy can pick another clip, its speed, or none.
* Added **Link and Unlink**: several objects become one that picks, moves, turns and scales
  together, and is saved to the object library as a single item to place again.
* Added more **collision shapes**: a **Deck curve** for bowed and arched bridge decks, **branches**
  generated from a tree's own skeleton or bark, and the **exact mesh** for shapes like canyons that
  no simple hull can follow. Parts can be rotated as well as sized in the preview.

**Paths, roads and bridges**

* Added the **Road/Trail tool**: click to place points, double-click or Enter to finish, drag
  to reshape and Shift-click to delete. Carve and splat paint come from the same solve, with
  Max Grade, Cut/Fill, lift, blend width and end easing.
* Added a **curve-following texture strip** and **bent mesh kits** (`RouteMeshBuilder`) with
  Road, Stairs and Bridge sets and repeat, start, end and pier roles.
* Added **Stairs** (a route becomes one flight with a Step Rise) and **Bridges** (bank to bank
  with piers), both opt-in.
* Added **branching, loops and junctions** with a triangulated junction cap, all walkable.
* Fixed roads being solved against whichever LOD happened to be streamed in: they now solve
  against LOD 0, and the pre-carve drift went from 0.56 m to 0.0000 m.
* Fixed crossing roads cutting the ground twice, and texture folds now run after terrain folds.
* Added a **stale-road audit** (`ALandEditor.roadFitAudit()`) that warns at Compile when a
  build's roads no longer sit on their ground.
* Made roads **receive sun shadows** and kit pieces cast them.
* Added a **ballast trough** for mesh-kit routes: the carve sinks the ground under the kit
  (width from the widest piece, depth from the ground material's relief), so terrain no longer
  shows between a railway's sleepers. Kit pieces now sit on the solved bed in the editor, as
  they already did in builds.
* Added **Blend Edges** and **Edge Falloff** (default 0.6 m) per mesh route: the outer strip of
  each kit piece eases onto the ground beside it while the middle stays on the bed. Builds
  ship a thin strip of flank heights for it.
* Fixed kit routes on **closed loops**: caps no longer land at the seam and the repeat run fills
  each span exactly. Dragging a node no longer reopens a loop.
* Fixed routes solved against ground missing its sculpted hills: the route ground cache now
  follows the height journal, so a railway is no longer buried in every rise (17 m low in
  one spot) or reported stale when it was right. Scaled kit pieces are measured at their scale.
* Added **trails that follow their path**: a painted trail's texture runs along the trail and
  turns with its bends, **Tex Rotate** turns it in quarter steps, and the ground's relief is
  flattened under it so it looks worn in.
* Added **any library material on a road** (it was the project's first ten), **Blend** in 0.1 m
  steps, and **Texture As** Paint or Strip for roads that use both a kit and a texture.
* Added a **Sink** slider per node on kit roads, and a **Trough** choice (Auto, On, Off): Auto digs
  one only under solid pieces, so paving stones with gaps lie on the ground.
* Added **footsteps that know the road**: roads and bridge decks sound like what they are built of,
  and a cobbled path tells a stone from the gap beside it.

**Navmesh and movement**

* Added a **movement table** (`core/movement.js`) per surface, a superset of the acoustics
  rows, which derives traction, slide, sink and wade/swim depths scaled by body height and
  mass.
* Added the **navmesh bake** with tile export (traction, slide, sink and zone) and
  `getGroundAt`, `nearestSafePoint`, `getSpawnPoint`, `getNavmeshAt` and `resolveBody`.
  Zones are walk, wade, swim, blocked and deep sink.
* Added **Walkable, Block and Sink** paint tools, **Spawn** pins, a live overlay, a debounced
  auto-rebake and heatmap and Surfaces overlays.
* Added **object surfaces** (`walkable: none | top | collider`), including bridge decks.
* Added an in-editor **debug capsule** with a follow camera and body Mass and Height profiles.
* Fixed navmesh and roads standing 8 cm above the ground because `surfaceOffsetM` was dropped.
* Scaffolded footprint **`ImpressionField`** (512 x 512 at 4 cm), built but off by default.
* Added **footprints** for a visiting avatar (`footprints`, default on). Each print is one record (up to 4096),
  drawn on the GPU into a 5 mm window (10 m) and a 3 cm one (61 m) round the visitor, so a trail walked away from
  is still there on the way back; they fade within `footprint-hold` (300 s). Prints take the shape of the avatar's
  own baked soles (`print.sole`, a-loveable-avatar's `footprint` contacts): the sole's underside pressed in (heel,
  ball, arch, tread), the wall slumping out at the slope the ground holds (dry sand ~55°, snow and mud crisp) and
  the displaced ground heaped into a rim. The print's slope bends the terrain's shading normal (capped, so a wall
  reads as a wall), the floor darkens a little and the rim lightens. `tests/test-impression-gpu` holds the GPU draw
  to the CPU law (`check-parity.mjs`) and renders a look at it (`preview.mjs`).
* Changed **sand** to sink 3 cm for the reference adult (`sinkDepthM` 0.03, `maxSinkM` 0.075), as ordinary dry beach
  sand takes a footprint; it was a soft dune's 8 cm, and every visitor left a trench. Walking in sand slows a body
  less to match. A world with real dunes sets `movement.sinkDepthM` on its own sand material.
* Added **wet footprints**: a wet sole leaves water in the field's second channel, even on stone, drawn with the
  bank's wet look (darker where porous, glossy where sealed) and drying in about 25 s.

**Water: solve, carved channels and falls**

* Added **Solve Water** (`WaterSolve`), a global hydrology bake that turns authored intents
  (sea level, lake markers, springs) into lakes, rivers and falls: priority flood,
  stochastic D8 routing, discharge accumulation, ocean and lake claiming, Manning and Froude
  river stamping, and waterfall segments.
* Added **Water Source** springs with a Flow Volume dial (about 20% is a brook, 50% a creek,
  100% a 100 m3/s river).
* Added **Lake** markers with a live Water Level slider, **pressure lakes** that stand at the
  authored height and pour over every lower crest, and an amber preview when the fill is
  clamped at the rim.
* Added **Lake Paint**, where hand-drawn lakes are the authority and the simulation derives
  only the outflows.
* Added the **Dry Zone brush** for dikes, polders and drained trenches: it hides the sea in
  valleys below sea level, sculpts the shoreline of any standing water, and rivers still
  cross it.
* Added solver settings: resolution, river width, meander, ambient runoff, river absorb and
  auto-lakes in depressions.
* Added the **water tile export** (`waterLevel`, `waterFlow`, `waterClass`) with LOD-coherent
  sampling and a body id for a-restless-ocean.
* Added `WaterSolve.carveChannels` and a generated **Channels** layer, so rivers cut their own
  beds one Manning depth below the surface with a bank lip. Beds never rise downstream and
  trenches are capped (`carveMaxCutM` 3), so a taller rise becomes a lake that spills over it.
* Added **canonical fall sites**: each fall is cut into a level approach, a straight lip, a
  vertical face, steps of at most 8 m and a stadium plunge pool, with dry shoulders and lips
  snapped to the grid axes. Falls the full site cannot take get a basic site, and skips are
  reported in the editor.
* Added **step chutes**: reaches steeper than 25 degrees become staircases of equal falls.
* Added a **shallow-water solver**: a finite-volume scheme (hydrostatic reconstruction, HLL,
  MUSCL, semi-implicit Manning) with a CPU reference, a WebGL2 version that matches it at fp32
  noise, and a bake that runs inside the editor's water solve (`ALandEditor.setShallowWater`).
  3020 s of simulated time ran in 6.4 s of wall clock where the CPU took 36 minutes. It
  falls back to D8 on any error.
* Added a **spill ratio** as the bake-time flood alarm, and domains that grow when the flow
  outruns them.
* Added an **editor water preview** with ground-clamped rivers, waterfall ribbons and a
  pixel-exact coastline.

**Water look and a-restless-ocean integration**

* Added **wet ground** beside water: cover under it, a capillary rise up the bank, a lap band
  and a damp tail, with porosity per material.
* Added wet sand that follows a-restless-ocean's **live surf** and swash, over a near map and
  a far map, and dries between waves.
* Added **caustics** on terrain and objects that ride the current where the light entered the
  water, with no cost on scenes that have no ocean.
* Added **water as a light source** (`WaterLightField`): sunlit water lights the shade near
  it, and faces that see the water glow.
* Received the ocean's **underwater light volume** in place of flat murk, with separate fog
  channels and a per-body water clip.
* Fixed the terrain being about 30,000 times too bright inside a sibling's render targets:
  the terrain and objects now carry an offscreen tone map.
* Faded terrain material displacement under flowing water.

**Lighting, photometry and the light bake**

* Added the **lighting authoring spine**: Real-time lights (Point, Spot, Area, in candela or
  nits, with kelvin temperature), GI sources, spot **cookies**, and a live budget of the
  nearest 8 points, 4 spots and 2 shadow casters.
* Added the **light bake** (probes plus a lightmap): static point and spot lights are
  bounce-only, and static area lights are fully baked and removed from the live scene.
* Replaced the bounce gather with **importance-sampled virtual point lights**, which took the
  speckle median from 100% to 0%.
* Added **foliage and solid occlusion** (`solid | foliage | none`), so a forest bakes as a
  Beer-Lambert medium rather than bricks, plus exact oriented boxes for object AO.
* Added a **per-emitter census** that also lists declined lights and why.
* Added the **solar insolation bake** (`InsolationBake`): minutes of terrain-shadowed sun over
  a window of days, validated against skyfield to about an arcminute.
* Added `core/sun-cycle.js`, where one slider drags the sun along a great circle and its
  colour comes from airmass-based extinction.
* Added **photometry in lux and EV100** (`SkyPhotometry`), anchored to the sky's published top
  of atmosphere, with `applyPhotometry` to bring foreign materials into the same units.
* Added `SkyEnvironment`, a PMREM capture of the sky read back through a PBO and a fence.
  Long tasks per 10 s fell from 42 (7.8 s total) to 0.
* Added analytic **ground bounce** and **sky Fresnel**.
* Added Draft and Ultra lighting quality (a few seconds against about five minutes).
* Fixed shadow maps that were never switched on.
* Added **baked sky light for objects**: each placed object's share of the sky is blocked by the
  terrain and by every other object (never by itself), so things under a canopy, a roof or a cliff
  sit in its shade.
* Added **Attach** for lights: select lights, click an object, and they ride along like a lantern
  on a post, and are copied and deleted with it. **Detach from object** frees them.
* Added `ensurePhotometry({ caustics: true })`, which gives a visitor's own materials the water's
  caustics.

**Sun shadows and a-starry-sky integration**

* Added a **horizon shadow bake** for terrain self-shadow: per-texel skyline angles in many
  compass directions, so one bake covers every hour and day and the sun slider moves the
  shadows live.
* Replaced the shipped 55.6 MB `horizon.png` with a **client-side rebuild** (`HorizonRuntime`)
  from the 2.5 MB of height tiles, across worker shards in about 1.5 s with a coarse preview
  almost at once.
* Added `TerrainSunCSM`, **EVSM cascaded sun shadows** for objects and roads, with a **hero
  cascade** centred on your avatar (`setHeroShadowCaster`). Self-shadow flicker fell from
  26.2% to 0.0% of the surface per frame.
* Added a **terrain caster twin**, so the terrain casts its own real shadow into every cascade,
  with an outer penumbra from a wide blocker search.
* Cut cascade cost: partial invalidations re-render only the cascades named, an avatar's
  refresh redraws only the near cascade, and the opt-in `ALAND_CSM_STORAGE = 'half'` moments
  took an idle cascade from 8.9 ms to 3.3 ms.
* Added **cloud shadows** on terrain and objects from a-starry-sky, and ambient light that
  follows the clouds' tint.
* Added `StarrySky.worldLighting` support, with a-land keeping the sky's camera-anchored sun
  rig and reading its tone-map grade.
* Added **beam patterns and a visible beam** to the lights a visitor carries
  (`api.addDynamicLight`): a lent spot takes the visitor's own cookie as bytes (`cookie: { size,
  data }`) and draws a shaft of light in the air, as bright as the scene's fog scatters it
  (`beam` scales it). One spot of the pool is the torch's, born with a plain cookie, so bringing
  a pattern never recompiles the world's materials.
* Added **torch shadows**: that spot casts shadows from placed objects, redrawn every frame while
  it is on, and holds the placed lamps' own shadow maps still meanwhile so they are not redrawn
  with it. `dynamic-shadows="false"` turns it off.
* Added **exposure that follows a torch**: the night's exposure no longer stays wide open on
  what a visitor's torch lights (a white-out); it closes part of the way down to that, as an
  eye does, by how bright the beam is where it lands, so a brighter or tighter beam still
  looks brighter. Aiming it far no longer opens the exposure again (the beam's spill at the feet
  burned), and aiming it at something near closes it nearly all the way. The beam's shaft in clear air is much fainter.
* Changed **the torch's exposure** to meter its light by how much of the view it fills: the lit
  patch's luminance times its share of the view, which is the beam's lumens over the eye's
  distance squared, ADDED to the sky's meter. Focusing a zoom torch no longer moves the
  exposure, so the hotspot really is brighter and a flood really is dimmer, and a small or far
  patch leaves the moonlit night round it. `DynamicLights.EXPOSURE` holds the knobs (`LOCAL`
  under 1 keeps more of the night, at the cost of a hotter beam). `exposureFloorEV()` is
  replaced by `exposureEV()`.
* Added **the torch as an eye sees it**: under a night sky a pocket torch's patch is hundreds of
  times the moonlit ground, more than one exposure can show (only about 1 cd looked balanced).
  land-terrain now hands the pool the sky's exposure each frame (`adapt(ev)`) and each spot is
  drawn at a compressed intensity: its patch is the night's mid-grey times (real luminance over
  that) ^ `EXPOSURE.PERCEIVE` (0.35, about Stevens' brightness law), at every distance: the
  light's fall-off is drawn as d^-0.7 instead of d^-2 (three's `decay`), so nothing depends on
  where the torch is aimed (a first cut took one factor from the aim point, and a column 1.5 m
  off lit very differently with the pointer on it or just past it). Ten times the candela is still more than twice as bright, and a focused
  spot still a blaze beside the flood; by day, or for a torch dimmer than the night, nothing
  changes.
* Fixed **the freeze when a torch is first switched on**: the visitors' light pool was built on
  the first request, and new lights (and the shadow maps they turn on) change every lit
  material's program, so the whole world recompiled on that frame. It is now built on the
  terrain's first tick, before the world's shaders compile (`dynamic-lights`, default true;
  `false` keeps the old lazy build).
* Fixed **the freeze on a visitor's first step**: the first collision query started the physics
  engine, and the next described every placed asset's collision shapes and built every route
  mesh at once. `ObjectPhysics.warm(instancer, ms)` now does that ahead of need, a few
  milliseconds a frame, from the director's tick.
* Added **`api.raycast(origin, dir, maxDist)`**: the first thing a ray meets, the ground or a
  placed object's collision shape (`ObjectPhysics.raycast`).
* Added **live shadows for moving objects**: animated, floating and wind-blown objects near the
  camera each get their own shadow tile, redrawn as they move, without redrawing the sun cascades.
  When there are more movers than tiles, whole kinds drop out together (wind-blown plants first,
  then floating objects, animated ones last), never part of a herd.

**Wind and weather**

* Added a **wind field** (`WindField`): Kolmogorov turbulence, a mixed-layer diurnal cycle and
  terrain speed-up, lee shelter and valley channelling, advected on the time integral of the
  wind so the editor timeline can scrub.
* Added the **wind bend bake** (`WindBendField`), four bands of drag in one atlas read with one
  fetch per plant.
* Added **grass and tree sway** with per-asset opt-in, branch finding for crowns, and sun
  shadows that sway with the trees. Eleven assets sway across 32,804 instances at 60 fps.
* Added **weather days**: a synoptic hold-over where settled spells give way to blustery ones
  over two to four days. It is deliberately not a Markov chain, so clients agree and the
  timeline scrubs.
* Added the `wind-*` attributes (`wind-speed`, `wind-dir`, `wind-gust`, `wind-variability`,
  `wind-style`...) and `api.getWind()`, `getWindField()` and `getWindAt()`.

**Sound and echo-engine integration**

* Added **sound emitters** (point and line/spline) with volume, triggers and conditions, a
  Sound Library and a `soundscape.json` export.
* Added the **acoustic probe bake** (`SoundProbeBake`), which derives rt60, pre-delay, reverb
  gain, low-pass cutoff and occlusion per air probe, so enclosed spaces sound enclosed.
* Added a **material acoustics table** (`core/acoustics.js`), pairwise **line of sight** with
  Maekawa diffraction, and **radio and stream clips** through a CORS relay.
* Added **Listen and acoustics**, a walk-with-ears mode in the editor.
* Added the **Ambience chunk**: reusable **playlists**, **bed layers** painted on a streamed
  1 texel/m mask, and endless audio from a grain graph and a reduced McDermott-Simoncelli
  synth.
* Added **wind you can hear** (`api.getWindSourcesAt`), a spatialised ladder of near, cluster
  and ground voices with stable keys, and layered-noise wind recipes fitted against
  recordings (the wind-breaker bench).
* Added **water you can hear** (`api.getWaterSourcesAt`, `water-env.bin`) for trickles, creeks,
  rivers, rapids, the sea's edge and lake shores, with a Manning friction cap.
* Added the **`api.contacts`** bus for footsteps and landings, stamping each contact with depth,
  level, flow, energy and body so a step can pick slosh versus splash.
* Fixed `getMaterialMaskAt` returning zero for every shipped world (a canvas round-trip
  premultiplied the splat away), which had silently broken biome, absorption, friction and
  foley.
* Made **time of day** and **water zone** reach a shipped world: land-terrain publishes
  `api.getTimeOfDay()` from the sun (civil twilight, with rising as dawn and setting as dusk),
  so Night playlists and emitters no longer play around the clock. Interval emitters now
  export their water zone and their clip's distances.
* Fixed **wind gates** labelled km/h but compared in m/s (a 10-40 km/h gate meant a gale to a
  hurricane).
* Removed the **weather** pills from playlist Situations, Conditions and Listen > Preview as.
  Nothing in a world reports the weather yet, so they could never do anything. The data model
  keeps the field, so it can come back without a migration.
* Made **tree crowns** a light treble veil for line of sight instead of a solid box, so a sound
  inside a tree is audible again. Solid objects still block.
* Added **masks on ambience beds** and Ambience folders: the mask multiplies a bed's paint, and
  a bed with only a mask plays wherever the mask is white.
* Fixed bed paint that was filed but never drawn or shipped (beds with a missing or shared
  mask id are healed on load).
* Made **sound folders** persist, and imports land in the open folder.
* Added **File > Import > Sounds..., Ambience Playlists... and Light Cookies...**, and a Sound
  Library... button in a bed's Plays section.
* Made playlist and stream names an always-visible, labelled text box.
* Situations opens by itself when a playlist uses any, and a bed's subtitle names its time
  limit.
* Added a **target level** per sound clip: the editor measures a recording's loudness
  (ITU-R BS.1770) and works out the gain that brings it to the chosen LUFS, stopping before its
  peaks would distort. Quiet field recordings and mastered music can now sit in one mix.

**Compile Land and the shipped runtime**

* Added **File > Compile Land...**, which bakes a project into a self-contained static
  `dist/` that opens from any file host. The project folder is never touched.
* Added a bake prelude that flattens the op log to tiles and re-exports every derived
  subsystem. A failed subsystem is recorded in `dist.json` and the build ships what is on
  disk.
* Added a `dist.json` ledger with a resume cursor and a census of shipped subsystems.
* Shipped **answers, not history**: tiles, lights, routes and objects are folded at compile
  time, and `layers.json` is never shipped.
* Added the **tile pyramids** `height`, `splat`, `splat2`, `splatIdx`, `splatIdx2`, `light`,
  `lightGI`, `waterLevel`, `waterFlow`, `waterClass` and `navmesh`. Sparse pyramids are
  enumerated only from their exporter's index, never probed.
* Added shipped `lights.json`, `lighting-probes.bin`, `objects.json`, object GLBs with
  optional collider meshes, solved route meshes, `soundscape.json` and its masks,
  `wind-env.bin` and `water-env.bin`.
* Added the **versioned `map.json` contract**: additive, with relative URLs and `?b=` cache
  busting. A newer map loads with a warning, and `ALand.core.validateMap` checks it.
* Added a generated **`index.html`** that mounts the loading curtain and builds the scene.
* Added `THIRD_PARTY_NOTICES.md` to every build (Rapier, V-HACD, three.js examples, fflate).
* Added the **loading curtain** (`ALand.loading`): it waits for terrain, objects, roads and
  lighting, then offers an **Enter** button whose click unlocks audio. `aland-entered` fires
  when it lifts, with a 30 s timeout. A project's loading image is set in Project Properties.
* Added **terms and credits** to the loading curtain: `presentation.terms`, `agree` and
  `credits` in the shipped `map.json` (and the generated `index.html`). Enter, by button or key,
  waits for the I agree tick when asked, and the tick is remembered per terms text
  (`aland_tos_<hash>` cookie, a year, SameSite=Lax). Credits are grouped by authors, licence and link, cover
  the whole shipped library, and drop links that are not http(s).
* Fixed builds that shipped 42 GLBs and placed none, shipped a road's paint but never its mesh,
  ran black with no light, and died on arrival because a runtime file was missing from the
  list. `check-compile` now resolves the shipped file list against itself.
* Fixed the compile pool dropping files from every phase while reporting `missing: 0`.
* Added **texture compression** (KTX2) for terrain materials and placed models: **Off**, **Small**,
  **Balanced** (the default) or **Best quality**, per project and per object. Compressed textures
  take about a quarter of the graphics memory, for roughly 1, 1.5 or 5 times the download. It needs
  a KTX2 encoder (`basisu`, `toktx` or `ktx`) on the computer that compiles; without one, builds
  ship the original images.
* Added **object LODs and streaming** to compiled worlds: a model starts at its coarsest level, far
  ones wait until the camera comes within reach, and finer levels are fetched nearest first, looking
  ahead along the direction of travel. Levels nobody needs are freed once loaded models pass about
  1 GB. `ALand.runtime.ObjectScene.stats()` shows what is loaded.
* Added **Encrypt object files** (Project Properties > General): models and object textures ship
  encrypted and are decrypted in memory as the world loads, for licensed assets that ask for
  protection. It is a deterrent, not copy protection: the key ships with the page.
* Added **content versioning**: every shipped file is versioned by its own bytes, so after a
  recompile a returning visitor downloads only what changed.

**Page-level API**

* Added the **`<a-land-terrain>`** primitive, pointed at a world with `src="./map.json"`, with
  `lod-bands`, `min-lod`, `patch-resolution`, `sun`, `detail-fade`, `repeat-fade`, `pom-fade`
  and the `wind-*` attributes.
* Added `aland-fly-controls` (E and Space ascend, Q descends, keys reset on blur),
  `aland-stats` and `aland-debug-render` (backtick cycles wireframe, albedo, normals, wet
  ground, water glow and more).
* Added the sibling entry point `sceneEl.components['land-terrain'].api` with
  `getHeightAt` (pass `NaN` as the miss value), `getNormalAt`, `getMaterialMaskAt`,
  `getGroundAt`, `getWaterAt`, `getMovementAt`, `getNavmeshAt`, `nearestSafePoint`,
  `resolveBody`, `getSpawnPoint(s)`, `loadState`, `isReady` and `getDirector`.
* Added shadow caster registration (`addShadowCaster`, `setHeroShadowCaster`,
  `invalidateSunShadowMaps`, `refreshSunShadows`, `sunShadowStats`).
* Added `ALand.core.WorldAuthority`, the single mutation surface for scene state, reserved for
  a later scripting layer.
* Added `ALand.debug` helpers (`csmAt`, `horizonReport`, `objectCull`, `roadClearance`,
  `textureUnits`...).
* Mapped every schema key to an HTML attribute, after the wind keys turned out to be mapped
  nowhere and failed silently.

**Tests and checks**

* Added `check-compile`, which validates a Compile Land build: `map.json` against the
  contract, relative URLs, sparse tiles planned only from their index, and the shipped file
  list resolved against itself.
* Added `check-shader-regen`, which fails when the GLSL source is ahead of the generated
  `shaders.js`.
* Added `test-sampler-budget`, which boots the real editor in headless Chrome and counts the
  samplers on every linked program.
* Added the in-editor `roadFitAudit()` and the `aland-debug-render` views (wet ground, water
  glow, surf, normals...) for checking that a world is behaving.
