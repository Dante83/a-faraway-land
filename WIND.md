# Wind

## What exists

`src/js/core/wind-field.js` and `src/glsl/wind/wind.glsl`, gated by
`tests/test-wind/wind.test.js` (49 checks, `node tests/test-wind/wind.test.js`).

A procedural gust field: mean wind and gust factor on a diurnal cycle, Kolmogorov turbulence
advected by Taylor's hypothesis, terrain speed-up / lee shelter / valley channelling from an
injected `sampleHeight(x, z)`, and plant dynamics — stateless for short-ringing plants,
analytic oscillator for long-ringing ones. Pure ES5, no THREE, no DOM, no terrain classes.

**Nothing consumes it yet.** That is the next dive, and the two consumers already exist —
see below.

The seam is `state(t)`, which returns the mean wind and the gust factor and nothing else.
Pass `opts.state` a function and it replaces the built-in day; that is the whole integration
point for `the-cloud-factory` later, and it has a test rather than a promise.

Cost, measured: `phases()` 0.09 us once per frame, `shelterAt()` 0.57 us once per placement,
`windAt()` 0.28 us with shelter cached.

## Plant dynamics, and the bug that mattered more than the feature

A plant is not a weather vane. It is a damped oscillator: it lags a gust, overshoots it, and
rings. Step responses, against a direct follow's flat 1.00 with no overshoot at all:

| plant | fn | zeta | peak | overshoot | settles | ring crossings |
|---|---|---|---|---|---|---|
| grass blade | 3.0 Hz | 0.35 | 1.30 | **30%** | 0.40 s | 15 |
| tall grass / ear | 1.8 | 0.30 | 1.37 | 37% | 0.87 s | 17 |
| sapling | 0.9 | 0.22 | 1.49 | 49% | 2.36 s | 11 |
| 15 m tree | 0.35 | 0.14 | 1.64 | **64%** | 9.00 s | 4 |

Thirty percent is the snap-back you can see cross a meadow. Grass needs this as much as a
tree; only the ring LENGTH differs, and that is what decides the implementation.

### THE FINDING: the turbulence scale must track the plant's height

This was found while trying to test the dynamics and it is worth more than the dynamics were.

`turbulenceScaleM` was one number, 60 m — a canopy value applied to everything. Measured, that
field puts **99.7% of its temporal power below 0.5 Hz**. There is nothing at 3 Hz for a grass
blade to respond to, so grass would sit dead however carefully its dynamics were modelled, and
no amount of tuning the plant would have found it. **More octaves do NOT fix it**: a Kolmogorov
spectrum means the small scales carry almost no energy by construction, and 5 octaves to 8
moved the power above 1 Hz from 0.2% to 0.4%.

The eddies that move a plant are the size of the plant. The surface layer has no other length
to work with, so at height z they are about z across and the spectrum peaks near U/z. Measured
relative power by frequency:

| scale | 0.35 Hz | 1.8 Hz | 3 Hz | 6 Hz | suits |
|---|---|---|---|---|---|
| 0.3 m | 4.9 | 8.6 | **25.5** | **35.6** | grass, rings at 3.0 Hz |
| 1.5 m | 68.2 | **15.5** | 1.8 | 0.2 | tall grass, 1.8 Hz |
| 8 m | **23.0** | 1.6 | 0.3 | 0.0 | sapling, 0.9 Hz |
| 60 m | 5.4 | 0.1 | 0.0 | 0.0 | canopy — a 15 m tree at 0.35 Hz |

Read the diagonal: with the scale set by height, **every plant's forcing lands on its own
natural frequency**. That is not a coincidence to be tuned — it is why real grass shimmers and
real trees sway in the same wind. One law, resonance at every scale. `scaleForHeight()`.

### The dynamics are stateless, because the past is downwind

An oscillator's response is its forcing convolved with its impulse response — an integral over
the plant's past. Under Taylor's frozen turbulence that past is not stored anywhere, it is
DOWNWIND: air that was here has moved on, so "the wind here tau ago" is "the field at
here + displacement(tau), now". Verified to 3.9e-5. The memory becomes samples in space, and
needs no per-instance state.

Fidelity against the true ODE, high-passed so the ring is what is judged:

| taps | 4 | 8 | 16 | 32 |
|---|---|---|---|---|
| grass 3.0 Hz | 0.34 | 0.67 | 0.82 | **0.92** |
| tall grass 1.8 Hz | 0.49 | 0.85 | 0.96 | **0.98** |

Two taps reads NEGATIVE — a two-point sample of a damped sinusoid can invert it. Sixteen is
the default.

