# WATER-LBM: a lattice-Boltzmann shallow-water river solver

Design, 2026-09-18. Branch `lbm-river-solver`, a worktree cut from `water-carve-channels`
@ bfb9de5. It inherits the D8 solve with stages 5b–5e, `edgeMinDepthM` 0.15 and the
displacement flatten, because the LBM warm-starts from D8.

## Why

The D8 solve decides **where** water goes: routing, discharge, lake bodies and carve. It
cannot say **how** water moves once it is there. a-water's hero-creek test world measures
the gap (baseline in a-water's WATER-TYPES-PROGRESS.md, graded by
`hero-creek/survey/baseline.py`):

| metric | D8 | the LBM should give |
|---|---|---|
| boulder mound: max level over the creek upstream | 1.14 m | a few cm of pile-up |
| side outlet: surface over its own pond | +0.45 m | ≤ 0 (the surface drops over a sill) |
| main outlet: dry metres of the first 60 m | 45 | 0 |
| pond outflow split, main / side (equal sills) | 0 / 100 % | both carry flow |

Jean-Philippe Grenier's River Editor (80.lv) is the target:
- a D2Q9 lattice Boltzmann solve of the shallow-water equations;
- 9 components per cell, fp16 was enough for him, ping-ponged;
- a 512×1024 grid on the GPU;
- the velocity field advects foam and UVs.

a-water already has the rendering half from Phase 4. This is the simulation half. His
article gives no boundary or wet/dry details. It points to the textbook, which this design
follows: J. G. Zhou, *Lattice Boltzmann Methods for Shallow Water Flows* (2004).

## Where it runs

**First as an editor bake, in the same slot as D8 and with the same tile contract.**
- `generateWaterSolve` (editor/src/layer-bridge.js) samples the bed grid, runs the D8 worker,
  and parks the result in `B._waterSolve` for the preview and `WaterTileExport`.
- The LBM runs between the worker's result and `_park()`. It takes D8's fields as its
  initial state and returns `level/depth/velX/velZ/energy/type` in the same shapes and units.
- Nothing downstream changes: the export, the tiles, a-water.
- It runs on both paths: the interactive solve, and Bake & Export's `carve:false` re-solve.
- Behind `settings.water.params.lbm` (default off until hero-creek passes).

**Later, the same shaders as a live camera window in a-water.** a-water's WaterField cascade
0 is 512² at 1 m, the size of Grenier's domain. So the GLSL lives in strings that do not
depend on the editor, run by a small THREE-based stepper that either repo can drive.

## The method

D2Q9 shallow-water LBM (Zhou 2004). Per cell, nine distributions fα; the depth is
h = Σ fα and the velocity is u = Σ eα fα / h. Lattice speed e = Δx/Δt with Δx = the solve
grid spacing (1 m).

- **Equilibrium** (Zhou eq. 3.x). The rest particle, the four axis directions and the four
  diagonals get the usual gh², h(e·u), h(e·u)² and hu² terms with weights 1, 1/6 and 1/24.
- **Collision.** BGK with relaxation τ = 0.515. *(Amended by milestone 1: the planned
  Smagorinsky eddy viscosity is implemented but off, because it made the dam break worse.)*
- **Forces**, applied with Zhou's centred scheme: the force is evaluated at the midpoint
  between x and x − eαΔt. That scheme is what makes still water over a bumpy bed stay still
  (the "lake at rest" test below). *(Amended by milestone 1: exact balance needs weights of
  1/3 axis and 1/12 diagonal, applied only on wet–wet links.)*
  - **Bed slope:** −g h ∇b.
  - **Bed friction:** Manning, −g n² |u| u / h^(1/3), with n = 0.035, the same n as D8, so
    both solvers agree on uniform-flow depth.
- **Stability:** choose e ≥ 2·√(g·h_max) and ≥ 3·|u|_max over the domain.
  - A 1.5 m pond with 3 m/s currents gives e ≈ 9 m/s and Δt ≈ 0.11 s.
  - A steady state over a 1 km river is ~10⁴ steps, a few seconds on a GPU at 1024².

### Wet/dry

The hard part of shallow water. Following Liu & Zhou's wetting–drying treatment (J. Fluid
Mech. 2014):
- Below h_dry (≈ 1 mm) a cell is **dry**, and it bounces back distributions arriving from a
  wet neighbour whose surface is lower than its bed. *(Amended by milestone 1: a dry cell is
  reset to the equilibrium of what arrived, with its speed capped; it is not relaxed to rest,
  which stalled fronts. There is no separate film damping: implicit Manning, whose drag grows
  as h^(−4/3), does that job.)*
