# Maths review

Findings first, most consequential at the top. The last section lists what was checked and
found correct, which is most of it.

Confidence tags (**Confirmed**, **Likely**, **Worth testing**) are explained in the
[README](README.md).

---

## M1. Light colours are sRGB values used as linear - Confirmed

**Where:** `src/js/core/lights.js:208` (`kelvinToRGB`), `:223` (`resolveColor`), `:638`
(`_alLightsHexToRGB`); consumed at `src/js/runtime/objects/LightInstancer.js:130`,
`src/js/runtime/objects/DynamicLights.js:59` and `src/js/runtime/terrain/LightBake.js:667`.

`kelvinToRGB` is the Tanner Helland fit. That fit was made against display values, so its output
is sRGB-encoded. `_alLightsHexToRGB` divides hex bytes by 255, which is also sRGB-encoded. Both
then go into `light.color.setRGB(r, g, b)`, and with three's colour management on (the default
since r152) `setRGB` reads its arguments as already linear.

The effect:

| Input | Passed today | Correct linear value |
| --- | --- | --- |
| Tint `#808080` | 0.50 | 0.216 |
| 2700 K green | 0.65 | 0.38 |
| 2700 K blue | 0.34 | 0.10 |

So warm lights come out pale, and any non-white tint is too bright. The light bake uses the same
`resolveColor`, so baked bounce matches the live light, and both are wrong together.

There is also an inconsistency inside one file: `DynamicLights.js` sends a colour given as
`o.color` through `light.color.set(...)`, which does convert, while a colour given as `o.kelvin`
goes through `setRGB`, which does not.

**Fix:** convert once, at the source. Either apply the sRGB-to-linear curve at the end of
`kelvinToRGB` and `_alLightsHexToRGB`, or pass `THREE.SRGBColorSpace` as the fourth argument of
`setRGB` and do the conversion by hand for the bake. Converting at the source is safer because
the bake has no `THREE.Color` in the way. Existing worlds will shift: warm lights get warmer and
tinted lights get dimmer, so this wants a note in `UPDATE.md`.

---

## M2. Buoyancy probes overstate the righting moment - Confirmed

**Where:** `src/js/core/buoyancy.js:147` (`hx = sx * 0.5 * 0.85`), and by the file's own account
the same constant in a-water's `buoyant.js`.

The box is carried by four probes, each standing for a quarter of the footprint. Heave is exact:
the four column areas sum to the footprint. Roll and pitch are not.

For a box of beam `B` and length `L`, the hydrostatic restoring stiffness about the long axis is
`rho * g * L * B^3 / 12`. Four probes of area `L*B/4` at `x = +-h` give `rho * g * L * B * h^2`.
The two agree when

```
h = B / (2 * sqrt(3)) = 0.2887 B     (an inset of 0.577 of the half-width)
```

That is the two-point Gauss rule, which is exact for the `x^2` moment. At the current inset of
0.85, `h = 0.425 B` and the stiffness is `0.1806 / 0.0833 = 2.17` times too high. Roll frequency
goes with the square root, so boats rock about 1.47 times faster than a box of that shape should.

**Fix:** change `0.85` to `0.57735` in both solvers. If the wider probes were chosen so a hull
catches wave crests near its rail, keep the 0.85 positions for *sampling* the water height and
scale each probe's torque arm by `0.577 / 0.85`.

Two smaller things in the same solver:

* **No centre-of-gravity term.** The restoring torque comes only from the waterplane. Real
  stability is `GM = I/V - BG`: a tall narrow box with a high centre of mass should capsize, and
  here it never will. The tilt clamp hides that. If cargo or masts ever matter, add the
  destabilising term `-m * g * BG * sin(tilt)`.
* **Two values of g.** The sea uses `G = 9.80665` (line 105) and the body uses `gravity: 9.8`
  (line 140). Harmless, but one constant is cleaner.

---

## M3. Preview sea: component amplitudes ignore bandwidth - Confirmed, preview only

**Where:** `src/js/core/buoyancy.js:115`.

The comment sets amplitude as `sqrt(S(omega))` with `S` proportional to `omega^-5`, giving
`omega^-2.5`. A discrete component's amplitude is `sqrt(2 * S(omega) * d_omega)`, and the
frequency multipliers are spaced geometrically (each about 1.3 times the last), so `d_omega` is
proportional to `omega`. The amplitude should fall as `omega^-2`.

Total energy is renormalised to the significant wave height either way, so the sea is the right
height. What changes is the split: the component at five times the peak frequency is
`sqrt(5) = 2.2` times too small relative to the swell. The preview therefore shows less chop
than the spectrum it is standing in for, and the comment says chop is what rocks a small hull.

**Fix:** `Math.pow(mult[i], -2.0)`.

---

## M4. EVSM variance floor is constant in warped space - Worth testing

**Where:** `src/js/core/csm.js:91` (`minVariance: 1e-4`); GLSL twin `csmChebyshev` in
`src/glsl/terrain/terrain.frag`.

