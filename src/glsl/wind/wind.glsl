//glsl/wind/wind.glsl — the shader twin of core/wind-field.js.
//
//This file and `advectedFbmPhased` in core/wind-field.js must return the same number for the
//same inputs. Grass is animated here, per vertex; footstep audio, cloth, physics and anything
//the editor previews ask the JS. If the two drift, a bush leans one way and sounds like the
//other, and nothing in the build will tell you.
//
//tests/test-wind/wind.test.js pins the JS side against recorded values and checks the two
//implementations agree structurally. If you change ANY constant here — the hash multipliers,
//the lattice period, the rotation, the gain — change it in both files in the same commit.
//
//WHY THE PHASES ARE A UNIFORM AND NOT A CLOCK. The advected coordinate is
//`worldPos/scale - wind*time/scale`, and that grows without bound. In f32 it loses sub-second
//resolution within a day of world time and the field visibly freezes. So the JS reduces the
//advection offset modulo the lattice period in f64 — which cannot change what the lattice
//returns, because the lattice is periodic — and uploads the small result. Never pass raw time
//to this file.
//
//    uniform vec2  uWindPhase[WIND_OCTAVES];   // from WindField.phases()
//    uniform float uWindScaleM;                // state.turbulenceScaleM
//    uniform float uWindSpeed;                 // state.speedMs * shelter.speedScale
//    uniform float uWindDirRad;                // shelter.dirDeg in radians
//    uniform float uWindIntensity;             // state.turbulenceIntensity
//    uniform int   uWindSeed;

#ifndef WIND_OCTAVES
#define WIND_OCTAVES 5
#endif

//Taps in the plant-dynamics convolution below. Measured against the true ODE, high-passed so
//the ring is what is judged: grass 8 taps 0.67, 16 taps 0.82, 32 taps 0.92; tall grass 0.85,
//0.96, 0.98. Sixteen is the sensible default; two is worse than useless (it reads NEGATIVE
//correlation, because a two-point sample of a damped sinusoid can invert it).
#ifndef WIND_TAPS
#define WIND_TAPS 16
#endif

#define WIND_PERIOD      256.0
#define WIND_ROT_C       0.8775825619
#define WIND_ROT_S       0.4794255386
//2^(-5/6): a Kolmogorov -5/3 energy spectrum, NOT the 0.5 fbm defaults to. See the long note
//in core/wind-field.js — 0.5 is a -2 slope and reads as shimmer instead of as gusts.
#define WIND_GAIN        0.56123102415
//The peak factor is what turns a turbulence INTENSITY into the gust factor a forecast quotes.
//It is NOT an amplitude and must not multiply the field — see windAt() below, where doing
//exactly that was half of a two-error bug that nearly cancelled itself.
#define WIND_PEAK_FACTOR 3.0
//Standard deviation of ONE centred octave of this value noise, measured over 40k samples. A
//property of the lattice and the quintic fade, not a tunable. windFbmUnit() builds the
//unit-variance normaliser out of it — keep in step with FBM_SD1 in core/wind-field.js.
#define WIND_FBM_SD1     0.4487

//Integer hash. Mirrors hash2i(): the JS masks to the lattice period, does three xor-multiply
//rounds, and divides by 2^32. GLSL ES 3.0 / WebGL2 has the integer ops to do this exactly;
//on WebGL1 use the float fallback below, which is close but NOT bit-identical.
//
//WHICH BRANCH YOU GET IS NOT THE SAME QUESTION AS WHICH CONTEXT YOU HAVE, and that catches
//people. three compiles MeshStandardMaterial as GLSL ES 1.00 even on a WebGL2 context — it
//only emits `#version 300 es` when a material asks for GLSL3 — so an adopted OBJECT takes the
//inexact branch while a fullscreen pass right beside it takes the exact one. Define
//WIND_FLOAT_HASH to force the fallback where the exact branch would otherwise compile: that is
//how you MEASURE the difference the two branches make, instead of guessing at it.
#if __VERSION__ >= 300 && !defined(WIND_FLOAT_HASH)
float windHash2i(int x, int y, int seed){
    int m = int(WIND_PERIOD) - 1;
    x = x & m; y = y & m;
    uint h = uint(x * 0x27d4eb2d) ^ uint(y * 0x9e3779b1) ^ uint(seed * 0x85ebca6b);
    h ^= h >> 16u; h *= 0x85ebca6bu;
    h ^= h >> 13u; h *= 0xc2b2ae35u;
    h ^= h >> 16u;
    return float(h) * 2.3283064365386963e-10;
}
#else
//WebGL1 fallback. Accepts a small mismatch with the CPU rather than failing to build; use it
//only for vertex sway, never for anything the JS also decides.
float windHash2i(int x, int y, int seed){
    float fx = mod(float(x), WIND_PERIOD);
    float fy = mod(float(y), WIND_PERIOD);
    return fract(sin(fx * 127.1 + fy * 311.7 + float(seed) * 74.7) * 43758.5453123);
}
#endif