**The tap offsets must be the exact displacement, not `speed * lag`.** That looks like a
refinement and is not: the tolerance scales with the turbulence length, so at grass's 0.3 m a
few centimetres of error lands the sample on a different eddy. The approximation caps a 3 Hz
ring at 0.55 correlation however many taps are spent; the exact form converges. A 15 m tree
never notices, which is exactly why it was easy to miss. Offsets are identical for every
instance, so `tapOffsets()` computes them once per frame for upload.

### Where the oscillator is still needed

The convolution has to span the settling time, so at 5 m/s: grass 0.40 s -> 2 m of samples;
a 15 m tree 9.0 s -> **45 m**, comparable to the whole turbulence scale. Long-ringing plants
want the real thing, and `createOscillator()` is it — a driven damped oscillator integrated
ANALYTICALLY, the exact solution over the step rather than a discretisation.

That matters for one reason. peaceful-island's `liam-physics` is Verlet and its own header
records the cost: *"Verlet assumes a CONSTANT dt … a long frame can make a stiff chain diverge
outright"*, handled with a fixed substep and a 50 ms clamp. The analytic form is
unconditionally stable at any dt — tested to 2 s steps on a stiff spring — frame-rate
independent, with no substep to tune and no clamp to forget. There are only ever tens of big
trees in front of the camera, so the state is affordable exactly where it is needed.

Cost: oscillators are nearly free (10,000 = 0.07 ms, because the transcendentals depend only
on (wn, z, dt) and factor out per species per frame). What costs is `windAt` — 10,000 = 2.75 ms
at 60 Hz, 0.69 ms at 15 Hz. Wind changes on seconds, so round-robin before reaching for a
worker. `ObjectInstancer` already carries per-instance data as `InstancedBufferAttribute`
(`attrH`, `attrP`, `attrF`, all `DynamicDrawUsage` with `_markRange`), so the channel exists.

### Not settled

The bend convolution at 16 taps is far too heavy to run per VERTEX. It wants evaluating once
per plant at its base, or once per texel of a bend field around the player, and sharing up the
stem. Which of those is right has not been measured, and it needs a renderer to measure.

## Stashed: bake the mean flow, keep the turbulence procedural

Parked deliberately — not needed yet, worth having written down.

Wind around trees IS a fluid-dynamics question, and the honest reason not to run a real-time
Eulerian solver is not only cost. Measured against `the-cloud-factory`'s own multigrid
(11M cells/s, flat across sizes on this machine):

| box | cells | per pressure solve | vs a 20 Hz budget |
|---|---|---|---|
| 4 km world @ 1 m | 1600M | 287 s | 5751x |
| 200 m patch @ 0.5 m | 19.2M | 3.5 s | 69x |
| 60 m patch @ 0.25 m | 6.9M | 1.2 s | 25x |

and that is the pressure solve alone — no advection, no subgrid stress, no boundary condition
on any trunk. A GPU might buy 10-50x, so the small box is not absurd.

The deeper reason is where the energy comes from. The eddies that shake a tree are 1-50 m and
they do not generate themselves: they inherit from 100-1000 m eddies, which inherit from shear
across the whole boundary layer. **A small box cannot make its own turbulence** — it has to be
injected at the inflow, and the standard way to synthesise turbulent inflow for an LES is a
prescribed spectrum with the right correlations. Which is what `wind-field.js` already is. So
for a small domain the gust field has to be built anyway, and the solver only earns its place
where the flow does something a spectrum cannot express.

What a solver genuinely adds — wakes and recirculation behind solid geometry, two-way coupling
so a forest edge slows the air entering it, separation in a courtyard corner — is all a
**quasi-steady response to static geometry**. It does not need recomputing per frame, because
the buildings do not move.

So the split, which is what wind engineering actually does for pedestrian-comfort work:

- **mean flow** — a steady solve per wind direction (8 or 16), at BAKE time, stored as a field
- **turbulence** — procedural, real-time, per-vertex, scaled by the local mean, with intensity
  raised inside wakes (a wake is both slower and gustier)

**The socket is already cut.** `shelterAt(x, z, dirDeg) -> {speedScale, dirDeg}` is exactly
"steady mean-flow modifier for this direction at this point". Today it is an analytic
approximation off the heightmap. Replace it with a baked lookup and nothing else in the module
changes — `windAt()` already takes a `shelter` argument. It also fits the repo: the insolation
bake is the same shape of thing, offline and per-direction.

Real-time Eulerian grids stay right for BOUNDED dynamic effects — smoke plumes, dust devils,
downwash — at 32^3 to 64^3. Not for ambient wind over a world.

## The next dive: things that need to bend, and things that need to be heard

Both consumers are already in the tree and both are waiting on the same scalar.

### 1. `config.wind` — the checkbox, already authored

`ObjectLibrary.js` gives every imported asset `config: { ..., wind: false }`, and its own
comment says it: *"`wind` is foliage-wind intent captured now; the shader hook is a later,
user-driven pass."* That pass is this one.

