# Next-iteration review

A read-through of the runtime (`src/js`, `src/glsl`) and the editor bakes, looking for maths
mistakes, algorithm problems, places where WebGPU would change the picture, and what a
scripting layer should look like. Nothing in the code was changed for this review.

| File | What is in it |
| --- | --- |
| [01-math-review.md](01-math-review.md) | Formulas that look wrong or drift from their stated intent, plus the list of what was checked and found correct. |
| [02-algorithms.md](02-algorithms.md) | Algorithmic and structural problems: culling, LOD selection, bakes, solvers. |
| [03-webgpu.md](03-webgpu.md) | Where WebGPU buys real performance, where it does not, and what the port will trip over. |
| [04-scripting-and-dsl.md](04-scripting-and-dsl.md) | Language and runtime architecture for client-side scripting, a DSL sketch, and how an MCP server falls out of it. |

## How confident each finding is

Every finding is tagged:

* **Confirmed** - read in the code and either derived on paper or measured by running it.
* **Likely** - the code says what is described, but the visible effect has not been measured.
* **Worth testing** - a hypothesis with a specific experiment attached. Several areas (the sun
  shadow maps especially) have clearly been tuned at length, so these are offered as experiments,
  not corrections.

Two things were measured by running the existing test harness with throwaway scripts:

* Thermal erosion is not symmetric on a symmetric input (see algorithms, A3).
* Hydraulic erosion depth does **not** depend on the size of the height envelope. That was a
  suspicion; it is refuted (about 4 % drift from 200 m to 4000 m), and is listed under "checked
  and correct".

Everything else is from reading. The full test suites were not run and no browser was involved,
so nothing here speaks to frame times on real hardware.

## The ten that matter most

In rough order of value for effort:

1. **Terrain patches are never frustum culled** (algorithms A1). Every patch around the camera
   is drawn, including those behind it, and each one runs the heaviest vertex shader in the
   project. A per-patch box test is small and should cut terrain vertex work by more than half.
2. **Light colours are sRGB values used as linear ones** (math M1). Colour temperature and tint
   both go into `Color.setRGB` unconverted, so warm lights are washed out and a mid-grey tint is
   more than twice too bright. It affects live lights and the light bake alike.
3. **Buoyancy probes sit at the wrong inset** (math M2). At 0.85 the righting stiffness is 2.17
   times the hydrostatic value, so boats roll about 1.5 times too fast. Moving the probes to
   0.577 makes it exact for a box. The same constant lives in a-water.
4. **Placed objects are culled and binned one by one on the CPU** (algorithms A2, WebGPU W1).
   A spatial grid fixes most of it today; GPU-driven culling removes it entirely and lets each
   shadow cascade cull for itself.
5. **The terrain vertex shader does about sixty texture fetches per vertex** (WebGPU W2).
   Baking the displaced height once per tile, when the tile loads or is edited, turns that into
   one fetch.
6. **Thermal erosion sweeps in place**, so its result depends on scan direction (algorithms A3).
   Measured: 0.36 m of asymmetry out of 2.9 m of movement on a symmetric cone.
7. **The terrain fragment shader is fill-rate bound and WebGPU alone will not fix it**
   (WebGPU W4). A cached material clipmap is the change that would.
8. **LOD selection is distance only** (algorithms A4). A flat plain gets the same triangle
   density as a cliff. A per-tile error bound lets flat ground drop levels early.
9. **The EVSM variance floor is constant in warped space** (math M4), so the depth it stands for
   varies by a factor of e^5 = 148 across each cascade's slab. Worth one A/B test against the
   peter-panning the comments describe.
10. **Scripting: TypeScript in a sandboxed QuickJS worker, with one schema driving everything**
    (scripting doc). The schema generates the typings, validates the DSL, builds the editor
    panels and defines the MCP tools, so the four never drift apart.

## To check: two changes that never reached main

As of 2026-12-22 neither of these is in `main`. Check whether each is still needed before porting it.

* **Visitor light budget** (`560fd3d`, 2026-11-13, was `claude/epic-franklin-3maqbp`): a world sets
  how many dynamic point and spot lights visitors can borrow (`dynamic-points`, `dynamic-spots`).
* **Broad footing for bodies** (`e623fce`, 2026-11-09, was `claude/epic-ramanujan-o91hn9`): stops a
  walking body popping up onto a rail head (`supportM`).

Their branches were deleted. A copy is kept outside the repo, on Dante's machine only:
`/home/david/Documents/webland/a-faraway-land-deleted-branches-2026-12-22.bundle`, under
`refs/rescue/heads/claude/...`. Port the source and tests by hand, then rebuild `dist`.