float windFade(float t){ return t * t * t * (t * (t * 6.0 - 15.0) + 10.0); }

float windValue2d(vec2 p, int seed){
    vec2 i = floor(p);
    vec2 f = p - i;
    vec2 u = vec2(windFade(f.x), windFade(f.y));
    int xi = int(i.x), yi = int(i.y);
    float a = windHash2i(xi,     yi,     seed);
    float b = windHash2i(xi + 1, yi,     seed);
    float c = windHash2i(xi,     yi + 1, seed);
    float d = windHash2i(xi + 1, yi + 1, seed);
    float ab = a + (b - a) * u.x;
    float cd = c + (d - c) * u.x;
    return ab + (cd - ab) * u.y;
}

//The twin of advectedFbmPhased(). The per-octave rotation is applied to the BASE coordinate
//and accumulated the same way the JS builds OCTAVE_ROT, so the two stay in step without the
//shader needing a lookup table.
float windFbm(vec2 worldXZ, float scaleM, int seed, vec2 phases[WIND_OCTAVES]){
    vec2 p = worldXZ / scaleM;
    float amplitude = 1.0, total = 0.0, norm = 0.0, freq = 1.0;
    float c = 1.0, s = 0.0;
    for(int o = 0; o < WIND_OCTAVES; o++){
        vec2 r = vec2(p.x * c - p.y * s, p.x * s + p.y * c) * freq + phases[o];
        total += windValue2d(r, seed + o * 131) * amplitude;
        norm  += amplitude;
        amplitude *= WIND_GAIN;
        freq *= 2.0;
        float nc = c * WIND_ROT_C - s * WIND_ROT_S;
        s = c * WIND_ROT_S + s * WIND_ROT_C;
        c = nc;
    }
    return total / norm;
}

//AN FBM IS NOT UNIT VARIANCE. The centred output's sd is 0.252 at five octaves, not 1, and it
//MOVES WITH THE OCTAVE COUNT (0.449 at one, 0.241 at eight) — so a caller writing
//`speed = mean * (1 + intensity * along)` silently delivers a quarter of the gustiness it asked
//for, and adding an octave for detail quietly makes the world calmer still.
//
//Derived, not tabulated: the octaves are near-independent, so with amplitudes a_k = gain^k and
//the fbm's own normaliser Sum(a_k), the centred sd is SD1 * sqrt(Sum a_k^2) / Sum a_k. Agrees
//with measurement to 0.26% at every octave count. No inputs, so it folds away at compile time.
float windFbmUnit(){
    float s = 0.0, ss = 0.0, a = 1.0;
    for(int k = 0; k < WIND_OCTAVES; k++){ s += a; ss += a * a; a *= WIND_GAIN; }
    return s / (WIND_FBM_SD1 * sqrt(ss));
}

//The twin of WindField.windAt(). Returns a wind vector in world axes, x east, z south,
//metres per second, blowing TOWARD the vector.
//
//Two independent fields, not one: the along-wind component modulates speed (the gust
//arriving) and the cross-wind component swings direction (the gust not arriving straight on).
//One field alone gives grass that pulses without ever changing which way it leans, which
//reads as a pump rather than as weather.
vec2 windAt(vec2 worldXZ, float scaleM, float speedMs, float dirRad, float intensity,
            int seed, vec2 phases[WIND_OCTAVES]){
    float unit  = windFbmUnit();
    float along = (windFbm(worldXZ, scaleM, seed, phases) - 0.5) * 2.0 * unit;
    float cross = (windFbm(worldXZ + vec2(8191.0, -5077.0), scaleM, seed + 7919, phases) - 0.5) * 2.0 * unit;

    //Turbulence intensity IS sigma_u / U, a standard deviation already, so with `along` now
    //unit variance the fluctuation is exactly the intensity and the tails supply the peaks.
    //Multiplying by WIND_PEAK_FACTOR here claimed a 51% intensity while the unnormalised fbm
    //quietly divided it back down by four — two errors that nearly cancelled, which is why
    //neither was visible and why the world merely felt a bit too calm.
    float speed = speedMs * (1.0 + intensity * along);
    speed = max(speed, 0.0);
    float rad = dirRad + intensity * cross;
    return vec2(-sin(rad), -cos(rad)) * speed;
}