**A note that was here and was WRONG, corrected.** This section used to warn that
`ObjectLibrary.occlusionOf()` reads `config.wind` — `return c.wind ? 'foliage' : 'solid'` — so
ticking the box would change the light bake and the shadow cutout. Checked against the actual
world: **every vegetation asset in greenfield sets `occlusion: 'foliage'` EXPLICITLY**, and
`occlusionOf()` honours an explicit value first and never reaches the `wind` fallback. Ticking
`wind` changes nothing about lighting. There is no double duty to design around.

(And the double duty would have been honest anyway: if it sways it is leaves, and leaves are
what light should shine through.)

**A boolean is not enough for sway.** `windSway()` takes a `stiffness` — metres of tip
displacement per (m/s)^2 — and grass, a sapling and a mature trunk are three orders of
magnitude apart (~0.010, ~0.001, ~0.0002). That wants a per-asset number in `config`, which is
a schema addition, which means a migration for existing projects. Decide the field before
writing the shader, not after.

### 2. echo-engine — the gate exists and nothing feeds it

`SoundscapeExport` already carries `windEnabled`/`windMin`/`windMax` per emitter, and
`echo-engine/src/js/core/conditions/Conditions.js` gates on `ctx.wind`:

```js
if(cond.windEnabled){
  if(ctx.wind == null){ if(strict) return false; }
  else { ... if(ctx.wind < lo || ctx.wind > hi) return false; }
}
```

So the integration is one call — `echo.setContext({ wind: <speed> })` per frame or per second,
from `WindField.state(t).speedMs` at the listener. Hosts that do not supply it are ignored
permissively, which is why nothing has broken so far.

**READ THIS BEFORE WIRING IT: the unit is undefined.** `AmbienceLibrary` defaults the gate to
`windMin: 0, windMax: 40` and clamps to `[0, 200]`. Nothing in either repo says whether that is
m/s, km/h or mph, and there is no editor UI for it yet to imply one. 40 reads like km/h (a
fresh breeze) and 200 like a hurricane in km/h; in m/s, 40 is already a hurricane and 200 is
nothing physical. `WindField` speaks **m/s** throughout.

If an author sets a gate thinking km/h and the host feeds m/s, every wind-gated sound fires in
the wrong conditions and **nothing errors** — the range simply never matches, or always does.
Pick the unit, write it into `AmbienceLibrary`'s header and the emitter schema, and label it in
whatever UI lands. This is the cheapest bug in the whole subsystem to prevent and one of the
more annoying to diagnose.

### Gotchas worth knowing before starting

- **Sway must be a vertex shader, driven by uniforms.** Objects are instanced. Each object must
  NOT advect its own noise — the per-frame `phases()` array is a uniform shared by everything,
  which is what makes a gust sweep across a treeline in sequence instead of every tree
  shivering on its own. That coherence is the single most recognisable thing about wind.
- **`heightFrac` needs a base.** `windSway()` bends as the square of the fraction up the plant,
  so the shader needs to know where the plant's bottom is. Assets carry `config.pivot`
  (`'center'` by default) and `config.upAxis` (`'z'` for FBX), so local Y is not reliably the
  stem. Derive from the asset's bounding box at import and store it, or bake it into a vertex
  attribute — do not assume `position.y`.
- **LODs and impostors must agree.** `for_claub/FBX` has `LOD0`, `LOD1` and `IMPOSTOR` for the
  Bahiagrass. If sway differs across them, plants visibly jump at the LOD transition. The
  impostor is a billboard, so its sway is a different code path (a UV or corner shift, not a
  vertex bend) that has to land at the same place.
- **Keep it deterministic.** Sway is a pure function of world position and time. That is what
  makes the CPU (audio, physics) agree with the GPU (the visible bend), and what would let two
  clients see the same wind. Do not seed anything from instance index or draw order.
- **Do not fight the drag law.** `windSway()` uses drag proportional to speed SQUARED, which is
  why a plant barely moves in a light breeze and lies flat in a gale. If the motion looks too
  subtle at low wind, that is correct — raise `stiffness`, do not linearise the drag.

## Starting the isolated preview — what is already known

Written down because it was learned by looking and would otherwise be re-derived, and the
first attempt at it was WRONG: peaceful-island has no vegetation of its own, so concluding
from its repo files that it has no grass is a mistake. It is a HOST PAGE. It loads
a-faraway-land's runtime from `/a-faraway-land/src/js/...` and streams a world from
`a-faraway-project/<world>` (default `greenfield`, override with `?world=`). The vegetation is
world data.

### Where the plants actually are

`a-faraway-project/greenfield/` — `objects.json` is the manifest, `objects/obj-NN.glb` the
meshes. Names are opaque; 38 of the 42 assets are `Stylized_Forest_Nature_Kit #N`.

