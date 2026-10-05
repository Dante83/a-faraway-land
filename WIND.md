# Wind

## What exists, and what now consumes it

`src/js/core/wind-field.js` and `src/glsl/wind/wind.glsl`, gated by
`tests/test-wind/wind.test.js` (318 checks) and `tests/test-wind/check-wind-clock.js`, both run by
`tests/test-wind/run.sh`.

A procedural gust field: mean wind and gust factor on a diurnal cycle under slowly passing
weather systems, Kolmogorov turbulence
advected by Taylor's hypothesis, terrain speed-up / lee shelter / valley channelling from an
injected `sampleHeight(x, z)`, and plant dynamics — stateless for short-ringing plants,
analytic oscillator for long-ringing ones. Pure ES5, no THREE, no DOM, no terrain classes.

**It is consumed now.** The chain is:

```
config.wind (a checkbox on an asset)
  → ObjectInstancer._windPlant        stamps (minY, spanY, flex, on) onto the material
  → land-terrain._tickWind            lazily builds WindField + WindBendField, ticks it
  → WindBendField.update()            bakes 4 bands of drag vectors into one 2x2 atlas
  → ObjectMaterial WIND_APPLY         one texture fetch at the plant's base, bend by heightFrac²
```

Browser-verified end to end on greenfield: 32,804 instances, 41 assets, 11 of them swaying,
no shader errors, 60 fps.

The seam is still `state(t)`, which returns the mean wind and the gust factor and nothing else.
Pass `opts.state` a function and it replaces the built-in day; that is the whole integration
point for `the-cloud-factory` later, and it has a test rather than a promise.

Cost, measured: `phases()` 0.09 us once per frame, `shelterAt()` 0.57 us once per placement,
`windAt()` 0.28 us with shelter cached.

## "Stiff and twitchy" — four causes, all measured

Dante looked at the preview and said the grass was stiff and twitchy. Both words turned out to
be literal, and to have separate causes. Nothing here was a tuning problem.

### TWITCHY: the convolution was aliasing, because the eddies were smaller than the tap spacing

`scaleForHeight` was `L = h`, the plant's own height. Two consequences:

- The field's spectral peak sits at `U/L` = **15.6 Hz** for a 0.35 m blade at 5.5 m/s — five
  times above the 2.9 Hz the blade can actually respond at — and the spectrum is full of eddies
  smaller than the blade, which cannot push it coherently anyway.
- Worse, the stateless convolution samples the plant's past at 16 points spread over its
  settling time. At `L = h` those points land **1.02 turbulence lengths apart**: consecutive
  taps are UNCORRELATED samples, so the quadrature aliases instead of integrating.

Measured on the tip's motion energy: **17% sat above 8 Hz**, on a plant whose response rolls off
as f⁻² above 2.9 Hz. An oscillator cannot produce that. It was the sampling.

**More taps is not the cure** — resolving a 0.35 m eddy over a 1.04 s span needs about 130.

### STIFF (1): the fbm was treated as unit variance, and its sd is 0.252

`windAt` centred the fbm to [-1,1] and multiplied by the turbulence intensity. But the centred
output's standard deviation is **0.252 at five octaves, not 1** — so every gust arrived at a
quarter strength and `turbulenceIntensity` silently stopped meaning turbulence intensity.

And the factor **moves with the octave count** (0.449 at one octave, 0.252 at five, 0.241 at
eight), so adding an octave for detail quietly made the world calmer. Now derived from the gain
rather than tabulated — the octaves are near-independent, so the sd is `SD1·√(Σaₖ²)/Σaₖ`, which
matches measurement to 0.26% at every octave count.

### STIFF (2): the peak factor was being used as an amplitude

`speed = mean * (1 + intensity * PEAK_FACTOR * along)`. Turbulence intensity **is** σu/U, a
standard deviation already; the peak factor is the ratio a short gust bears to a ten-minute
mean, and its job is to turn that sd into the gust factor a forecast quotes. Multiplying the
field by it claimed a 51% intensity while the unnormalised fbm quietly divided it back by four.

**Two errors that nearly cancelled**, which is exactly why neither was visible and why the world
merely felt a bit too calm.

### STIFF (3): the resting state sat half-way up the saturator

The tip-travel law was fitted so grass leans **30% of its height** at 5 m/s. The problem is not
that 30% is a lot of bend — it is *where on the saturator* that puts the resting state. At 30%
the raw value is 0.60, exactly half the saturation, where the local gain is
`1/(1+raw/sat)² = 0.25`: a gust that DOUBLES the drag moves the tip from 30% to 40%. The grass
sat permanently laid over and barely answered the wind.

| lean at 5 m/s | saturator gain | a 2× drag gust gives |
|---|---|---|
| 30% (old) | 0.25 | 30% → 40% |
| 12% (now) | 0.64 | 12% → 20% |

Refitted to 12% for grass and 1% for a 15 m tree. Grass still lies nearly flat (45%) at about
17 m/s, which is the right speed for it.

### The fix for "twitchy" that also bought something unexpected

`L = h` had to go, but the obvious replacement — a bigger fixed multiple of height — trades one
problem for another. Measured on a 0.35 m blade with `L = 8h`:

| wind | below 1 Hz | in its ring band |
|---|---|---|
| 2 m/s | 92% | 4% |
| 12 m/s | 26% | 34% |

The meadow's whole **character** changes with the weather: a slow heave in a light breeze, a buzz
in a strong one. That is a worse lie than the one it replaced.

**The law that works is `L = U / fn(h)` — size the eddies so they ARRIVE at the plant's own
frequency.** It is Taylor's hypothesis read backwards: a frozen field of scale L advected at U
delivers a gust every `L/U` seconds, so setting `L/U = 1/fn` drums each plant at its own tempo.

Two properties fall out, and neither is obtainable from a geometric scale:

- **The quadrature can never alias.** Tap spacing in metres is `span·U/taps` against a
  correlation length `U/fn`, and with `span ≈ 3/fn` that ratio is `3/taps` — independent of
  height *and* of wind speed. 0.20 eddies per tap at 16 taps, for every plant, in every wind.
- **The character no longer moves with the weather.** The same blade at 2 / 5.5 / 12 m/s splits
  47/47/45% below 1 Hz and 22/22/24% in its ring band. One meadow, moving more.

⚠ **This is a stylisation and is labelled as one in the source.** A real turbulence length scale
does not depend on wind speed — it is geometric, and the surface-layer integral scale at grass
height is tens of metres whatever the wind is doing. It is preferred because the alternative
lies worse: a viewer notices the character changing, and nobody can see an eddy size drifting
slowly over a day.

### The result

| | before | after |
|---|---|---|
| motion energy above 8 Hz (aliasing) | 17% | ~1% |
| tip swing, as % of its mean lean | 12% | ~30% |
| grass lean at 5.5 m/s | 30% of height | 12% |
| turbulence length for grass | 0.35 m | 1.9 m at 5.5 m/s |
| damping at 0.3 m | 0.35 | 0.20 |
| grass band extent (512²) | 15 m | **91 m** |

The last one is free: the band extent is `resolution × L / 10`, and L grew.

### One more, found by the parity check

Damping was 0.35 at 0.3 m, quoted alongside "15 ring crossings" — and those cannot both be
true. ζ=0.35 decays to 9.6% of amplitude per cycle, which is under 3 crossings. Published values
for cereal stems (aerodynamic damping included, which is most of it) sit at 0.1–0.2. It also
matters visually: Q = 1/(2ζ), so 0.35 amplifies the plant's own band by only 1.4×, and against a
Kolmogorov forcing that leaves no ring at any honest scale. Now 0.20, sloping to 0.083 at 15 m.

⚠ **That last number was wrong and it cost a month.** 0.083 at 15 m is not a value anybody chose;
it is what the grass intercept produced once the slope was flattened alongside it. See the next
section.

## ⚠⚠ THE EARTHQUAKE'S REAL CAUSE: `setViewport` ON A RENDER TARGET

*"the trees move back and forth at a rate of like 2-3 times a second"* — and every node test,
and a CPU simulation of the exact shipped composition on greenfield's real `obj-46.glb` skeleton,
insisted on **0.32 Hz**. Seven times apart. Both were right about what they measured.

### The bug, in one line

```js
this.renderer.setViewport(cx, cy, res, res);   // WRONG for a render target
```

`setViewport` takes **logical** units and three multiplies by the pixel ratio itself. A render
target is texels and has no pixel ratio. So on a pixelRatio 2 display, a 512² per-band viewport
became a GL viewport of **1024², the whole atlas**.

The *scissor* still confined the writes to the correct quadrant, so the atlas looked perfectly
normal — a full, plausible, correctly-shaped wind field. But the quad was rasterised across the
whole atlas, so each quadrant only ever received **its own quarter of `vUv`**:

| | vUv.x | vUv.y |
|---|---|---|
| band 0 | 0.0015 → 0.4985 | 0.0015 → 0.4985 |
| band 1 | 0.5015 → 0.9985 | 0.0015 → 0.4985 |
| band 2 | 0.0015 → 0.4985 | 0.5015 → 0.9985 |
| band 3 | 0.5015 → 0.9985 | 0.5015 → 0.9985 |

And the bake turns a texel into a place with exactly one line:

```glsl
vec2 world = uBandOrigin + vUv * uBandSizeM;
```

so every texel resolved to the wrong ground — **the field compressed 2× and offset differently
per band**. Compressed in space is faster in time under advection, which is the whole earthquake.

**The fix is to route the quadrant through the target**, because `setRenderTarget` applies
`target.viewport` and `target.scissor` verbatim with no pixel ratio anywhere:

```js
this.target.viewport.set(cx, cy, res, res);
this.target.scissor.set(cx, cy, res, res);
this.target.scissorTest = true;
this.renderer.setRenderTarget(this.target);
```

⚠ And release `target.scissorTest` afterwards. It is a property of the TARGET, not of the
renderer, so it outlives the bake and every later bind would inherit a stale quadrant.

### ⚠ It is the SAME TRAP as the viewport-restore bug, one line further down

The section below ("The bake borrows the renderer") records the restore being fixed by *asking*
the renderer, and its own text says the sentence that would have prevented this:

> `setViewport` takes **logical** units and three multiplies by the pixel ratio itself.

…and then the bake went on calling `setViewport` against a render target, where that
multiplication is exactly wrong. **Same call, same blind spot, second victim.** The first one
broke the host's camera visibly and was caught in a day. This one quietly broke the field and
took a month, because a wrong wind still looks like wind.

### ⚠ Everything that should have caught it was blind at pixelRatio 1

- every node test passed (274 of them)
- the shader compiled, the world loaded, no errors
- **the preview's own GPU-vs-CPU parity readback reported `ratio 0.999`** — it runs at ratio 1

`tests/wind-preview.html` now has a second startup probe beside the viewport-restore one, and
**it forces pixelRatio 2** for the same reason: at 1 the fault does not exist. It asserts the one
quantity that cannot lie — the span of `vUv` a quadrant actually receives — and sets
`document.title = 'FAIL'` if any band spans less than 0.98.

### How it was actually found, because the route matters

Five probes, three of them broken, and the working ones were built only after the broken ones
were caught lying:

1. **A frequency probe** comparing a measured mean-crossing RATE against a NATURAL FREQUENCY —
   different statistics. It also sampled at the frame rate, so band 0's 3 Hz content lost
   crossings between frames and read 1.37 Hz. Both halves wrong, table looked authoritative.