//--- the gust band -----------------------------------------------------------------------
//The twin of WindField.gustMulAt(). The large-scale structure you SEE as a wave crossing a
//meadow, returned as a MULTIPLIER on the local mean wind.
//
//WHY IT IS A SEPARATE BAND. A single Kolmogorov spectrum cannot deliver both a visible wave and
//a plant's ring, and that is what -5/3 means rather than a tuning failure: the large scales
//carry the energy, so widening one fbm upward until it has 15 m structure drowns the resonant
//octave. Measured, sweeping the outer scale from 1x to 16x the resonant length moves the wave
//coherence from under 1 m to 17 m and the ring from 18% of the motion to 0%, monotonically.
//Two bands with independent amplitudes is the mean + gust + turbulence split wind engineering
//has always used.
//
//WHY IT IS GLOBAL. One scale and one phase set for the whole world, shared by grass and canopy
//— physically right, since large-scale structure belongs to the boundary layer and not to
//whatever is standing in it, and visually the entire point: one front crosses everything at
//once, so grass and the treeline beyond it ripple TOGETHER.
//
//WHY IT IS CHEAP. A 40 m gust arrives at 0.14 Hz and a grass blade answers at 2.9 Hz, so the
//plant simply follows it — quasi-static, no convolution needed. Call this ONCE per texel and
//pass `speedMs * mul` into windBend(), rather than folding it inside windAt() where it would be
//recomputed for all 16 taps to no purpose.
//
//    uniform vec2  uWindGustPhase[WIND_OCTAVES];  // from WindField.gustPhases()
//    uniform float uWindGustScaleM;               // options.gustScaleM
//    uniform float uWindGustIntensity;            // intensity * options.gustIntensityRatio
//
//Clamped above zero: a deep enough lull must not turn the wind around, and a negative mean
//would flip every plant in the hollow.
float windGustMul(vec2 worldXZ, float gustScaleM, float gustIntensity, int seed,
                  vec2 gustPhases[WIND_OCTAVES]){
    if(gustIntensity <= 0.0) return 1.0;
    float g = (windFbm(worldXZ, gustScaleM, seed + 4241, gustPhases) - 0.5) * 2.0 * windFbmUnit();
    return max(1.0 + gustIntensity * g, 0.05);
}

//Sway for a vertex, given its height up the plant and the plant's base. Grass does not
//translate with the wind, it BENDS, so displacement grows faster than linearly up the stem —
//a cantilever under a distributed load goes as roughly the square of the height fraction.
//`stiffness` is metres of tip displacement per (m/s)^2 of wind: a blade of grass is soft
//(~0.010), a sapling middling, a mature trunk almost rigid (~0.0002).
vec3 windSway(vec3 basePos, float heightFrac, float stiffness, float scaleM, float speedMs,
              float dirRad, float intensity, int seed, vec2 phases[WIND_OCTAVES]){
    vec2 w = windAt(basePos.xz, scaleM, speedMs, dirRad, intensity, seed, phases);
    //Drag goes as the square of the speed, which is why a plant barely moves in a light
    //breeze and lies flat in a strong one. Keep the direction, square the magnitude.
    float m = length(w);
    vec2 drag = m > 1e-5 ? (w / m) * (m * m) : vec2(0.0);
    float lever = heightFrac * heightFrac;
    return vec3(drag.x, 0.0, drag.y) * stiffness * lever;
}

