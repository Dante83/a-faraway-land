# WebGPU: where it pays, where it does not

Written from reading the code, not from profiling it. The wins are ranked by how much work they
remove, and each says what it depends on. Nothing here needs post-processing.

## Summary

| # | Change | Expected gain | Needs WebGPU? |
| --- | --- | --- | --- |
| W1 | GPU-driven instance culling and LOD | Large, on object-heavy scenes | Yes (compute, indirect draw) |
| W2 | Bake the displaced terrain height per tile | Large, on terrain vertex cost | No, but far easier |
| W3 | One instanced draw for all terrain patches | Moderate, CPU side | Mostly |
| W4 | Cached material clipmap for the terrain surface | Large, on terrain fill cost | No, but far easier |
| W5 | Editor bakes as compute | Large, on bake times | Yes |
| W6 | Shadow moment pipeline | Moderate, memory and bandwidth | Partly |
| W7 | Compressed textures, async readback, timing queries | Memory, hitches, tooling | Partly |

The honest headline: WebGPU does not make a fragment shader cheaper. The terrain surface is
fill-rate bound, and its cost moves only with W4. What WebGPU changes is everything around the
pixels: culling, vertex work, draw submission, and the bakes.

---

## Before the wins: what the port will trip over

**1. Every shader has to be rewritten.** The runtime is A-Frame on three's `WebGLRenderer`, with
hand-written GLSL: `terrain.frag` is 164 KB, `ObjectMaterial.js` is 3500 lines of
`onBeforeCompile` patches, plus the wind shaders and the bake passes. Three's `WebGPURenderer`
does not take raw GLSL `ShaderMaterial`s or `onBeforeCompile`; materials are node graphs (TSL)
that compile to WGSL. So this is a port of the shading layer, not a renderer switch. Check
A-Frame's WebGPU support at the time of the move; the page currently loads A-Frame 1.8.0.

**2. Filtered float textures are an optional feature.** Height tiles are R32F sampled with
linear filtering (`HeightmapDecoder.js`), and the shadow cascades are RGBA32F with mips and
linear filtering. In WebGPU, 32-bit float textures are filterable only when the adapter offers
`float32-filterable`. Desktop GPUs generally do, but it must be requested and it can be absent.
Plan a fallback: R16F or R16Unorm for height, RGBA16F for moments. The moment exponent is
already sized for half floats, so the shadow fallback loses only mantissa.

**3. The sampler budget does not simply go away.** `TileTextureArray.js` exists because WebGL2
guarantees sixteen texture units. WebGPU's default limit is also sixteen sampled textures per
shader stage. What changes is that samplers are separate objects, so one sampler serves many
textures, and higher limits can be requested where the adapter has them. Keep the array
textures; they are the right design in both APIs.

**4. Readback is asynchronous only.** There is no `readPixels`. `SplatGPU.js` (9 call sites),
`SkyEnvironment.js` (7), `TerrainSunCSM.js` (3), `WaterFVGPU.js` (3), `NoiseGenGPU.js` (2) and
`SplatmapDecoder.js` (1) read back synchronously today. Each becomes a `mapAsync` with a frame
or more of latency. Anything that reads a result and uses it in the same call, such as a save
path that reads splat tiles back, has to become a promise chain.

**5. Conventions differ.** Clip-space depth is 0 to 1, not -1 to 1, and framebuffer Y is flipped
relative to WebGL. Three handles this for its own cameras, but `csm.js` builds its own
shadow matrices and its tests pin GLSL against the JS reference, so those tests need a WGSL
twin or a transpiled check.

**6. Keep the CPU twins.** A lot of this project's correctness comes from JS reference
implementations pinned to the shaders by tests (`csm.js`, `getDisplacementAt`, the water
reference). That discipline is worth more than any single optimisation here. WGSL has exact
integer ops and well-defined float behaviour, so the parity tests should carry over; budget time
for it.

**A sensible order:** port the editor bakes first. They are isolated, they need no A-Frame or
three, they gain the most, and they can own a `GPUDevice` of their own while the runtime stays
on WebGL2. Then port the runtime, with W1 and W2 designed in from the start.

---

## W1. GPU-driven instance culling and LOD

**Today:** `ObjectInstancer._rebin` (`src/js/runtime/objects/ObjectInstancer.js:1267`) walks
every instance of every asset on the CPU, tests it against the frustum, picks a LOD level, and
copies its matrix into that level's buffer, which is then uploaded. One count serves the camera
pass and all three shadow cascades, which is why the frustum is padded by each asset's shadow
reach (`_shadowPad`): a tall tree barely culls at all.

**With compute:**

1. All instance transforms and bounding spheres live in one storage buffer, written once when
   instances are placed or re-dropped.
2. A compute pass per view (the camera, and each cascade) tests every instance and writes the
   survivors' indices into a per-level visible list, using an atomic counter per level or a
   prefix-sum compaction.
3. The counters land directly in an indirect draw buffer. Each level is drawn with
   `drawIndexedIndirect`, and the vertex shader reads its transform through the index list.

What this buys:

* The per-frame CPU walk and the buffer uploads are gone. Cost no longer scales with instance
  count on the main thread.
* Each view culls for itself. The camera pass culls tightly; each cascade culls to its own box.
  The shadow pad and its clamp go away, and so does the trade-off in their comments.
* The LOD crossfade stays as it is: an instance in a fade band is appended to two lists with
  complementary cut values.
* Hierarchical-Z occlusion culling becomes possible later (test spheres against a depth pyramid
  from the previous frame), which matters in forests where most trunks hide other trunks.

**Costs:** picking (`pickInstance`) maps a slot back to an instance through `slotInst`, which
would no longer exist on the CPU. Keep a CPU-side spatial grid for picking and for the physics
queries, which is the grid suggested in algorithms A2 anyway. `ObjectFloat` writes moving
transforms; those become partial buffer writes.

The CPU grid from A2 is worth doing first regardless: it is the fallback for WebGL2 and the
structure the compute pass's inputs are built from.

---

## W2. Bake the displaced terrain height per tile

**Today:** the terrain vertex shader (`src/glsl/terrain/terrain.vert`, `main` at line 357)
computes each vertex's height from scratch every frame:

* three height fetches (self, parent, grandparent);
* the splat gather: for each of two tiles, a probe and four texels, each with one or two weight
  fetches and one or two index fetches;
* up to eight material slots, each a three-tap hex-tiled height sample plus a parameter fetch;
* the water-field flatten test (four fetches) and the impression field.

That is on the order of sixty texture fetches per vertex, for 16 641 vertices per patch, for
every patch, every frame, whether or not anything changed. Combined with A1 (no frustum
culling), a large share of it is for vertices that are off screen.

**Change:** compute `height + displacement` once per tile into an R16F or R32F "drawn height"
layer, when the tile streams in and when a brush or the water field touches it. The vertex
shader then does three fetches and a morph blend. The impression field stays live, since it
changes per frame and is one fetch.

Things to get right:

* Displacement is sampled at a mip chosen from vertex spacing, so each LOD's tile bakes at its
  own spacing. That is what the shader does now, so the look is unchanged.
* The morph between a tile and its parent must blend two *baked* heights. Today the splat
  weights are blended first and displacement sampled once. Those differ slightly mid-morph;
  check it against the stream-crack tests.
* `getDisplacementAt` on the CPU currently reproduces the shader bit for bit. With a bake, the
  CPU can read the baked layer back (asynchronously) or keep its own evaluation. Keeping the
  evaluation and testing it against the bake preserves the parity test.

This works in WebGL2 as a render-to-layer pass through the existing `TileTextureArray`. Compute
makes it simpler (no quad, no viewport traps, write straight to a storage texture) and lets it
run for many tiles in one dispatch.

---

## W3. One instanced draw for all terrain patches

**Today:** each patch is its own mesh with its own material, about thirty uniforms set per
patch (`CDLODPatch.setTile`), and its own draw call. Three re-validates and re-uploads those
uniforms per draw.

**Change:** one patch geometry, one pipeline, one draw with `instanceCount = visiblePatches`.
Per-patch data (origin, size, the layer indices, morph ranges, displacement scales) goes in one
storage buffer indexed by `instance_index`. Frame constants go in one uniform buffer. If the
patch list is static between camera moves, record it once in a render bundle.

The gain is CPU time in the render loop: fewer state changes and no per-patch uniform traffic.
On a scene with about a hundred patches that is small in absolute terms, but it is on the main
thread, where the director, the instancer and A-Frame are already competing. Under WebGL2 a
smaller version of this is possible with instanced attributes.

---

## W4. A cached material clipmap for the terrain surface

This is the largest available win for the terrain and it is not really about the API.

**Today:** every terrain pixel, every frame, blends up to eight material slots. Each slot
samples albedo, normal and ORM, each of those through up to three triplanar projections, each
projection through up to three hex-tiling taps. The shader's own comments record the work
already done to cut taps below threshold weights (15.0 to 10.5 to 8.6 ms at 4K). That is the
ceiling for a shader that recomputes the surface every frame.

**Change:** cache the *result* of the blend. Keep a clipmap (a few nested square textures
centred on the camera, each covering twice the area of the last at the same resolution) holding
the composited albedo, normal and ORM of the ground in the top-down projection. Update it
incrementally: when the camera moves, only the newly exposed strips are rendered; when a brush
paints, only the touched region. The terrain fragment shader then reads three textures for the
top-down part of the surface and keeps the full path only where it is needed:

* steep faces, where the side projections carry real weight (the triplanar weights already say
  where that is);
* the nearest few metres, if parallax or height-blend detail there needs per-pixel evaluation.

The per-pixel cost of flat and rolling ground, which is most of the screen in a landscape,
drops from tens of fetches to a handful. This is what virtual texturing does for terrain in
shipped engines. Hex tiling, triplanar and the height blend all still run, but once per texel
of cache when it is first needed, not once per pixel per frame.