2. **Two probes with the wrong accessor.** The plant vector lives at
   `material.userData._alandWindPlant`, not on any uniforms object. Both looked in the wrong
   place, found nothing, and one printed *"no swaying instance taller than 5 m"* — which reads
   like a fact about the world and was a fact about the probe. ⚠ **A diagnostic that cannot find
   its subject must say so loudly and dump what it DID find; bailing is how a broken probe gets
   mistaken for evidence.**
3. **A cross-match** correlating drag vectors without subtracting the mean. Every field points
   downwind at roughly the same magnitude, so all sixteen cells scored 0.65–0.82 and the test
   could not distinguish anything.
4. **A hash-parity probe that indexed off `vUv`** and got every value twice in adjacent pairs —
   the identical quantisation, in the probe, that the bake was suffering. It reported a
   catastrophic hash mismatch that was entirely its own. ⚠ Index off `gl_FragCoord`, always.

That fourth failure is what cracked it: WebGL's own warning — *"Drawing to a destination rect
smaller than the viewport rect"* — said the viewport was not the target, in a probe that had just
set the viewport itself. The bake does the same thing on every frame.

**The signature to remember**, because it named the fault before the fault was found: *right
magnitude, uncorrelated content, one lucky match in twenty.* A wrong constant, a wrong plant or a
wrong band all shift magnitude or tempo coherently. Only sampling **the wrong place** leaves the
statistics intact and the values unrelated.

⚠ And the CPU twin cannot see any of this. `wind-field.js` is exercised by 274 node checks and
was right the whole time; the divergence was entirely in how the GPU addressed the field. **A
node suite proves the law, never the plumbing.**

The five probe scripts themselves were **not kept** — each was written against one bug that is
now fixed, and a console script nothing runs is a script that quietly stops working. What was
worth keeping is above: the four ways a probe lies, and the signature. `browser-wind-knob.js` is
the one survivor, because it is a live weather knob rather than bug scaffolding.

## "The trees are in an earthquake", part two — the tall end of both height laws

⚠ **This section was written believing it explained the earthquake. It did not** — the cause was
the `setViewport` bug above. What follows is still a real defect, found and fixed on the way
past, and it stands on its own evidence: both height laws disagreed with this file's own measured
fit table at 15 m. Keep the fix; discard the causal claim.

*"It reads like the trees are more in an earthquake, or are really small, than trees swaying. The
motions are jerky and rapid rather than slow."*

Confirmed as the **whole tree**, not the crown, in peaceful-island on greenfield's six trees
(~7 m assets at scale 2.2, so 14-17 m in the world). And it was not taste: **both height laws
disagreed with this file's own measured table, at 15 m, in the same direction.**

| | 0.3 m | 1 m | 4 m | 15 m |
|---|---|---|---|---|
| `fn` measured | 3.0 | 1.8 | 0.9 | **0.35 Hz** |
| `fn = 1.7·h^-0.5` (was) | 3.10 (+3%) | 1.70 (−6%) | 0.85 (−6%) | **0.44 (+25%)** |
| `ζ` measured | — | — | — | **0.14** |
| `ζ = 0.20 − 0.030 ln(h/0.3)` (was) | 0.20 | 0.164 | 0.122 | **0.084 (−40%)** |

### ⚠ The damping regression: a grass fix that quietly moved the tall end

The section above lowered grass damping 0.35 → 0.20, for good reasons, and it did that by lowering
the intercept **and flattening the slope 0.055 → 0.030 in the same edit**. Only the intercept was
argued for. The tall end had been *correct* — 0.135 against a measured 0.14 — and the flatter
slope dropped it to 0.084.

Q = 1/(2ζ), so a 15 m tree went from **Q 3.7 to Q 5.9**. And `L = U/fn` drives every plant at its
own frequency *by construction*, so a Q-6 oscillator sitting in that field does not sway, it
rings. All 212 checks stayed green, because every height assertion in the suite was either
grass-only, a monotonicity, or a ratio — and a ratio cannot see both ends move together.

**Grass is the intercept; the slope belongs to the tall end. They are two decisions.** The slope
is now set by both ends: ζ(0.3) = 0.20 (the grass decision, judged on screen) and ζ(15) = 0.14
(the measurement, and inside the published 0.1–0.3 for trees *in wind*, where crown aerodynamic
damping is the bulk of it). (0.20 − 0.14)/ln(50) = **0.0153**.

### ⚠ And the frequency law could never have fitted, because the exponent steepens

Read the measured points as slopes between neighbours: **−0.42** (0.3 → 1 m), **−0.50** (1 → 4),
**−0.72** (4 → 15). That is structure, not scatter — a tree is not a scaled-up grass blade, its
crown mass sits high and its stem tapers, and both push the frequency down faster than geometric
similarity would. A fixed exponent has to miss somewhere, and it missed at the one height that was
being complained about.

```
fn = 1.849 · h^(−0.4607 − 0.05567 ln h)
```

Least squares in log-log on all four points; one more constant buys the whole table to **3%**
(2.97 / 1.85 / 0.88 / 0.353). Monotonically decreasing over 0.02–60 m, which is asserted, not
assumed: a quadratic in log h can turn around, and one that did would make a big tree ring
*faster* than a small one. It also tames an end nobody had looked at — at the 0.02 m floor the old
law claimed **12 Hz**, above anything that responds to wind at all; this one says 4.8 Hz.

⚠ **The old comment excused exactly the residual that mattered:** *"the 15 m residual is the
largest and it does not matter: a plant that tall is handed to `createOscillator()` anyway."*
Nothing is handed to `createOscillator()` — it has no consumer and never has had one. Every tree
in every world runs through this law, so the one height the fit was allowed to miss is the one
height it is actually asked about. **An excuse that depends on unbuilt code is not an excuse.**

### The result, on the shipped banded path

Driven through the real diurnal day at hour 14 (5.46 m/s) with the 0.78/0.22 band-3/band-2 mix the
shader actually reads, 120 s, energy summed over DFT bins:

| | mean lean | swing (sd) | **tip speed** | above 0.2 Hz |
|---|---|---|---|---|
| 14.2 m tree, before | 22 cm | ±12.5 cm | 23.7 cm/s | 55% |
| 14.2 m tree, after | 21 cm | ±9.3 cm | **12.8 cm/s** | 43% |
| 1.5 m undergrowth | 10 → 10 cm | ±4.1 → ±3.7 | 20.0 → 19.2 cm/s | 56 → 59% |
| 0.35 m grass | 5 → 5 cm | ±1.7 → ±1.7 | 15.2 → 13.8 cm/s | 66 → 59% |

**Tip speed is the number the eye reads**, and it halves on the tree while the lean is unchanged
and grass and undergrowth do not move. The frequency split moves less than the speed does, which
is worth knowing: the same energy arriving more slowly shows up in the *rate*, not in the shares.

⚠ **A 30 s window cannot measure this.** The first version of the test read 43% above 0.2 Hz over
30 s and 29% over 60 — a 40 m gust arrives every 7 s, so a 30 s record holds four of them and the
slow band is a handful of bins with nothing to average. The short window invents fast content out
of the estimator, not out of the plant. `tipSpectrum` now takes a duration and the tree asks for 60 s.

⚠ **And an equal-samples-per-band frequency sweep lies about the split.** Sampling 60 frequencies
across 0.01–0.2 Hz and 60 more across 0.2–2 Hz gives the narrow slow band ten times the density
and reported 13% → 4% for the same change that honestly reads 55% → 43%. Sum DFT bins.

### ⚠ Neither law is in the shader, so this needed no regen

`wind.glsl` has no `fn` and no `ζ`. The shader is handed tap weights and offsets as uniforms and
only implements `windBandIndex` (a log2 of height) and `windSwayFrac` (amplitude). **A change to
the frequency or damping law is a pure-JS change** — `check-shader-regen.js` passes untouched.
This is not obvious from either file and it is the kind of thing that otherwise gets re-derived.

Every downstream consumer derives from the laws, so nothing else was edited: `WindBendField`'s
band descriptors, the Configure read-out in `editor-sketch/modals.jsx`, and `wind-preview.html`.

**Band extents move, at no memory cost**, because extent is `resolution · (5.5/fn) / 10`:

| band | 0.30 m | 1.20 m | 4.80 m | 19.20 m |
|---|---|---|---|---|
| extent, was | 91 m | 181 m | 363 m | 726 m |
| extent, now | 95 m | 166 m | 360 m | **966 m** |

The startup line `[a-land] wind: baking 4 bands (…)` prints the new numbers. It is not a bug.

### What this deliberately did not touch

- **The crown.** Skeleton branches at 0.4–1 m reach ring at 2.2–3 Hz and each reads its own texel,
  so a crown boils rather than moving as a crown — a 0.6 m branch tip moves at 16.9 cm/s, as fast
  as the trunk's and at 2.6× the rate. `plant-skeleton.js` already computes a per-branch `radius`
  it never exports, which is the ready-made socket for a slenderness term. Dante's report was the
  whole tree, so this waits for its own look.
- **A slower gust band.** `gustScaleM: 40` gives a 7.3 s gust; 120 m takes the tree to 10.8 cm/s
  but changes how the *meadow* reads (15 m envelope coherence was measured as the sweet spot).
  That is a taste call, not a wrong constant.
- **The band layout.** A 14.2 m tree reads 22% of a 4.8 m band. Measured: it *slows* the trunk
  slightly rather than speeding it. Not a cause.

**If the trees now read as under-moved**, the swing dropped ±12.5 → ±9.3 cm because the extra
damping flattens the resonant peak. The lever is `config.windFlex`, which is already authored per
asset and needs no code: 1.5 on the six tree assets gives ±13.5 cm at 17.5 cm/s — more travel than
before at a quarter less speed. ⚠ It must be set in **both** `greenfield/objects.json` and
`greenfield/dist/objects.json`; the build ships its own manifest.

## The weather is authorable now — `windSpeed`, `windGust`, `windDir`

*"Is time in this world real time? And how strong is the wind? Maybe if it were stormy out."*

Real time, yes: `windTimeScale` is 1 world second per real second from `windHour: 14`, so the
diurnal cycle takes a real day and the weather will not perceptibly change during a session.
And the wind was **5.46 m/s mean, gusting to 8.3** — Beaufort 3–4, a gentle breeze. Correct for a
mild afternoon, and almost useless for judging wind character, which is the point: nobody could
see what the model did at any other weather without editing `wind-field.js`, so nobody ever did.

Three attributes on `land-terrain`, all live:

| | | |
|---|---|---|
| `windSpeed` | mean afternoon wind, m/s at the 10 m reference | 5.5 |
| `windGust` | multiplier on the large-scale band (the wave you see cross a meadow) | 1 |
| `windDir` | bearing it comes FROM, degrees | 270 |

`calmSpeedMs` is **derived, not authored** — held at the built-in day's fraction of the afternoon
peak (1.2/5.5) — so raising `windSpeed` lifts the whole diurnal curve instead of flattening it
into a constant gale with a dip in it. A 22 m/s day is still more than twice its own night, and
there is a test that says so.

A 14.2 m greenfield tree, hour 14:

| `windSpeed` | 3 | 5.5 | 8 | 12 | 16 | 20 | 25 |
|---|---|---|---|---|---|---|---|
| gusts to | 4.5 | 8.3 | 12.0 | 18.0 | 24.1 | 30.1 | 37.6 m/s |
| mean lean | 6 | 21 | 36 | 88 | 129 | 188 | 251 cm |
| tip speed | 4 | 13 | 22 | 54 | 87 | 125 | 166 cm/s |

### ⚠ `options` is live but the displacement table is CACHED