//--- plant dynamics -------------------------------------------------------------------
//The twin of WindField.bendAt(). A plant is not a weather vane: it is a damped oscillator,
//so it lags a gust, overshoots it and rings. Measured step responses — grass 30% overshoot
//settling in 0.40 s, a 15 m tree 64% over 9.0 s — against a direct follow's flat 1.00.
//
//This is STATELESS, and the reason is Taylor's frozen turbulence. An oscillator's response
//is its forcing convolved with its impulse response, an integral over the plant's past — and
//the past is not stored anywhere, it is DOWNWIND. The air that was here a moment ago has
//moved on, so "the wind here tau ago" is "the field at here + displacement(tau), now". The
//memory becomes samples in space and needs no per-instance state.
//
//    uniform vec2  uWindTapOffset[WIND_TAPS];  // metres, from WindField.tapOffsets()
//    uniform float uWindTapWeight[WIND_TAPS];  // impulse response, normalised to unit DC
//    uniform float uWindPlantScale;            // plant.turbulenceScaleM — see below
//
//THE OFFSETS ARE EXACT DISPLACEMENTS, NOT speed*lag, and the CPU computes them because it has
//the integral. Using speed*lag caps a 3 Hz ring at 0.55 correlation however many taps you
//spend: the tolerance scales with the turbulence length, and grass's is 0.3 m, so centimetres
//of error land the sample on a different eddy. A 15 m tree never notices.
//
//THE SCALE MUST TRACK THE PLANT'S HEIGHT. Eddies that move a plant are the size of the plant;
//the surface layer has no other length, so at height z they are about z across. With one
//canopy-scale value applied to everything, 99.7% of the field's power sits below 0.5 Hz and a
//grass blade has nothing near its 3 Hz to respond to — it would be dead however carefully its
//dynamics were modelled. More octaves do NOT fix it: a Kolmogorov spectrum means the small
//scales carry almost no energy by construction.
//
//Taps trade cost against fidelity. Measured against the true ODE (high-passed, so the ring is
//what is being judged): grass 8 taps 0.67, 16 taps 0.82, 32 taps 0.92; tall grass 0.85 / 0.96
/// 0.98. Sixteen is the sensible default. This is far too heavy to run per VERTEX — evaluate
//it once per plant at its base, or once per texel of a bend field, and share it up the stem.
vec2 windBend(vec2 worldXZ, float plantScaleM, float speedMs, float dirRad, float intensity,
              int seed, vec2 phases[WIND_OCTAVES],
              vec2 tapOffset[WIND_TAPS], float tapWeight[WIND_TAPS]){
    vec2 acc = vec2(0.0);
    for(int k = 0; k < WIND_TAPS; k++){
        vec2 w = windAt(worldXZ + tapOffset[k], plantScaleM, speedMs, dirRad, intensity,
                        seed, phases);
        //Drag goes as the SQUARE of the speed — a plant barely stirs in a light breeze and
        //lies flat in a strong one — and it is squared here so the convolution acts on the
        //actual forcing rather than on the wind. Keep the sample's own direction: a gust
        //arriving off-axis pushes off-axis, and that is half of what makes a field look alive.
        float sp = length(w);
        acc += tapWeight[k] * w * sp;
    }
    return acc;
}

//--- how far the tip actually moves ----------------------------------------------------
//The twin of WindField.swayFrac() / plantForHeight(). Keep the four constants below in step
//with core/wind-field.js or a plant will bend one amount on screen and a different amount in
//whatever the CPU is deciding.
//
//Tip travel is returned as a FRACTION OF THE PLANT'S HEIGHT, not in metres, and that is what
//lets the authoring surface be a checkbox and one multiplier. `windSway()` above takes a
//`stiffness` in metres per (m/s)^2, which spans three orders of magnitude between a blade and
//a trunk and silently changes meaning when the asset is rescaled. A fraction is scale
//invariant: 30% of its height is 30% of its height at 1x or at 2.2x.
//
//Fitted through two reference points at a 5 m/s breeze (drag 25) — a grass blade leans ~12%
//of its height, a 15 m tree ~1% — with the saturation below UNDONE first. Fitting the raw law
//to saturated targets is the easy mistake: the saturator bites hardest exactly where the grass
//reference sits, so a naive fit lands the wrong exponent AND the wrong constant.
//
//⚠ THE GRASS REFERENCE WAS 30% AND IT LOOKED STIFF — not because 30% is a lot of bend but
//because of where on the saturator it puts the resting state. At 30% the raw value is 0.60,
//exactly half the saturation, where the local gain is 1/(1+raw/sat)^2 = 0.25: a gust that
//DOUBLES the drag moves the tip from 30% to only 40%. The grass sat permanently laid over and
//barely answered the wind. At 12% the local gain is 0.64, the same gust gives 12% -> 20%, and
//the plant stands up between gusts. Grass still lies nearly flat (45%) at about 17 m/s.
#define WIND_TIP_AT_1M     0.0665
#define WIND_TIP_POWER    -0.688
#define WIND_DRAG_REF      25.0

//AND IT SATURATES, which is a real term rather than a clamp to stop the mesh turning inside
//out. Flexible vegetation RECONFIGURES as it bends — leaves fold back, a crown streamlines,
//frontal area drops — so measured drag on real plants goes as U^(2+V) with the Vogel exponent
//V between about -0.5 and -1.3, much nearer U^1 than U^2 once the plant is leaning. The square
//law still governs the low-speed end, which is the end the "do not fight the drag law" note is
//about: a plant barely stirring in a light breeze is correct, and `flex` is the fix for that,
//not linearising the drag.
//
//x/(1 + x/sat) rather than tanh: monotone, exact at the origin, asymptotic to sat — and it
//exists in GLSL ES 1.00, which tanh does not.
#define WIND_TIP_SAT       0.60

