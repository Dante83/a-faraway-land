# Algorithm review

Structural and algorithmic problems, most valuable first. Items A1 to A5 are runtime frame cost;
A6 onward are bakes and tools. Confidence tags are explained in the [README](README.md).

---

## A1. Terrain patches are never frustum culled - Confirmed

**Where:** `src/js/runtime/geometry/CDLODPatch.js:133` sets `frustumCulled = false`, and nothing
in `TerrainDirector` replaces it. `_collectNeededNodes`
(`src/js/runtime/director/TerrainDirector.js:1449`) selects by distance alone.

Every selected node is drawn, in all directions. Each patch is 129 x 129 vertices running the
terrain vertex shader, which is the most expensive vertex shader in the project (see
[WebGPU W2](03-webgpu.md)). With the default `minLod: -4` and nine bands the selection is on the
order of a hundred patches, and at a normal field of view well over half of them are behind or
beside the camera.

Three's own test is off for a good reason: the patch geometry is a unit square that the shader
moves, so its bounding sphere means nothing. The fix is a manual test in the director:

1. Keep a min and max height per tile. It is one pass over the tile when it is decoded, and the
   brush engine already knows which tiles it touched. Add the displacement depth and skirt.
2. Per node, build the box from the node's XZ rectangle and that height range, and test it
   against the six camera planes. `ObjectInstancer._updateFrustum` already extracts them into the
   same origin space.
3. Set `mesh.visible` from the result.

The sun shadow pass must not use the camera's answer. The terrain caster already has its own
footprint cull (`footprintHitsRect`), so the simplest arrangement is: visibility for the main
pass from the camera test, visibility for the caster pass from the footprint test, set around
each render.

Streaming should keep using the full selection, so turning the camera never waits on a tile.

---

## A2. Placed objects are culled by a linear walk per asset - Confirmed

**Where:** `ObjectInstancer._rebin`, `src/js/runtime/objects/ObjectInstancer.js:1267`.

Each repack walks every instance of the asset: a hidden-set lookup, a sphere against six planes,
a distance, a coverage, a level pick, and then a copy into the level's buffers. The transform
cache already removed the terrain sampling from this path, which was the worst of it. What is
left is still O(instances) per asset per repack, plus a buffer upload.

A uniform grid removes most of it without touching the GPU side:

* Bucket each asset's instances into cells (32 m is a reasonable start) when transforms refresh.
  Keep each cell's bounding box and largest instance radius.
* Per repack, classify each cell against the frustum and the draw distance: fully out (skip the
  whole cell), fully in (copy the cell's instances with no plane tests), or straddling (test
  each instance as now).
* For a cell that is fully in and far enough that the whole cell falls in one LOD level with no
  crossfade, the level pick is per cell too.

For a field of grass most cells are fully out or fully in, so the per-instance work falls to the
ring of cells on the frustum boundary and the LOD boundaries.

The shadow pad (`_shadowPad`) is a compromise forced by one instance count serving both the
camera pass and the cascades. It disappears if each view has its own visible list, which is what
GPU-driven culling gives ([WebGPU W1](03-webgpu.md)).

---

## A3. Thermal erosion sweeps in place - Confirmed, measured

**Where:** `_thermalPass`, `src/js/runtime/terrain/ErosionBake.js:316`; `_fillCellSinks` at
`:356` has the same shape.

The pass reads and writes the same grid in scan order. A cell processed later sees neighbours
that have already moved in this pass, so material is carried further in the scan direction than
against it.

Measured on a radially symmetric 60 degree cone (129 x 129, 1 m cells, one droplet so the result
is thermal only): the output differs from its own mirror image by up to **0.36 m**, against a
largest height change of 2.9 m. That is a 12 % directional bias. On real terrain it shows as
talus fans that lean toward +X and +Z.

Fixes, either of which also makes the pass parallel:

* **Jacobi:** read from one buffer, accumulate deltas in a second, apply at the end. Symmetric
  by construction. Halve `thermalRate` or under-relax to keep it stable, since simultaneous
  updates can overshoot where the in-place sweep could not.
* **Red-black:** two half-sweeps on a checkerboard for the four axis neighbours. Keeps the
  faster convergence of in-place updates. The diagonal neighbours need a four-colour pattern.

A cheap stopgap is to alternate the sweep direction on each iteration, which cancels most of the
bias without changing the structure.

The same run showed total height drifting by -0.013 %, from the final clamp and sink fill. That
is small enough to leave.