This is why the knob is `setOptions()` and not a documented assignment. `state()` reads
`options` on every call, so `wind.options.daySpeedMs = 22` appears to work — and half of it
does. `displacement()` builds a 1440-entry prefix sum of the mean wind over a day **once** and
caches it, so the field keeps sweeping past at the old speed while every plant leans as if it
were blowing a gale. Nothing errors, `speedMs` reports 22 to every consumer, and only the picture
is wrong.

Same shape as the frozen clock, and just as invisible. `wind.test.js` **reproduces the trap on
demand** — it asserts that a hand-written option reaches `state()` *and* that the advection
disagrees by more than 5 m/s — then asserts `setOptions` closes the gap at 1.5, 12 and 22 m/s.
Invalidate-and-rebuild-lazily rather than rebuild-on-write, because a slider drag writes one per
frame.

### ⚠ The wind had never been mapped on the primitive

`a-land-terrain.js`'s `mappings` had **none** of `wind`, `wind-resolution`, `wind-hour` or
`wind-time-scale` — and that file's own header says an unmapped attribute fails SILENTLY. So
`<a-land-terrain wind-hour="6">` parsed fine, set nothing, and opened on a two-in-the-afternoon
breeze anyway; only the long `land-terrain="..."` form ever reached them. All seven are mapped now.

### ⚠⚠ And the atlas resolves BETTER in a gale — the opposite of what two comments claimed

Found by measuring while adding the knob, and it had been believed backwards in both
`WindBendField.js` and this file. The correction is in "The bend field" below with the numbers.
The short version: the extent is frozen at the 5.5 m/s reference so the **texel is a constant**,
while `L = U/fn` grows with the wind — so texels per eddy is `10 · U/5.5`. **A storm is the crisp
case; a still morning at 2 m/s is 3.6 texels per eddy, over half the error of not doing the
convolution at all.** It sounds wrong because "stronger wind is harder to render" sounds right.

## The weather above the day — synoptic systems, and why they are not a Markov chain

The diurnal curve is the same every day. Real weather is not: a blustery run gives way to a
settled one, the prevailing bearing swings round, and none of it is fast. That is the **synoptic**
scale — weather systems, two to four days across — and `synopticAt()` is the smallest thing that
produces it.

**It is a hold-over, stated as one.** `the-cloud-factory` is a real weather simulator and will one
day drive the sky as well as the wind; it turned out to be genuinely hard, and in the meantime a
world should not have identical weather every morning. The handover is already the seam it always
was: supply `opts.state` and this entire layer is bypassed, tested in §7 of the suite.

Twelve days at greenfield's defaults (5.5 m/s westerly):

```
day   dawn   14:30   gust    from     character
  0   0.84    3.98     6.0   NW 310°   settled
  3   1.36    6.20     9.4  WNW 283°   blustery
  6   1.12    4.50     6.8  WNW 287°   settled
  8   1.45    7.29    11.1    W 261°   blustery
 11   0.72    3.63     5.5  NNW 327°   settled
```

Windiest gust in a whole period: 11.1 m/s. A fresh breeze. No storms, by construction.

### ⚠⚠ A Markov chain would have been the wrong shape

A chain is stateful — it steps from where it was. Two players who joined at different times would
diverge, and scrubbing the editor timeline backwards could not reproduce what it had just shown.
Every other time-varying thing in this file is a pure function of `t` for exactly that reason, and
the displacement table's own comment says so.

**Seeded value noise over the day index is indistinguishable from a slow random walk to look at**,
needs no state, and mean-reverts for free because noise is bounded: a windy week cannot compound
into a gale the way an unclamped chain can. It reuses `hash2i`, so it inherits the GLSL twin.

### ⚠ It repeats exactly, and that is load-bearing

The noise lattice wraps over `synopticPeriodDays` (12). Not a simplification — it is what lets
`displacement()` stay a bounded table and a pure function of time. A field that never repeated
would need a table that grew without bound.

### ⚠⚠ THE ONE THAT WOULD HAVE BEEN SILENT: the displacement table spanned ONE DAY

`displacement()` integrated the mean wind over a single day and reused that total for every day
after it — correct, and its comment said so:

> That assumes the mean wind repeats daily, which the built-in day does exactly.

The synoptic layer breaks that assumption. **Left alone, day nine would have advected forever at
day one's weather while `state()` correctly reported the new wind to every plant** — leaves
leaning one way, the field sweeping another, nothing erroring. That is the third time this repo
has met this exact shape, after the cached table in `setOptions` and the frozen clock. The table
now spans the whole period; with the layer off, `PERIOD_DAYS` is 1 and every line reduces to what
it was. §5 of the suite checks the advection against the reported wind **on all twelve days**, and
§6 checks that off means bit-identical to before.

### ⚠ Measure the noise, never assume its statistics — again

Two octaves of value noise have mean 0.5 and range [0,1] *in expectation over infinite cells*.
Over the five cells this uses, the first cut realised **mean 1.079 and range 0.88–1.25 against a
documented 0.6–1.4**. Both halves mattered:

- the mean silently redefined `daySpeedMs` — ask for a 5.5 m/s afternoon, get 5.9, with every
  height law in the file fitted through the old number;
- the range made `synopticAmp` mean nothing like what its comment claimed.

**This is the same error as the fbm treated as unit variance when its sd is 0.252**, one section
up, different octave count. The period is finite and known, so `synopticCal()` scans it and maps
what is actually there onto what was asked for: realised mean → 1.0, largest excursion → `amp`.
Now exactly 1.0000 and inside 1±amp.

⚠ And the scan must be denser than the thing it bounds. At 16 samples/cell the measured extremum
sat just inside the true one, so a `t` between scan points produced a multiplier a hair outside
the bound and the test failed — correctly. 64/cell plus a clamp: the scan makes the clamp never
bind, the clamp makes the promise true.

### The cost, measured

`state()` 0.113 → 0.316 µs. The table is the real cost, and it scales with the period:

```
1440/day  15.4 ms  270 KB  worst advection error 0.0121 m/s   <- shipped
 720/day   9.3 ms  135 KB                        0.0241
 360/day   5.3 ms   67 KB                        0.0478       <- at the test tolerance
```

The error is **first order** in dt, not second, because `mixingFraction` has a kink where it
clamps at dawn and dusk. So halving the density to save 7 ms of one-time build would put the error
at the 0.05 m/s the tests allow. It stays at 1440. The 15 ms lands once, during world load, while
tiles are streaming.

### What it deliberately does not do