float windSwayFrac(float dragMag, float heightM, float flex){
    float h = max(heightM, 0.02);
    float raw = flex * WIND_TIP_AT_1M * pow(h, WIND_TIP_POWER) * (dragMag / WIND_DRAG_REF);
    return raw <= 0.0 ? 0.0 : raw / (1.0 + raw / WIND_TIP_SAT);
}

//⚠ NO SHADER CONSUMER TODAY. These are the laws the within-plant hierarchy needs, and the
//hierarchy is blocked on a skeleton — see windBendPlant below and WIND.md. They are kept
//because the analysis that produced them is recorded against these numbers, they are what the
//skeleton version will use unchanged, and tests/test-wind pins them against their JS twins.
#define WIND_LEAF_FRAC 0.02
#define WIND_LEAF_MIN  0.15
#define WIND_LEAF_MAX  0.50
//Below WIND_HIER_LO the hierarchy is off entirely, so grass and low undergrowth are untouched
//and pay nothing. Above WIND_HIER_HI it is fully on. greenfield's undergrowth is 1.4-1.6 m,
//which lands at about 0.1 — essentially off, deliberately.
#define WIND_HIER_LO   1.0
#define WIND_HIER_HI   4.0

//The size of the thing that flutters at the end of a branch. Nearly constant in absolute terms
//rather than proportional to the tree, which is right: a leaf cluster is a leaf cluster whether
//it is on a sapling or an oak. Read against the frequency law, 0.3 m rings at about 3 Hz, which
//is what a twig does.
float windLeafScale(float plantH){
    return clamp(plantH * WIND_LEAF_FRAC, WIND_LEAF_MIN, WIND_LEAF_MAX);
}

float windHierarchy(float plantH){
    return smoothstep(WIND_HIER_LO, WIND_HIER_HI, plantH);
}

//--- reading a BAKED bend field -----------------------------------------------------------
//The twin of runtime/shading/WindBendField.js. windBend() above is 16 taps x 2 fields x 5
//octaves x 4 lattice corners = 640 hashes, and running that per VERTEX is 294x redundant for a
//294-vertex tuft, because every one of those vertices asks about the SAME point — the plant's
//base. Measured on a 4090: per-vertex convolution is the only response mode that ever drops a
//frame, and it does so at about 75M vertex-invocations. One texel of a baked field is one
//fetch, and every plant standing in that texel shares it.
//
//WHY THERE ARE BANDS. The eddies that move a plant are sized so they arrive at its own
//frequency, so a field baked for grass is the wrong field for a tree by a factor of fifty. One
//texture cannot serve both, so the atlas holds WIND_BANDS of them, heights in a geometric
//series, and a plant reads the two that bracket its own height and blends. Blending rather than
//picking is what stops a 1.4 m bush and a 1.6 m bush snapping to different fields.
//
//HOW FINE EACH BAND HAS TO BE, measured against per-vertex evaluation (error as a percentage of
//the whole naive-to-convolution difference, so it is the error against the effect being
//reproduced rather than against the frame):
//
//    texels per turbulence length     1.4     2.8     5.6    11.2    22.4
//    error vs per-vertex              61%     57%     16%     11%     3%
//
//Below about three texels per eddy the field is more than half wrong; ten is the knee. That
//fixes the texel size at L/10, which is also what sets each band's extent.
#ifndef WIND_BANDS
#define WIND_BANDS 4
#endif

//SAMPLING IS `texture()`, NOT `texture2D()`, AND THAT IS NOT A STYLE CHOICE. This library is
//spliced into two kinds of program: a stock MeshStandardMaterial, where three's prefix supplies
//`#define texture2D texture` and the old spelling works; and WindBendField's RawShaderMaterial,
//which gets NO three prefix at all and is therefore pure GLSL ES 3.00, where `texture2D` simply
//does not exist. Writing the native spelling compiles in both — and the `#else` keeps a GLSL1
//consumer working if one ever appears.
#if __VERSION__ >= 300
#define windTex(s, uv) texture(s, uv)
#else
#define windTex(s, uv) texture2D(s, uv)
#endif