---

## A4. LOD selection is distance only - Confirmed

**Where:** `_collectNeededNodes`, `TerrainDirector.js:1449`; bands at `:116`.

A node splits when its distance falls inside a fixed band. A salt flat and a cliff face at the
same distance get the same vertex density. The usual refinement is a geometric error per node:
the largest height difference between the node's own mesh and its finest data, computed once per
tile at bake time and stored in the tile manifest. A node then splits when

```
error_m * screenHeight / (2 * distance * tan(fov / 2)) > pixelTolerance
```

and distance bands become an upper limit, not the rule. Flat ground drops two or three levels
early, steep ground keeps its detail, and one tolerance in pixels replaces nine tuned distances.

The CDLOD morph ranges are per band today, so this needs care: the morph has to complete before
the split distance, whatever chose that distance. Keeping the band structure and using the error
only to *refuse* a split (never to force one early) preserves every morph invariant and still
collects most of the saving.

Smaller points in the same function:

* It builds an object keyed by a string (`lod + ':' + tx + ':' + ty`) every tick, allocates a
  bounds object per visit through `tileBounds`, and is followed by two `Object.keys().forEach`
  passes with closures. `tileMath.tileId` already packs a node into an integer; a reused array
  of node records keyed by that would remove the per-frame garbage.
* `tileId` gives x and y twelve bits each (`src/js/core/tile-math.js`). That is 4096 tiles per
  axis at any one level. Fine for an 8 km world; it is a silent wrap, not an error, beyond that.

---

## A5. Height queries: bilinear on the CPU, triangles on the GPU - Likely

**Where:** `getHeightAt` and `_alSampleTile`, `TerrainDirector.js:2225`.

The CPU samples a quad bilinearly. The GPU draws the quad as two triangles split along one
diagonal. At the centre of a quad the two differ by a quarter of the quad's twist,
`(h00 + h11 - h01 - h10) / 4`. On rough ground at the finest spacing that is centimetres, enough
for a foot or a small prop to float or sink visibly. `getDrawnHeightAt` exists for the displaced
surface; if it does not already pick the triangle, it should.

Three cheap things in the same path:

* `ALand.core.heightEncoding(this.mapJson)` is called on every query. Cache it with the map.
* The memo covers only LOD 0. A query over a coarser resident tile walks every level with a
  cache lookup at each, every time.
* `getNormalAt` uses a fixed 1 m offset. Where the tile spacing is coarser than that, both
  samples fall in the same quad and the normal is the quad's bilinear gradient, not the surface
  slope. Using `max(1 m, residentSpacing)` is more honest.

---

## A6. Terrain raycast can step through thin features - Likely

**Where:** `raycastTerrain`, `TerrainDirector.js:2158`.

The march steps by `max(diff * 0.5, 1 m)`. That is safe only where the ground rises toward the
ray at less than 2:1. A ray grazing a cliff, or a spire narrower than the step, can be passed
over, and the editor cursor then lands on the ground behind it. The loop also caps at 400 steps.

A min-max pyramid over the height tiles fixes both: walk the ray through the quadtree, skip any
node whose maximum height is below the ray's lowest point over that node, and descend otherwise.
It is exact and visits about `log(n)` nodes per crossing. The same pyramid is what A1 and A4
want, so it pays for itself three times.

---

## A7. Shallow-water solver refinements - Likely

**Where:** `src/js/runtime/terrain/WaterFVReference.js` and its GPU twin.

The scheme is sound (see the maths review). Four things would improve it:

1. **Negative-depth debt is handled two ways.** The CPU reference (`:266`) removes the missing
   volume by scaling *every* cell, so a wetting front on one side of the map lowers a lake on
   the other. The GPU solver's header already records this as a known divergence: it clips
   locally and banks the clipped depth instead, and notes the clip fired in 0 of 2024 steps on
   the hero-creek crop. So it is rare, and the two solvers disagree when it happens. A
   draining-time limit removes the case from both: scale a cell's outgoing fluxes so they
   cannot remove more than the cell holds this step. It is local, exactly conservative, needs
   no global sum, and the reference and the GPU then agree by construction.
2. **Minmod** (`:134`) is the most diffusive limiter there is. It rounds off hydraulic jumps and
   smears narrow channels. The generalised minmod with theta about 1.3, or van Albada, keeps the
   scheme stable and holds channels a cell or two narrower.