- **No seasons.** Tropical or not, a-land has no calendar: `sun-cycle.js` opens by rejecting date
  and latitude on purpose ("worse than useless: it makes you pick a date and a latitude before you
  can see a sunset"). A-Starry-Sky does not publish them either — `StarrySky.Methods` is eight
  functions, all positions and colours. Its `<sky-latitude>` and `<sky-date>` tags are readable off
  the DOM, but that is coupling a-land has avoided everywhere else. A thermal annual sine would
  also be the wrong model for the tropics, where the seasonality is trade winds and ITCZ migration.
  If it is ever wanted, the clean version derives the *amplitude* from latitude so a tropical world
  gets ≈0 for the right reason.
  ⚠ Related, and worth fixing whoever touches it: **peaceful-island sets no `<sky-location>` at
  all**, so it defaults to A-Starry-Sky's San Francisco — latitude 38°N, dated 2022-10-07.
- **No third noise channel for gustiness.** It comes free: `turbulenceIntensity` is a ratio, so a
  blustery system is absolutely gustier without one.

## `windStyle` — the game-engine look, offered knowingly

*"Field always looked correct over convolution. But the stylized might be worth a try? It looks
more like that 'swaying tree' bit."*

⚠ First, a correction worth keeping: **`field` and `convolution` are the same law by two routes**,
measured 1.7% apart — `field` is the baked per-texel version and wins on cost. Preferring one is
not a character choice. The character choice is `stylised` against either of them.

And two hypotheses were tested and are false, which is why this is a LOOK and not a fix:

- **"Maybe it's a sine wave."** It is not. The tip's autocorrelation at one, two and three of its
  own periods is **+0.24, −0.01, −0.04** — a sine holds +1.00 at every one. Only 6% of its energy
  is in the ring band and 58% is below 0.15 Hz. Broadband and slow.
- **"Maybe it's missing inertia."** The inertia is there and it is the *fast* part. Against a
  1-tap version with the dynamics removed, the 16-tap convolution **doubles** tip speed (12.8 vs
  6.4 cm/s) and removes the skew (+0.05 vs +0.46). It is a resonant band-pass at Q 3.5, not a
  smoother — take it out and the motion gets slower *and more* pulse-shaped.

What makes it read as pulses is **the square law**. Drag goes as U², so a ±21% wind swing becomes
a ±41% drag swing, and a 14 m tree spends **8% of its time below a third of its mean lean** — it
comes very nearly upright between gusts. At 23% turbulence intensity that is correct, and this
file's existing position stands: the fix for that is `flex`, not linearising the drag.

So the physical model is not broken, and what Dante is describing is a different aesthetic. It is
now selectable:

```
windStyle: 'physical' | 'stylised'      windStyleAmp: 0.30
```

`stylised` replaces the convolution with one quasi-static tap times a sinusoid at the band's own
natural frequency — grass near 3 Hz, canopy near 0.3. It **replaces** rather than modulates: the
sine IS the dynamics in this mode, so leaving the impulse response underneath would apply the ring
twice.

### ⚠ It is NOT the preview's strawman — the phase is a travelling wave

`wind-preview.html`'s `stylised` panel hashes its phase off each plant's base position, the way
SpeedTree/Crytek/Unreal do. **That is the one thing this module has always refused**: give every
plant its own clock and a gust stops sweeping across a treeline and every tree shivers alone.

The shipped version is a plane wave in world space instead — standing further downwind *is* the
phase:

```
sin(ω t − k·x),   ω = 2π·fn,   |k| = 2π/L,   k downwind
```

and because `L = U/fn`, the crest travels at `ω/|k| = fn·L = **U**` — the wind speed, exactly, in
every band at every wind. It is Taylor's hypothesis applied to a single sinusoid. Regularity
bought without losing the front, and asserted as an identity rather than hoped for.

⚠ The time term is **wrapped into [0, 2π) on the CPU in f64**, like `phases()`. A raw f32 clock
loses sub-second resolution inside a day of world time and the sway visibly freezes. And it
advances in **real** seconds, so an 8× calendar does not wave a tree eight times faster — both
have tests.

### Two things that made it cheap

- **No shader regeneration.** The bake's `main()` lives in `WindBendField.js`, not in
  `wind.glsl`, so the modulation went in as a JS string and `check-shader-regen.js` never moved.
- **It is a live toggle**, because the single tap is done by rewriting the tap *weights*
  (`[1,0,0…]`, offsets zero) rather than recompiling with `WIND_TAPS 1`. The cost is 15 noise
  evaluations discarded per texel, deliberately — the bake holds 60 fps at 4096² with all sixteen
  doing real work.

The physical model stays the default. Nothing on the CPU side changes: audio, physics and every
`getWindField()` consumer keep reading the real field whatever the picture is doing.

## The waves you could not see, and the band that was missing

*"I suppose I can't see waves go OVER the grass, but it's a small field of grass, too."*

Not the field size. Measured, gusts in the field grass reads stay coherent over **0.9 m** — the
largest structure in it is under a metre, so there is no wave at any field size. That is a direct
consequence of `L = U/fn`: the outer scale is chosen to resonate (1.9 m for grass) and an fbm
only goes DOWN from its outer scale. A real meadow's visible fronts are 10–50 m.

**And one Kolmogorov spectrum cannot deliver both.** Sweeping the outer scale from 1× to 16× the
resonant length:

| outer scale | 1.9 m | 3.8 | 7.6 | 15.2 | 30.4 |
|---|---|---|---|---|---|
| wave coherence | <1 m | 1.7 m | 3.6 m | 8.1 m | 16.9 m |
| ring, % of motion | 18% | 9% | 4% | 1% | 0% |

Monotone, no sweet spot. That is not a tuning failure, it is what −5/3 means: the large scales
carry the energy, so including them drowns the resonant octave.

So the gust is a **second band with its own amplitude** — the mean + gust + turbulence split wind
engineering has always used. `gustScaleM: 40`, `gustIntensityRatio: 0.9`.

⚠ **The raw bend correlation is the wrong metric here and it sent me the wrong way first.** It
conflates envelope with carrier, and a meadow is precisely a coherent *envelope* over an
incoherent *carrier*. Measuring the spatially smoothed bend separates them:

| gust ratio | carrier (per blade) | envelope | banding contrast |
|---|---|---|---|
| 0 (before) | <1 m | 5 m | 14% |
| 0.9 | <1 m | **15 m** | 25% |
| 1.5 | 4 m | 20 m | 36% |

At 0.9 the wave holds together across 15 m while individual blades still move independently — a
front sweeping over shimmer. Push it further and the blades start moving *together*, which is a
rigid sheet, the failure mode of just making the eddies bigger.

Three things make it nearly free and worth knowing:

- **It is global.** One scale, one phase set, shared by every band. Physically right (large-scale
  structure belongs to the boundary layer, not to what is standing in it) and visually the whole
  point: one front crosses grass and treeline **together**.
- **It is quasi-static.** A 40 m gust arrives at 0.14 Hz; a 2.9 Hz blade just follows it. So it
  needs ONE evaluation, not the 16-tap convolution — about 6% on top.
- ⚠ **Evaluate it once per plant, not per tap, on BOTH sides.** When `bendAt` let each tap sample
  its own gust, the CPU came out at 0.964 of the shader's answer. Small, silent, and exactly the
  divergence this module exists to prevent. `windAt` now takes an optional `gustMul` so `bendAt`
  can compute it once and hand it to every tap, which is what the shader does.

It also raises the total turbulence intensity (0.17 and 0.15 in quadrature is 0.23). That is
correct, not a fudge: the field previously modelled only the plant-resonant band, so
`turbulenceIntensity` was one band's worth of variance wearing the name of the total.

## A tree is not one cantilever — and the skeleton that fixes it

`core/plant-skeleton.js` finds the branches in a tree mesh, so each one can turn on its own
pivot. Opt in per asset: **Configure → "Branches move separately"** (`config.windSkeleton`).

Measured on greenfield's six trees: **62–133 branches, 4–10 levels of hierarchy, 13–24 ms** per
asset, once, at load. Cost is 32 bytes per vertex of the **asset**, not per instance — a
thousand copies of a tree share one skeleton.

### Why a shader alone could never do it

Three attempts, all removed, and the third says what the feature actually requires.

**① Read the branch drag at the plant's BASE.** Every branch then gets the identical vector, so
the crown translates rigidly with the trunk. *"Only the trunks wave… the branches just move with
it."*

**② Drive a branch as a fixed leaf-sized element.** A 0.3 m element's amplitude — a few
centimetres, invisible on a 17 m tree — and its frequency everywhere in the crown.

**③ Rotate per vertex instead of translating.** Necessary, and *not sufficient*:

> Preserving each vertex's distance from a pivot is **not** rigidity. Geometry survives a
> transform undistorted only when every vertex of a rigid element shares **the same pivot and
> the same angle**. Vary either per vertex and the result is a smooth shear — on something as
> thin as a branch, that is jello.

It was worse than a shear: `swayFrac` *decreases* with size, so the near end of a branch swung
through a **larger** angle than its tip and every branch curved backwards.

**The tension is structural.** Branches must move *independently* (drag sampled per branch) and
*rigidly* (one pivot and one angle for all their vertices). A vertex knows only its own position,
so it can have either, never both. The missing thing was never a formula, it was topology.

### How the branches are found

A geodesic level-set / Reeb graph — the method tree reconstruction from point clouds uses. The
observation it rests on: walk outward from the root along the **surface**, and the set of points
at a given distance is *one* ring while you are on the trunk and *two* the moment it forks.
**Connected components of a level set are the branches at that level.**

1. weld coincident vertices (a GLB splits them for normals and UVs)
2. build adjacency from the triangle edges, and **stitch** disconnected pieces
3. multi-source Dijkstra from the base cross-section
4. bin by geodesic distance; components within a bin are that level's branches
5. link components between bins → the tree graph
6. the **thickest** child continues its parent's branch; the others start branches, pivoting at
   the fork, one order deeper

Branch order falls out as graph depth and thickness as a component's radius — a stiffness term
for free, since a thinner limb turns more easily.

### Four things that were wrong first, all caught by a synthetic tree

`tests/test-wind/synthetic-tree.js` builds real tubes along a limb graph the test wrote, so
every branch's true pivot, length and parent is known. A real asset cannot test an extractor —
you can see that it produced *something*, not that it produced the right thing.

- ⚠ **Single-source Dijkstra makes level sets SPIRAL, not ring.** Near the root the distance on a
  tube is dominated by how far *around* you must walk — half a circumference — so every fork test
  is nonsense. Seed from the whole base cross-section and the distance is axial.
- ⚠ **Bins must be at least the mesh's own edge length.** Narrower and a single ring straddles
  several bins, fragments, and the component graph becomes noise. The level-set target is a
  resolution ceiling, not a promise.
- ⚠ **Link to any LOWER-binned neighbour, not exactly bin−1.** On a coarse mesh neighbouring
  rings land several bins apart; requiring bin−1 links nothing and every component returns a root.
- ⚠ **THICKEST child continues the branch, not the longest.** "Reaches furthest" declared a side
  limb to be the trunk: a branch leaving at 6 m and running out 3.9 m has a larger geodesic reach
  than the 4 m of trunk above it, more so if it carries a sub-branch. A trunk is thicker than
  anything growing out of it, all the way up — and girth is the physical quantity anyway.

### And one that only real assets have

⚠ **A KITBASHED TREE HAS NO CONNECTIVITY.** greenfield's trees are not one surface: each branch
is its own tube that *intersects* the trunk without sharing a vertex, and welding by position
cannot help because the surfaces overlap rather than touch. Run unstitched, the extractor
reported **432 "branches", all roots at order 0** — a precise description of 432 disconnected
tubes and no tree at all. The synthetic tree never showed it, because a test that builds its own
mesh builds a welded one.

The fix bridges vertices that are close but unconnected, starting at about one edge length and
**doubling until the mesh is one piece**. Growing rather than guessing matters: one radius large
enough for the worst asset would fuse a branch to a trunk it merely passes on a good one.

⚠ **And extract once per ASSET, across all its sub-meshes.** A tree is typically two meshes — the
woody part and a few hundred leaf cards — and the cards' branches are in the *other* mesh. Per
sub-mesh, the card mesh reported 432 branches at one level. Combined, the cards stitch onto the
branch they hang from and inherit its pivot, which is exactly right.

### The shader side

`windBendPlantW` does up to three fetches — one at the plant's base for the trunk, one at each
skeleton pivot — and `windBendWorld` composes three rotations, innermost first, so a twig rides
its branch and the branch rides the trunk. That composition is the thing adding displacements
could never give.

**In WORLD space, deliberately**, which also fixed a latent bug: `ObjectInstancer` folds the
upAxis correction and each sub-mesh's node transform into the **instance matrix** (`_protosOf`'s
`cl`), not into the geometry — so "the mesh's own space" has no reliable up and no reliable stem.
A raw FBX mesh's up is +Z. The earlier local-space version only looked right because greenfield's
`cl` happens to be near-identity. The delta comes back through `Mᵀ/s²`; it is still an exact
rotation, and expressing a rotation as a displacement does not make it a translation.

The attribute is `(length, pivotX, pivotY, pivotZ)`, ⚠ **length in `.x`** — an unbound attribute
reads `(0,0,0,1)`, so with it in `.w` every plant without a skeleton would claim a 1-unit branch
at the origin and flail. In `.x` the default is 0, which means "no branch". Same trap
`aAlandFadeCut` documents.

⚠ **Two levels of branch, not the full chain.** `seg0` is the vertex's own branch, `seg1` the one
carrying it; deeper ancestors are dropped, and the trunk always applies. The extractor finds up
to ten levels — walking more of them is a cost question nobody has measured.

## Three things the previous version of this file got wrong

Recorded as corrections rather than quietly edited, because each was believed confidently and
each cost time.

### ① Objects do NOT compile as GLSL ES 1.00 — parity was never broken

`wind.glsl`'s exact integer hash sits behind `#if __VERSION__ >= 300`, and its `#else` says
*"close but NOT bit-identical … never for anything the JS also decides."* `ObjectMaterial`'s own
`PROBE_GLSL` uses `texture2D`, and its header says *"forcing GLSL3 onto every object in the
scene is not worth it."* Together those read as proof that every adopted object silently takes
the inexact branch and the CPU/GPU parity the whole module is built to protect is already gone.

**It is not proof, and the conclusion is false.** three has been WebGL2-only since r163 and now
emits `#version 300 es` for *every* program, with compatibility defines (`#define texture2D
texture`, `#define attribute in`, …) so shader code written in the old dialect still compiles
unchanged. `texture2D` in a stock material says nothing about the version. `__VERSION__` is 300,
objects take the exact hash, and parity holds.

`tests/wind-preview.html` probes this on every run and prints the answer — it compiles a
`MeshStandardMaterial` containing `uint` (ES 3.00 syntax that does not exist in 1.00) and
reports whether it links. **Do not re-derive this from reading `PROBE_GLSL`.**

The one place it does bite: a `RawShaderMaterial` gets *no* three prefix, so it has no
`texture2D` macro. `wind.glsl` therefore samples through a `windTex()` macro that resolves to
native `texture()` under ES 3.00. That was found by a real shader-compile failure in the
browser, not by reading.

### ② `heightFrac` needed no import pass, and the pivot reasoning was wrong

The old note said to derive the plant's base from `config.pivot`/`config.upAxis` at import.
Unnecessary, and the premise was false: it claimed foliage is all `pivot: 'bottom'`, and
`obj-70` is `pivot: 'center'` with no `scale`.

`ObjectInstancer._ensureEntry` already computes `minY` and `spanY` from a `Box3` taken **after**
the upAxis correction quaternion, and already ships `minY * scale` to the shader as
`aAlandConformP.w`. Both come from **level 0 for every LOD, deliberately**, so a swap cannot
make an instance hop — which means the "LODs must agree" gotcha is satisfied for free: every
level bends by the same law about the same base.

Sway takes those two numbers as a per-material uniform, `u_alandWindPlant = (minY, spanY, flex,
on)`, in the mesh's own units. The instance's scale is recovered in the shader from
`instanceMatrix` the way `CONFORM_APPLY` does, so a tuft the scatter dropped at 2.2x is
correctly a taller plant that rings more slowly.

### ③ The resonance diagonal had a ceiling at about 4 m — and the new scale law removes it

⚠ **This section describes the OLD `L = h` law and is kept for the reasoning, not the
conclusion.** Under `L = U/fn` resonance is an identity rather than a hoped-for coincidence, so
there is no diagonal left to have a ceiling. What survives is the warning about how it was
measured, which cost two wrong answers.

Under the old law:

The old table invited "read the diagonal: every plant's forcing lands on its own natural
frequency". Read the **columns** of that same table and it does not hold at the bottom: at
0.35 Hz the 1.5 m scale (68.2) beats the 8 m (23.0) and the 60 m (5.4).

Measured properly, the claim holds up to ~4 m and then stops, for a structural reason:

| height | 0.3 | 1 | 4 | 15 |
|---|---|---|---|---|
| plant `fn` | 3.10 | 1.70 | 0.85 | 0.44 Hz |
| field peak `U/L` @5 m/s | 16.7 | 5.0 | 1.25 | 0.33 Hz |

Advection puts a field of scale L at `f = U/L`; a cantilever's frequency goes as `h^-1/2`. The
two cross between 4 m and 15 m. Below the crossing a plant sits on its field's high-frequency
tail; above it, on the low side, where most of a large field's energy has gone to frequencies
far below anything a tree responds to. A 15 m plant is measurably better driven by the **4 m**
field (27.9% of that field's energy at 0.44 Hz) than by its own (19.4%).

It is still the case that a 15 m tree rings for 9 s — 45 m of upwind samples — and wants
`createOscillator()` rather than the stateless path. But the *forcing* problem is gone: with
`L = U/fn` every plant, at every wind speed, is driven at exactly its own frequency, and the
tests assert that as an identity.

## ⚠ The bake borrows the renderer, so it must give it back exactly

`WindBendField.update()` runs from `land-terrain`'s tick — **before the scene is drawn**. Anything
it leaves changed is what the whole frame renders with, including the host's.

The first version restored the viewport as:

```js
setViewport(0, 0, domElement.width, domElement.height);   // WRONG
```

`domElement.width` is the **backing buffer** size (CSS × pixelRatio); `setViewport` takes
**logical** units and three multiplies by the pixel ratio itself. So on any display with a pixel
ratio other than 1, the viewport came back twice too large and peaceful-island's camera looked
completely broken. It also restored the scissor TEST but not the scissor RECT, leaving a stale
rectangle for whoever enabled the test next — the same bug with a longer fuse.

**Every headless test passed**, because headless runs at pixelRatio 1, where the two numbers are
equal. `getViewport()`/`getScissor()` into scratch Vector4s cannot get this wrong.

`tests/wind-preview.html` now probes this at startup, and **the probe forces pixelRatio 2** —
at 1 it cannot see the fault at all. Against the old code it reports:

```
BAKE CORRUPTS THE RENDERER — viewport 3,5,111,77 -> 0,0,2520,840 | scissor 7,9,55,33 -> 512,512,512,512
```

**The lesson generalises past wind:** anything that borrows the shared renderer mid-frame —
a probe capture, a shadow pass, an offscreen bake — must save and restore by ASKING the renderer,
never by reconstructing state from sizes it thinks it knows.

## ⚠ THE WIND NEEDS A CLOCK, AND ZERO IS NOT A SPEED

*"I think the trees only rotate when Liam runs — he doesn't weigh THAT much."*

`land-terrain`'s wind clock briefly defaulted to a rate of **zero**, on the reasoning that
holding the time of day still is convenient while a shader is being judged. But the same clock
advects the gust field under Taylor's hypothesis: **a frozen day is a frozen wind.** The bend
field's origin is snapped to the camera, so the one thing still changing frame to frame was where
the camera stood — and the trees moved when, and only when, the player did.

Two clocks were conflated and they cannot be separated: Taylor ties the field's motion to the
*integral of the mean wind over time*, so a field advancing on a different clock from the wind
carrying it is not a field of anything. There is one clock, `_worldSeconds`, and everything reads
it — the diurnal state, the advection phases, the convolution's tap offsets.

`windTimeScale` is now world seconds per real second, default **1**.

### ⚠ …but a fast calendar must not blow a fast wind

*"Sometimes we make time go 8x normal speed in metaverses so people can experience real time…
but that would make the wind like, easily hundreds of miles per hour!"*

Correct, and the naive fix has exactly that hole. Accelerating the clock should make the **sun**
cross the sky eight times faster and the day's breeze build and fade eight times faster — those
are calendar things. But 5 m/s is 5 m/s: gusts must sweep past at the rate the air is actually
moving. Get it wrong and it is **worse than the frozen case**, because the picture shows a
hurricane while every consumer reading `speedMs` is still told 5 m/s. The number and the image
disagree, and only the image is wrong.

So the split is at ONE place, inside `WindField`, which is told the calendar rate as
`options.timeScale`:

- **`state(t)` follows the world clock** — mean speed, direction, gustiness. Calendar things.
- **The advection follows real time**, because Taylor moves the frozen field at the mean wind
  speed and that speed is metres per REAL second.

It stays deterministic, which matters — a stateful accumulator would give two players different
weather and make the editor's timeline scrub jump the field. Displacement is the integral of the
wind over real time, and substituting the world clock turns that into the existing day table
divided by the scale:

```
∫₀^tReal U(hour(τ)) dτ  =  D(worldClock) / timeScale
```

One division on a table that already exists, whose derivative is U per real second at any scale.
⚠ Lags convert the other way: a plant's 0.3 s ring is 0.3 **real** seconds, so `bendAt` and
`tapOffsets` sample at `lag * timeScale` of world clock — otherwise an 8× world would read a
blade's past eight times too far upwind and the convolution would be sampling a different part
of the field entirely.

Measured at 1×, 8× and 60×: the field advects at 5.46 m per real second in all three, against a
mean wind of 5.46 m/s, and the tap offsets are identical to 0.0000 m.

**Nothing caught it.** Every node test passed (they pass their own times in), every shader
compiled, the world loaded with no errors, and the preview looked perfect — because *its* clock
advances in real seconds. It is exactly the class of failure this repo keeps meeting: a feature
silently switched off. `tests/test-wind/check-wind-clock.js` now drives the real component's
clock and asserts a STATIONARY tree feels the wind change — and reproduces the bug on demand at
`windTimeScale: 0`, so the test is testing what it thinks it is.

## Two measurement traps, both of which produced a wrong answer first

- **A single DFT bin is chi-squared with two degrees of freedom** — its own standard deviation
  is 100% of its value. The first version of the spectrum test read one bin and named a
  different "winner" almost every run. Average over a third-octave band *and* several
  independent observer positions.
- **`performance.now()` around `renderer.render()` measures command SUBMISSION, not GPU work.**
  It read flat from 29k to 1.9M vertices, which is the tell. Only achieved frame rate is a real
  cost, and only with one mode on screen at a time — and rAF is vsync-capped, so a mode that
  fits inside 16.7 ms reads exactly 60.0 whatever it costs. `?repeat=K` multiplies the load
  until something actually breaks.

## The bend field — and the mode question is settled

**Judged on screen: `field` is the best of the three, and none of them are bad.** That closes the
question this file carried as unmeasured ("evaluate once per plant at its base, or once per texel
of a bend field — which of those is right has not been measured, and it needs a renderer to
measure"). It is the per-texel answer, and it wins on cost as well as on looks.

`src/js/runtime/shading/WindBendField.js`. One fullscreen pass per frame writes the 16-tap
plant-dynamics convolution into an RG16F atlas around the camera; the object shader does one
fetch at the plant's base and shares it up the stem via `heightFrac²`.

**Why, now that parity is not the reason.** The convolution answers a question about ONE
position — the plant's base — so evaluating it per vertex computes the same number 294 times for
a 294-vertex tuft. Measured on a **4090** (note: the stated target is 4070-class, so scale down):

| mode | at 75M vertex-invocations/frame |
|---|---|
| `naive` (1 tap) | 60 fps |
| `convolution` (16 taps per vertex) | **24.6 fps** |
| `field` (one fetch) | 60 fps |

Per-vertex is the only mode that ever drops a frame. The field's own pass held 60 fps up to
4096² per band with 16 taps.

**How fine it has to be**, measured against per-vertex evaluation, as a percentage of the whole
naive-to-convolution difference (i.e. error against the effect being reproduced):

| texels per turbulence length | 1.4 | 2.8 | 5.6 | 11.2 | 22.4 |
|---|---|---|---|---|---|
| error vs per-vertex | 61% | 57% | 16% | **11%** | 3% |

Below ~3 texels per eddy the field is more than half wrong; **ten is the knee**. So
texel = L/10, which also sets each band's extent. At the default 512 texels per band, with L
taken at the reference speed of 5.5 m/s:

| band (plant height) | 0.30 m | 1.20 m | 4.80 m | 19.20 m |
|---|---|---|---|---|
| turbulence length L | 1.8 m | 3.5 m | 7.1 m | 14.2 m |
| extent | **91 m** | 181 m | 363 m | 726 m |

⚠ Those are the numbers under the OLD frequency law; the refit moved them to 95 / 166 / 360 /
**966 m**. The reasoning is unchanged and the memory cost is identical — see "The trees are in an
earthquake" above.

A grass band comes out small and near, a canopy band coarse and vast, and each is about the
draw distance that class of plant wanted anyway. **That agreement was not arranged.**

⚠ The extent is sized at a REFERENCE speed, not the live one. L grows with the wind (it is
`U/fn`), but an extent cannot follow it — changing the ground a band covers would rescale the
field mid-flight and pop. Ten texels per eddy at 5.5 m/s.

⚠⚠ **AND THIS PARAGRAPH USED TO SAY THE DEGRADATION WAS AT THE WINDY END. It is backwards.**
The texel size is fixed and `L = U/fn` grows with the wind, so texels per eddy is `10 · U/5.5`
exactly, in every band:

| U m/s | 1.2 | 2.0 | 3.0 | 5.5 | 8.0 | 12 | 20 |
|---|---|---|---|---|---|---|---|
| texels per eddy | 2.2 | 3.6 | 5.5 | **10.0** | 14.5 | 21.8 | 36.4 |

**A gale is the well-resolved case.** The badly-resolved one is a still morning: 2 m/s gives 3.6
texels per eddy, which the curve above puts at over half the error of not doing the convolution
at all. Nobody would think to look there, and it means the field can read vague on a calm day and
crisp in a storm — the reverse of the intuition. Caught by measuring while adding `windSpeed`.

⚠ The 19.2 m band is a compromise and is labelled as one in the source — see ③. The honest
answer for a tall tree is `createOscillator()` on the CPU, and nobody has built that consumer.

## The schema: a checkbox and one multiplier

`config.wind` stays the boolean on/off. `config.windFlex` is new, optional, and **absent means
1.0** — so there is no migration and every project authored before sway keeps working.

Everything physical is derived from the plant's world height (`size.y * config.scale`):

```js
WindField.naturalHzForHeight(h)     // 1.849 * h^(-0.4607 - 0.05567 ln h)   ⚠ refitted
WindField.dampingForHeight(h)       // 0.20 - 0.0153 ln(h/0.3)               ⚠ refitted
WindField.scaleForHeight(h, speed)  // = speed / fn(h)   ⚠ depends on the wind, see above
WindField.swayFrac(drag, h, flex)   // tip travel as a FRACTION of height
```

Those four are at module scope, callable without building a field, because the Configure panel
has to tell an author what ticking the box will do to *this* asset. `plantForHeight(h, taps)`
bundles them.

**Tip travel is a fraction of height, not metres.** `windSway`'s `stiffness` spans three orders
of magnitude between a blade and a trunk — an unusable slider, and one that silently changes
meaning when the asset is rescaled. A fraction is scale-invariant. Fitted through two reference
points at 5 m/s: grass leans ~12% of its height, a 15 m tree ~1%. (Those were 30% and 1.5%, and
30% is what made the field look stiff — see the saturator note above.)

⚠ **Fit the raw law to targets with the saturation UNDONE.** The saturator halves the grass
reference and barely touches the tree, so fitting to saturated targets lands the wrong exponent
*and* the wrong constant. That mistake was made and caught here.

**It saturates, and that is Vogel reconfiguration, not a clamp.** Flexible vegetation folds back
and streamlines as it bends, so measured drag goes as `U^(2+V)` with V about −0.5 to −1.3. The
square law still governs the low-speed end — which is the end the "do not fight the drag law"
note is about. The fix for "too subtle in a light breeze" is `flex`, not linearising the drag.

UI: `editor-sketch/modals.jsx`, the "Foliage · wind" toggle, with a Flexibility slider revealed
when on that reads out what this asset's height implies ("1.50 m tall → rings at 1.52 Hz for
2.39 s, tip travels 7 cm in a 5 m/s breeze"). It derives every number from the module's laws
rather than restating them, so the refit above reached it with no edit.

## The GLSL is generated now

`src/glsl/wind/wind.glsl` → `src/js/runtime/shading/wind-shaders.js`, via a second entry in
`src/python/shader-file-structure.yaml` and `wind-shaders.template.js`. Fragment-only entries
are supported (`vertex` is optional in `create-shader.py`).

⚠ **Regeneration is Dante's manual step.** `tests/test-lighting/check-shader-regen.js` now
covers `windLib` as well, and `wind.test.js` section 8 duplicates the check *and* verifies that
the four tip-travel constants in the GLSL produce the same numbers as the JS. A failure there
means "run `create-shader.py`", not "the build is broken".

## The preview

`tests/wind-preview.html`, served by `peaceful-island/serve.sh` (root is `webland/`, port 8000):

```
http://localhost:8000/a-faraway-land/tests/wind-preview.html
  ?modes=naive,convolution,field   ?asset=obj-57   ?h=0.35   ?n=700   ?patch=8
  ?bend=512  ?taps=16  ?flex=1  ?gust=0.9  ?hier=1  ?zeta=0  ?scale=1
  ?hour=14   ?repeat=1  ?orbit=1  ?post=<port>
  ?bands=one|real  — `one` points every atlas band at this page's single plant, so `field` and
                     `convolution` differ ONLY by the route and their difference is a clean
                     measure of the baked route's error. `real` uses the shipped per-height
                     bands, which the within-plant hierarchy REQUIRES (it works by the trunk and
                     the branches landing in different bands). Defaults by plant height.

For trees: ?asset=obj-46&h=14&n=25&patch=70 — the camera looks ACROSS a treeline above 1 m and
DOWN into a sward below it, because a canopy seen from above shows neither trunk sway nor
flutter.
```

Three response modes side by side on one canvas, same seed, same instances, same camera. It
drives the **shipped** `WindBendField` in `field` mode, not a copy — an earlier draft had its
own fullscreen pass, which is exactly why the runtime's `texture2D` bug reached the browser
before anything compiled it.

**It has live sliders** — wind speed, flexibility, eddy size (× the `U/fn` law), damping, the
gust band, the within-plant hierarchy, taps and plant height — because everything left after the four bugs above is taste, and a round trip
through a rebuild is the wrong way to make a taste decision.

It measures itself, because eyes are bad at the questions it can answer numerically:

```
motion (mean |ΔL| over 150 ms, 0 = dead)
  naive 15.4   convolution 24.0   field 24.0
same-instant difference between panels (as % of naive-vs-convolution)
  naive vs convolution 100%    convolution vs field 1.7%

baked atlas vs the CPU, band 0:
  (0.02,0.02)  gpu 37.375,-12.438   cpu 37.395,-12.469   ratio 0.999
```

⚠ **THE PIXEL METRICS CANNOT SEPARATE "a different field" FROM "the same field a frame later",
and they lied.** They reported the baked route 200% wrong while all three panels looked
identical. The readback is what settled it: the atlas agrees with the CPU to four figures, and
the real fault was a DUPLICATED LAW — the page had inlined its own copy of `windSwayFrac` to
keep the noise functions out of a shader that does one texture fetch, and the copy kept the old
tip-travel constants when the module's were refitted. The library is now always included; the
driver strips what nothing calls. **Dead code costs a compile, a second copy of a law costs an
afternoon.**

## The wind unit was undefined, and now is not

`AmbienceLibrary` defaulted wind gates to `0..40` clamped to `0..200` and **nothing in either
repo said what unit that was**. Mismatch it and every wind-gated sound fires in the wrong
conditions with nothing anywhere erroring.

Declared **m/s** — the unit `WindField` speaks — in `AmbienceLibrary.WIND_UNIT`, in
`SoundscapeExport`'s schema comment, in `editor/src/audition.js`, and in echo-engine's
`Conditions.js` and `a-sound.js` headers. Defaults moved to physical values (`windMax: 20`,
clamp `0..60`); safe because no editor UI has ever authored a wind gate, so there was no data
to migrate.

a-land does not host echo — the host page does — so a-land's half is one accessor:

```js
var w = document.querySelector('a-land-terrain').components['land-terrain'].getWind();
if(w) echo.setContext({ wind: w.speedMs });          // ⚠ METRES PER SECOND
```

`getWindField()` returns the field itself for anything wanting the vector at a point.

## The wind's SOUND, second attempt: recipes you tune by ear

**Supersedes the synthesis half of the next section.** The spatial plumbing below (the LOD
ladder, the scan, the splat fix, the creak, the two ear voices) is kept unchanged. What was
replaced is how a voice makes its sound.

### Why the first synth stalled

It drove McDermott–Simoncelli statistics (about 30 ERB bands × mean/std/skew/kurt/mod/corr)
from parameters computed out of aeroacoustics. MS works by ANALYSING a recording; this kept the
synthesis half and fed it numbers nobody had ever measured. Four rounds each found a real bug
(a folding skew warp, an 8.9× mod-band tilt, one knob doing two jobs, a gust counted twice), and
the character was still wrong, because twelve coupled parameters with no ground truth and no
ear in the loop cannot converge on taste.

### The model now: wind is the sound of what it hits

Strouhal shedding gives the one physical law worth keeping: **f ≈ 0.2 · U / d**.

| obstacle | d | 5 m/s | 15 m/s |
|---|---|---|---|
| pine needle, wire, glass edge | 1 mm | 1 kHz | 3 kHz |
| twig | 5 mm | 200 Hz | 600 Hz |
| branch | 5 cm | 20 Hz | 60 Hz |
| wall, boulder, ridge | 0.5 m+ | sub-audio | sub-audio |

So small, sharp things set the PITCH, and it rises with the wind. Big things never make a tone:
they set the gust RHYTHM (the wind field already carries that) and the broadband RUMBLE (a
`body` layer). Gorges are the exception: walls give resonance and edge tones, hence a `canyon`
recipe driven by terrain geometry rather than paint.

A **recipe** (echo-engine `core/texture/WindRecipe.js`) is a few LAYERS. Each layer is one noise
colour → one biquad → a gain that follows the wind:
- centre frequency from Strouhal (`dMm`) or fixed (`fc`, bent by `fcExp`);
- level in dB at `refU`, ∝ U^`uExp`, with an `onset` threshold (sand lifts at ~6 m/s);
- `flutter`, an audio-rate amplitude modulator whose playbackRate IS the flutter rate, with
  `sharp` choosing a smooth swell or sparse hard knocks (palm, oak);
- `wobble`, slow filter-pitch drift (a whistle that never sits still).

Each of the three timescales has its own mechanism: gusts at control rate (25 Hz, setTargetAtTime
from `windAt` at each emitter), flutter at audio rate inside the graph, and the carrier as shared
looping noise. Every node is native: no worklet, nothing scheduled ahead, no 30-band
`setValueCurveAtTime`.

⚠ **The envelope can never fold.** The modulators are built so m ≥ −1 exactly (tanh for smooth,
a normalised exponential for sharp), so `amp·(1 + depth·m)` never crosses zero. That folding was
the last model's "dripping". It is asserted in `wind-recipe.test.js`.

⚠ **The compression moved into WindRecipe** (`bundle.compress`), because the bench has no
WindLayer and must hear exactly what the game plays. The split is unchanged: the local/free
ratio keeps the full exponent (a hollow is quieter by the real amount), and the weather's overall
loudness is raised to `compress ×` the exponent. Pitch and onset always use the true local U.

### The bench: `webland/wind-breaker`

Dante's Sep 8 prototype, grown up. `./serve.sh` serves the webland ROOT and the page loads
echo-engine's and a-land's LIVE sources, so the bench and the world run the same code. It has:
- per-layer sliders with live fc/level read-outs, plus mute and solo;
- steady, real-field and sweep wind modes, and a Mix mode to balance recipes against each other;
- reference A/B with level-match and overlaid 1/3-octave spectra;
- 24-bit TPDF WAV render, never normalised;
- Export, which writes `echo-engine/src/js/core/texture/wind-recipes.js` directly.

**Tune there, not in the file.**

### What changed on the a-land side

- `acoustics.js` wind rows are `{creak}` only. What a surface sounds like is the recipe bundle's
  `classes` map. `gravel` is back in a-land's table; it had been lost with the Sep 7 changes.
- **Ground sectors carry their TOP TWO surfaces as two voices** (`SECOND_MIN` 0.25). This is the
  voice-level mixing the old comment asked for, affordable now that a voice is a few biquads.
- **`scanTerrain`**: horizon angle per sector from the ear (radii 15/40/90 m). A wall is
  10°→30°. Enclosure is the mean of OPPOSED-pair minima, because a hillside is not a gorge and
  a bowl is. Each wall sector gets a `canyon` source at its rim, weighted toward the wall the
  wind comes OVER. `maxGround` is 8, shared by surfaces and walls.

### Fitted to recordings (for_claub/Sounds), and what they said

`for_claub/wind-audit/python/analyse.py` measures third-octave spectra (median, so birds do not
count) plus swing (1 s), flicker (25 ms, detrended) and kurtosis. `js/fit-recordings.mjs` and
`js/fit-two-speeds.mjs` solve layer LEVELS (non-negative least squares on band power, the same
`wind-breaker/src/fit.js` the bench's "Fit to reference" button runs). Findings that changed
the model:
- **A canopy has NO fast flutter.** Tree recordings flicker 0.5–0.9 dB, which is what plain noise
  measures over 25 ms on its own. The rustle IS the noise texture. Every tree recipe's 7–25 Hz
  "sharp" flutter was the static Dante heard.
- **Swells are shallow:** trees swing 2–4.5 dB, half what one exponent gave. Hence `recipe.gust`.
- **Sand is flat pink with deep, slow swells. Snow is the same wind with its mids and highs eaten.**
- **Pines brighten with the wind:** a light-wind pine has a 12 dB/oct ceiling near 1.6 kHz that
  rises to ~4 kHz in gusts, i.e. Strouhal setting a CEILING (finest needles), not a peak. Fitted
  at two speeds, its growth came out U^2.5–2.9 unprompted.
- ⚠ Recordings below ~200 Hz are microphone low-cut or wind-on-mic; fit trees from 200 Hz.

### Three speeds per voice: free stream, local mean, instantaneous

`drivers = { U, Umean, Ufree, gain }`. `U/Umean` is the gust (× `recipe.gust`), `Umean/Ufree` is
SHELTER (full physics, always), `Ufree/refU` is the weather (compressed). a-land's wind-voices
sends `speedMeanMs` (free stream × `shelterAt`). ⚠ Before Umean existed, `gust` softened a
hollow-vs-ridge difference too.

### Wired into the bakes and the builds

- **⌘B bakes the wind environment** (`runtime/terrain/WindEnv.js`, `B.bakeWindEnv`, step `wind`):
  per ~16 m cell, the top two surface types, the top two swaying classes as ENERGY Σh² (the
  ladder sums power, so a cell is exactly as loud as its trees), and gorge wallness per sector
  with the rim ring. 4 km world: 80 ms, 1.3 MB `wind-env.bin`, pointed at by
  `map.json sound.windEnv`. Unknown-surface cells (tile bytes not in) ship as unknown and are
  read live. `WindEnv.wallsAt` is the ONE gorge definition, used by the bake and the live fallback.
- **The runtime prefers the bake:** ground from the bake, clusters from baked canopy cells (the
  live instance sweep then only reaches near-voice range), walls from the bake, live wherever
  the bake is missing. Tested: `tests/test-wind-sound/wind-env.test.js`.
- **Builds ship it:** compile's RUNTIME_JS gained wind-voices, wind-creak, WindEnv and
  WindSourceScan (`_windSources` returned an empty list in every build before). `wind-env.bin`
  and `wind-recipes.json` are optional sidecars.
- **Per-world recipes:** the bench's *Export for world* writes `wind-recipes.json` holding only
  what differs from echo's defaults. Put it beside the world's map.json and the next ⌘B points
  `map.json sound.windRecipes` at it. land-terrain loads it lazily, and echo merges it over its
  defaults (`WindRecipe.merge`) via `api.getWindRecipes`.
- **The acoustic environment shapes the ear:** the ear voices are dry, so they never heard the
  room. `WindLayer.setShelter(occMid at the head)` now calms the ear's wind speed (×(1−0.85e),
  which also darkens it) and eases its level, so a cave is still air. World voices already
  took the probe field's occlusion and room.

### ⚠ Still true from below, and still not done

- **NOT browser-verified end to end:** the bake and runtime are proven headless; a real ⌘B,
  Compile and walk in peaceful-island is still owed.
- No wind in the editor's Listen panel (the ThreadedEngine vs SceneAdapter split).
- a-water owns wind-over-water. The `water` recipe is only the wind's own part.

## The wind is audible now — and a bed was the wrong shape

⚠ **The synthesis described in this section (WindVoice, the statistical descriptor) is RETIRED**;
see the section above. The plumbing it describes is what still runs.

*"Beds only work if there isn't an isolated tree, though... or a single rock, or sand... Plus
that kills all our directional sound."*

Right, and it settled the architecture before anything was written. An ambient bed has no
direction: a lone tree twenty metres to your left sounds like it is inside your head. So wind
sound is a **field of spatialised emitters with an LOD ladder**, the same answer graphics
already gave:

| tier | what it is | bands | budget |
|---|---|---|---|
| near | one voice per instance — the lone tree, the boulder, the tuft at your feet | 24 | 6 |
| cluster | the rest, binned by (class x azimuth sector x ring), one voice per bin at its weighted centroid | 10 | 8 |
| ground | the painted splat, sampled on a ring of 8 azimuths x 2 radii | 12 | 6 |

A treeline becomes a LINE of sources; a copse becomes a direction; a forest becomes diffuse,
which is what a forest is. Measured end to end: 20 voices out of 30,300 instances.

`src/js/core/wind-voices.js` (pure rules), `src/js/runtime/objects/WindSourceScan.js` (the
world), `api.getWindSourcesAt(x, z)` (the seam). Then echo's
`core/texture/WindVoice.js` (physics -> descriptor) and `runtime/WindLayer.js` (voices).

### The unlock: a stat texture can be retuned in place, with no seam

`TextureStats.Generator.fillBlock` re-reads `desc.mean/std/skew/mod/corr` on **every block**,
and every filter in the bank keeps its state across blocks. So writing into the descriptor a
running voice is holding retunes it live — no re-spawn, no click. Nobody had noticed, and it is
the whole feature: a gust is not a new sound, it is the same sound with different statistics,
which is also what a gust physically is.

That is why there is no audio in this repo and none shipped: the descriptor is built from
aeroacoustics, not from a recording.

### Pine and oak are two different processes, not two settings of one

- **Needleleaf** is an **aeolian tone**. A cylinder sheds vortices at `f = St*U/d`, St ~ 0.2, so
  `f = 200*U/dMm` Hz. A 1.2 mm needle sings at 917 Hz at 5.5 m/s and 2 kHz in a gale — **the
  pitch rises with the wind**, which is the thing a pitched-up recording cannot fake.
- **Broadleaf** is **contact**. Flat blades flutter and slap each other. That is not in the
  spectrum at all; it is in the envelope's SKEW and in the modulation RATE (tens of Hz).

Both are the same 290-number descriptor with different parameters, so one synth serves every
surface. `foliage` stays and sits deliberately BETWEEN them, so an unauthored world sounds
plausible rather than confidently like the wrong tree.

⚠ **`dMm` for grass is the blade EDGE, not the blade WIDTH.** A 4 mm blade hums at 275 Hz; a
meadow hisses. Same class of trap as `L = h`.

⚠ **Radiated power goes as U^6, so pressure goes as U^3** — that steepness is not a tuning
choice, it is why wind noise takes off rather than fading up. Contact rustle is shallower
(~2.4): the impact RATE grows with speed while each impact stays bounded.

### ⚠⚠ "What about palm trees?" — the rhythm was doing more work than the spectrum

*"Curious question - what happens if we have palm trees? O_O Are those oak?"*

Neither. A palm resolved to `foliage`, the middle row — and asking the question found a real
hole. A frond is **pinnate**: a stiff rachis carrying long flat leaflets in a comb, so the
shedding element is a ~10 mm leaflet edge against an oak's 4 mm stalk and a needle's 1.2 mm.
That predicts a much lower tone, so the obvious move was a darker row.

**Measured, it is not the spectrum at all.** A palm descriptor and an oak descriptor sit
**0.02 octaves apart** in spectral centroid: once `rustle` is high the broadband floor swamps
the Strouhal peak completely, and the tone stops mattering. What separates a palm's dry
CLATTER from an oak's RUSH is the RATE — and `contactHz` was **a hardcoded 25 for every row**.
Each row had its own spectrum and they all shared one rhythm. Only the spectrum was authorable,
and the spectrum was the half that did not matter.

`contactHz` is a per-row parameter now: oak 25 Hz (dense, many small leaves), palm 9 Hz (a few
big leaflets knocking), sand 50 Hz (fine and fast), foliage 20. Oak vs palm: 0.02 octaves apart
in spectrum, **1.20 octaves apart in rhythm**.

⚠ **THREE NUMBERS FOR ONE EFFECT, and each step down has a cause.** Descriptor **1.20** →
rendered audio **0.40** → `analyseStat` **0.16**.

- **1.20 → 0.40:** the CARRIER has an envelope of its own. A band of filtered noise fluctuates
  at roughly its own bandwidth whatever you multiply it by, and that intrinsic modulation is
  broadband and identical in both rows, so it lands on top of each and drags both centroids
  toward it. A property of noise-carrier synthesis, not a fault — but it means `contactHz` is a
  strong lever on the descriptor and a moderate one on the ear.
- **0.40 → 0.16:** `analyseStat`'s own **30 Hz envelope follower** (`TextureAnalysis.js:222`),
  which attenuates an oak's 25 Hz lobe hard and a palm's 9 Hz barely at all. **The instrument
  squashes the very difference under test.** Reading that the other way would have meant
  concluding `contactHz` does nothing from a measurement that could not have shown it doing
  anything. `tests/test-wind-sound/wind-voice.test.js` therefore carries a SECOND instrument —
  the rendered audio's broadband envelope through a 200 Hz follower — for anything above ~20 Hz.

### ⚠ Not everything tall creaks, and height was the only gate

A 12 m palm groaned exactly like an oak. `wind-creak.js` gated on tier and height and nothing
else, and a palm passes both. But stick-slip is a property of **wood** — fibres load, hold, and
let go — and a palm trunk is a fibrous **monocot column** that bends without ever releasing.
Same for bamboo, a mast, a big fern.

The surface row says so now (`wind.creak`, 0..1, a multiplier so it can also scale strength):
wood and broadleaf 1.0, needleleaf 0.9, `foliage` 0.85 (the auto default, so the common case
still creaks), palm/grass/everything mineral 0. ⚠ **`default` is 0** — an unknown tall thing
stays silent, because a spurious groan is far more noticeable than a missing one.

### ⚠ The physics has fifty decibels of range and a listener does not

Measured through the real graph: the same pine voice renders at rms 6.3e-3 in a 3 m/s breeze
and 1.90 in an 18 m/s gale. **300x, about 50 dB.** Correct, and unusable — it clips at the top
and vanishes at the bottom, and no master gain fixes both ends.

So the **global** level is compressed and the **local** differences are not: each source's gain
is divided by what the FREE STREAM would give it and multiplied by `dynamics` (U^1) instead.
Measured after: 19 dB globally, while two stands in the same weather at different local winds
still differ by 100x. A hollow is still quieter than a ridge by the full physical amount; only
"how loud is weather in total" is tamed. `dynamics: 3` restores the raw physics.

### Two things that came free, and were the best part

- **`shelterAt` is already in `windAt`**, so a hollow is quiet and a ridge roars with nothing
  added.
- **Every emitter samples the field at its OWN position**, so the upwind treeline sings before
  the downwind one. A 40 m gust crosses 100 m in 18 s. A single free-stream number could not
  produce that at any price.

### The creak, and the first caller `createOscillator()` has ever had

"Not started: the CPU oscillator consumer for tall trees ... nothing calls it yet. This is the
biggest remaining gap." It has one now, and the gap was real and specific: **`bendAt` is
stateless, and a stateless answer has no phase.** It can say how far the tree is leaning, never
that it has just stopped leaning further — and a creak is exactly that moment.

⚠ **The first version normalised the lean against the tree's own recent peak and was wrong
twice.** It fired every 2.1 s (the refractory period — i.e. flat out), because a driven
oscillator barely dips below its own recent peak, so a gate set against that peak is not a
gate. And it creaked MORE in a 2.5 m/s breeze than in a 20 m/s gale (110 against 78 over three
minutes): normalising against the tree's own response divides the wind out completely.

The threshold is **tip travel as a fraction of height**, through `swayFrac` — absolute,
scale-invariant, and the number this repo already thinks in. Measured on a 14 m tree:

| U m/s | 2.5 | 4 | 5.5 | 7 | 9 | 12 | 16 | 20 |
|---|---|---|---|---|---|---|---|---|
| median tip travel | 0.0020 | 0.0059 | **0.0101** | 0.0167 | 0.0249 | 0.0431 | 0.0721 | 0.1071 |
| creaks/min at 0.06 | 0 | 0 | 0 | 0 | 2.0 | 12.3 | 23.3 | 24.7 |

The 5.5 m/s median is 0.0101 against this file's own reference point of "~1% at 5 m/s", which
is the check that the drag round trip is right rather than merely plausible. 26/min is a
CEILING, not a rate — it is how often a 14 m tree turns over at all.

### ⚠⚠ The splat has been unreadable in every shipped build, and it took the wind sound to notice

`_ensureSplatCpu` got its bytes by drawing the tile into a `<canvas>` and calling
`getImageData`. **`SplatmapDecoder`'s own header forbids exactly this, in capitals**, and has
since it was written: the canvas spec stores pixels premultiplied, so RGB is multiplied by
A/255 going in and divided back coming out, and any texel with A = 0 returns pure black.

Measured on greenfield: **every texel of every `splat` tile has alpha 0 and non-zero RGB.** The
shipped runtime read an all-zero material mask for **100% of the world**. Nothing errored —
`getMaterialMaskAt` simply answered "nothing painted here" and every consumer degraded
politely: echo's biome, the listener's surface absorption, `getMovementAt`'s friction and
**foley tag**, and every wind ground voice. Only the EDITOR was ever right, because only the
editor has the GPU fold readback and never takes this path.

The fix is asynchronous and has to be — `PngDecode` is Promise-based and there is no
synchronous way to get unpremultiplied bytes out of an ImageBitmap. It answers false while the
bytes are in flight, which is the "warms in a frame or two" contract `WaterReader` already
documents and `getMaterialMaskAt`'s own header already promised. Guarded by
`tests/test-wind-sound/splat-cpu.test.js`, which asserts the PRECONDITION as well as the fix —
if the data ever stops having alpha-0 texels the bug becomes invisible again.

### ⚠ `a-sound.js` would have thrown on the first world that mounted it

It captured `RS = Echo.runtime.streaming` at IIFE time, and the concat order loads
`SoundscapeStreamer.js` AFTER it — so `new RS.SoundscapeStreamer(...)` on `undefined`. Nothing
caught it because the `if(typeof AFRAME === 'undefined') return` guard sits ABOVE the capture,
so every headless test loads the file and reaches none of it, and no world had ever mounted
`echo-soundscape` at all. Resolved lazily now, the way `three-adapter.js:75` already did.

### If it makes no sound: triage, in order

Written down because this is the one thing the tests cannot tell you, and because a silently
absent feature is the failure mode this whole subsystem is most prone to. `window.windSound()`
in peaceful-island prints most of it in one go.

1. **`ctx.state === 'suspended'`** — a browser will not start audio without a real user gesture.
   Click the page or press a key. This is the answer most of the time and it looks exactly like
   a broken feature.
2. **`getWind()` returns null** — a-land allocates the field lazily on the first frame anything
   in the world sways, and only checks on a 30-frame throttle. If it stays null, nothing has
   `config.wind` — and remember a compiled build ships its **own** `objects.json`, so ticking
   the source world changes nothing.
3. **`sc.wind` is undefined** — `runtime/WindLayer.js` is not in the page's script list, or
   `wind: false` on the component. A missing script tag fails SILENTLY; that is what the long
   comment above peaceful-island's echo block is for.
4. **`windSound()` lists zero sources** — the scan found nothing. Either no asset resolves to a
   wind voice (check `ObjectLibrary.windVoiceOf` against one asset's config), or the instancer
   has not built yet, or the listener is outside `clusterRadiusM` of anything.
5. **Sources listed but `activeVoices()` is 0** — the adapter is not spawning. Check that
   `entry.textureDesc` survived: `sc.adapter.extraEmitters[0].textureDesc` should be an object
   with `bands`, `mean`, `mod`.
6. **Ground voices missing specifically** — `getMaterialMaskAt` answering null. It is
   ASYNCHRONOUS now (see the premultiply note above) and answers null for a frame or two after
   a tile lands. If it never answers, check the network tab for the splat PNG re-fetch.
7. **Everything present and still inaudible** — `sc.wind.gain` and the `dynamics` compression.
   At `windSpeed: 2` the model is genuinely near-silent, which is correct; set
   `windSpeed: 14` on the terrain entity before concluding anything.

Two that would present as "it works but sounds wrong":

- **A click or a stutter** means a voice is being re-keyed. Keys are stable BY CONSTRUCTION
  (near by instance, cluster by bin) — if they are churning, something is re-creating instance
  ids, and the hysteresis notes in `core/wind-voices.js` are where to look.
- **Everything from one direction, or from inside your head** means the emitter positions are
  not moving. `Emitter.fromEntry` shares an `{x,y,z}` object by reference but COPIES an array —
  if a position is ever passed as `[x,y,z]` it will silently freeze where it first appeared.

### What it cost, and what is not done

Measured: the object sweep is **1987 us for 30,300 instances**, on the instancer's own movement
gate. It was 8367 us first — `promoted[c.id]`, a string-keyed read on a small object, cost
3938 us against 65 us for the whole distance loop it was guarding, **sixty times the arithmetic
it gated**. Both membership tests are gone: bin everything, then subtract the handful that got
a near voice.

- **⚠ NOT BROWSER-VERIFIED.** No browser automation was available this session. Everything is
  proven headless, including real rendered audio through `node-web-audio-api` (the real graph,
  real biquads, real `setValueCurveAtTime`) — but **a node suite proves the law, never the
  plumbing**, and this file's own earthquake section is what that sentence cost last time.
  `window.windSound()` in peaceful-island prints everything needed to judge it.
- **No wind in the editor's Listen panel.** It drives `ThreadedEngine` directly and never
  touches `SceneAdapter`, which is where `WindLayer` attaches. Same split that once made every
  painted bed silent while authoring and fine in a build.
- **a-water owns wind-over-water.** It needs the same `getWindField()` accessor and nothing else.
- **`src/python/make-combined.py` is vestigial** — `dist/a-land.v0.1.0.js` is from June and its
  file list covers 29 of 120 files. Nothing loads it; the editor, peaceful-island and
  hello-world all take source. The new files were deliberately NOT added to a list that is
  missing thirty others, because that would look like maintenance without being it.

## Stashed: local dynamic gusts (vorticles), as additive sources in the bake

Not built. Distinct from the GUST BAND above, which is ambient and global — this is about
LOCAL, MOVING sources. The socket is the same one, which is why it is cheap.

Ghost of Tsushima's wind talk (Rockenbeck, GDC 2021 — the *other* one, not the grass talk) uses
"vorticles": particles that draw nothing and exist only as little spheres of wind, each emitting
a position, radius and direction, driving cloth and grass and particles alike.

That maps onto `WindBendField` almost exactly. The bake already evaluates a drag vector per texel
over a bounded box around the camera; a vorticle is one more additive term in that loop, and the
cost is `sources x texels` with both bounded. Nothing downstream changes — the object shader
still does one fetch.

What it would buy, all currently impossible: grass bending away from Liam as he walks (the same
mechanism as a trample map), a wake behind something moving fast, a blast from an explosion, a
gust an author paints along a path. **Interaction and art-directed wind are the same feature**
once the sources are additive, which is the insight worth keeping.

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
prescribed spectrum with the right correlations. Which is what `wind-field.js` already is.

What a solver genuinely adds — wakes and recirculation behind solid geometry, two-way coupling
so a forest edge slows the air entering it, separation in a courtyard corner — is all a
**quasi-steady response to static geometry**. It does not need recomputing per frame.

So the split, which is what wind engineering does for pedestrian-comfort work:

- **mean flow** — a steady solve per wind direction (8 or 16), at BAKE time, stored as a field
- **turbulence** — procedural, real-time, scaled by the local mean, intensity raised in wakes

**The socket is already cut.** `shelterAt(x, z, dirDeg) -> {speedScale, dirDeg}` is exactly
"steady mean-flow modifier for this direction at this point". Replace it with a baked lookup and
nothing else changes — `windAt()` already takes a `shelter` argument.

Real-time Eulerian grids stay right for BOUNDED dynamic effects — smoke plumes, dust devils,
downwash — at 32³ to 64³. Not for ambient wind over a world.

## Still true, still worth knowing

- **Sway is driven by uniforms shared across every instance.** The per-frame `phases()` array is
  global, which is what makes a gust sweep across a treeline in sequence instead of every tree
  shivering on its own. Never seed anything from instance index or draw order.
- **The turbulence scale is `U/fn`, not the plant height.** `L = h` is what made the grass
  twitch — see the four-causes section. Do not put it back "because the eddies that move a plant
  are the size of the plant"; that sentence is about which eddies CARRY the energy, not about
  the rate at which they arrive, and the convolution samples in time.
- **Two taps reads NEGATIVE.** A two-point sample of a damped sinusoid can invert it. 16 is the
  default; measured fidelity against the true ODE is 0.67 at 8, 0.82 at 16, 0.92 at 32 for grass.
- **The tap offsets must be the exact displacement, not `speed * lag`.** The tolerance scales
  with the turbulence length, so at grass's 0.3 m a few centimetres lands on a different eddy.
  The approximation caps a 3 Hz ring at 0.55 correlation however many taps are spent.
- **The dynamics are stateless because the past is downwind.** Verified to 3.9e-5.
- **`createOscillator` is integrated ANALYTICALLY** — unconditionally stable at any dt, unlike
  peaceful-island's Verlet `liam-physics`, which needs a fixed substep and a 50 ms clamp.
- **Shadows sway too.** `_shadowMaterials` calls `OM.attachWind(dm, m)` alongside
  `attachConform`, and the twin shares the source's plant vector *by reference* so one
  `setWindPlant` reaches both. An object that moves while its shadow stays put is worse than one
  that does not move.
- **The bend-field origin is snapped to a texel.** Unsnapped, a drifting camera resamples the
  field every frame and the grass crawls with a motion that has nothing to do with the wind.
  Same failure, same fix, as the sun cascade's snap — which took eight rounds to find.
- **The atlas needs a half-texel inset.** A bilinear fetch at a quadrant edge reaches into the
  neighbouring *band*, which is a different scale entirely. Same reasoning as `alandShSlice`.

## Not started

- **The CPU oscillator consumer for tall trees.** ③ says the field is the wrong shape above
  ~4 m and `createOscillator()` is the right answer; nothing calls it yet. This is the biggest
  remaining gap and it is well specified.
- **Impostor sway.** `for_claub/FBX` has an `IMPOSTOR` for the Bahiagrass, but no greenfield
  asset ships one (`lodMode: 'none'` on all twelve foliage assets), so there is nothing to make
  agree yet. A billboard's sway is a different code path (a UV or corner shift) that has to land
  at the same place, or plants jump at the transition.
- **No editor UI for the WEATHER.** The per-asset end is surfaced now — the Configure modal
  has the wind toggle, the branches-move-separately toggle, and a flexibility slider that reads
  out what the asset's height actually implies. What has no UI is the world's own gust field:
  `land-terrain`'s `windSpeed`, `windGust`, `windDir`, `windHour`, `windTimeScale`,
  `windVariability`, `windStyle` and `windStyleAmp` are all live and settable, and the only way
  to reach them is `setAttribute` from the console (see `tests/test-wind/browser-wind-knob.js`).
- **`the-cloud-factory` displaces the synoptic layer, not just augments it.** When it lands it
  supplies `state(t)` and everything under "The weather above the day" is bypassed whole. Nothing
  else needs to change, and there is a test that says so — but the synoptic code should then be
  DELETED rather than left as a dead fallback, or the repo grows a second weather model.
- **`the-cloud-factory`** is parked on its `verification` branch; when it returns it supplies
  `state(t)` and nothing here changes.
- **`tests/test-objects/check-route-shadows.js` fails** on `PS.bridgeWeight is not a function`.
  Pre-existing and unrelated to wind — it fails identically with these changes stashed.

## ⚠ A data change was made outside this repo

`config.wind` was ticked to `true` on greenfield's 11 vegetation assets (the campfire, which is
tagged `occlusion: 'foliage'` so light passes through its flame, was deliberately left off), in
**both**:

- `a-faraway-project/greenfield/objects.json`
- `a-faraway-project/greenfield/dist/objects.json` — the compiled build ships its own manifest,
  and peaceful-island loads `dist/` in preference to the source world. Ticking only the source
  changed nothing, which is worth remembering: **a build must be re-compiled, or hand-edited,
  for an asset config change to reach the running world.**

`objects.json.pre-wind` sits beside each. `a-faraway-project` is not a git repo, so those
backups are the only undo.