//`bandOrigin[b]` is the world XZ of that band's lower corner and `bandInvExtent[b]` is
//1/(metres it spans). `invRes` is 1/(texels per band edge), for the half-texel inset.
//
//THE INSET IS NOT OPTIONAL. The bands share one texture as a 2x2 atlas, and a bilinear fetch at
//a quadrant edge reaches into the neighbouring quadrant — which is a different band, at a
//different scale, so the bleed is not a slight blur but a completely unrelated wind. Same
//reasoning, same fix, as alandShSlice() in ObjectMaterial's probe volume.
vec2 windBandUV(vec2 worldXZ, int band, vec2 bandOrigin[WIND_BANDS],
                vec2 bandInvExtent[WIND_BANDS], float invRes){
    vec2 t = clamp((worldXZ - bandOrigin[band]) * bandInvExtent[band],
                   vec2(invRes * 0.5), vec2(1.0 - invRes * 0.5));
    vec2 cell = vec2(float(band - (band / 2) * 2), float(band / 2));
    return (t + cell) * 0.5;
}

//Band index as a REAL number: which band a plant of this height belongs to, with the fractional
//part being how far it stands between that band and the next.
float windBandIndex(float heightM, float baseH, float ratio){
    float f = log2(max(heightM, 1e-3) / baseH) / log2(ratio);
    return clamp(f, 0.0, float(WIND_BANDS - 1));
}

//The drag vector at a plant's base, read from the baked atlas. This is what the object shader's
//vertex hook calls through windBendPlant(); the geometry is windBendLocal's.
vec2 windBendFieldAt(sampler2D atlas, vec2 worldXZ, float heightM,
                     vec2 bandOrigin[WIND_BANDS], vec2 bandInvExtent[WIND_BANDS],
                     float baseH, float ratio, float invRes){
    float f  = windBandIndex(heightM, baseH, ratio);
    int   b0 = int(floor(f));
    int   b1 = min(b0 + 1, WIND_BANDS - 1);
    vec2  a  = windTex(atlas, windBandUV(worldXZ, b0, bandOrigin, bandInvExtent, invRes)).xy;
    vec2  c  = windTex(atlas, windBandUV(worldXZ, b1, bandOrigin, bandInvExtent, invRes)).xy;
    return mix(a, c, f - float(b0));
}

//A PLANT BENDS BY ROTATING, NOT BY TRANSLATING, AND THAT IS THE WHOLE DIFFERENCE BETWEEN A
//TREE AND A BLOB OF JELLO.
//
//The obvious implementation displaces each vertex by its own computed amount. It is what this
//file did, and it is wrong for a reason that only shows up on a mesh with any depth to it:
//neighbouring vertices get different displacements, so the geometry STRETCHES. A trunk squashes
//and elongates and the whole plant wobbles like set jelly. Grass got away with it because a
//blade is a flat card a few centimetres wide and the stretch is invisible.
//
//⚠ ROTATING IS NECESSARY BUT NOT SUFFICIENT. Geometry survives undistorted only when every
//vertex of a rigid element shares THE SAME PIVOT AND THE SAME ANGLE. Rotate per vertex by
//anything that varies across a thin part and the shear comes straight back — which is exactly
//what happened when the branch angle was derived from each vertex's own reach. That is why the
//pivots and lengths below come from a SKELETON (core/plant-skeleton.js) rather than from the
//vertex: every vertex of a branch is handed the same two numbers, so the branch turns rigidly.
//
//IN WORLD SPACE, deliberately. ObjectInstancer folds the upAxis correction and each sub-mesh's
//node transform into the INSTANCE MATRIX rather than into the geometry, so "the mesh's own
//space" has no reliable up and no reliable stem — a raw FBX mesh's up is +Z and a nested node
//can be anywhere. World space has exactly one up, and the caller converts the resulting delta
//back through M^T/s^2. (The delta is still an exact rotation; expressing a rotation as a
//displacement does not make it a translation.)
//
//THE CHAIN, innermost first, so a twig rides its branch and the branch rides the trunk:
//
//    seg0 — this vertex's own branch, if it has one
//    seg1 — the branch that carries it, if that is not the trunk
//    trunk — always, about the plant's base
//
//Each seg is (length, pivot) with the LENGTH IN .x. An unbound attribute reads (0,0,0,1), so
//with the length in .w every plant without a skeleton would claim a 1-unit branch at the origin
//and flail; in .x the default is 0, which means "no branch". Same trap aAlandConformP documents.
//
//The angle is asin(swayFrac), not swayFrac: the fraction is a tip DISPLACEMENT over a length,
//which is the sine of the tip angle once the motion is a rotation rather than a slide.
vec3 windRotateAbout(vec3 p, vec3 pivot, vec3 dir, float angle){
    vec3  axis = cross(vec3(0.0, 1.0, 0.0), dir);
    float al   = length(axis);
    if(al <= 1e-5 || angle <= 0.0) return p;
    axis /= al;
    float c = cos(angle), sn = sin(angle);
    vec3  v = p - pivot;
    //Rodrigues. Every vertex keeps its exact distance from the pivot.
    return pivot + v * c + cross(axis, v) * sn + axis * dot(axis, v) * (1.0 - c);
}