3. **One global time step.** The step is set by the fastest cell anywhere. A single fast shallow
   cell at the lip of a fall throttles the whole domain, and the solve is a march to steady
   state. Options, in order of effort: cap the velocity used for the CFL in cells below a depth
   threshold; local time stepping, which is legitimate when only the steady state matters;
   or multigrid, solving coarse first and prolonging.
4. **Time is accumulated in a float32** on the GPU (`WaterFVGPU.js:325`, `p.y + dt`). After
   about a hundred thousand steps the accumulated time is large enough that adding `dt` loses a
   few percent. It matters only if anything compares that clock against a target. The step
   count in the next channel is exact to 16 million.

---

## A8. Valley carving: the flood tilt, D8 and the chamfer metric - Likely, small

**Where:** `_priorityFlood` (`ErosionBake.js:382`), `_flowAccumulate` (`:442`), `_carveValleys`.

* **Epsilon tilt.** The flood raises each filled cell `1e-6` above its parent, in normalised
  height. Across a filled basin 2000 cells wide that is `2e-3` of the envelope: 2 m on a 1000 m
  envelope. The valley bed is then cut relative to that tilted surface. The cleaner approach is
  to leave filled areas flat and route across them with a flat-resolution pass (Garbrecht and
  Martz, or Barnes's 2014 variant), which assigns directions from distance to the outlet without
  changing any height.
* **D8** sends all of a cell's flow to one neighbour, so channels follow the eight compass
  directions on long uniform slopes. D-infinity (Tarboton) or a multiple-flow split on the
  hillslopes, switching to D8 above the channel threshold, gives natural drainage patterns.
* **Chamfer distance.** The two-pass side-slope relaxation uses weights 1 and sqrt(2), which is
  up to 8 % off Euclidean, so valley walls are slightly octagonal in plan. A 5x5 chamfer mask
  brings that under 2 %.

---

## A9. Horizon map: one ray per azimuth bin - Likely

**Where:** `src/js/runtime/terrain/HorizonBake.js:54` (`azimuths: 24`); runtime lookup at
`src/glsl/terrain/terrain.frag:312`.

Each of the 24 bins holds the skyline along one exact direction, and the shader interpolates
between two bins. A peak that sits between two directions and is narrower than the 15 degree
gap is missed by both, so its shadow never appears; a peak hit by exactly one direction casts a
shadow that fades in and out across 15 degrees of sun travel. A feature needs to be wider than
about a quarter of its distance to be caught reliably.

Two fixes:

* **Store the sector maximum.** Sweep three or four sub-directions inside each bin and keep the
  highest angle. Every shadow is then present, at the cost of slightly early shadow at sector
  edges. The sweep is already O(n) per line, so this is a constant factor on the bake.
* **Raise the bin count where it matters.** The sun only crosses part of the compass. Spending
  the bins on the azimuths the sun track actually visits, which the insolation bake already
  knows, roughly doubles the resolution for free.

---

## A10. Droplet erosion is serial by construction - Confirmed

**Where:** `_dropletBatch`, `ErosionBake.js:217`.

Each droplet reads terrain the previous droplet changed, and the random stream fixes the order.
It cannot be parallelised or moved to the GPU without changing the output. If bake time matters,
the alternative is a grid method: the virtual-pipe model (Mei, Decaudin and Hu, 2007) keeps
water, sediment and flux per cell and updates them all at once. It is deterministic, parallel,
and produces the same class of result. It will not reproduce existing bakes, so it would be a
new erosion mode, not a replacement.

---

## A11. Smaller items

* **`nearestSafePoint`** (`NavmeshQueryCore.js:323`) searches rings out to 64 m, one probe per
  metre of circumference: about 13 000 probes in the worst case, each with five height queries.
  It runs when an avatar is stuck, which is exactly when a hitch is noticed. A distance-to-safe
  field baked with the navmesh makes it one lookup and a short gradient walk.
* **`HS.loops`** (`src/js/core/hull-section.js:43`) matches segment ends by rounding to a grid.
  Two ends closer than the tolerance but on opposite sides of a rounding boundary get different
  keys and the loop fails to close, which falls back to the convex hull. For a catamaran that
  means the cap covers the water between the hulls. Checking the neighbouring keys as well, or
  welding vertices before slicing, closes those loops.
* **Per-patch materials.** Each patch owns a material and its uniforms. `tick` rewrites
  impression uniforms for every patch every frame whether or not the field moved. A dirty flag
  is enough under WebGL; under WebGPU this becomes one shared buffer (see the WebGPU notes).
