# Wind

## What exists

`src/js/core/wind-field.js` and `src/glsl/wind/wind.glsl`, gated by
`tests/test-wind/wind.test.js` (41 checks, `node tests/test-wind/wind.test.js`).

A procedural gust field: mean wind and gust factor on a diurnal cycle, Kolmogorov turbulence
advected by Taylor's hypothesis, and terrain speed-up / lee shelter / valley channelling from
an injected `sampleHeight(x, z)`. Pure ES5, no THREE, no DOM, no terrain classes.

**Nothing consumes it yet.** That is the next dive, and the two consumers already exist —
see below.

The seam is `state(t)`, which returns the mean wind and the gust factor and nothing else.
Pass `opts.state` a function and it replaces the built-in day; that is the whole integration
point for `the-cloud-factory` later, and it has a test rather than a promise.

Cost, measured: `phases()` 0.09 us once per frame, `shelterAt()` 0.57 us once per placement,
`windAt()` 0.28 us with shelter cached.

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

**The flag already has a second job.** `ObjectLibrary.occlusionOf()` reads it —
`return c.wind ? 'foliage' : 'solid'` — so it decides whether the light bake treats the asset
as a medium and whether the shadow map punches cutout holes in it. That is load-bearing for
lighting today. Adding sway to the same flag means one checkbox drives two systems; they
correlate well (if it sways, it is leaves) but it is worth deciding on purpose rather than
discovering it.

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

## Not started

- Nothing consumes `wind-field.js`. No material calls `windSway()`.
- No editor UI for the gust field or for per-asset stiffness.
- `the-cloud-factory` is parked on its `verification` branch; when it returns, it supplies
  `state(t)` and nothing else here changes.