//`wp` is the vertex in WORLD space, `baseW` the plant's base in world space, `H` its world
//height. `segPivotW`/`segLenW` are the skeleton's, already in world space and metres.
//`dirTrunk`/`dir0`/`dir1` are unit horizontal world directions, the magnitudes world (m/s)^2.
vec3 windBendWorld(vec3 wp, vec3 baseW, float H,
                   vec3 pivot0, float len0, vec3 dir0, float mag0,
                   vec3 pivot1, float len1, vec3 dir1, float mag1,
                   vec3 dirTrunk, float magTrunk, float flex){
    if(H <= 0.0) return wp;

    //ITS OWN BRANCH. One pivot and one angle for every vertex of that branch, so it turns as a
    //rigid limb — which is the entire reason the skeleton exists.
    if(len0 > 0.0 && mag0 > 0.0)
        wp = windRotateAbout(wp, pivot0, dir0,
                             asin(clamp(windSwayFrac(mag0, len0, flex), 0.0, 0.99)));

    //THE BRANCH THAT CARRIES IT. Applied after, so the child's rotation is inherited — this is
    //the composition that adding two displacements could never give.
    if(len1 > 0.0 && mag1 > 0.0)
        wp = windRotateAbout(wp, pivot1, dir1,
                             asin(clamp(windSwayFrac(mag1, len1, flex), 0.0, 0.99)));

    //THE WHOLE PLANT, about its base. The angle grows with the height fraction, so the stem
    //CURVES rather than tipping rigidly: torque is lowest at the root and the tip travels
    //furthest. An angle proportional to the fraction makes the horizontal offset go as its
    //SQUARE, which is the cantilever law — the same shape as before, now length-preserving.
    if(magTrunk > 0.0){
        float f = clamp((wp.y - baseW.y) / H, 0.0, 1.0);
        if(f > 0.0)
            wp = windRotateAbout(wp, baseW, dirTrunk,
                                 asin(clamp(windSwayFrac(magTrunk, H, flex), 0.0, 0.99)) * f);
    }
    return wp;
}

//The wrapper the object shader calls: up to three fetches out of the atlas — one at the plant's
//base for the trunk, one at each skeleton pivot for the branches — handed to windBendWorld.
//
//THE BRANCH DRAG IS READ AT ITS PIVOT, not at the vertex and not at the plant. At the vertex it
//would vary within a branch and shear it; at the plant every branch would get the same push and
//the crown would translate rigidly with the trunk. At the pivot it is one value per branch,
//which is both rigid and independent — the two things that were irreconcilable before there was
//a skeleton to hang them on.
//
//Returns the new WORLD position; the caller turns the delta back into mesh space.
vec3 windBendPlantW(sampler2D atlas, vec3 wp, vec3 baseW, float H,
                    vec4 seg0W, vec4 seg1W, float flex,
                    vec2 bandOrigin[WIND_BANDS], vec2 bandInvExtent[WIND_BANDS],
                    float baseH, float ratio, float invRes){
    vec2 dT = windBendFieldAt(atlas, baseW.xz, H, bandOrigin, bandInvExtent, baseH, ratio, invRes);
    float mT = length(dT);
    vec3  uT = mT > 1e-6 ? normalize(vec3(dT.x, 0.0, dT.y)) : vec3(0.0);

    float l0 = seg0W.x, l1 = seg1W.x;
    vec2  d0 = l0 > 0.0 ? windBendFieldAt(atlas, vec2(seg0W.y, seg0W.w), l0,
                                          bandOrigin, bandInvExtent, baseH, ratio, invRes)
                        : vec2(0.0);
    vec2  d1 = l1 > 0.0 ? windBendFieldAt(atlas, vec2(seg1W.y, seg1W.w), l1,
                                          bandOrigin, bandInvExtent, baseH, ratio, invRes)
                        : vec2(0.0);
    float m0 = length(d0), m1 = length(d1);
    vec3  u0 = m0 > 1e-6 ? normalize(vec3(d0.x, 0.0, d0.y)) : vec3(0.0);
    vec3  u1 = m1 > 1e-6 ? normalize(vec3(d1.x, 0.0, d1.y)) : vec3(0.0);

    return windBendWorld(wp, baseW, H,
                         seg0W.yzw, l0, u0, m0,
                         seg1W.yzw, l1, u1, m1,
                         uT, mT, flex);
}

