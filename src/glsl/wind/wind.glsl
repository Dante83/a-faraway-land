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
#define WIND_PEAK_FACTOR 3.0

//Integer hash. Mirrors hash2i(): the JS masks to the lattice period, does three xor-multiply
//rounds, and divides by 2^32. GLSL ES 3.0 / WebGL2 has the integer ops to do this exactly;
//on WebGL1 use the float fallback below, which is close but NOT bit-identical.
#if __VERSION__ >= 300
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

//The twin of WindField.windAt(). Returns a wind vector in world axes, x east, z south,
//metres per second, blowing TOWARD the vector.
//
//Two independent fields, not one: the along-wind component modulates speed (the gust
//arriving) and the cross-wind component swings direction (the gust not arriving straight on).
//One field alone gives grass that pulses without ever changing which way it leans, which
//reads as a pump rather than as weather.
vec2 windAt(vec2 worldXZ, float scaleM, float speedMs, float dirRad, float intensity,
            int seed, vec2 phases[WIND_OCTAVES]){
    float along = (windFbm(worldXZ, scaleM, seed, phases) - 0.5) * 2.0;
    float cross = (windFbm(worldXZ + vec2(8191.0, -5077.0), scaleM, seed + 7919, phases) - 0.5) * 2.0;

    float speed = speedMs * (1.0 + intensity * WIND_PEAK_FACTOR * along);
    speed = max(speed, 0.0);
    float rad = dirRad + intensity * cross;
    return vec2(-sin(rad), -cos(rad)) * speed;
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