Compute or cheap render passes make the incremental updates easy to schedule, and WebGPU's
explicit resource model suits a cache with partial updates. It is doable in WebGL2 with the
same render-to-layer machinery the tile arrays use.

Decide the precision question first: the cache stores a filtered result, so anisotropic
filtering and mip selection apply to the cache, and specular aliasing at distance needs the
normal variance folded into roughness when the mips are built.

---

## W5. Editor bakes as compute

The bakes run in workers on the CPU, apart from the water solver, the noise generator and splat
compositing, which already run as WebGL fragment passes. All of them are data-parallel.

| Bake | Today | As compute |
| --- | --- | --- |
| Shallow water (`WaterFVGPU.js`) | Fragment passes, MRT ping-pong, an 8x8 reduction chain for the time step | Several substeps per dispatch; the max-speed reduction in the same pass through workgroup reductions; storage textures in the exact formats needed. The boundary pass can scatter (sources, sinks) instead of gathering. |
| Insolation (`InsolationBake.js`) | CPU, texels x sun samples | Trivially parallel. One dispatch; the sun track is a small buffer. |
| Horizon (`HorizonBake.js`) | CPU line sweeps | Lines within one azimuth are independent: one invocation per line running the stack sweep, or a brute-force march against a max-height mip pyramid, which is simpler on a GPU. |
| Light bake (`LightBake.js`) | CPU worker | Heightfield ray marching against the same max-height pyramid. This is the one where compute changes what is affordable: more rays, more bounces. |
| Thermal erosion | CPU, in place | The Jacobi form (algorithms A3) is a stencil pass. |
| Hydraulic erosion | CPU, serial droplets | Only by changing the model (algorithms A10). |
| Sound probes (`SoundProbeBake.js`) | CPU worker | Ray casts per probe; parallel per probe. |
| Material mips (`core/mip-generator.js`) | CPU | A compute downsample, with alpha coverage preserved in the same pass. |
| Layer replay, splat compositing | Mixed | Brush dabs become instanced quads or compute scatters into the layer textures. |

Two general gains apply to all of them: results stay on the GPU for the preview, so nothing is
uploaded after a bake finishes, and progress no longer depends on yielding in a worker.

Keep the CPU versions. They are the reference the GPU versions are tested against, and the
fallback when no adapter is available.

---

## W6. The sun shadow moment pipeline

**Today:** three cascades at 4096 squared in RGBA32F, a blur scratch target, and mips. The
header of `TerrainSunCSM.js` puts the total at about 1.07 GB. Each cascade refresh is a caster
render, two separable blur passes over 16.7 million texels, and a mip chain.

What WebGPU allows:

* **Blur and mips in compute.** A separable blur as a compute pass can read and write in tiles
  that fit the cache, and the mip chain can come out of the same pass. The gain is moderate; the
  work is bandwidth bound either way.
* **Render depth, derive moments.** Render casters to a 32-bit depth target, with no colour
  attachment, and compute the four moments in the blur's first pass. The caster pass then
  writes 4 bytes per texel instead of 16 and needs no fragment shader for opaque casters.
* **Half-float moments** are already an option in `csm.js` (`storage: 'half'`) and halve
  everything. The variance-floor change in the maths review (M4) is the thing to settle first,
  because it decides whether half floats have enough mantissa.
* **Per-cascade culling** from W1 means a cascade renders only the casters inside it.

What stays the same: the receiver side. Two `textureLod` taps per cascade is already lean.

---

## W7. Smaller things

* **Compressed textures.** The material arrays are uncompressed RGBA8 `DataArrayTexture`s with
  runtime-generated mips. BC7 (desktop) through KTX2 or Basis would cut their memory to a
  quarter and remove the mip generation. WebGL2 can do this too through extensions; WebGPU
  makes it a named feature (`texture-compression-bc`).
* **Partial array updates.** Setting `needsUpdate` on a `DataArrayTexture` re-uploads every
  layer. `writeTexture` targets one layer and one region, which matters when a single material
  is edited.
* **Timestamp queries.** Per-pass GPU timings from inside the page. The shader comments quote
  frame times measured by hand; this would make them a number in the stats overlay, and it is
  the tool for deciding the order of everything above.
* **Wind bend field and impression field** (`WindBendField.js`, `ImpressionField.js`) are small
  render-to-texture passes that become compute writes to storage textures. Minor gain, simpler
  code.
* **Uniform buffers.** Light, fog, sky and cascade parameters are currently uniforms pushed to
  every material each frame (`_applyLightingUniformsAll`, `_applyCsmUniforms`). One frame-level
  buffer bound once replaces all of that.

---

## What WebGPU will not fix

* **Terrain fill cost** without W4.
* **Overdraw from alpha-tested foliage.** Still paid per pixel. A depth pre-pass for cutout
  foliage, or the occlusion culling mentioned in W1, are the levers.
* **Main-thread work** in the director: quadtree selection, streaming, the height journal.
  These are algorithmic (see the algorithms review) and would benefit more from moving to a
  worker than from any GPU API.
* **Memory.** A WebGPU port by itself holds the same textures. The reductions come from W6 and
  from compressed formats.