//UNDERWATER CURRENT — kelp, seagrass and anything else rooted under water.
//
//Not the wind field and not baked: water has no gust structure worth convolving at plant scale,
//and what you actually see under a swell is ONE slow surge sweeping the whole bed, back and
//forth along the swell's direction, on top of a steady drift. So this is procedural and costs no
//texture fetch, and it works in a world with wind switched off entirely.
//
//  cur   = (dirX, dirZ, driftMs, surgePeriodS)   the world's current (ObjectMaterial.setCurrent)
//  cur2  = (timeS, surgeMs, on, spare)            the clock, the surge AT THE SURFACE, the switch
//  water = (known, depthM, vx, vz)                per INSTANCE (ObjectInstancer, aAlandWater):
//          known  1 = the water over this plant is known: depthM is the surface's height above
//                     the plant's base, (vx, vz) the solved flow there (a river's push)
//                -1 = known DRY: no water here, so nothing for the current to move
//                 0 = not known (no water data yet, or an unbound attribute): treat the plant as
//                     fully submerged and ignore depth, exactly the behaviour before depth existed
//
//THE SURGE TRAVELS. Its phase advances along the swell's direction at the deep-water wavelength
//for its period (lambda = g T^2 / 2pi), so a bed leans over in a wave rather than in unison.
//
//THE SURGE FADES WITH DEPTH. Linear wave theory: a swell's orbital velocity at height z above the
//bed of water D deep goes as cosh(k z) / cosh(k D) of its surface value. Evaluated at the middle
//of the submerged plant, that is near 1 in the shallows (kelp in 3 m of water thrashes) and near
//e^(-k depth) offshore (a sea fan at 40 m barely stirs under the same 8 s swell).
//
//THE PLANT ONLY BENDS UNDER WATER. Its bending length is the submerged part, min(height, depth):
//anything above the surface rides rigidly on the top of the stem rather than continuing to curl,
//so a frond that reaches the surface leans as a whole instead of corkscrewing into the air.
//
//THE TIP LAGS THE ROOT. A frond is near-neutrally buoyant and carried by the water around it, so
//its upper part turns a beat behind its holdfast — more so the longer the frond.
//
//THE LEAN SATURATES (~70 degrees), because buoyancy stands a frond back up: kelp in a strong
//current streams, it does not lie flat. x / sqrt(1 + x^2) rather than tanh, and cosh written out,
//so this compiles in the GLSL ES 1.00 dialect the caster passes share.
//
//Same rotation as windBendWorld's trunk term — about the base, angle growing with the height
//fraction — so it is length-preserving and the stem curves instead of shearing.
float currentCosh(float x){ x = min(abs(x), 20.0); return 0.5 * (exp(x) + exp(-x)); }

vec3 currentBendW(vec3 wp, vec3 baseW, float H, float flex, vec4 cur, vec4 cur2, vec4 water){
    if(H <= 0.0 || flex <= 0.0 || cur2.z <= 0.5) return wp;
    if(water.x < -0.5) return wp;                          //known dry

    float dl = length(cur.xy);
    vec2  d  = dl > 1e-5 ? cur.xy / dl : vec2(1.0, 0.0);
    float T  = max(cur.w, 0.5);
    float w  = 6.2831853 / T;
    float k  = 6.2831853 / (1.5613 * T * T);

    float Hs = H, att = 1.0;
    vec2  solved = vec2(0.0);
    if(water.x > 0.5){
        float D = water.y;
        if(D <= 0.0) return wp;                            //the base is above the surface
        Hs  = min(H, D);
        att = currentCosh(0.5 * k * Hs) / currentCosh(k * D);
        solved = water.zw;
    }
    float f = clamp((wp.y - baseW.y) / Hs, 0.0, 1.0);
    if(f <= 0.0) return wp;

    //Per-plant jitter, small enough that the bed still reads as one swell.
    float j  = fract(sin(dot(baseW.xz, vec2(12.9898, 78.233))) * 43758.5453);
    float ph = w * cur2.x - k * dot(baseW.xz, d) + j * 0.6;
    float lag = clamp(0.7 * Hs, 0.4, 2.5) * f;

    float surge = cur2.y * att;
    float along = cur.z + surge * sin(ph - lag);
    float side  = 0.3 * surge * sin(0.61 * w * cur2.x + j * 6.2831853 - lag);
    vec2  flow  = d * along + vec2(-d.y, d.x) * side + solved;
    float m = length(flow);
    if(m <= 1e-5) return wp;

    float x   = m * flex * 1.6;
    float tip = 1.22 * x / sqrt(1.0 + x * x);
    return windRotateAbout(wp, baseW, vec3(flow.x, 0.0, flow.y) / m, tip * f);
}