The floor is applied to the variance of the warped depth `exp(c*z)`. A fragment reads half lit
when `(d - m1)^2` equals the variance. With the floor in force that is a warped gap of 0.01,
which in real depth is

```
delta_z = 0.01 / (c * exp(c * z))
```

With `c = 5` that depth changes by `e^5 = 148` from the near end of a cascade's slab to the far
end. The same occluder therefore has a different contact gap depending on where it sits in the
slab, and the slab moves with the camera and the sun.

The slab is long because `slabPad` is 64 m (`csm.js:329`). For cascade 0 with the sun at 30
degrees it is about 156 m, so mid-slab the half-lit gap is about 2.5 cm, near the light about
30 cm, and at the far end about 2 mm.

A second effect shares the cause. Float32 carries 24 bits, and `m2 - m1^2` cancels. At the far
end `m1^2` is about 22 000, so rounding noise in the variance is about `2.6e-3`, which is larger
than the floor of `1e-4`. Wherever the blur has not produced real variance, the far end of the
slab is being floored by noise.

**Experiment:** make the floor a fixed *depth* tolerance:

```glsl
float floorW = c * dWarped * epsZ;                  // epsZ: normalised depth, try 2e-4
float variance = max(m.y - m.x * m.x, floorW * floorW);
```

and the mirror for the negative pair. Then compare the peter-pan onset table in the `csm.js`
comments. The comments record that raising `expC` and the other knobs did nothing for it, and a
floor that is 148 times looser at one end of the slab is one thing that table did not vary.

Shrinking `slabPad` for cascade 0 to the real height of nearby casters would help by the same
arithmetic, and the half-float storage option would then cost less precision.

---

## M5. Contact-hardening blocker depth is biased toward the receiver - Likely, small

**Where:** `src/js/core/csm.js:610` (`blockerDepth`); `csmMip` at
`src/glsl/terrain/terrain.frag:399`.

The blocker depth is recovered as `log(E[exp(c*z)]) / c`. By Jensen's inequality that is at
least `E[z]`, so when the footprint holds occluders at several depths the estimate leans toward
the deepest one, which is the one nearest the receiver. The gap is underestimated and the
penumbra comes out tight. With `c = 5` and depth spreads of a few percent of the slab the bias
is a few percent, so this is a refinement.

The negative pair gives `-log(E[exp(-c*z)]) / c`, which is biased the other way. The mean of the
two cancels the first-order error and costs nothing, because both moments are already fetched.

---

## M6. `groundFootprint`: dead assignment loses the sun's direction - Confirmed, rare

**Where:** `src/js/core/csm.js:878`-`:884`.

```js
if(al < 1e-6){
  ax = basis.fwd.x; az = basis.fwd.z;
  al = Math.sqrt(ax * ax + az * az) || 1;
  ax = 1; az = 0; al = 1;        // overwrites the two lines above
}
```

When the light's up axis has no horizontal part (the sun on the horizon) the intent is to
stretch the footprint along the light's forward direction. The last line replaces that with
world +X. If the sun then lies along Z, `right` is also along X, both footprint axes are
parallel, the footprint collapses to a line, and `footprintHitsRect` rejects terrain tiles that
should cast. The `sinA` floor of 0.02 and the sun-down switch make this a sliver of a case.
Delete the last line.

---

## M7. `fitPlane` assumes a full grid - Likely, small

**Where:** `src/js/core/csm.js:1082`.

The two slopes are fitted independently as `sxy / sxx` and `szy / szz`, with offsets measured
from the grid's centre. That is the least-squares answer only when the samples are symmetric
about the centre. Non-finite cells are skipped, and once some are missing (the grid overhangs
unloaded terrain) the mean of `dx` is no longer zero and the x and z terms correlate, so both
slopes are biased. Either centre `dx` and `dz` on the mean of the finite samples and solve the
2x2 normal equations, or fall back to a flat plane when more than a few cells are missing.

---

## M8. Hills: value noise with a cubic fade creases the normals - Likely

**Where:** `src/js/runtime/terrain/NoiseField.js:62` (`fade`), used by `vnoise` and `fbm`.

`t*t*(3-2t)` has a continuous first derivative but its second derivative jumps at every lattice
line. Height looks fine; shading does not, because the normal is a first derivative and its rate
of change jumps along a grid of straight lines. Rotating the lattice between octaves hides this
for the upper octaves, but the first octave keeps its axis-aligned lattice and carries the most
amplitude. Under a low sun this reads as faint straight creases in specular and in the shadow
terminator.

`gnoise` in the same file already uses the quintic `fade5`. Using it in `vnoise` removes the
creases for no cost. It changes every `hills` world slightly, so it needs a noise version bump or
a per-layer flag.

Also in this file:

* **Warp order** (`warpedFbm` at `:192`, and the same pattern in `mountains`, `canyons`,
  `karst`): `x` is warped, then the warp for `z` is sampled at the *already warped* `x`. The warp
  is therefore not the same in both axes. Sampling both offsets from the original coordinates is
  the usual form. Purely a look question, and it would change existing worlds.
* **Worley search window** (`worley` at `:171`): a 3x3 search with jitter of +-0.425 is not
  strictly enough. A query in a cell corner can be 1.31 from its own cell's point, while a point
  two cells away can be as near as 1.08. The nearest point is right almost always and the second
  nearest is wrong more often. If F2 - F1 is ever used for ridges, widen to 5x5 or reduce jitter.

---

## M9. Wading scales the friction coefficient - Worth a look

**Where:** `src/js/runtime/terrain/NavmeshQueryCore.js:93`.

`unload = 1 - 0.5 * depth / swimDepth` multiplies both friction coefficients. Buoyancy reduces
the normal force, and the friction *force* with it, but the coefficient is a ratio and does not
change. Because `traction = 1 - tan(theta) / mu`, scaling the coefficient lowers the angle at
which a slope starts to slide: waist-deep on a 25 degree bank now slides, where on dry ground it
would hold. That may be the intent, as a stand-in for current and soft footing. If the intent is
"less grip to push with", scale the traction result and leave the slide angle alone.

---

## M10. Terrain and objects use different geometry terms - Likely, cosmetic

**Where:** `src/glsl/terrain/terrain.frag:1453`.

The terrain BRDF uses the separable Schlick-GGX visibility with `k = (r+1)^2 / 8`. Objects are
stock `MeshStandardMaterial`, which uses the height-correlated Smith form. They differ most at
grazing angles and high roughness, which is how a landscape is mostly seen, so a rock mesh on
rock terrain with the same roughness takes a slightly different highlight. The roughness-damped
F90 is a second, deliberate departure and is documented in the shader. If the two surfaces are
meant to match, port three's `V_GGX_SmithCorrelated` (a few lines) and keep the F90 change.

---

## Checked and found correct

Worth recording, so the next review does not walk the same ground:

**Sun and sky**

* `SunCycle.direction`: `R` and `P` are orthonormal, so the path is a unit great circle.
* Kasten-Young airmass, in both `sun-cycle.js` and `InsolationBake.js`.
* `horizonFromEquatorial`: Meeus's altitude and azimuth, south-referenced then turned to north.
* Moon phase law: the radian coefficients 1.4896 and 0.0431 are Allen's 0.026 per degree and
  4e-9 per degree^4 converted correctly.
* Exposure: `EV100 = log2(L * S / K)` and `exposure = 1 / (1.2 * 2^EV)`.
* The monotone cubic (Fritsch-Carlson) through the twilight table.

**Lighting**

* SH constants and the cosine-lobe factors (pi, 2pi/3, pi/4) in `shIrradiance`.
* Half-float encode and decode, including subnormals and round-to-even.
* Spot angle: stored as full cone, halved for three and for the bake alike.
* EVSM moments and the two-sided Chebyshev test; the Gaussian blur weights sum to 1.
* `groundStretch`, the cascade texel snapping, and the SAT test in `footprintHitsRect`.
* Horizon sweep: the stack is a correct upper hull, so each line is O(n).

**Water**

* Finite volume: HLL wave speeds (including the dry-bed cases), the Audusse hydrostatic
  reconstruction with its centred source term, the Kurganov-Petrova velocity desingularisation,
  semi-implicit Manning friction, and Heun's second-order step.
* LBM: the Zhou D2Q9 equilibrium and the bed-slope force weights (they satisfy the second-moment
  condition, as Zhou's own unweighted form does).
* Preview sea: JONSWAP peak frequency and fetch-limited height, Pierson-Moskowitz cap, deep-water
  dispersion.
* Buoyancy torque signs and the box inertia tensor.

**Terrain**

* CDLOD morph: vertices snap to the parent grid consistently across patch edges, and morph is a
  function of world XZ only, so same-level neighbours cannot crack.
* Triplanar normal reorientation: a flat detail normal returns the macro normal for any weights.
* Hex tiling weights and the integer hash.
* Hydraulic erosion in world units. Measured: the same physical terrain stored in height
  envelopes from 200 m to 4000 m carves 2.74 m down to 2.62 m, a 4 % drift.
* The height journal's box filter and its canonical-owner rule for shared tile edges.

**Other**

* `movement.js`: `slideAccelG = sin - mu_k * cos`, and the pressure-scaled sink.
* `curve.js`: centripetal Catmull-Rom by the Barry-Goldman pyramid.
* `hull-section.js`: slice interpolation, signed area, monotone-chain hull, mitred inset.
* `acoustics.js`: the Rayleigh roughness parameter `4*pi*f*sigma/c` and `1 - exp(-g)`.
* Heightmap codecs: PNG filters including Paeth, TIFF LZW early change and both predictors,
  EXR ZIP predictor and byte interleave.