- A dry cell wets when a neighbour's surface stands above its bed. That is how ponds find
  their own shorelines, which is exactly the case D8 got wrong.

### Boundaries: from D8's intents and bodies

| what | treatment |
|---|---|
| sources (discharge Q) | mass source Q·Δt/Δx² per step at the source cell, injected at equilibrium along D8's direction there |
| ocean (D8's ocean body) | Dirichlet surface = sea level, zero-gradient velocity (an open sea) |
| map edge | zero-gradient outflow |
| user lakes (fixed level) | Dirichlet surface at their level |
| deep auto-lakes (> h_freeze, ~3 m) | Dirichlet at D8's body level; keeps e small (the pond in hero-creek is 1.5 m, so it is simulated) |
| waterfalls (D8 fall segments) | cut out of the domain: the lip is an outflow, and the foot re-injects that outflow each step with its momentum (the Phase 6 coupling: a particle solver will later carry the fall between them) |
| walls/obstacles | none needed: the bed is the terrain, and a boulder is a bump |

### Convergence

Stop when, over a rolling window of 200 steps:
- the maximum change in surface height is < 1 mm;
- the mass balance |Σ inflow − Σ outflow| / Σ inflow is < 1 %.

There is a hard step cap, with a warning if it is hit. The warm start from D8 means the
creeks are already roughly full; only the redistribution has to converge.

### Outputs

| field | how |
|---|---|
| level | bed + h |
| depth | h |
| velX, velZ | u |
| energy | Froude / `froudeWhitewater`, D8's formula |
| type | D8's body classes, with river vs whitewater from the new energy |

`bodies` and `waterfalls` are kept from D8. Dry cells are exactly dry (h < h_dry → depth
0), the same as the export's coverage mask.

## Precision and memory

**fp32** (`RGBA32F`, texelFetch, no filtering). Grenier found fp16 enough in real time,
but:
- steady-state convergence needs small velocities to settle;
- a-water's notes record radeonsi sampling half-float targets wrongly.
- The live a-water window can revisit fp16 on known-good drivers.

The state is 9 floats in 3 RGBA textures, ping-ponged: 1024² is 100 MB. That is fine for an
editor bake at hero-creek size, but not dense at island-sholes' 4096² (1.6 GB).

## Milestones

1. **CPU reference** (`src/js/runtime/terrain/WaterLBMReference.js`): the same equations in
   plain JS, for small grids and Node tests (`tests/test-water-lbm/`):
   - **lake at rest over a bumpy bed:** |u| < 1e-4 after 10⁴ steps (well-balanced);
   - **uniform channel flow:** depth → Manning normal depth, within 2 %;
   - **dam break over a dry bed:** front position against Ritter's analytic solution;
   - **mass conservation:** closed box, drift < 1e-6.
2. **GPU stepper** — DONE 2026-09-19 as `WaterFVGPU.js` (GLSL strings + a THREE runner),
   with parity against the CPU reference in headless Chrome. See milestone 2 below.
3. **Editor integration** behind the flag — BUILT 2026-09-19 (`WaterFVBake.js`), awaiting
   Dante's Solve Water and the a-water look. See milestone 3 below.
4. **Large worlds.** The active domain is D8-wet + margin. It is split into ≤ 1024² windows,
   solved upstream to downstream, each window's inflow the previous window's outflow.
   island-sholes.
5. **Later:** the live a-water window (512² at 1 m, D8 or baked-LBM boundary conditions at
   its edges).

## Milestone 1 (2026-09-18): the CPU reference

`src/js/runtime/terrain/WaterLBMReference.js`, tested by `tests/test-water-lbm/run.sh`
(16 checks, ~15 s, all pass). The tests changed the method in six places, all in the
reference's header:

- **Bed force weights: 1/3 axis, 1/12 diagonal**, twice the equilibrium's gh² weights.
  - A single 1/6 for all eight directions gives the right total force but left still water
    moving at 7 cm/s.
  - With these weights the arriving population equals the destination's own equilibrium, so
    lake-at-rest holds to 1e-14.
  - The force is applied only on wet–wet links, because it cancels in pairs; one-sided at a
    shoreline it created 4% of the water.
- **Domain walls are free-slip mirrors**, and a reflected diagonal lands one cell along the
  wall, carrying the bed force. River banks keep full bounce-back.
- **Friction and speed cap by exact difference.** The cap is 0.5 e. Dry cells reset to the
  equilibrium of what arrived, with no relaxation to rest (that stalled fronts). Negative
  cells are zeroed with the deficit taken back from wet cells, so volume is exact.
- **tau 0.515.** At 0.55 the lattice viscosity doubled the drag in a 6 m channel. Smagorinsky
  is implemented but OFF: it made the dam break worse.

| check | result |
|---|---|
| lake at rest (all wet / with a dry island) | max \|u\| 1e-14; volume drift 1e-16 |
| uniform channel vs Manning | 0.15 % |
| spill into a dry 1 % channel | outflow = inflow within 1 %; depth +6 % over Manning (12 m channel) |
| weir head vs broad-crested theory | +11 % / −14 % at q 0.8 / 3.2 m³/s |
| **two equal sills (the hero-creek split)** | **50.5 / 49.5 %** (D8: 0 / 100) |
| Stoker wet dam break | shock position −3 %; middle state **−20 % (KNOWN LIMIT)** |
| Ritter dry dam break | front 24 m vs 94 m (**KNOWN LIMIT**); volume exact |

**Known limits.** All three are measured, not guessed:
- **Transient fronts.** A dam discontinuity choked at the critical point, and fronts over dry
  ground are slow. Neither changes the steady state, which the bake wants.
- **Narrow channels run deep.** No-slip banks add drag on top of Manning: +15 % at 6 cells,
  +7 % at 12.

## Real-terrain check (2026-09-18): the hero-creek crop, CPU

Harness: `hero-creek/survey/lbm-crop.js`.
- Crop x 430–600, z 345–660, warm-started from D8.
- D8's discharge enters through an inlet row; the bottom row drains.
- Graded with `grade.py`, the same metrics as `baseline.py`.

Three failures in a row, each fixed and kept as a test:
1. **Feeding the river as a mass source blew up.** 23 m³/s over 14 cells adds 18 cm per cell
   per step. Now a DISCHARGE inlet: the flux is imposed, and the depth comes from the
   downstream neighbour.
2. **An equilibrium inlet at D8's h and v asked for 13 m/s.** D8's stamped h·v across a
   section is not its discharge. Same fix as 1.
3. **A 4 mm film on a sloping bank hit 10 m/s on step 1** (m/h with h → 0). Now
   desingularised velocity (Kurganov–Petrova form, eps = 1 cm), and Manning's floor is 0.1 mm.
   Regression test 4c.

**Still unstable.** Flowing water over a bank rising 0.15 m/cell (the inside of a bend near
(474, 456)):
- wet/dry flickers in a checkerboard from ~40 s;
- by ~85 s there are 2 m waves at 45 m/s.

Structural cause: LBM equilibria go NEGATIVE for thin, fast water, and nothing in the method
keeps depth positive. The zeroing, the debt correction and the speed cap only treat the
symptoms. Liu & Zhou (2014) exist because this is hard. Decision needed (see a-water's
WATER-TYPES-PROGRESS.md): keep hardening the LBM, or move the core to a positivity-preserving
finite-volume scheme (Kurganov–Petrova 2007 with hydrostatic reconstruction), which is what
real-DEM flood models use. Its outputs, tests and GPU structure would be the same.

## The core is now FINITE VOLUME (Dante, 2026-09-18)

After the real-terrain check, the solver core moved to the scheme real-DEM flood models use.
The branch and doc keep the LBM name; the LBM reference stays in the repo for comparison.

**`src/js/runtime/terrain/WaterFVReference.js`**:
- Godunov-type finite volume, unsplit, on the cell grid.
- **Hydrostatic reconstruction** (Audusse et al. 2004): positivity-preserving and well-balanced
  by construction. A dry bank simply carries no flux, so there are no bounce-back rules.
- **HLL flux** with Einfeldt speeds.
- **Second order:** MUSCL/minmod on h, η, u, v, plus the centred bed source, with Heun time
  stepping. It falls back to first order next to dry cells.
- **Semi-implicit Manning.** Desingularised film velocity. CFL 0.3.
- **The same API as the LBM reference**, so the same tests (`SOLVER=fv|lbm`) and the same crop
  harness run on either.

| check | FV | LBM |
|---|---|---|
| lake at rest (with dry islands) | 1e-15 | 1e-14 |
| Manning channel | 0.07 % | 0.15 % |
| Stoker middle state | **0.4 %** | −20 % |
| dry dam-break front (Ritter 94 m) | **72 m** | 24 m |
| spill: depth vs Manning (12 m channel) | **0.0 %** | +6 % |
| free weir head | +14 … +28 % (KNOWN LIMIT) | water ran uphill once the weir was truly free |
| two equal sills | 50.0 / 50.0 | 50.5 / 49.5 |
| thin film on a steep bank, flowing | 0.80 m/s max | 0.83 m/s max |

**FV known limit.** Hydrostatic reconstruction sees a bed drop of about one water depth per
cell as a dry face. It passes dam-break flow there instead of critical flow (Delestre et al.
2012), so a pond over a sharp sill sits ~2–4 cm high. It fades when the drop spans several
cells.

**The weir test was wrong at first.** It had a 1 % channel below the crest, whose normal depth
is above critical, so the weir was submerged and the free-weir formula did not apply. It is now
1D with a 10 % drop. Under the corrected test the LBM's earlier "pass" turned out to be water
running uphill.

### FV on the hero-creek crop (CPU, 2026-09-18)

Stable throughout: 2400 s simulated, 91.6k steps, 36 min on the CPU. Steady by ~1400 s:
constant volume, levels moving < 1 cm per 50 s, outflow within 3.5 % of the inlet's delivered
flow. Graded by `hero-creek/survey/compare-crop.py`, D8 and FV on identical inputs:

| metric | D8 | FV |
|---|---|---|
| side outlet surface over the pond | +0.45 m | **−0.11 m** |
| main outlet dry metres (of 60) | 45 | **0** |
| split main / side | 0 / 100 | **77 / 23** |
| overhang > 15 cm | 0.32 % (max 0.32 m) | **0 %** (max 0.09 m) |
| boulder mound | 0.32 m | 0.20 m |
| pond level | 8.66 (= sill) | 9.31 |

Reading it:
- **The river goes overbank, correctly.** The carved main channel (12 m × 0.6 m) holds ~17 m³/s
  bank-full, and below the confluence it carries 21–23 at the 55 % + 40 % sources. D8's
  4√Q width never knows a channel's capacity.
- **The pond over-tops its 0.6 m rim** (level 9.31 vs rim 9.26). A pond passing 21 m³/s through
  ~28 m of sill needs ~0.6 m of head. The over-topping also skews the split.
- **The boulder mound is stagnation head, v²/2g ≈ 0.2–0.3 m at 2–2.5 m/s.** "A few cm" in the
  target table above was wrong physics.
- **"Sideways > 45°" rose (19 → 31 %).** It was built to catch D8's draped banks and counts real
  eddies and overbank recirculation; retired as a metric for real-flow solutions.
- **Test-world follow-up:** keep the flow in-bank, with lower sources or a deeper channel and a
  taller rim.

## Milestone 2 (2026-09-19): the GPU stepper

`src/js/runtime/terrain/WaterFVGPU.js` — the finite-volume core as WebGL2 fragment passes,
driven by THREE (the editor's renderer). The CPU reference stays the specification; this is
the one that has to finish a bake.

**The shape of a step.** Three grid-sized RGBA32F targets with fixed roles (state, stage 1,
stage 2), a boundary pass, and an optional accumulator pass that banks what the sinks took
and the sources gave. The CFL time step is a GPU reduction (8x8 per pass) landing in a 1x1
control target holding `(dt, time, steps, smax)`, which the other passes sample: **dt never
round-trips through the CPU**, so no step stalls the pipeline. A cell's stencil is the
plus-shape out to distance 2 (nine cells, no diagonals), because west/east reconstructions
use only x-slopes and south/north only y-slopes; reconstructions are recomputed per pixel
rather than stored, which trades bandwidth for a pass and makes it impossible for two
neighbouring pixels to disagree about a shared face.

**fp32 needs the bed near zero.** Hydrostatic reconstruction subtracts bed heights from
surface heights, and at 10^2 m an fp32 ulp is 10^-5 m. The state stores the bed relative to
`bedOffset` (default: the domain minimum) and adds it back on the way out. The
`lake-at-rest-high` scene (the same lake 1200 m up a mountain) exists to keep that honest.

### The bug worth remembering: sampler2D defaults to LOWP

The first parity run was wrong everywhere — still water crept at 3 mm/s, Manning was 35 %
out — and every scene showed the SAME error, 2.4e-4, from step 1, at a fixed cell. It was not
dynamics: **1.2 was reading back as 1.2001953125**, which is fp16.

GLSL ES gives fragment-stage samplers a default precision of `lowp`, and `RawShaderMaterial`
adds no precision header of its own (unlike `ShaderMaterial`). Every `texelFetch` in every
pass was quantised to about half-float while the render targets were honest fp32 — so the
targets tested clean, and only a value that went *through a sampler* showed it. One line,
`precision highp sampler2D;`, in each shader preamble. Anything in either repo that computes
in a RawShaderMaterial wants that line.

### Parity with the CPU reference

`tests/test-water-lbm/check-gpu-parity.mjs`, in headless Chrome through raw CDP (no npm
dependencies; three.js is cached under `.cache/` on first run). It runs both solvers on the
same scenes — `gpu-scenes.js`, shared by both — and diffs the fields.

Most scenes pin `dtMax` below the CFL limit so both solvers walk the *same clock*: otherwise
fp32 and fp64 pick time steps a few ulps apart and the fields differ because they are at
different times, which says nothing about the port. `cfl-dt` checks the reduction chain
itself.

| scene | what it grades | measured |
|---|---|---|
| lake-at-rest | still water stays still | max \|u\| 8.7e-7 m/s; depth vs CPU 3.0e-8 m |
| lake-at-rest-high | the same, 1200 m up (the bed offset) | identical to the above |
| dry-island | wet/dry, nothing climbs | island depth 0; depth vs CPU 3.0e-8 m |
| channel-manning | normal depth over 400 s | 0.03 % from Manning; 3.7e-5 from the CPU |
| dam-break | a moving shock | front identical; depth vs CPU 1.2e-6 m |
| creek | inlet, sinks, wetting banks | depth 7.3e-7 m; in/outflow 8e-7 / 3e-8 rel |
| cfl-dt | the CFL reduction | dt 1e-8 rel, clock 2e-7 rel |

### On real terrain: the hero-creek crop

`hero-creek/survey/fv-gpu.mjs crop`, on the same crop, inflow and convergence test as the CPU
harness — `crop-scene.js` is now the one definition both build from (`lbm-crop.js` was
refactored onto it and reproduces its old run step for step).

- **3020 s simulated in 6.4 s of wall clock**, 115k steps, 18k steps/s. The CPU reference took
  **36 minutes** for 2400 s.
- **Every metric in `compare-crop.py` is identical** to the CPU run: pond level 9.31, split
  77/23, side outlet -0.11 m, 0 % overhang, boulder mound 0.20 m.
- Field-by-field against the CPU steady state: level p99 **0.2 mm**, max 1.2 mm; velocity p99
  1.3 mm/s; the wet mask disagrees on **1 cell in 15450**. The two runs stop at different
  simulated times, so most of that is residual unsteadiness rather than arithmetic.
- The run reports the inlet's **delivered** flow (20.97 m3/s) as well as D8's 22.95: a
  discharge inlet imposes flux and takes its depth from downstream, so what it delivers is
  what the scheme carried. Outflow settles 3.6 % under delivered — the same balance the CPU
  run reported — so it never trips the 1 % "steady" flag, and both runs end on the step cap.

### The whole island, with D8's real boundaries (2026-09-19)

`fv-gpu.mjs world` solves all 1024² of hero-creek at once. The crop harness fakes its
boundaries — an inlet row, a drain row — so this one exists to check that the answer does not
depend on that, and to write the D8 → solver boundary translation that milestone 3 has to do
inside the editor:

| D8 gives | the solver gets |
|---|---|
| a water intent (a point, 16.6 m³/s) | a mass source spread over a DISC of D8-wet cells, sized so one step adds ≤ 2 mm (main: 170 cells, r 9 m, 1.96 mm/step). A point cannot take 16.6 m³/s: at dt 0.017 s that is 28 cm in one cell in one step, which is how the first LBM run blew up. |
| ocean cells (type 0, wet) | Dirichlet at sea level. The river then meets the sea at 0 instead of pouring off an edge, and what arrives is absorbed. |
| a lake body | Dirichlet at D8's level if deeper than 3 m, simulated otherwise. hero-creek's pond is 1.5 m, so it moves. |
| the map edge | open (zero-gradient); the island does not reach it |

**It agrees with the crop.** Graded over the crop window, against the run whose boundaries were
invented:

| metric | crop | whole island |
|---|---|---|
| pond level | 9.31 | **9.33** |
| pond outflow split, main/side | 77 / 23 | **76 / 24** |
| side outlet over its pond | −0.11 m | **−0.12 m** |
| main outlet dry metres (of 60) | 0 | **0** |
| depth p10/p50/p90 | 0.05/0.26/1.46 | **0.05/0.26/1.45** |
| overhang > 15 cm | 0 % | **0 %** |

**3050 s in 29 s of wall clock**, 181k steps at 6.2k steps/s, dt 0.0168 s (set by the 8 m deep
sea, which is in the CFL reduction like everything else). Sources delivered 22.98 of 23.04 m³/s.

**Convergence is graded on the bulk, not the liveliest cell.** A steep creek has cells that
never stop moving — roll waves, a hydraulic jump wandering a metre — so the max level change
per window sits at 5–8 cm forever while p99 is 0.3–0.6 cm and only ~180 of 35,620 wet cells
move more than a centimetre. The world run stops on p99 < 1 cm with fewer than 1 % of cells
over 1 cm; `world-view.py` draws the result beside D8 and prints the reach-by-reach levels.

**What it shows (`out/world-d8-vs-fvworld.png`).** The FV solution wets **34,685 cells against
D8's 12,509**: D8 stamps a 4√Q ribbon, and the real flow spills out of a channel that holds
~17 m³/s bank-full while carrying 23. The spill is thin — **7.5 % of flowing cells are under
3 cm**, drawn red in the view — and a-water's thickness fade discards below 3 cm, so a bake of
this world today would put a halo of nearly-invisible water around every creek. That is
hero-creek being over-fed, not the solver; it is the same finding as the crop's "keep the flow
in-bank", now with a number attached. **Milestone 3 has to decide** whether the tile export
carries a minimum-depth threshold of its own.

Reach levels, D8 → FV: source 13.84 → 14.35, confluence 11.55 → 12.12, pond 8.66 → 9.34,
main outlet 8.66 → 9.42, fall 4.68 → 5.47, coast 0.00 → **0.00** (the sea boundary holds).

### In bank or overbank: what the flows do (2026-09-19)

`SOURCES=45,35 node fv-gpu.mjs world` re-runs the island at a-land's own Flow Volume
percentages (`q = 100 (pct/100)³`, so 9.11 + 4.29 = 13.4 m³/s). 45/35 is what `hc-solve.js`
defaults to; the export was made at 55/40 = 23.0.

| | D8 | FV 55/40 | FV 45/35 |
|---|---|---|---|
| flowing cells (island, sea excluded) | 12509 | 34685 | **21750** |
| depth p10/p50/p90 m | 0.10/0.39/0.92 | 0.04/0.21/0.93 | 0.03/0.35/1.08 |
| under 3 cm | 2.3 % | 7.5 % (2601 cells) | **9.3 % (2023 cells)** |
| speed p50/p90 m/s | 0.82/1.04 | 1.01/2.45 | 1.05/2.25 |
| pond level (rim 9.26) | 8.66 | 9.34 — over | **9.20 — under** |
| pond split main/side | 0/100 | 76/24 | 78/22 |
| converged? | — | no, 3050 s and still moving | **yes, steady at 773 s (7.7 s wall)** |

**Three reasons hero-creek should be graded in bank**, beyond "users author better":
1. **It converges.** At 45/35 the run stops on its own convergence test at 773 s. At 55/40 it
   is still moving at 3050 s and ends on the step cap, so "the bake finished" carries no
   information.
2. **The pond sits under its rim** (9.20 against 9.26). The headline metric is the split
   across two equal sills, which D8 gets as 0/100; while the pond over-tops, that split is
   partly rim overtopping rather than sill hydraulics, so it grades the wrong thing.
3. **One variable at a time.** Overbank spilling entangles with every other metric in
   `grade.py`; the "sideways > 45°" metric was already retired for counting real eddies.

**The great-flood alarm: a spill ratio.** `world-view.py` prints wetted cells over D8's wetted
cells, and it is the one number a bake could warn on, because D8's 4√Q ribbon is full by
construction: ~1 means the flow sits in the channel D8 drew, and 3 means it is everywhere.
hero-creek measures 2.77 at 55/40, 1.74 at 45/35, and 0.92 at 25/20 — where the creek retreats
into the bottom of its bed and runs as a thread with dry bed either side, still continuous from
both sources to the sea, while the pond stays full to its sill because a basin fills to its lip
whatever the discharge. Dry river beds and held ledges are not features to build; they fall out
of wet/dry plus hydrostatic reconstruction. (A true waterfall ledge is the exception: the design
cuts falls out of the domain, lip as sink and foot as source, so a plunge pool is Phase 6
coupling work.)

**But this must not become "we never test overbank."** Spilling is physically right and is
precisely what D8 cannot do, and it will happen constantly in user worlds, where the channel
comes from a capped carve or from sculpted terrain while the flow comes from a percentage
slider. Both settings are now one env var apart; keep 55/40 as the overbank case.

**The thin fringe is structural, not a flow-tuning problem.** Dropping to 45/35 cuts the
under-3 cm film from 2601 cells to 2023, but as a SHARE of wetted ground it rises, 7.5 % to
9.3 %, because the deep area shrinks faster than the edge does. Every wetted boundary passes
through 0–3 cm on its way to dry, so no discharge makes it go away. a-water discards below
3 cm (the Phase 4 thickness fade), which is why it reads as a halo of nothing. The answer is
the one already on the roadmap — wet-sand albedo under thin water, a-water Phase 9 — rather
than a minimum-depth threshold in the tile export, which would only move the discontinuity to
a different depth and would make the export lie about where water is, which the foam and flow
fields also read.

### Throughput (RTX 4090, ANGLE/Vulkan)

| grid | steps/s | ms/step | cell-steps/s |
|---|---|---|---|
| 128² | 18100 | 0.055 | 0.3 G |
| 256² | 17800 | 0.056 | 1.2 G |
| 512² | 11900 | 0.084 | 3.1 G |
| 1024² | 5350 | 0.187 | 5.6 G |

Up to 256² it is pass-overhead bound, not bandwidth bound: ~9 draw calls per step. So a
1024² editor bake of 100k steps is ~19 s, and a live 512² window in a-water costs 0.08 ms
per step (on this GPU; an iGPU will be several times slower).

`dtInterval` reuses one dt for N steps and buys 1.5x at N=8 by skipping the reduction, with
`dtSafety` (0.8) discounting the CFL number to pay for stepping on a stale measurement. It
defaults to 1, which is also what parity with the CPU requires.

### Deliberate divergences from the CPU reference

1. **No mass-debt redistribution.** The reference clips negative depths and rescales the whole
   field to put the clipped volume back. Instrumented on the hero-creek crop it fired in **0 of
   2024 steps** — the scheme is positivity-preserving under its CFL and the clip is a safety
   net, not physics. A global sum per stage is a poor trade for that, so the GPU clips locally
   and banks the clipped depth in the state's `.w` channel; the accumulator sums it into
   `s.clippedTotal`, and the creek parity scene asserts it stays zero.
2. **A discharge inlet reads its `next` cell from the pre-boundary state**, where the CPU's
   sequential loop could see another boundary cell's new value. `next` is an interior cell in
   every harness we have.
3. **fp32 against fp64**, so parity is agreement to tolerance, not bitwise.

**Next: milestone 3**, the editor bake behind `settings.water.params.lbm`, graded on
hero-creek by `baseline.py`.

## Milestone 3 (2026-09-19): the editor bake

`src/js/runtime/terrain/WaterFVBake.js`, called from `generateWaterSolve` in
`editor/src/layer-bridge.js` between the D8 worker's result and `_park()`, on both paths (the
interactive solve and Bake & Export's `carve:false` re-solve). It takes D8's fields as its
initial state and hands back the same arrays in the same units, so the preview, WaterTileExport,
the tiles and a-water cannot tell it ran.

**Switching it on.** `settings.water.params.lbm`, either `true` or an options object. Without
it — or without WebGL2 float render targets — `refine()` resolves untouched and the D8 solve
stands. A failure inside it is caught and logged, and D8's solve stands too: this pass can never
lose you a solve.

**The active domain.** Solving a whole 4096² world would be 16.8M cells and about a gigabyte of
render targets, nearly all of it sea or dry ground. Instead the wet non-ocean cells are dilated
by `marginM` (16 m, a DISTANCE so it means the same at 1 m and 0.25 m cells), labelled into
connected components, and each component's box is solved on its own. The sea is never
simulated, only held — which also buys a bigger time step, since the CFL reduction stops seeing
8 m of ocean (hero-creek: dt 0.0168 s over the whole island against 0.027 s on the creek box).

**The dilation is not an optimisation, it is a correctness fix.** Labelling D8's wet cells
directly splits a creek at its waterfall, because D8's fall cells are their own thing. Solved
separately, the downstream reach has NO INFLOW: it drains what it started with and dries up.
That is exactly what happened on the first run here — hero-creek's reach below the fall went dry
while the reach above it ran. Dilating first links anything closer than 2 × margin.

**What survives from D8 and what does not.** D8 still decides where water goes: routing,
discharge, which cells are ocean, which are a lake body, and the carve. This decides what the
surface does once it is there. So a cell's body class survives; its level, depth and velocity do
not. Held cells — the sea, a lake deeper than `lakeFreezeM` — are boundary conditions and are
not written back at all, so they stay byte-identical to the solve that made them (writing them
back put D8's own numbers through a float64 trip and changed 109 ocean cells in the last bits).
Still bodies keep D8's exact zeros, because shipping a simulated pond's real current would
reclassify ponds as flowing water downstream; `stillBodies: false` ships them.

**Energy comes out better than it went in.** D8 estimates Froude from hydraulic geometry; this
has a real depth and a real velocity, so `energy = min(1, Fr/froudeWhitewater)` with
`Fr = |u|/sqrt(gh)`, and river vs whitewater follows `whitewaterTypeAt` as before.

**It yields between chunks**, so a 30 s solve does not freeze the editor and the progress bar
moves under a "shallow water" phase.

### The contract test

`tests/test-water-lbm/check-fv-bake.mjs` drives `refine()` over hero-creek's real D8 export with
the arrays, units and intents `layer-bridge.js` hands it, and guards the CONTRACT rather than the
physics: D8's units come back (levels normalised 0..1, depths in metres, types in WaterSolve's
codes, energy 0..1), still bodies stay exactly still, drained cells are cleaned up instead of
being left with a surface, the sea is untouched cell for cell, the pond rises off its sill
(8.66 → 9.33 m), and the creek still runs from both sources to the coast at 0.00 m. It skips
itself where the hero-creek export is missing.

On that export it solves **one domain of 229k cells in 2.3 s**, converging at 786 s simulated,
and reproduces the standalone harness: spill 2.82× against 2.77×, pond 9.33 against 9.34.

### Two defects the first real bake found (2026-09-19)

Both were in the write-back, both invisible to the harness runs, and both are now guarded by
`check-fv-bake.mjs`.

**1. The pond's outflow shipped as still water.** a-water's contract is that a lake has exactly
zero velocity, so body cells kept D8's zeros. But "body" is D8's footprint, and D8 stamps a
pond's body down its outlet channel: hero-creek's main outlet exported 1.16 m of water at
0.000 m/s, and the pond's outflow split — the number this whole solver exists to fix, D8's
0/100 — came out of the export as 0/100 again. A body cell now keeps its zeros only while the
solution agrees it is still (`stillSpeedM`, 5 cm/s); above that it ships its real current and
energy while STAYING the body D8 found, because retyping it would contradict map.json's
`bodies`. Measured on hero-creek: 3232 of its 3234 pond cells move faster than 5 cm/s, because
that "pond" is a wide spot in a river carrying 13–23 m³/s, not a lake.

**2. Overbank spill shipped as sea.** `WaterSolve` writes type 0 for the ocean AND for dry
ground, so testing the type alone filed every cell the solver newly wets as a body cell:
21651 cells of creek bank exported as ocean, with velocity. "Was this a body cell?" needs D8's
WET mask as well as its type. This is the same conflation that produced a wrong stats table in
`world-view.py` earlier the same day — worth remembering as a trap in this export, not a
one-off.

### Known, for the first browser run

- **hero-creek's `settings.water.resolution` is 4096** on a 1024 m world — 0.25 m cells, 16.8M
  of them, while the terrain the bed is sampled from has no detail below about a metre. The
  creek box is then ~3.7M cells (about 410 MB of render targets) and the bake runs a minute or
  two instead of seconds, for no new bed information. **1024 or 2048 is the honest setting
  there**; island-sholes at 4096 over 4096 m is already 1 m.
- A component whose box exceeds `maxCells` (4.2M) is skipped with a warning and keeps D8's
  solve. Windowing those is milestone 4.
- The spill ratio is logged and warns over `spillWarn` (2.5×): D8's 4√Q ribbon is full by
  construction, so a solve that wets several times more ground is over-fed.

## Decisions (Dante, 2026-09-18)

1. **Deep lakes (> ~3 m) hold at D8's level** (Dirichlet); shallower ponds are simulated.
2. **On by default once hero-creek passes.** a-water is the only reader of the water export,
   so "on when a-water uses it" is the same thing. A project setting turns it off.
3. **Carve stays, as a per-project setting** (off on hero-creek).

## Open questions for Dante (answered above)

1. Should deep lakes stay D8-fixed (Dirichlet), or be simulated too (smaller Δt, slower)?
2. Once hero-creek passes, is the LBM the default for Solve Water, or opt-in per project?
3. Should the D8 carve stay on for LBM worlds? It shapes the bed the LBM sees, and on
   hero-creek it would have decided the pond split.