Twelve carry `occlusion: 'foliage'`, and they split cleanly by height:

| | assets | height x scale |
|---|---|---|
| trees | kits #1–#6 | 14.2 – 17.4 m |
| undergrowth | kits #10, #12–#15 | 1.4 – 1.6 m |
| **oddity** | `stylized_campfire` | 2.8 m, tagged foliage — presumably so light passes through flame. If anything ever keys sway off `occlusion` rather than `wind`, it will sway. |

There is **no tree with `refType` reliably set** — only one asset has it. Classify by
`occlusion === 'foliage'` plus height, not by name or refType.

### The import data the shader needs is already in the manifest

This is the whole "can it be automatic" answer, and it needs no import pass:

```
config: { pivot: 'bottom', upAxis: 'y', occlusion: 'foliage', wind: false, scale: 2.2, ... }
size:   { x: 3.92, y: 6.45, z: 4.46 }
```

`pivot: 'bottom'` + `upAxis: 'y'` means local Y **is** height above the base, and `size.y` is
stored per asset. So `heightFrac = position.y / size.y` today. Note `scale` is separate — the
plant's WORLD height is `size.y * config.scale`, which is what `plant(…, heightM)` wants.

`wind` is `false` on all 42. The checkbox has never been ticked.

### The API the preview drives

```js
var wind = ALand.core.WindField.create({ seed: 1, sampleHeight: fn, dirDeg: 270 });

wind.state(t)                    -> { dirDeg, speedMs, turbulenceIntensity, gustFactor, ... }
wind.phases(t, st, scaleM)       -> Float64Array, upload as uWindPhase[]
wind.displacement(t)             -> { x, z }   metres the field has been carried
wind.shelterAt(x, z, dirDeg)     -> { speedScale, dirDeg }   once per placement, 0.57 us
wind.windAt(x, z, t, shelter, scaleM) -> { x, z, speed }
wind.scaleForHeight(heightM)     -> turbulence scale; ALWAYS pass it, see the height finding
wind.plant(fnHz, zeta, taps, heightM) -> a species descriptor
wind.bendAt(x, z, t, plant, shelter)  -> { x, z, magnitude }   the response WITH ring
wind.tapOffsets(t, plant, out)   -> Float64Array, upload as uWindTapOffset[]
wind.createOscillator(fnHz, zeta)-> { coefficients(dt), step(ax, az, k), x, z }
```

Suggested species: grass `(3.0, 0.35, 16, 0.3)`, tall grass `(1.8, 0.30, 16, 1.0)`,
sapling `(0.9, 0.22, 16, 4)`, 15 m tree — use `createOscillator(0.35, 0.14)` instead.

GLSL twin in `src/glsl/wind/wind.glsl`: `windFbm`, `windAt`, `windSway`, `windBend`, with the
uniform list in its header. `WIND_OCTAVES` defaults 5, `WIND_TAPS` 16.

### Build it as a switch, not a choice

The three response modes are the same code path and differ by a loop count, so ship all three
and A/B them on screen — this is the one question measurement could not settle:

| mode | cost | what it gives |
|---|---|---|
| `naive` | 1 field tap | follows the wind, no ring |
| `stylised` | 1 tap + a sinusoid | what SpeedTree/Crytek/Unreal ship. Ring is spatially RANDOM |
| `convolution` | 16 taps | ring coherent to ~0.3 m, so shimmer SWEEPS |

Measured differences on a 0.3 m blade bent ~9 cm: convolution vs naive 2.7 cm rms / 10.9 cm
max, which is 20 px at 10 m — visible, not subtle. Ring spatial correlation at 0.1 m:
convolution 0.639, stylised -0.069.

**Evaluate the response ONCE PER PLANT, not per vertex** — 16 taps per vertex is far too heavy
— and share it up the stem via `heightFrac`.

### Do it isolated first

Nothing about wiring `ObjectInstancer` and `ObjectMaterial` gets easier by being done before a
blade of grass has ever moved on screen. peaceful-island already has the preview-page
convention (`tests/hair-preview.html`, `tests/shader-compile.html`). Load one kit GLB, instance
a few hundred over a patch, drive from `wind-field.js`, put the mode on a URL parameter.

Still true and still unlooked-at: **nobody has ever watched this move.** Every number in the
module is defensible on paper and 49 checks pass, but "a -5/3 slope at 0.28 us" and "that looks
like wind" are different claims and only one of them is tested.

## Not started

- Nothing consumes `wind-field.js`. No material calls `windSway()`.
- No editor UI for the gust field or for per-asset stiffness.
- `the-cloud-factory` is parked on its `verification` branch; when it returns, it supplies
  `state(t)` and nothing else here changes.
