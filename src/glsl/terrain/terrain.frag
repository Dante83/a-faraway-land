precision highp float;
precision highp sampler2DArray;

// THE FIELD ATLAS (runtime/shading/FieldAtlas.js: read its banner). The small clamped maps this
// shader reads live in two array textures, one RGBA32F and one RGBA16F, because a fragment shader
// may bind only 16 textures on Windows and this one wanted 25 by itself. Each map is a SLOT: a
// rectangle (texels) in one layer. Read them only through these functions, which hold the lookup
// inside the slot as ClampToEdge held it inside the texture. An empty slot reads zero.
//
// COPIED from FieldAtlas.GLSL, which the object materials splice; tests/test-sampler-budget/
// check-fields.js compares the two. Change it there first.
// @aland-fields-begin
uniform sampler2DArray u_fieldF;
uniform vec4 u_fieldFRect[10];
uniform float u_fieldFLayer[10];
#define FF_WATER0 0
#define FF_WATER1 1
#define FF_WATER2 2
#define FF_SWASH 3
#define FF_SWASH_FAR 4
#define FF_FLOW 5
#define FF_ROADUV 6
#define FF_MATPARAMS 7
#define FF_LTC1 8
#define FF_LTC2 9
vec4 alandFieldF(int slot, vec2 uv) {
  vec4 r = u_fieldFRect[slot];
  vec2 p = r.xy + clamp(uv * r.zw, vec2(0.5), r.zw - 0.5);
  return textureLod(u_fieldF, vec3(p / vec2(textureSize(u_fieldF, 0).xy), u_fieldFLayer[slot]), 0.0);
}
vec4 alandFieldFTexel(int slot, ivec2 p) {
  return texelFetch(u_fieldF, ivec3(ivec2(u_fieldFRect[slot].xy) + p, int(u_fieldFLayer[slot])), 0);
}
uniform sampler2DArray u_fieldH;
uniform vec4 u_fieldHRect[15];
uniform float u_fieldHLayer[15];
#define FH_IMP_NEAR 0
#define FH_IMP_FAR 1
#define FH_MOVER0 2
#define FH_MOVER1 3
#define FH_MOVER2 4
#define FH_MOVER3 5
#define FH_MOVER4 6
#define FH_MOVER5 7
#define FH_MOVER6 8
#define FH_MOVER7 9
#define FH_ENV 10
#define FH_WATERLIGHT 11
#define FH_UWVOL 12
#define FH_ROADFLAT 13
#define FH_BED 14
vec4 alandFieldH(int slot, vec2 uv) {
  vec4 r = u_fieldHRect[slot];
  vec2 p = r.xy + clamp(uv * r.zw, vec2(0.5), r.zw - 0.5);
  return textureLod(u_fieldH, vec3(p / vec2(textureSize(u_fieldH, 0).xy), u_fieldHLayer[slot]), 0.0);
}
vec4 alandFieldHLevel(int slot, vec2 uv, float level) {
  vec4 r = u_fieldHRect[slot];
  float n = r.w * exp2(-level);
  vec2 o = level < 0.5 ? vec2(0.0) : vec2(r.w, r.w - 2.0 * n);
  vec2 p = r.xy + o + clamp(uv * n, vec2(0.5), vec2(max(n - 0.5, 0.5)));
  return textureLod(u_fieldH, vec3(p / vec2(textureSize(u_fieldH, 0).xy), u_fieldHLayer[slot]), 0.0);
}
vec4 alandFieldHMip(int slot, vec2 uv, float lod) {
  float top = log2(max(u_fieldHRect[slot].w, 1.0));
  float l = clamp(lod, 0.0, top);
  float l0 = floor(l);
  vec4 a = alandFieldHLevel(slot, uv, l0);
  return l > l0 ? mix(a, alandFieldHLevel(slot, uv, l0 + 1.0), l - l0) : a;
}
// @aland-fields-end

in vec3 v_worldPos;
in vec2 v_worldXZ;
in float v_morphT;
in float v_morphT2;

// Tile (texture) rect — the world-space square the bound heightmap/splatmap
// tiles cover. NOT the node/patch rect: sub-tile nodes (negative lods)
// render a sub-region of their LOD-0 tile, so all texture UVs derive from
// the tile rect.
uniform vec2 u_tileOrigin;
uniform float u_tileSize;

// Heightmaps re-bound at fragment stage so we can derive the macro normal
// at fragment frequency (per-pixel) instead of at the LOD-tessellated
// vertex frequency. Both this-LOD and parent-LOD heightmaps are sampled
// so the gradient (and therefore lighting) blends smoothly across the
// morph zone, matching what the vertex shader does for positions.
// ONE ARRAY, THREE LAYERS. u_heightLayers is (self, parent, grandparent) -- what used to
// be u_heightmap, u_parentHeightmap and u_grandHeightmap, three samplers deep into a budget
// of sixteen. The director never copied a parent tile in the first place: it handed us the
// same texture a coarser patch binds as its own, so this was always an index, not a texture.
//
// Layers are carried as FLOATS. texture() takes its array coordinate as one, and three
// uploads an ivec through a path that wants a plain array rather than a THREE.Vector3 --
// a mismatch that fails quietly. int() where texelFetch needs it.
uniform sampler2DArray u_tileHeightArray;
uniform vec3 u_heightLayers;
uniform float u_heightmapTexelSize;
uniform float u_verticalScale;

uniform vec2 u_parentOrigin;
uniform float u_parentSize;

// Grandparent heightmap for the macro normal's SECOND morph stage (see
// macroNormalBlended). Bound alongside the vertex stage-2 uniforms; falls
// back to the parent binding when no distinct grandparent exists (morphT2
// is 0 there, so it never contributes).
uniform vec2 u_grandOrigin;
uniform float u_grandSize;

// ---- Splat: eight (material id, weight) slots per TEXEL ---------------------
// The weight halves: slots 0..3 in layer .x's RGBA, slots 4..7 in layer .y's,
// normalized so all eight sum to 1. A world whose texels never need more than four
// materials leaves the second half unbound and pays one filtered tap for the check.
// One array, four layers: u_splatLayers = (self 0-3, self 4-7, parent 0-3, parent 4-7).
// Layer 0 is a reserved all-zero constant, which is what a patch with no splat tile binds --
// it sums to zero weight and drives u_fallbackColor, exactly as an unbound sampler did.
uniform sampler2DArray u_splatArray;
uniform vec4 u_splatLayers;
// The index halves: which material each slot refers to. The byte IS the
// DataArrayTexture layer, so a decoded id feeds triplanar* directly. Any id >=
// u_materialCount (255 by convention) is an empty slot.
//
// These are read with texelFetch and NEVER filtered: mix(id 3, id 7, 0.5) = 5, an
// unrelated material. Bilinear is instead reconstructed in resolveSplat by merging
// the 2x2 neighbourhood BY ID — which is also how the LOD morph blends toward the
// parent tile, since that mix is invalid on ids for exactly the same reason.
//
// Maps written before this format declare no index tiles; the director then points these
// layers at a constant pair built from layers[0].channelMap, which reproduces the old
// eight-materials-per-WORLD behaviour exactly. (It is built by blitting the 1x1 constant
// across a whole reserved layer -- an array has one size for all its layers, so the old
// "a 1x1 tile answers every fragment identically" trick becomes an actual constant layer.)
// Four more layers of u_splatArray, whose filter is there for the weights' one gating tap and
// which texelFetch ignores. Layer 1 is all-255 (every slot empty); layers 2 and 3 are the legacy
// constant pair a pre-index map falls back to.
uniform vec4 u_splatIdxLayers;
uniform sampler2DArray u_albedoArray;
uniform sampler2DArray u_normalArray;
uniform sampler2DArray u_ormArray;
uniform sampler2DArray u_heightArray;

// Parallax-occlusion mapping. u_pomDepth is how deep (in world units) the
// material height field appears below the geometric surface; the Y projection
// gets a UV offset ray-marched against that field. Faded by distance so far
// fragments don't pay for taps they can't resolve.
uniform float u_pomDepth;
uniform float u_pomFadeStart;
uniform float u_pomFadeEnd;

// Per-material parameter table, one texel per material, read by id:
//   r = 1/tiling (UV per world unit)   g = height-blend strength
//   b = displacementScale (world metres, vertex stage)   a = 1 if it has a height map
// A texture rather than uniform arrays because MaterialLibrary grows at runtime and a
// statically-sized array would force a recompile on every material import.
// (FieldAtlas slot FF_MATPARAMS: matParams() and friends below.)
uniform int u_materialCount;

// How many materials can blend at ONE texel. Eight is what the old shader blended
// across the whole world, so a fully-loaded fragment costs what the old worst case
// did; the loops below skip empty slots, so a typical 1-3 material fragment is
// cheaper than it used to be. Drop to 4 to halve the merge work and the tile VRAM.
#define SPLAT_SLOTS 8

uniform vec3 u_fallbackColor;

// Camera position is already in vertex; binding again in frag so we can
// compute view vector (PBR) and distance-from-camera (detail fade).
uniform vec3 u_cameraPos;

// Detail-normal distance fade. Material normal perturbations are useful
// up close and turn into noise/shimmer at range; we lerp the tangent-
// space detail toward (0,0,1) between these two world-space distances.
uniform float u_detailFadeStart;
uniform float u_detailFadeEnd;

// Albedo repeat suppression at range: past these distances the splat-blended
// albedo fades toward each material's average colour (its top mip level).
// Real ground stops reading as a pattern at range; a tiled texture doesn't —
// the lattice survives every anti-repeat trick because both blend scales are
// still periodic. Killing the variation (not the lighting) is the honest fix.
uniform float u_repeatFadeStart;
uniform float u_repeatFadeEnd;

// Diagnostic view selector, driven by the aland-debug-render HUD. 0 = normal
// shading; non-zero overrides fragColor with an isolated channel so we can
// inspect the pieces (albedo, macro normal, final normal, ORM, material
// height, triplanar weights, POM offset) and a neutral-lit pass that shades
// the real surface normal with a fixed white sun — bypassing the scene's HDR
// lights so we can judge the normals without the tone-mapped blowout.
uniform int u_debugView;

// Baked lighting (LightBake, round 2). World-space, not per-tile: one pair of
// maps over the whole world, sampled at uv = (worldXZ - origin) / extent.
//
//   layer 0     R = ambient occlusion (contact)
//               G,B = bent normal XZ (signed, *0.5+0.5)
//               A = sky visibility
//   layer 1     RGB = baked irradiance, sqrt-encoded over u_lightRange lux
//
// The split matters: AO and sky-visibility OCCLUDE the real-time sky/ambient
// term (so dawn, noon and dusk all stay right without re-baking), while
// layer 1 ADDS the light the runtime physically cannot make — the shadowed
// direct of a static area/GI source (three.js has no visibility term in its
// LTC area-light integral) plus the indirect bounce of every static light.
// u_lightBake is 0 when no bake exists and the whole path compiles out to a
// couple of dead multiplies.
// Runtime body impressions (ImpressionField, the same windows and helpers as terrain.vert):
// fragment-side shade of the prints — see the FOOTPRINTS block after alandWetState in main().
// near window (ImpressionField: 1 cm): FieldAtlas slot FH_IMP_NEAR
uniform vec2 u_impressionOrigin;
uniform vec2 u_impressionExtent;
// far window (4 cm), the trail behind: FieldAtlas slot FH_IMP_FAR
uniform vec2 u_impressionFarOrigin;
uniform vec2 u_impressionFarExtent;
uniform float u_impressionOn;           // 0 off, 1 the near window, 2 near + far

float alandImpFeather(vec2 uv) {
  vec2 e = min(uv, vec2(1.0) - uv);
  return smoothstep(0.0, 0.05, min(e.x, e.y));
}
bool alandImpInside(vec2 uv) {
  return all(greaterThan(uv, vec2(0.0))) && all(lessThan(uv, vec2(1.0)));
}
// (dent m down, water 0..1, rim m up) at a world point: the near window where it reaches,
// the far one beyond it, feathered over each window's outer 5% so a moving window never
// pops a seam. textureLod: read in branches, and the windows have no mips.
vec3 alandImpression(vec2 xz) {
  vec2 un = (xz - u_impressionOrigin) / u_impressionExtent;
  float kn = alandImpInside(un) ? alandImpFeather(un) : 0.0;
  vec3 n = kn > 0.0 ? alandFieldH(FH_IMP_NEAR, un).rgb : vec3(0.0);
  vec3 f = vec3(0.0);
  if (u_impressionOn > 1.5 && kn < 1.0) {
    vec2 uf = (xz - u_impressionFarOrigin) / u_impressionFarExtent;
    if (alandImpInside(uf)) f = alandFieldH(FH_IMP_FAR, uf).rgb * alandImpFeather(uf);
  }
  return mix(f, n, kn);
}
// How far the ground moves DOWN: the dent, or the heaped rim (up) where nothing is dented.
float alandImpressionDrop(vec3 v) {
  return v.x - v.z * (1.0 - smoothstep(0.0, 0.002, v.x));
}

// Ambience bed regions (editor authoring overlay). Same whole-world, world-XZ-addressed
// shape as the impression field above. This lives in the TERRAIN material rather than on a
// draped sheet because the surface you see is displaced and CDLOD-morphed in terrain.vert:
// any CPU-built mesh sampling authored heights disagrees with the rendered ground by exactly
// that morph, which is what made the old overlay read as a coarser surface floating above
// the terrain. Sampled here it is not near the ground, it IS the ground.
//   u_bedOn 0 — off, compiles out to a dead compare.
//   u_bedOn 1 — composite over whatever the terrain currently looks like (painting).
//   u_bedOn 2 — REPLACE it with a neutral clay base tinted by the regions, so the world
//               reads as a soundscape map with nothing else competing for attention.
//
// ⚠ COMPILED OUT UNLESS ALAND_BED_OVERLAY IS DEFINED, and the define is the EDITOR's. This
// is an authoring surface: a shipped world never paints one, so its program does not carry it.
#ifdef ALAND_BED_OVERLAY
// (the map is FieldAtlas slot FH_BED)
uniform vec2 u_bedOrigin;
uniform vec2 u_bedExtent;
uniform float u_bedOn;
#endif

// TWO LAYERS, ONE SAMPLER: layer 0 is the occlusion surface described above, layer 1 the
// GI. They are built together, from one call site, at one size, with one filtering, and
// disposed together -- there has never been a state in which one exists and the other does
// not, so a pair of samplers was only ever costing a texture unit to say so.
uniform sampler2DArray u_lightArray;
#define LIGHT_LAYER_OCCLUSION 0.0
#define LIGHT_LAYER_GI        1.0
uniform vec2 u_lightOrigin;
uniform vec2 u_lightExtent;
uniform float u_lightRange;
uniform float u_lightBake;

// The sky, PMREM-filtered into a CubeUV atlas by SkyEnvironment: a flat sheet with the six faces
// and every roughness mip packed into it, held in the field atlas (slot FH_ENV) and read by
// alandEnvAt() below.
//
// BOTH HALVES — specular below, and the diffuse irradiance a few hundred lines down.
//
// ⚠ This used to be SPECULAR ONLY, on the premise that "the diffuse half of the sky is
// already ambientLightColor". THAT PREMISE IS FALSE UNDER a-starry-sky, which is the sky
// this engine is built around: it adds NO AmbientLight at all, only three HemisphereLights
// at 0.225 (its SH probe). So ambientLightColor is literally vec3(0) and the sky's diffuse
// half was not being counted once — it was not being counted at all.
//
// Measured in the greenfield dist, one screen band, sun and hemi pinned to zero so only the
// sky remained: this shader rendered (13.7, 16.4, 18.5) — BLUE-GREY, a reflection — while a
// stock MeshStandardMaterial with the same albedo and roughness rendered (41.4, 70.5, 32.7),
// GREEN, its own colour lit by the dome. Turn the environment off and the terrain went to
// exactly (0,0,0). Nearly all the light on the ground was a specular sheen, which is why the
// world read as shiny and dark at the same time.
//
// Objects took the same (wrong) rule from the other end and have been un-zeroed to match —
// see ObjectMaterial's iblIrradiance note. The two paths still cannot disagree about what
// the sky is worth; they just no longer agree on zero.
//
// The other side of that correction is `analyticSky`, a few hundred lines down: once the dome
// feeds the diffuse, the scene's ambient/hemisphere lights are the SAME sky a second time and
// stand down to zero. Read the two together — un-zeroing this without that one is precisely
// the ~0.675 over-count it replaced.
// No mip-count uniform here on purpose: textureCubeUV() derives the roughness->mip walk
// from the CUBEUV_MAX_MIP define, so a uniform would be a second source of truth for the
// same number and the two could disagree.
// (FieldAtlas slot FH_ENV, read by alandEnvAt() below)
uniform float u_envOn;
// The captured dome describes the sky's DISTRIBUTION honestly and its MAGNITUDE not at all —
// that half is downstream of whatever grading the sky library chose for its own appearance.
// u_envScale is the per-channel ratio that puts the capture back onto the illuminance
// SkyPhotometry says the atmosphere is actually delivering. Per channel because a Y-weighted
// scalar cannot be un-weighted later: scaling by luma shifts hue ~28% on R/G at noon.
uniform vec3 u_envScale;
// The sun in lux, perpendicular to the beam. a-starry-sky's directional light carries an
// intensity picked to look right against a fixed exposure; every other light in a-land is
// already SI. Rather than rewrite the sibling's light object (a-water reads it directly,
// behind its own frozen tone curve), a-land substitutes this for directionalLights[0].color
// in its own shading only. Direction still comes from the sky; magnitude is ours.
uniform vec3 u_sunLuxRGB;
uniform float u_sunLuxOn;

// THE TONE MAP THREE WILL NOT GIVE US OFFSCREEN. (exposure, mode).
//
// three applies tone mapping ONLY when the draw target is the canvas. WebGLRenderer r173:
//
//     let toneMapping = NoToneMapping;
//     if ( material.toneMapped ) {
//       if ( _currentRenderTarget === null || _currentRenderTarget.isXRRenderTarget )
//         toneMapping = _this.toneMapping;
//     }
//
// So inside ANY render target TONE_MAPPING is undefined, toneMapping() and
// toneMappingExposure are never injected, and the #ifdef further down compiles out.
// On screen that is invisible. It stops being invisible the moment a-land meters the
// world in lux: _applyPhotometry drives renderer.toneMappingExposure to ~1.8e-5 at noon
// and substitutes ~124,000 lux for the sun, and those two cancel ONLY where three runs
// the curve. A sibling capturing this terrain into a target gets the lux WITHOUT the
// exposure, about 30,000x too bright. That is how the a-water underwater mirror went
// white on any page carrying a-land AND a sky (WATER-TYPES-PROGRESS.md, round 13).
// Measured: mirror texels 171-298 with a sky present, 0.06 without.
//
// OURS TO FIX, NOT THE SIBLINGS. That capture is a MIXED-UNIT buffer: our terrain in
// lux, their water in sky units, the sky dome already graded with toneMapped:false. No
// single scale applied on the sampling side can correct one part without wrecking the
// others, so the library that moved the exposure owns the consequence. Same rule
// ObjectMaterial.applyPhotometry is built on.
//
// Written per draw by TerrainMaterial (material.onBeforeRender, which three calls with
// the render target already bound), so one material serves both passes with no
// recompile. Mode 0 means stand down and leave lit alone: every on-screen draw (three
// has it), and any target captured under NoToneMapping, which is what PMREMGenerator
// forces during an environment capture so a dome is never graded twice.
uniform vec2 u_offscreenTone;

// Sun shadows on the terrain — the HORIZON MAP, not a cascade.
//
// The terrain is a static heightfield, so whether a texel sees a light at
// infinity is a pure function of (texel, azimuth, altitude): the sun is
// occluded iff its altitude is below the skyline in its direction. HorizonBake
// already computes that skyline — K angles around the compass per texel — so a
// sun shadow costs ONE lookup, casts across the whole world at once, and never
// needs a re-bake when the time of day changes. No cascades, no caster pass, no
// depth bias, no acne. (Objects can't do this — they move, and they aren't a
// heightfield; TerrainSunCSM covers them.)
//
//   u_horizonTex    R = skyline angle in radians (signed: a peak sees below the
//                   horizontal). K slices tiled in a cols x rows grid.
//   u_horizonAtlas  (cols, rows, sliceW, sliceH) in texels.
//   u_horizonK      number of azimuth bins; bin k is at azimuth k*2PI/K,
//                   0 = North, increasing clockwise through East.
//   u_horizonSoft   penumbra half-width in radians. The smoothstep across it is
//                   what makes a distant ridge's shadow edge soften on its own:
//                   the skyline angle varies slowly across the ground far from a
//                   caster and fast right under a cliff, so the same angular
//                   window maps to a wide penumbra there and a tight one here.
//   u_horizonOn     0 = unbaked; every fetch below is skipped.
//
// This must stay in lockstep with runtime/terrain/HorizonShadow.js — that file
// is the reference implementation and its tests pin this math.
uniform sampler2D u_horizonTex;
uniform vec4 u_horizonAtlas;
uniform vec2 u_horizonOrigin;
uniform vec2 u_horizonExtent;
uniform float u_horizonK;
uniform float u_horizonSoft;
uniform float u_horizonOn;

const float HZ_TWO_PI = 6.283185307179586;

// One slice fetch, with hardware bilinear INSIDE the slice. Clamping the texel
// coordinate half a texel in from the slice's edges is what keeps the bilinear
// footprint from bleeding into the neighbouring azimuth bin packed beside it.
float horizonSlice(float k, vec2 uv) {
  float cols = u_horizonAtlas.x;
  float rows = u_horizonAtlas.y;
  vec2  sz   = u_horizonAtlas.zw;                       // slice size in texels
  vec2  f    = clamp(uv * sz - 0.5, vec2(0.0), sz - 1.0);
  vec2  org  = vec2(mod(k, cols), floor(k / cols)) * sz;
  return texture(u_horizonTex, (org + f + 0.5) / (vec2(cols, rows) * sz)).r;
}

// Skyline angle toward `az`, interpolated between the two straddling bins. The
// azimuth mix is manual: the bins are separate slices, so no sampler can do it.
float horizonAngle(vec2 uv, float az) {
  float fb = mod(az, HZ_TWO_PI) * (u_horizonK / HZ_TWO_PI);
  float b0 = min(floor(fb), u_horizonK - 1.0);
  float b1 = b0 + 1.0 >= u_horizonK ? 0.0 : b0 + 1.0;   // wraps at North
  return mix(horizonSlice(b0, uv), horizonSlice(b1, uv), fb - b0);
}

// Lit factor in [0,1] for a light at infinity. `L` points TOWARD the light, in
// world space (three.js already hands us direction-to-light; we only rotate it
// out of view space).
float horizonShadow(vec2 worldXZ, vec3 L) {
  if (u_horizonOn < 0.5) return 1.0;
  vec2  uv  = (worldXZ - u_horizonOrigin) / u_horizonExtent;
  float az  = atan(L.x, L.z);                           // 0 = +Z (North), cw
  float alt = atan(L.y, length(L.xz));
  // smoothstep is undefined when its two edges are equal, and the softness slider
  // reaches 0 (a hard-edged shadow is a legitimate thing to ask for) — so floor it
  // at a hair rather than letting the driver decide what a zero-width ramp means.
  float s = max(u_horizonSoft, 1e-4);
  return smoothstep(-s, s, alt - horizonAngle(uv, az));
}

// The OTHER half of the sun shadow: the objects. The horizon map above knows only the
// heightfield, so a tree, a house or a bridge casts nothing into it — those are rasterized
// into cascaded EVSM shadow maps (runtime/terrain/TerrainSunCSM.js) and sampled here. The
// two cover disjoint casters and therefore MULTIPLY.
//
// EVSM in one paragraph: the caster writes four exponentially-warped depth MOMENTS instead
// of a depth, they get Gaussian-blurred (legal, because the warp is monotonic and a blur of
// moments is still a moment), and the receiver evaluates Chebyshev's inequality to bound the
// probability that it is lit. There is no depth comparison, so there is no bias, so there is
// no acne and nothing levitates. The bound is unitless, so all three cascades read the same
// way with no per-cascade bias tuning.
//
//   u_csmArray     RGBA32F moments per layer: (exp(cz), exp(2cz), -exp(-cz), exp(-2cz))
//   u_csmMat0..2   world -> that cascade's [0,1] shadow space
//   u_csmSize      the three map sizes, texels (the blur margin is derived from them)
//   u_csmParams    (expC, minVariance, lightBleedReduction, fadeFraction)
//   u_csmBlur      blur reach in texels — a fragment nearer than this to a cascade's edge
//                  is reading moments contaminated by the clear baseline, so it falls
//                  through to the next cascade instead.
//   u_csmOn        0 = no casters / sun down / disabled. Every fetch below is skipped.
//
// core/csm.js is the reference implementation of all of it and its tests pin this GLSL
// against it. Keep the two in lockstep.
// ONE ARRAY, ONE LAYER PER CASCADE, layer i == cascade i. Three samplers became one; the
// cascades all share a mapSize now precisely so they can (core/csm.DEFAULTS.cascades says
// what that cost). A FOURTH cascade is no longer a shader change either -- the note in
// core/csm.js about "touching both receivers, which hardcode u_csmMap0..2" is retired.
uniform sampler2DArray u_csmArray;
uniform mat4 u_csmMat0;
uniform mat4 u_csmMat1;
uniform mat4 u_csmMat2;
uniform vec3 u_csmSize;
uniform vec4 u_csmParams;
uniform float u_csmBlur;
uniform float u_csmOn;
//   u_csmSlab      each cascade's depth slab in METRES — turns a normalized depth gap into
//                  a real occluder-receiver distance, which is what sizes a penumbra
//   u_csmTexel     each cascade's texel in METRES — turns that penumbra into a mip level
//   u_csmSoften    (sun angular diameter in radians, max mip)
uniform vec3 u_csmSlab;
uniform vec3 u_csmTexel;
uniform vec2 u_csmSoften;

float csmChebyshev(vec2 m, float d) {
  // At or in front of the mean occluder depth, nothing is closer: fully lit.
  if (d <= m.x) return 1.0;
  // Zero variance (every texel in the footprint at one depth) would collapse the bound back
  // into a hard depth test — the exact failure EVSM exists to avoid. Floor it.
  float variance = max(m.y - m.x * m.x, u_csmParams.y);
  float diff = d - m.x;
  return variance / (variance + diff * diff);
}

// CONTACT HARDENING. A penumbra widens with the gap between occluder and receiver — sharp
// at a trunk, metres wide on the hillside behind it. A fixed blur cannot say that: its width
// is a constant number of texels, so every shadow in a cascade is equally soft and the
// softness steps at each cascade edge. Distant trees came out knife-sharp on far mountains.
//
// PCSS would spend a blocker SEARCH finding the average occluder. Moments already carry it:
// over the footprint M1 = P*E[warped|lit] + (1-P)*E[warped|occluded], and taking the lit
// population as sitting at the receiver leaves the occluder term as algebra. Then, because
// EVSM moments are linearly filterable, a MIP of them is a wider average of the same
// moments — so the variable-width filter is one textureLod, not a kernel.
//
// core/csm.js blockerDepth/penumbraTexels/penumbraMip is the reference; its tests pin this.
float csmMip(vec4 m, vec3 sc, float slabM, float texelM, float pLit) {
  if (slabM <= 0.0 || texelM <= 0.0) return 0.0;       // cascade not fitted yet
  if (pLit > 0.99) return 0.0;                         // lit: no occluder to size against
  float c = u_csmParams.x;
  float warped = (m.x - pLit * exp(c * sc.z)) / (1.0 - pLit);
  if (warped <= 0.0) return 0.0;
  float zBlocker = log(warped) / c;
  float gap = (sc.z - zBlocker) * slabM;               // metres, occluder -> receiver
  if (gap <= 0.0) return 0.0;
  float texels = gap * u_csmSoften.x / texelM;         // penumbra width, in texels
  float base = u_csmBlur;                              // the blur already spans this much
  if (texels <= base) return 0.0;
  return min(log2(texels / base), u_csmSoften.y);
}

// The two halves of a sample that do not care WHERE the moments came from. Split out so the
// only difference between sampling a cascade layer and sampling a standalone map (the hero
// cascade, over in ObjectMaterial) is the two fetches -- the maths cannot drift between them
// because there is only one copy of it.
float csmLodFor(vec4 mS, vec3 sc, float slabM, float texelM) {
  float pLitS = 1.0;
  if (mS.x >= 0.999) {
    pLitS = min(csmChebyshev(mS.xy,  exp( u_csmParams.x * sc.z)),
                csmChebyshev(mS.zw, -exp(-u_csmParams.x * sc.z)));
  }
  return csmMip(mS, sc, slabM, texelM, pLitS);
}

float csmFromMoments(vec4 m, vec3 sc) {
  // NO-OCCLUDER GUARD. A real occluder has z in [0,1], so its M1 = E[exp(c*z)] >= 1, and a
  // Gaussian blur is a convex average, which preserves that floor. M1 < 1 is therefore
  // impossible for a real caster — it can only be the empty-target clear baseline (which
  // premultiplied alpha collapses toward exp(-c)). Read it as "lit"; it can't mask a real
  // shadow, and without it every texel outside the caster footprint reads as shadowed.
  if (m.x < 0.999) return 1.0;
  float c = u_csmParams.x;
  float pPos = csmChebyshev(m.xy,  exp( c * sc.z));
  float pNeg = csmChebyshev(m.zw, -exp(-c * sc.z));
  // The last of the VSM light bleed (the halo inside a tall thin caster's shadow) linsteps
  // to black here.
  float k = u_csmParams.z;
  return clamp((min(pPos, pNeg) - k) / (1.0 - k), 0.0, 1.0);
}

float csmSample(float layer, vec3 sc, float slabM, float texelM) {
  // THE BLOCKER SEARCH, AT A FIXED WIDE MIP — and this is a correction, not a tweak.
  //
  // It used to estimate the blocker from LEVEL 0, on the argument that a wide mip reports an
  // occluder averaged over ground that is not shadowing this fragment, so the penumbra would
  // feed on its own softness and bloom outward. That danger is real but it belongs to a mip
  // that VARIES with the answer: estimate from the final lod and the loop closes on itself.
  // A FIXED search mip cannot recurse — it is the same footprint for every fragment, which is
  // exactly what PCSS's blocker-search REGION is, and this pipeline gets it for one textureLod
  // instead of a loop.
  //
  // What level 0 actually cost: csmMip bails when the fragment reads lit (pLit > 0.99), and at
  // level 0 EVERY fragment outside the hard core reads lit — that is what being outside it
  // means. So the outer half of every penumbra, the half where the sun is partly visible, was
  // drawn at mip 0 and came out as sharp as the map can draw. On screen that is a hard core
  // with a compressed transition and a ring where the mip flips 0 -> wide between neighbouring
  // fragments, and no amount of softening past that edge could reach it.
  //
  // ⚠ THE SEARCH RADIUS IS u_csmSoften.y ON PURPOSE — the same number that caps the penumbra.
  // The widest shadow this shader will ever draw is the widest region that can contain an
  // occluder worth finding, so one constant is the honest way to say it. Raising the cap
  // widens the search with it, which is what you want and what makes the pair falsifiable
  // together: csmTune({maxMip: 0}) turns BOTH off and hands back a fixed-width filter.
  float searchLod = u_csmSoften.y;
  vec4 mS = textureLod(u_csmArray, vec3(sc.xy, layer), searchLod);
  float lod = csmLodFor(mS, sc, slabM, texelM);
  // Two taps, always: the search above and this one. `lod` is 0 where nothing was found, which
  // is the sharp sample the old path took anyway.
  vec4 m = textureLod(u_csmArray, vec3(sc.xy, layer), lod);
  return csmFromMoments(m, sc);
}

bool csmContains(vec3 sc, float margin) {
  // Both ends of z matter: sc.z > 1 is past the far plane, sc.z < 0 is BEHIND the light's
  // near plane and carries junk depth that would silently read as lit.
  return sc.x >= margin && sc.x <= 1.0 - margin
      && sc.y >= margin && sc.y <= 1.0 - margin
      && sc.z >= 0.0 && sc.z <= 1.0;
}

// 1 well inside the cascade, ramping to 0 at its kernel-clipped edge. Consecutive cascades
// have different texel sizes, so a hard fine->coarse switch draws a visible line across the
// ground; this is the cross-fade that hides it.
float csmFade(vec3 sc, float margin) {
  float d = min(min(sc.x - margin, (1.0 - margin) - sc.x),
                min(sc.y - margin, (1.0 - margin) - sc.y));
  return clamp(d / (u_csmParams.w * (0.5 - margin)), 0.0, 1.0);
}

// MOVER TILES: objects that never stop moving are in no cascade. Each has a tile of its own
// in the field atlas, redrawn every frame (TerrainSunCSM._renderMovers). All tiles share one light basis, so
// the position is projected once and compared with a centre per tile.
//   u_moverInfo    (tile count, uv margin)    u_moverRight/Up/Fwd  the light basis
//   u_moverBox[i]  (centre along right, along up, half width, near depth), metres
//   u_moverAux[i]  (slab depth in metres, strength)
// A receiver past the far plane clamps to it, so ground well below a mover is still shadowed and
// the slab stays shallow. MIN across tiles, not a product: two tiles can hold the same overlap.
// alandMoverShadow in ObjectMaterial is the same function; sun-csm.test.js compares them.
// (the tiles are FieldAtlas slots FH_MOVER0 .. FH_MOVER7)
uniform vec4 u_moverInfo;
uniform vec3 u_moverRight;
uniform vec3 u_moverUp;
uniform vec3 u_moverFwd;
uniform vec4 u_moverBox[8];
uniform vec4 u_moverAux[8];

float moverShadow(vec3 wpos) {
  int n = int(u_moverInfo.x + 0.5);
  if (n == 0) return 1.0;
  vec3 lp = vec3(dot(wpos, u_moverRight), dot(wpos, u_moverUp), dot(wpos, u_moverFwd));
  float lo = u_moverInfo.y;
  float vis = 1.0;
  for (int i = 0; i < 8; i++) {
    if (i >= n) break;
    vec4 b = u_moverBox[i];
    vec2 uv = (lp.xy - b.xy) / (2.0 * b.z) + 0.5;
    float z = (lp.z - b.w) / u_moverAux[i].x;
    if (z < 0.0 || min(uv.x, uv.y) < lo || max(uv.x, uv.y) > 1.0 - lo) continue;
    vec4 m = alandFieldH(FH_MOVER0 + i, uv);
    vis = min(vis, mix(1.0, csmFromMoments(m, vec3(uv, min(z, 1.0))), u_moverAux[i].y));
  }
  return vis;
}

float sunCascadeShadow(vec3 worldPos) {
  if (u_csmOn < 0.5) return 1.0;

  vec3 sc0 = (u_csmMat0 * vec4(worldPos, 1.0)).xyz;
  vec3 sc1 = (u_csmMat1 * vec4(worldPos, 1.0)).xyz;
  vec3 sc2 = (u_csmMat2 * vec4(worldPos, 1.0)).xyz;
  float m0 = u_csmBlur / u_csmSize.x;
  float m1 = u_csmBlur / u_csmSize.y;
  float m2 = u_csmBlur / u_csmSize.z;

  // Walk fine -> coarse, cross-fading in each cascade's outer band.
  if (csmContains(sc0, m0)) {
    float s0 = csmSample(0.0, sc0, u_csmSlab.x, u_csmTexel.x);
    float w  = csmFade(sc0, m0);
    if (w >= 1.0) return s0;
    if (csmContains(sc1, m1)) return mix(csmSample(1.0, sc1, u_csmSlab.y, u_csmTexel.y), s0, w);
    return s0;
  }
  if (csmContains(sc1, m1)) {
    float s1 = csmSample(1.0, sc1, u_csmSlab.y, u_csmTexel.y);
    float w  = csmFade(sc1, m1);
    if (w >= 1.0) return s1;
    if (csmContains(sc2, m2)) return mix(csmSample(2.0, sc2, u_csmSlab.z, u_csmTexel.z), s1, w);
    return s1;
  }
  if (csmContains(sc2, m2)) {
    // The last cascade fades to LIT at its edge rather than to another cascade — beyond it
    // there is no shadow information at all, and a shadow that stops dead at a circle around
    // the camera is worse than one that dissolves.
    float s2 = csmSample(2.0, sc2, u_csmSlab.z, u_csmTexel.z);
    return mix(1.0, s2, csmFade(sc2, m2));
  }
  return 1.0;
}

float sunObjectShadow(vec3 worldPos) {
  return sunCascadeShadow(worldPos) * moverShadow(worldPos);
}

// The bake's sky visibility is a SINGLE-BOUNCE integral: it counts every ray that
// finds terrain within giRadius as light lost, and never puts back the light those
// walls bounce into the pocket. Taken literally, a bowl in the ground goes black —
// which is exactly what a big shadowed basin did. The sky's own interreflection is
// not baked (the sky stays real-time, so the bake cannot know its colour), but it is
// LINEAR in visibility and albedo, and Jimenez's cubic fit (GTAO, Siggraph 2016)
// reconstructs it from those two: the brighter the ground, the more of the "occluded"
// dome comes back off the surrounding walls. Never darker than the raw visibility.
vec3 skyMultiBounce(float vis, vec3 alb) {
  vec3 a =  2.0404 * alb - 0.3324;
  vec3 b = -4.7951 * alb + 0.6417;
  vec3 c =  2.7552 * alb + 0.6903;
  return max(vec3(vis), ((vis * a + b) * vis + c) * vis);
}

// Single-bounce GROUND FILL from a live directional light. Returns irradiance in the
// same units as bakedIrr, so the call site gives it the same Lambert response.
//
// WHY THIS EXISTS. The light bake never traces the sun — by design, so that moving the
// time-of-day slider cannot stale a bake (LightBake.js: "SKY is not path-traced"). Its
// whole light budget is placed lamps. So sunlit ground contributed exactly nothing to
// bakedIrr, and a canyon floor never picked up the glow off the sunlit wall opposite:
// the one bounce a landscape actually shows you was the one bounce we did not have.
// This reconstructs it analytically, per fragment, from fields the bake already ships —
// which means it costs no bake data, no re-bake, and it tracks the sun as it moves.
//
// The derivation is short because the bake's ray fan is COSINE-distributed
// (LightBake _cosineHemi): 1 - skyVis is therefore already the cosine-weighted fraction
// of the hemisphere filled by ground rather than sky. Ground lit by irradiance E
// re-radiates E*albedo/PI, and integrating that constant radiance over the blocked
// solid angle multiplies by PI again — so the two cancel and the answer is simply
// E_ground * albedo * (1 - skyVis), with E_ground = lightColor * max(L.y, 0).
//
// bentN.y is a "the occluders are GROUND, not a CEILING" weight. The bent normal is the
// average unoccluded direction, so on a canyon floor it points up (openness is above,
// occlusion is the walls: real bounce, weight ~1) while under an overhang it lies flat
// (openness is sideways, the occluder is a roof: weight ~0). Without it, the underside
// of every overhang would be filled as though sunlit ground hung beneath it.
//
// KNOWN APPROXIMATION: the bouncing ground is assumed to see the sun. It has no shadow
// term of its own — the bake stores no visibility for the occluder, only for us — so a
// pocket whose surrounding ground is itself shadowed is filled a little too warmly.
// Deliberately NOT multiplied by this fragment's own shadow: a shadowed nook being lit
// by the sunlit wall across from it is the entire point.
vec3 sunGroundBounce(vec3 L, vec3 lightColor, vec3 groundAlbedo, vec3 bentN, float skyVis) {
  float groundLit = max(L.y, 0.0);          // how hard the sun lands on level ground
  float notCeiling = max(bentN.y, 0.0);     // is what occludes us below us, or above?
  return lightColor * groundLit * groundAlbedo * (1.0 - skyVis) * notCeiling;
}

// Explicit location 0 — the default anyway for the lit path, but the capture
// block below declares locations 1 and 2, and mixing implicit with explicit
// output locations is the kind of thing drivers disagree about.
layout(location = 0) out vec4 fragColor;

// SURFACE CAPTURE — a sibling system's deferred G-buffer, off by default.
//
// a-water renders the world once per frame into a three-attachment MRT it uses
// for refraction and for screen-space reflections. It cannot draw this terrain
// into it with a material of its own, because our geometry only exists in our
// VERTEX stage (CDLOD morph + heightmap displacement off a shared unit-square
// grid), so it pairs our vertex shader with a fragment stage of its own instead.
// That stage can reconstruct geometry from gl_FragCoord, but it cannot
// reconstruct COLOUR — the albedo comes out of splat sampler2DArray blending in
// here, in the very stage it replaced — so every reflection of this terrain came
// back a flat neutral tan with no grass and no rock in it.
//
// This is the same trick as the shadow caster twin (TerrainMaterial's
// casterMaterial): one companion material, our vertex stage, a define that
// switches the tail of this shader from "lit pixel" to "albedo + normal + depth".
// The consumer relights it, so what goes to location 0 is LINEAR and UNLIT — no
// tone map, no colourspace encode, no fog. The layout is a plain G-buffer, not
// an a-water-shaped one: 0 = albedo, 1 = world normal, 2 = linear view depth.
#ifdef ALAND_SURFACE_CAPTURE
layout(location = 1) out vec4 gCaptureNormal;
layout(location = 2) out vec4 gCaptureDepth;
in float v_captureViewZ;
#endif

// Three.js fog + lights + shadow uniforms arrive via the merged
// UniformsLib chunks and the material's fog/lights flags. The _pars_
// chunks below declare uniforms + structs + helpers; the corresponding
// non-pars chunks have gl_FragColor refs (illegal under GLSL3 — `gl_` is
// reserved), so we inline the equivalent math at the bottom of main()
// against our `fragColor` output instead.
//
// Three.js auto-prepends the DECLARATIONS for tone mapping and output
// colorspace (toneMapping(), linearToOutputTexel()) for any non-raw
// ShaderMaterial — but unlike stock materials it never CALLS them for us,
// so main() applies both explicitly after lighting.
#include <common>
#include <packing>
#include <fog_pars_fragment>
// A sibling ocean's underwater fog — parameters only, written once per frame for every
// patch at once by TerrainMaterial.setOceanFog. See _oceanFogUniforms there for why this
// does not just read three's fog uniforms (a-water repurposes those as a side-channel,
// and standard fog math against them paints the terrain flat).
uniform float u_uwFogOn;
uniform float u_uwSurfaceY;
uniform vec3  u_uwExtinction;
uniform vec3  u_uwMurk;
uniform float u_uwDownwell;
uniform float u_uwLinearOut;   // 1 when the target is a LINEAR RT, not the sRGB canvas
// The sibling's underwater LIGHT VOLUME (a-water UNDERWATER-VOLUME.md): the light the water
// scatters toward the camera, per froxel, as a 2D atlas of depth slices. When valid it
// replaces u_uwMurk·(1 − T): the water is lit where the sun reaches it, brighter toward the
// surface. Parameters only, like the rest of the block; a-water owns the model. Hand copy of
// a-water's UnderwaterVolumePass.CONSUMER_GLSL: keep in step.
uniform float u_uwVolOn;       // 0 off, 1 on, 2 = debug: the volume's light only
// (the sheet of slices is FieldAtlas slot FH_UWVOL, re-tiled there to fit a layer)
uniform mat4  u_uwVolViewProj;
uniform vec4  u_uwVolCam;      // (the volume's camera xyz, range m)
uniform vec4  u_uwVolGrid;     // (froxels across, down, slices, tiles across)
uniform vec4  u_uwVolShape;    // (slice power, atlas w, atlas h, 0)
vec3 alandUwVolSlice(vec2 px, float k) {
  vec2 sheet = u_fieldHRect[FH_UWVOL].zw;
  float across = floor(sheet.x / u_uwVolGrid.x + 0.5);
  float ty = floor(k / across);
  float tx = k - ty * across;
  return alandFieldH(FH_UWVOL, (vec2(tx, ty) * u_uwVolGrid.xy + px) / sheet).rgb;
}
// rgb = in-scattered light between the camera and worldPos; w = 1 valid, 0 = use u_uwMurk
// (off, or this pass is not the volume's camera: a mirror or capture).
vec4 alandUwVolume(vec3 worldPos) {
  if (u_uwVolOn < 0.5) return vec4(0.0);
  if (length(cameraPosition - u_uwVolCam.xyz) > 0.25) return vec4(0.0);
  vec4 clip = u_uwVolViewProj * vec4(worldPos, 1.0);
  if (clip.w <= 1e-4) return vec4(0.0);
  vec2 px = clamp((clip.xy / clip.w * 0.5 + 0.5) * u_uwVolGrid.xy, vec2(0.5), u_uwVolGrid.xy - 0.5);
  float s = pow(clamp(length(worldPos - u_uwVolCam.xyz) / u_uwVolCam.w, 0.0, 1.0), 1.0 / u_uwVolShape.x);
  float c = s * u_uwVolGrid.z - 1.0;    // slice k holds the light up to its far face
  if (c < 0.0) return vec4(alandUwVolSlice(px, 0.0) * (c + 1.0), 1.0);
  float k0 = floor(c);
  float k1 = min(k0 + 1.0, u_uwVolGrid.z - 1.0);
  return vec4(mix(alandUwVolSlice(px, k0), alandUwVolSlice(px, k1), c - k0), 1.0);
}

// A SIBLING OCEAN'S CAUSTICS (a-land-water-contract §4, water-caustics-receive; a-water
// WATER-TYPES Phase 9b). a-land owns the caustic look on everything it shades, terrain AND
// placed objects, so this block is the ONE copy of the math: ObjectMaterial cuts the span
// between the two @aland-caustics markers out of this file (ALand.runtime.shaders.terrainFrag)
// and splices it into every adopted object material. Keep it self-contained: it may use only
// its own uniforms, GLSL built-ins, the field atlas lookups (@aland-fields, which every consumer
// has), and the lookups each consumer defines (prototypes at the top of the span).
//
// Two effects, both of a-water's one caustic model, whose numbers a-water writes every frame
// through TerrainMaterial.setCaustics (pattern texture, clock, sun, shape, scale):
//  - UNDER (u_causticsUnder, the viewer is submerged): a mean-1 multiplier on the SUN's
//    direct light at ground under the water (energy redistributed, not added). From above, the
//    seabed seen through the surface is a-water's own pixel and it draws its caustics there.
//  - SHIMMER (viewer above water): the sun reflected off the water onto whatever faces it
//    from above the waterline, as extra diffuse light.
//   u_causticShape   = (amplitude, texture mean, contrast e-fold path m, focus path m)
//   u_causticScale   = (base UV per m, tile per m of path, min tile m, dispersion per m)
//   u_causticShimmer = (on, reach m, gain)
// @aland-caustics-begin
uniform float u_causticsOn;         // 1 while a-water hands over valid caustic parameters
uniform float u_causticsUnder;      // 1 while the VIEWER is under the water
uniform sampler2D u_causticMap;     // a-water's caustic pattern (R and G: two interlocked webs)
uniform float u_causticTime;        // seconds, a-water's own clock
uniform float u_causticIntensity;   // a-water's causticIntensityMultiplier
uniform vec3  u_causticSunDir;      // world, the direction the sun's light TRAVELS in the water
uniform vec3  u_causticSunAir;      // world, the direction the sun's light travels in AIR
uniform vec4  u_causticShape;
uniform vec4  u_causticScale;
uniform vec3  u_causticFlow;        // xz: the current the viewer is in (m/s); z: advect period s, 0 = still
// The current PER POINT (supersedes u_causticFlow while bound): a-water's FlowFoamPass window,
// gb = the current in m/s, the same field its flowing surface's ripples ride.
// (FieldAtlas slot FF_FLOW)
uniform vec4  u_causticFlowFrame;   // (centre x, centre z, half-width m, advect period s); half-width 0 = none
uniform vec4  u_causticFlowTune;    // (flowing from m/s, fully by m/s, min tile still m, min tile flowing m)
uniform vec3  u_causticShimmer;     // (on, strength: fraction of the sun at the waterline, reach m)
uniform vec3  u_causticGlow;        // (falloff r0 m, shadow radius m, pattern depth m)
// the sunlit water, top-down, with its mips (WaterLightField): FieldAtlas slot FH_WATERLIGHT
uniform vec3  u_waterLightFrame;    // (centre x, centre z, half-width m); half-width 0 = none yet

// Defined by each consumer: the STILL water level at a point (never the wave-displaced surface:
// measured from a bobbing surface the pattern swims with every wave, a-water's round 17), and
// the shore: x = horizontal distance to the nearest water in metres (0 over water), yz = the
// shore distance's gradient, which points toward the water (not normalised; 0 = no answer).
float alandCausticLevelAt(vec2 xz);
vec3 alandCausticShoreAt(vec2 xz);

// The water around xz, averaged over a disc of about radiusM: one trilinear fetch from the
// WaterLightField's mip chain. x = sunlit water (water x the sun's visibility there), y = water.
vec2 alandWaterLightAt(vec2 xz, float radiusM){
  if (u_waterLightFrame.z <= 0.0) return vec2(0.0);
  vec2 uv = (xz - u_waterLightFrame.xy) / (2.0 * u_waterLightFrame.z) + 0.5;
  if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return vec2(0.0);
  float texelM = 2.0 * u_waterLightFrame.z / u_fieldHRect[FH_WATERLIGHT].w;
  return alandFieldHMip(FH_WATERLIGHT, uv, log2(max(radiusM / texelM, 1.0))).rg;
}

// One tap pair of the pattern: two scrolls at non-parallel speeds, min of the two webs
// (a-water's causticShader, t/8 included; keep in step).
float alandCausticTap(vec2 uv){
  float tm = u_causticTime / 8.0;
  return min(texture(u_causticMap, uv + vec2(0.8, 0.1) * tm).r,
             texture(u_causticMap, uv - vec2(0.2, 0.7) * tm).g);
}
// Two octaves at the path's scale, with red and blue split by dispersion (a-water's
// causticOctaves; keep in step). disperse = false is the reflected light: reflection does not
// separate colours (only refraction does), so it takes one tap per octave, grey.
vec3 alandCausticOctaves(vec2 pxz, float path, float level0, float levelT, float baseUV, bool disperse){
  vec3 raw = vec3(0.0);
  for (int k = 0; k < 2; k++) {
    float s = baseUV * exp2(level0 + float(k));
    vec2 uv = s * pxz;
    float w = (k == 0 ? 1.0 - levelT : levelT);
    if (disperse) {
      float split = s * u_causticScale.w * path;
      raw += w * vec3(alandCausticTap(uv + split), alandCausticTap(uv), alandCausticTap(uv - split));
    } else {
      raw += w * vec3(alandCausticTap(uv));
    }
  }
  return raw;
}
// The mean-1 pattern where light crossed the surface at pxz, after `path` metres of travel
// beyond it (a-water's seabed branch; keep in step). The scale follows the path (two octaves
// blended, never one scale times a varying path, which would warp it), it needs ~focus path
// to converge, and its contrast fades with the path. In a current it rides the current as the
// ripples that focus it do: two phases half a cycle apart, crossfaded (a-water's creek bed).
//
// The current is read WHERE THE LIGHT CROSSED THE SURFACE (pxz), from a-water's flow window:
// one velocity for the whole screen (the viewer's, the old hand-over) dragged the sea bed's web
// along with a creek the viewer stood in, and froze the creek's when the viewer was at sea.
// Returns (current xz m/s, flowing 0..1: a-water's FlowHandoff speed ramp). Without a window,
// the viewer's current everywhere. textureLod: called from inside non-uniform branches.
vec3 alandCausticCurrentAt(vec2 pxz){
  if (u_causticFlowFrame.z <= 0.0) return vec3(u_causticFlow.xy, u_causticFlow.z > 0.0 ? 1.0 : 0.0);
  vec2 off = pxz - u_causticFlowFrame.xy;
  vec2 d = abs(off);
  float inside = 1.0 - smoothstep(0.9 * u_causticFlowFrame.z, u_causticFlowFrame.z, max(d.x, d.y));
  if (inside <= 0.0) return vec3(0.0);             // beyond the window: still (faint by then)
  vec2 v = alandFieldF(FF_FLOW, off / (2.0 * u_causticFlowFrame.z) + 0.5).gb * inside;
  return vec3(v, smoothstep(u_causticFlowTune.x, u_causticFlowTune.y, length(v)));
}
vec3 alandCausticPattern(vec2 pxz, float path, bool disperse){
  bool perPoint = u_causticFlowFrame.z > 0.0;
  vec3 cur = alandCausticCurrentAt(pxz);
  // Flowing water's cells are coarser (a look choice, a-water's CAUSTIC_MIN_TILE_M), by the same ramp.
  float minTile = perPoint ? mix(u_causticFlowTune.z, u_causticFlowTune.w, cur.z) : u_causticScale.z;
  float per = perPoint ? u_causticFlowFrame.w : u_causticFlow.z;
  float baseUV = u_causticScale.x;
  float tile = clamp(u_causticScale.y * path, minTile, 1.0 / baseUV);
  float level = log2(1.0 / (tile * baseUV));
  float level0 = floor(level);
  float levelT = level - level0;
  vec3 raw;
  if (per > 0.0) {
    // Both phases everywhere (the branch has to stay uniform: the taps use implicit derivatives).
    // Phase B's decorrelating offset scales with `flowing`, so on still water the two phases are
    // the same pattern and the crossfade cannot pulse.
    float phA = fract(u_causticTime / per);
    float phB = fract(phA + 0.5);
    float wA = abs(1.0 - 2.0 * phA);
    raw = mix(alandCausticOctaves(pxz - cur.xy * phA * per, path, level0, levelT, baseUV, disperse),
              alandCausticOctaves(pxz - cur.xy * phB * per + cur.z * vec2(3.7, 1.9), path, level0, levelT, baseUV, disperse),
              wA);
  } else {
    raw = alandCausticOctaves(pxz, path, level0, levelT, baseUV, disperse);
  }
  vec3 sampleC = smoothstep(vec3(0.0), vec3(1.0), raw);   // a-water's contrast curve (LO 0, HI 1)
  float fade = exp(-path / u_causticShape.z) * smoothstep(0.0, u_causticShape.w, path);
  return max(vec3(0.0), vec3(1.0) + fade * u_causticIntensity * u_causticShape.x * (sampleC - vec3(u_causticShape.y)));
}
// UNDER: the multiplier on the sun's direct light at a submerged point, for a submerged viewer.
// Projected ALONG the refracted sun ray: the pattern is sampled where this point's sun ray
// pierced the surface, so a low sun slides and stretches the web and a steep face does not get
// a smeared top-down slice.
vec3 alandCausticUnder(vec3 worldPos){
  if (u_causticsOn < 0.5 || u_causticsUnder < 0.5) return vec3(1.0);
  float below = alandCausticLevelAt(worldPos.xz) - worldPos.y;
  if (below <= 0.0) return vec3(1.0);
  vec3 L = normalize(u_causticSunDir);
  float upY = max(-L.y, 0.05);
  vec2 hitXZ = worldPos.xz - L.xz / upY * below;   // where the ray came through the surface
  return alandCausticPattern(hitXZ, below / upY, true);
}
// SHIMMER, the WATER GLOW: sunlit water lighting what stands near it, as a fraction of the
// sun's irradiance (the caller multiplies by the sun's colour and its own diffuse response).
//
// ⚠ A LOOK TERM, NOT PHYSICS. The physical answer (the sun reflected off a rough mirror, with
// Schlick's ~2% at a high sun) was built and measured first, and it is invisible wherever the
// sun already falls and barely there in shade (Dante, 2026-09-25). What the eye reads near water
// is closer to local GI: shade beside sunlit water glows, with the water's moving light on it.
// So, on Dante's spec:
//  - Falloff 1 / (1 + (r/r0)^2) in the distance r to the water (height above its still level
//    and distance from its shore): 1 at the waterline, inverse-square beyond r0.
//  - Occlusion: the SUNLIT FRACTION of the water within a wide radius (the WaterLightField mips
//    ARE a blurred shadow map of the water). A mountain's shadow over the water kills it; a
//    tree's barely dents it.
//  - The grey caustic pattern (reflection does not disperse), projected along the sun's mirror
//    direction so a vertical face does not streak, on the water's own clock. Drawn as the
//    underwater caustic looks at shimmerPatternDepthM of water (cell size and contrast), NOT at
//    the receiver's distance from the water: that is a metre or two, which picked the finest
//    0.25 m cells and read as faint scratches beside the underwater web (Dante, 2026-09-25).
//  - Strength: shimmerStrength x the sun. Additive, so it shows where the direct sun does not.
//  - Only faces that SEE the water get it. A tilted face sees (1 - N.y)/2 of a plane below it
//    (the view factor): nothing for flat ground, half for a wall, all of it for an overhang or a
//    hull's underside. Doubled so a wall facing the water gets full strength, and weighted by
//    whether the face turns toward the water or away from it: a sea cliff glows, its landward
//    back and the beach at its foot do not (Dante, 2026-09-25).
// Its factors, for debug view 13: (sunlit fraction of the nearby water, distance falloff, faces
// the water). Written as alandShimmer gets to each one, so a zero shows which test stopped it.
vec3 g_shimmerFactors = vec3(0.0);
vec3 alandShimmer(vec3 worldPos, vec3 N){
  g_shimmerFactors = vec3(0.0);
  if (u_causticsOn < 0.5 || u_causticsUnder > 0.5 || u_causticShimmer.x < 0.5) return vec3(0.0);
  vec3 sunA = normalize(u_causticSunAir);
  if (sunA.y > -0.02) return vec3(0.0);             // no sun on the water
  // Ground under the STILL level is not "under the water" here: the dark wet strip between the
  // wave troughs and the still level is bare rock half the time, and wherever the water does
  // cover it a-water draws its own surface (and seabed) over this shading. So it glows like the
  // waterline, at full strength (Dante, 2026-09-25: the glow stopped at the wet line).
  float h = max(worldPos.y - alandCausticLevelAt(worldPos.xz), 0.0);
  float seen = clamp(1.0 - N.y, 0.0, 2.0);          // 2 x the view factor of the water plane below
  if (seen <= 0.01) return vec3(0.0);
  vec3 shore = alandCausticShoreAt(worldPos.xz);
  float d = shore.x;
  float nh = length(N.xz), gl = length(shore.yz);
  if (nh > 1e-3 && gl > 1e-4) {
    float toward = 0.5 + 0.5 * dot(N.xz / nh, shore.yz / gl);
    seen *= mix(1.0, toward, clamp(nh, 0.0, 1.0));
  }
  seen = min(seen, 1.0);
  g_shimmerFactors.b = seen;
  float r = sqrt(h * h + d * d);
  float reachM = max(u_causticShimmer.z, 0.1);
  if (r >= reachM) return vec3(0.0);
  float r0 = max(u_causticGlow.x, 0.05);
  float falloff = (1.0 - smoothstep(0.5 * reachM, reachM, r)) / (1.0 + (r / r0) * (r / r0));
  g_shimmerFactors.g = falloff;
  vec2 m = alandWaterLightAt(worldPos.xz, max(u_causticGlow.y, r));
  if (m.y < 0.01) return vec3(0.0);
  float sunlit = clamp(m.x / m.y, 0.0, 1.0);
  g_shimmerFactors.r = sunlit;
  vec3 dR = vec3(sunA.x, -sunA.y, sunA.z);
  vec2 pxz = worldPos.xz - dR.xz * (h / max(dR.y, 0.2));
  vec3 pat = alandCausticPattern(pxz, max(u_causticGlow.z, 0.3), false);
  return (u_causticShimmer.y * sunlit * falloff * seen) * pat;
}
// @aland-caustics-end

// The still water level from the sibling's field (defined with the u_waterField* block below).
uniform float u_waterFieldOn;  // 1 while all three field cascades are bound (setWaterField)

// Private copies of the three grading helpers the underwater branch needs. They
// exist in whichever fog chunk is installed (a-water's scaffold and
// a-starry-sky's both declare fogsRGBToLinear / fogLinearTosRGB /
// MyAESFilmicToneMapping), and the ALAND_STARRY_FOG branch below calls those —
// but it can, because that define is only set when that chunk IS installed. The
// ocean branch is a RUNTIME test on a uniform, so its code is compiled in every
// scene, including one with three's stock fog chunk and no ocean at all. Calling
// a borrowed symbol from there is a link failure waiting for the first person to
// use this terrain without a-water. Private names, so nothing can collide either.
vec3 alandSRGBToLinearV3(vec3 c){
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), c));
}
vec3 alandLinearToSRGBV3(vec3 c){
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c));
}
// Narkowicz ACES fit — the same operator a-water's water surface, its fog chunk
// and a-starry-sky all grade through. Matching it is the invariant: terrain that
// grades differently from the water it stands in is a seam at every shoreline.
vec3 alandAESFilmic(vec3 c){
  return clamp((c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14), 0.0, 1.0);
}

// A SIBLING OCEAN'S WATER-LEVEL FIELD, and the clip it drives. Same posture as
// the u_uw* block above: a-water writes these through one typed setter per
// frame (TerrainMaterial.setWaterField), nothing here computes water.
//
// WHAT IT IS FOR. a-water renders a planar mirror for the underside of the
// water surface while the viewer is submerged, and everything ABOVE the
// waterline has to be kept out of that render or the whole island shows up
// reflected on the ceiling. a-water cuts the rest of the scene with
// renderer.clippingPlanes, which reaches any material carrying three's clipping
// chunks — this shader does not carry them, so the terrain sailed straight
// through it.
//
// WHY NOT JUST ADD THE CLIPPING CHUNKS. Because a plane is the wrong SHAPE. A
// world can hold a lake at -100 sitting fifty metres above an ocean at -150,
// and one scalar plane either cuts legitimately-submerged ocean floor away or
// leaves dry lakeside in the mirror. The field is per-texel and per-body, so it
// clips at whatever the local water surface actually is.
//
// THE FORMAT is a-water's WaterFieldPass: three camera-following, world-anchored
// cascades, RT channel .r = water surface world Y, each addressed by its own
// centre and half-width (both re-uploaded per frame as the cascades re-centre).
// Finest-containing-cascade wins, with a crossfade over the outer tenth so a
// fragment crossing between cascades does not pop. This mirrors
// waterFieldLevelAt in a-water's water-shader.glsl and WaterFieldPass's own
// cascadeIndexFor on the CPU; all three must agree on which cascade owns a
// point. Kept unrolled, like the original, rather than looping over the arrays.
// (the cascades are FieldAtlas slots FF_WATER0 .. FF_WATER2)
uniform vec2  u_waterFieldCenter[3];
uniform float u_waterFieldHalfWidth[3];
uniform float u_waterClipOn;   // 1 while a sibling ocean wants above-water fragments cut

// All four RT0 channels (level, depth, shoreSDF, dryMask/flow weight), one tap per cascade,
// with the same ownership and crossfade as before. The level-only form below is what the clip
// and the displacement keep calling; the wet band (alandWetState) wants the rest.
vec4 alandWaterFieldAt(vec2 worldXZ) {
  vec2  d0 = abs(worldXZ - u_waterFieldCenter[0]);
  float hw0 = u_waterFieldHalfWidth[0];
  float m0 = max(d0.x, d0.y);
  if (m0 < hw0) {
    vec2 uv0 = (worldXZ - u_waterFieldCenter[0]) / (2.0 * hw0) + 0.5;
    vec4 f = alandFieldF(FF_WATER0, uv0);
    float edgeT = smoothstep(hw0 * 0.9, hw0, m0);
    if (edgeT > 0.0) {
      vec2 uv1 = (worldXZ - u_waterFieldCenter[1]) / (2.0 * u_waterFieldHalfWidth[1]) + 0.5;
      f = mix(f, alandFieldF(FF_WATER1, uv1), edgeT);
    }
    return f;
  }
  vec2  d1 = abs(worldXZ - u_waterFieldCenter[1]);
  float hw1 = u_waterFieldHalfWidth[1];
  float m1 = max(d1.x, d1.y);
  if (m1 < hw1) {
    vec2 uv1 = (worldXZ - u_waterFieldCenter[1]) / (2.0 * hw1) + 0.5;
    vec4 f = alandFieldF(FF_WATER1, uv1);
    float edgeT = smoothstep(hw1 * 0.9, hw1, m1);
    if (edgeT > 0.0) {
      vec2 uv2 = (worldXZ - u_waterFieldCenter[2]) / (2.0 * u_waterFieldHalfWidth[2]) + 0.5;
      f = mix(f, alandFieldF(FF_WATER2, uv2), edgeT);
    }
    return f;
  }
  // Inside cascade 2, or beyond every cascade — clamp to the coarsest rather
  // than falling back to a flat plane, so the field's reach has no hard edge.
  vec2 uv2 = (worldXZ - u_waterFieldCenter[2]) / (2.0 * u_waterFieldHalfWidth[2]) + 0.5;
  return alandFieldF(FF_WATER2, uv2);
}
float alandWaterFieldLevelAt(vec2 worldXZ) {
  return alandWaterFieldAt(worldXZ).r;
}
// The caustic span's lookups (see @aland-caustics-begin), on the terrain's side: all three field
// cascades, falling back to the probed surface only when no field is bound.
float alandCausticLevelAt(vec2 xz) {
  return (u_waterFieldOn > 0.5) ? alandWaterFieldLevelAt(xz) : u_uwSurfaceY;
}
vec3 alandCausticShoreAt(vec2 xz) {
  if (u_waterFieldOn < 0.5) return vec3(1.0e4, 0.0, 0.0);
  float s0 = alandWaterFieldAt(xz).b;               // shoreSDF: negative metres over land
  float sx = alandWaterFieldAt(xz + vec2(1.0, 0.0)).b;
  float sz = alandWaterFieldAt(xz + vec2(0.0, 1.0)).b;
  return vec3(max(-s0, 0.0), sx - s0, sz - s0);     // rises toward the water
}
#include <lights_pars_begin>
#include <shadowmap_pars_fragment>
// The roughness-filtered fetch into a PMREM atlas, three's version. Safe to #include (unlike lights_physical_pars_fragment): it declares one
// sampling helper and no material structs, so nothing collides with our ggxBRDF pipeline.
// Guarded internally on ENVMAP_TYPE_CUBE_UV, which TerrainMaterial defines unconditionally
// along with the CUBEUV_TEXEL_* sizes the atlas layout depends on.
#include <cube_uv_reflection_fragment>
#ifdef ENVMAP_TYPE_CUBE_UV
// three's bilinearCubeUV and textureCubeUV (r173), reading the sky out of the field atlas instead
// of a sampler of its own. The face, UV and roughness helpers are three's, from the chunk above.
// COPIED from FieldAtlas.ENV_GLSL, which object materials under our own sky use too.
// check-fields.js compares these with the chunk, so a three upgrade that moves the layout fails
// there and not in the look of the ground.
// @aland-env-begin
vec3 alandEnvBilinear(vec3 direction, float mipInt) {
  float face = getFace(direction);
  float filterInt = max(cubeUV_minMipLevel - mipInt, 0.0);
  mipInt = max(mipInt, cubeUV_minMipLevel);
  float faceSize = exp2(mipInt);
  highp vec2 uv = getUV(direction, face) * (faceSize - 2.0) + 1.0;
  if (face > 2.0) {
    uv.y += faceSize;
    face -= 3.0;
  }
  uv.x += face * faceSize;
  uv.x += filterInt * 3.0 * cubeUV_minTileSize;
  uv.y += 4.0 * (exp2(CUBEUV_MAX_MIP) - faceSize);
  uv.x *= CUBEUV_TEXEL_WIDTH;
  uv.y *= CUBEUV_TEXEL_HEIGHT;
  return alandFieldH(FH_ENV, uv).rgb;
}
vec4 alandEnvAt(vec3 sampleDir, float roughness) {
  float mip = clamp(roughnessToMip(roughness), cubeUV_m0, CUBEUV_MAX_MIP);
  float mipF = fract(mip);
  float mipInt = floor(mip);
  vec3 color0 = alandEnvBilinear(sampleDir, mipInt);
  if (mipF == 0.0) return vec4(color0, 1.0);
  return vec4(mix(color0, alandEnvBilinear(sampleDir, mipInt + 1.0), mipF), 1.0);
}
// @aland-env-end
#endif

// Tile textures (heightmap, splatmap) are baked EDGE-ALIGNED: texel 0 sits
// exactly ON the tile's min edge and texel N-1 ON the max edge, so adjacent
// tiles share their boundary sample (see bake-test-world.py). Texel CENTERS
// therefore span [0.5/N, 1 - 0.5/N] in UV space, and a raw [0,1] patch-local
// coordinate must be remapped onto that span before sampling. Sampling with
// the raw coordinate instead drifts by up to half a texel across the tile
// (twice that through the parent-LOD blend, which covers 2x the world per
// texel) — that drift is what made heightmap, splatmap, and geometry all
// look subtly misaligned with each other.
vec2 tileUV(vec2 local01, float texelSize) {
  return local01 * (1.0 - texelSize) + 0.5 * texelSize;
}

// One height tile out of the array. `layer` is a component of u_heightLayers: .x this
// tile, .y the morph parent, .z the stage-2 grandparent. Filtering is the array's (linear),
// so this is the same hardware bilinear the three separate samplers gave.
float tileHeight(float layer, vec2 uv) {
  return texture(u_tileHeightArray, vec3(uv, layer)).r;
}

// One material's parameter row. id is assumed in range (resolveSplat never emits
// an out-of-range id into a slot with weight).
//   row 0: r = 1/tiling, g = heightBlend, b = displacementScale (m), a = hasHeight
//   row 1: r = heightLo, g = height gain (1/(hi-lo))   — see MaterialLibrary._heightRange
vec4 matParams(int id) {
  return alandFieldFTexel(FF_MATPARAMS, ivec2(id, 0));
}
vec4 matParams2(int id) {
  return alandFieldFTexel(FF_MATPARAMS, ivec2(id, 1));
}
//   row 2: rgb = emissive tint, a = emissive strength in nits (0 = no emissive map)
vec4 matParams3(int id) {
  return alandFieldFTexel(FF_MATPARAMS, ivec2(id, 2));
}
//   row 3: r = stochastic tiling, 1 = on (default), 0 = plain periodic tiling (MaterialLibrary.stochasticOf)
bool matStochastic(int id) {
  return alandFieldFTexel(FF_MATPARAMS, ivec2(id, 3)).r > 0.5;
}

// ---- Wet ground beside a sibling's water (a-water WATER-TYPES Phase 9a) ----------------------
// Ground wets where the water field says water is: under it, and up the bank by capillary
// rise. Everything is read from the RT0 cascades a-water already binds for the mirror clip
// (alandWaterFieldAt), so this costs no new samplers. On a DRY texel the field carries the
// NEAREST water's level and 1 + that water's flow weight, and shoreSDF is minus the metres
// to it, so a bank fragment knows how high it sits above the water beside it, how far it is
// from it, and whether that water runs.
//
// The look is Lagarde's ("Water drop 2 — rendering wet surfaces", 2013), the darkening
// Lekner & Dorf's (1988): water in the pores replaces air, more light is trapped inside the
// grains, and the surface darkens and saturates by an amount that goes with POROSITY (sand a
// lot, rock hardly). Gloss runs the other way: a porous surface drinks the water and only
// glosses where a film stands on it; a sealed one wears whatever wets it as a film. The film
// is WATER, so its F0 is 0.02, not the dry dielectric's 0.04 (see g_dielectricF0). Submerged,
// the interface is grain-to-water (n 1.5 vs 1.33), F0 ≈ 0.004.
//
// Per material (MaterialLibrary row 1): b = porosity 0..1, a = capillary rise m.
uniform float u_wetOn;     // 1 while a sibling's field is bound and TerrainMaterial.wetness.enabled
uniform vec4  u_wetBand;   // (bank band m, extra band m beside running water, capillary scale, submerge fade m)
uniform vec4  u_wetLook;   // (albedo multiplier at full porosity, saturation gain, film roughness, film normal flatten)
uniform vec2  u_wetDamp;   // (damp reach: multiple of the wet band's height and width, damp darkness 0..1 of wet's)
// THE LIVE SURF (a-water 9c, first cut; TerrainMaterial.setSwashSurface). The field is the STILL
// level, so on a surf beach the band sat at the mean waterline: the swash ran past it and the
// backwash uncovered a dark, glossy "submerged" strip below it (Dante, 2026-09-30). Where this map
// is bound: r = the live level (still + breaker + swash), g = the recent high water (falls back at
// a drying rate). Lakes and rivers carry their still level in r, so nothing changes there.
// (FieldAtlas slot FF_SWASH)
uniform vec4  u_swashFrame;  // (centre x, centre z, half-width m, 1 = bound)
uniform vec4  u_swashLook;   // (memory wetness, memory film, memory fade m, 0)
// The same map again, wider and coarser (a-water: ±896 m at 1.75 m against the near ±512 m at
// 0.5 m). Both are one closed-form function of the waves, so they agree where they overlap, and
// the far one takes over as the near one fades out. Past it, the still-level band.
// (FieldAtlas slot FF_SWASH_FAR)
uniform vec4  u_swashFarFrame;  // (centre x, centre z, half-width m, 1 = bound)
// Debug view 14: (territory, memory wetness, the far map's share).
vec3 g_dbgSwash = vec3(0.0);
// Debug views 15 and 16 (the sun's shadow, term by term; David, 2026-11-27: shadows from
// nothing, the sun plainly in view): x the land (horizon map), y the objects (sun cascades),
// z the clouds (a-starry-sky), w three's own shadow map. 1 = lit. Written by light 0, the
// light the cascades are fitted to.
vec4 g_dbgSun = vec4(1.0);

// How much one surf map owns this point: 1 inside, fading to 0 over its outer tenth, 0 outside
// or unbound. uv = where to sample it.
float alandSwashWeight(vec4 frame, vec2 xz, out vec2 uv) {
  uv = (xz - frame.xy) / (2.0 * frame.z) + 0.5;
  if (frame.w < 0.5 || any(lessThanEqual(uv, vec2(0.0))) || any(greaterThanEqual(uv, vec2(1.0)))) return 0.0;
  vec2 e = min(uv, 1.0 - uv);
  return smoothstep(0.0, 0.1, min(e.x, e.y));
}

// The dielectric F0 every specular path uses (ggxBRDF, the area lights, the environment).
// 0.04 dry; main() lowers it where the wet band puts a film of water on the ground.
float g_dielectricF0 = 0.04;

// The painted materials' porosity here (matParams2.b, weighted), for wetness that does not
// come from the water field: a wet sole's print (ImpressionField .g) on ground no bank wets.
float alandPorosity(int ids[SPLAT_SLOTS], float wts[SPLAT_SLOTS]) {
  float por = 0.0, wsum = 0.0;
  for (int i = 0; i < SPLAT_SLOTS; i++) {
    if (wts[i] <= 0.001 || ids[i] < 0 || ids[i] >= u_materialCount) continue;
    por  += matParams2(ids[i]).b * wts[i];
    wsum += wts[i];
  }
  return wsum > 0.0 ? por / wsum : 0.6;
}

// Returns (wet, porosity, film, submerged-as-seen-from-underwater), all 0..1, and `damp`: the
// moisture that DARKENS, which reaches past the wet band (see below). Gloss follows `wet` only.
vec4 alandWetState(vec3 worldPos, int ids[SPLAT_SLOTS], float wts[SPLAT_SLOTS], out float damp) {
  damp = 0.0;
  if (u_wetOn < 0.5) return vec4(0.0);
  float por = 0.0, cap = 0.0, wsum = 0.0;
  for (int i = 0; i < SPLAT_SLOTS; i++) {
    if (wts[i] <= 0.001 || ids[i] < 0 || ids[i] >= u_materialCount) continue;
    vec4 p2 = matParams2(ids[i]);
    por  += p2.b * wts[i];
    cap  += p2.a * wts[i];
    wsum += wts[i];
  }
  if (wsum > 0.0) { por /= wsum; cap /= wsum; } else { por = 0.6; cap = 0.3; }

  vec4 wf = alandWaterFieldAt(worldPos.xz);
  float level = wf.r;
  float memWet = 0.0;
  // How much the live surf owns this fragment: 1 inside the window, fading to 0 over its outer
  // tenth. EVERY surf-dependent term blends by it. It used to be a bool (surf = k > 0), so the
  // bank band and the submerged gate snapped from the surf rule to the still rule at the
  // window's edge: a hard square around the camera on every shore (Dante, 2026-10-05).
  // The near map owns what it covers, the far map the rest of its own square, and past both the
  // still level: k = the two maps' combined share, fading back to the still rule at the far edge.
  float surfK = 0.0;
  vec2 nUV, fUV;
  float kN = alandSwashWeight(u_swashFrame, worldPos.xz, nUV);
  float kF = alandSwashWeight(u_swashFarFrame, worldPos.xz, fUV) * (1.0 - kN);
  float k = kN + kF;
  if (k > 0.0) {
    vec4 sw = vec4(0.0);
    if (kN > 0.0) sw += kN * alandFieldF(FF_SWASH, nUV);
    if (kF > 0.0) sw += kF * alandFieldF(FF_SWASH_FAR, fUV);
    sw /= k;
    level = mix(wf.r, sw.r, k);
    // Only where the swash can reach (b, a-water's SwashSurfacePass): beyond it the surf rule's
    // height-only band wet every low patch in the window, however far inland. The MEMORY obeys
    // it too: the high water is a level, and inland ground below it (a dune slack under sea
    // level, a hollow behind the berm) was never under the sheet that set it.
    memWet = k * sw.b * smoothstep(0.0, max(u_swashLook.z, 0.001), sw.g - worldPos.y);
    surfK = k * sw.b;
    g_dbgSwash = vec3(surfK, memWet, kF);
  }
  float below = level - worldPos.y;
  // Submerged: under the local surface AND on (or within a metre of) its wet side, so ground
  // behind a dam, below a lake's level but nowhere near it, is not called wet. Under the live
  // surf, the surf itself is the gate: its sheet runs well up the dry side.
  float sub = smoothstep(0.0, u_wetBand.w, below) * mix(1.0 - smoothstep(0.0, 1.0, -wf.b), 1.0, surfK);
  // Bank: capillary rise in height, the lap band in distance. Running water wets a wider bank.
  float h = max(-below, 0.0);
  float d = max(-wf.b, 0.0);
  float flowW = clamp(wf.a - 1.0, 0.0, 1.0);
  float band = max(u_wetBand.x + u_wetBand.y * flowW, 0.01);
  float capH = max(cap * u_wetBand.z, 0.005);
  float bankStill = (1.0 - smoothstep(0.0, capH, h)) * (1.0 - smoothstep(0.0, band, d));
  // On a surf beach the lap band is measured from the LIVE waterline (height above it), not the
  // mean one: d = 0 leaves the capillary rise to shape it.
  float bankSurf = 1.0 - smoothstep(0.0, capH, h);
  float bank = mix(bankStill, bankSurf, surfK);
  // Ground the surf has just left: wet (and a little glossy) until the drying memory drops
  // below it.
  float wet = max(max(sub, bank), memWet * u_swashLook.x);
  // THE DAMP TAIL. Above the saturated capillary fringe the soil is PARTLY saturated, its
  // moisture falling off with height: darker than dry, never glossy (no water stands on it).
  // The same profile stretched by u_wetDamp.x in height and distance, at u_wetDamp.y of full
  // darkness, squared so it thins out rather than ending on a line (Dante, 2026-09-25).
  float reach = max(u_wetDamp.x, 1.0);
  float dampT = (1.0 - smoothstep(0.0, capH * reach, h)) * (1.0 - smoothstep(0.0, band * reach, d));
  damp = max(wet, dampT * dampT * u_wetDamp.y);
  // THE UNDERWATER LOOK IS THE VIEWER'S, NOT THE GROUND'S. Seen from above, submerged ground is
  // either under a water surface a-water draws (the viewer sees a-water's seabed, not this
  // shading) or under water too thin for a-water to draw at all, and that IS a film: fully
  // wet, glossy, F0 0.02. Only a submerged VIEWER looks at the grain-to-water interface (dull,
  // F0 0.004). Keying the dull look on the ground's own depth drew the wet patch dull inside
  // with a glossy film only on its rim, where the depth ran out: a shiny ring around every
  // patch of thin water (Dante, 2026-09-25). And since the film no longer depends on `sub`,
  // `sub`'s texel-scale shoreSDF gate can no longer draw a staircase in the gloss.
  float subView = sub * step(0.5, u_uwFogOn);
  float film = max(max(smoothstep(0.7, 1.0, bank), sub), memWet * u_swashLook.y) * (1.0 - subView);
  return vec4(wet, por, film, subView);
}

// ---- Splat resolve: 2x2 bilinear + LOD morph, both merged BY MATERIAL ID -----
// Fold one (id, weight) candidate into the slot accumulator: add to the matching
// slot if the material is already present, else claim an empty slot, else evict the
// weakest slot if this candidate beats it. Empty slots hold weight 0, so they lose
// the "weakest" comparison to nothing and get claimed first.
//
// Merging on ID is what makes filtering legal at all. Interpolating index bytes is
// meaningless, so instead every contributor — the four texels of the bilinear
// footprint and the same four from the parent LOD — is accumulated into the
// material it actually names. Where neighbouring texels agree on their materials
// (the overwhelming majority of the surface) the result is bit-identical to the
// hardware bilinear the old shader got for free.
// ⚠ CONSTANT INDICES ONLY, and that is the whole performance of this function. It used to
// return from inside the slot loop and then write ids[weakest] = id: an index the compiler
// cannot resolve at compile time, which forces both arrays out of registers and into scratch
// memory for the ENTIRE shader -- every later slotId[i] / slotW[i] read pays for it. Called
// up to 64 times per fragment (4 texels x 8 channels x this and the parent tile), that was
// measured at a third of the terrain pass at 4K (18.8 -> 14.4 ms). Same result, bit for bit:
// a match accumulates, otherwise the weakest slot (first of equals) is replaced if w beats it.
void splatAccum(int id, float w, inout int ids[SPLAT_SLOTS], inout float wts[SPLAT_SLOTS]) {
  if (w <= 0.0005 || id < 0 || id >= u_materialCount) return;
  bool found = false;
  int weakest = 0;
  float weakestW = 1e9;
  for (int i = 0; i < SPLAT_SLOTS; i++) {
    bool m = (ids[i] == id);
    wts[i] += m ? w : 0.0;
    found = found || m;
    if (wts[i] < weakestW) { weakestW = wts[i]; weakest = i; }
  }
  if (found || !(w > weakestW)) return;
  for (int i = 0; i < SPLAT_SLOTS; i++) {
    if (i == weakest) { ids[i] = id; wts[i] = w; }
  }
}

// Gather one tile's 2x2 neighbourhood into the accumulator, scaled by lodW (the
// morph share this LOD gets). Weight and index halves are fetched at the SAME
// texel so a slot's weight always meets the material it belongs to.
void gatherSplatTile(float wLayer, float wLayer2, float iLayer, float iLayer2,
                     vec2 local01, float lodW,
                     inout int ids[SPLAT_SLOTS], inout float wts[SPLAT_SLOTS]) {
  if (lodW <= 0.001) return;
  vec2 uv = tileUV(local01, u_heightmapTexelSize);
  int wL = int(wLayer), wL2 = int(wLayer2), iL = int(iLayer), iL2 = int(iLayer2);
  // .xy: an array's textureSize is a vec3 and the third component is its DEPTH, which has
  // nothing to do with the tile's resolution.
  ivec2 wSize = textureSize(u_splatArray, 0).xy;
  // Continuous texel coordinate: integers land on texel CENTERS, which is what
  // makes the kernel below reproduce hardware bilinear exactly.
  vec2 tc = uv * vec2(wSize) - 0.5;
  ivec2 base = ivec2(floor(tc));
  vec2 f = tc - floor(tc);
  vec4 kernel = vec4((1.0 - f.x) * (1.0 - f.y), f.x * (1.0 - f.y),
                     (1.0 - f.x) * f.y,         f.x * f.y);
  // Slots 4..7 are empty on nearly every fragment. Weights are non-negative, so one
  // FILTERED tap reading ~0 proves the whole 2x2 footprint is empty up there and the
  // second half's eight fetches can be skipped outright. textureLod, not texture:
  // resolveSplat calls this from inside the non-uniform `morphT > 0.001` branch, where
  // an implicit-LOD fetch is undefined. Splat tiles carry no mipmaps, so lod 0 is the
  // only level and the two are otherwise identical.
  bool hi = dot(textureLod(u_splatArray, vec3(uv, wLayer2), 0.0), vec4(1.0)) > 0.002;
  // Weights and ids are layers of ONE array, so one texel coordinate addresses both. (A coarser
  // id tile is nearest-upscaled into its layer as it is copied in: TerrainDirector.)
  for (int t = 0; t < 4; t++) {
    float kw = kernel[t] * lodW;
    if (kw <= 0.0005) continue;
    ivec2 p = clamp(base + ivec2(t & 1, t >> 1), ivec2(0), wSize - ivec2(1));
    vec4 w0 = texelFetch(u_splatArray, ivec3(p, wL), 0);
    vec4 d0 = texelFetch(u_splatArray, ivec3(p, iL), 0) * 255.0 + 0.5;
    splatAccum(int(d0.r), w0.r * kw, ids, wts);
    splatAccum(int(d0.g), w0.g * kw, ids, wts);
    splatAccum(int(d0.b), w0.b * kw, ids, wts);
    splatAccum(int(d0.a), w0.a * kw, ids, wts);
    if (hi) {
      vec4 w1 = texelFetch(u_splatArray, ivec3(p, wL2), 0);
      vec4 d1 = texelFetch(u_splatArray, ivec3(p, iL2), 0) * 255.0 + 0.5;
      splatAccum(int(d1.r), w1.r * kw, ids, wts);
      splatAccum(int(d1.g), w1.g * kw, ids, wts);
      splatAccum(int(d1.b), w1.b * kw, ids, wts);
      splatAccum(int(d1.a), w1.a * kw, ids, wts);
    }
  }
}

// Resolve this fragment's material slots. Weights come out normalized to sum 1
// (or all-zero, which drives the u_fallbackColor path in main).
//
// The morph toward the parent tile exists because without it material boundaries
// jumped to the new tile's resolution at every LOD swap — the last non-morphing
// data source, and it popped right on the band distance. Outside the morph zone
// morphT is 0 across the whole patch, so the parent gather is a coherent branch
// the whole warp skips together.
void resolveSplat(vec2 local01, vec2 parent01, float morphT,
                  out int ids[SPLAT_SLOTS], out float wts[SPLAT_SLOTS]) {
  for (int i = 0; i < SPLAT_SLOTS; i++) { ids[i] = -1; wts[i] = 0.0; }
  gatherSplatTile(u_splatLayers.x, u_splatLayers.y, u_splatIdxLayers.x, u_splatIdxLayers.y,
                  local01, 1.0 - morphT, ids, wts);
  if (morphT > 0.001) {
    gatherSplatTile(u_splatLayers.z, u_splatLayers.w, u_splatIdxLayers.z, u_splatIdxLayers.w,
                    parent01, morphT, ids, wts);
  }
  float wsum = 0.0;
  for (int i = 0; i < SPLAT_SLOTS; i++) wsum += wts[i];
  // Renormalizing over only the slots that survived is the per-texel equivalent of
  // the old "only channels with an assigned material count" guard: a stale/baked
  // splat naming a material that no longer exists can't drag the rest toward black.
  if (wsum > 0.001) {
    for (int i = 0; i < SPLAT_SLOTS; i++) wts[i] /= wsum;
  } else {
    for (int i = 0; i < SPLAT_SLOTS; i++) wts[i] = 0.0;
  }
}

// Triplanar projection: sample the same world-space material from three
// cardinal-axis-aligned UV projections (YZ for X-facing surfaces, XZ for
// Y-facing surfaces, XY for Z-facing surfaces) and blend by weights
// derived from |macroN|. Eliminates the UV stretching that plain world-XZ
// projection has on cliffs (where the surface normal is mostly horizontal).
//
// Cost: 3x texture taps per map per channel. For 4 splat channels with 3
// maps (albedo/normal/ORM) that's 36 taps per fragment in worst case,
// vs 12 with the old single-projection sampling. Worth it.

// Triplanar weights, sharpened so we don't get too much smear in the 45°
// transition regions. Renormalized to sum to 1 so blended results are
// energy-preserving.
// A projection under TRIPLANAR_MIN_WEIGHT is cut, CONTINUOUSLY: the threshold is subtracted
// and the rest renormalized, so a weight reaches exactly zero as it crosses it and nothing
// steps. Zero-weight projections then skip their taps (triplanarAlbedo/ORM/NormalWorld), and on
// ground flatter than ~45 degrees that is two of the three -- 18 of each material's 27 texture
// fetches. Measured at 4K on greenfield: 15.0 -> 10.5 ms for the terrain pass.
const float TRIPLANAR_MIN_WEIGHT = 0.02;
vec3 triplanarWeights(vec3 macroN) {
  vec3 w = pow(abs(macroN), vec3(4.0));
  w = w / (w.x + w.y + w.z + 0.0001);
  w = max(w - TRIPLANAR_MIN_WEIGHT, 0.0);
  return w / (w.x + w.y + w.z + 0.0001);
}

// ----- painted trails follow their path ------------------------------------
//
// A route's paint lands in the splat as a plain material weight, and every material here is
// sampled in WORLD X/Z — so a painted trail's texture ran north-south whichever way the trail
// went, and Tex Rotate meant nothing to it. RouteMeshBuilder's road paint UV field gives the
// trail's own material PATH coordinates: per texel (u, v) = (across, along) the nearest route,
// turned by the route's uvRot, the angle of the u axis, and ±(material index + 1) (sign: the
// frame is mirrored, as uvRot 90/270 swap the strip's axes too; 0 = no trail here). RGBA32F,
// unfilterable on some GPUs, so the bilinear is done here over four texelFetches.
//
// alandRoadUVSetup runs ONCE in main() (it reads derivatives' inputs, not derivatives — those
// stay main()'s dWdx/dWdy) and fills the g_ru* globals. From then on every ground-facing
// sampler maps its coordinates through alandMatUV / alandMatD by LAYER: only the trail's own
// material changes; every other one keeps world X/Z exactly as before. The map is the frame's
// linearisation around this fragment, so POM's marched points and the height blend read the
// same texture position the albedo does.
// (FieldAtlas slot FF_ROADUV)
uniform vec2  u_roadUVCenter;
uniform float u_roadUVHalfWidth;
uniform float u_roadUVOn;
bool g_ruOn = false;
int  g_ruMat = -1;
vec2 g_ruUV0 = vec2(0.0);
vec2 g_ruXZ0 = vec2(0.0);
vec2 g_ruU = vec2(1.0, 0.0);
vec2 g_ruV = vec2(0.0, 1.0);
// How much of the trail's material follows the path here (1) versus keeping world tiling (0):
// RouteMeshBuilder fades it out where the path frame stretches or squeezes the texture on a tight
// bend. Packed into .b beside the angle as angle + 8·round(100·w).
float g_ruW = 0.0;
float alandRuWeight(float b) { return floor((b + 4.0) / 8.0) * 0.01; }
void alandRoadUVSetup(vec2 xz) {
  g_ruOn = false;
  if (u_roadUVOn < 0.5) return;
  vec2 rel = xz - u_roadUVCenter;
  float hw = u_roadUVHalfWidth;
  if (max(abs(rel.x), abs(rel.y)) >= hw * 0.99) return;
  ivec2 size = ivec2(u_fieldFRect[FF_ROADUV].zw);
  vec2 p = (rel / (2.0 * hw) + 0.5) * vec2(size) - 0.5;
  vec2 i = floor(p);
  vec2 f = p - i;
  ivec2 lo = clamp(ivec2(i), ivec2(0), size - 1);
  ivec2 hi = clamp(ivec2(i) + 1, ivec2(0), size - 1);
  vec4 t00 = alandFieldFTexel(FF_ROADUV, lo);
  vec4 t10 = alandFieldFTexel(FF_ROADUV, ivec2(hi.x, lo.y));
  vec4 t01 = alandFieldFTexel(FF_ROADUV, ivec2(lo.x, hi.y));
  vec4 t11 = alandFieldFTexel(FF_ROADUV, hi);
  // All four must be the same trail: same material + mirror code, and coordinates that agree
  // (two routes meeting, or a loop's seam, put unrelated (u, v) side by side — interpolating
  // those would smear the texture, so the fragment keeps world coordinates instead).
  if (t00.a == 0.0 || t10.a != t00.a || t01.a != t00.a || t11.a != t00.a) return;
  vec2 c00 = t00.rg, c10 = t10.rg, c01 = t01.rg, c11 = t11.rg;
  vec2 span = max(max(abs(c10 - c00), abs(c01 - c00)), abs(c11 - c00));
  if (max(span.x, span.y) > 4.0) return;
  g_ruW = mix(mix(alandRuWeight(t00.b), alandRuWeight(t10.b), f.x),
              mix(alandRuWeight(t01.b), alandRuWeight(t11.b), f.x), f.y);
  if (g_ruW <= 0.001) return;      // fully faded: this fragment keeps world tiling
  g_ruUV0 = mix(mix(c00, c10, f.x), mix(c01, c11, f.x), f.y);
  g_ruXZ0 = xz;
  float th = t00.b - 8.0 * floor((t00.b + 4.0) / 8.0);
  g_ruU = vec2(cos(th), sin(th));
  vec2 perp = vec2(-g_ruU.y, g_ruU.x);
  g_ruV = t00.a < 0.0 ? -perp : perp;
  g_ruMat = int(abs(t00.a) + 0.5) - 1;
  g_ruOn = true;
}
// The coordinates a ground-facing sampler should use for `layer` at world `xz` (and the same map
// for a derivative): the trail's path frame for the trail's own material, world X/Z otherwise.
vec2 alandMatUV(int layer, vec2 xz) {
  if (!g_ruOn || layer != g_ruMat) return xz;
  vec2 d = xz - g_ruXZ0;
  return g_ruUV0 + vec2(dot(d, g_ruU), dot(d, g_ruV));
}
vec2 alandMatD(int layer, vec2 d) {
  if (!g_ruOn || layer != g_ruMat) return d;
  return vec2(dot(d, g_ruU), dot(d, g_ruV));
}

// ----- hex stochastic tiling ---------------------------------------------
//
// Anti-repeat for the ground-facing (Y) projection. The texture plane is
// partitioned into a triangle grid; each fragment blends 3 taps of the same
// texture, one per surrounding grid vertex, each at a random UV OFFSET
// hashed from that vertex. Every grid cell therefore shows a different
// window into the texture and the periodic lattice never survives — unlike
// the previous two-scale rotated blend, where both scales were still
// periodic and the repeat re-emerged at range. Offsets only (no rotation):
// rotated normal-map taps would need per-tap vector unrotation, and
// rotation isn't needed once the lattice is broken.
//
// Sampling goes through textureGrad with derivatives computed ONCE in
// main() (uniform control flow — dFdx inside the splat-channel branches is
// undefined) and scaled per-layer, so mip selection ignores the random
// offsets and stays seam-free across triangle-grid boundaries.
const float HEX_GRID_SCALE = 3.4641016; // 2*sqrt(3): grid cells per UV unit
// The per-cell random offset. An INTEGER hash (PCG-style mixing over the cell's integer coords), not
// fract(sin(dot(p, k)) * 43758): sin of an argument near 1e5 is at the mercy of each GPU's precision, so the
// old hash put the tiles (and the displaced ground) in different places on different GPUs, and no CPU twin
// could follow it. Integer ops are exact everywhere: every GPU draws the same ground, and
// TerrainDirector.getDisplacementAt reproduces it bit for bit (tests/test-drawn-surface/gpu-parity.js).
// p is a whole-number cell index (hexGrid floors it); int -> uint keeps the bit pattern (GLSL ES 3.00 5.4.1).
vec2 hexHash22(vec2 p) {
  highp uvec2 v = uvec2(ivec2(p));   // highp: a fragment stage defaults ints to mediump (16 bits on some GPUs)
  v = v * 1664525u + 1013904223u;
  v.x += v.y * 1664525u; v.y += v.x * 1664525u;
  v = v ^ (v >> 16u);
  v.x += v.y * 1664525u; v.y += v.x * 1664525u;
  v = v ^ (v >> 16u);
  return vec2(v >> 8u) * (1.0 / 16777216.0);   // 24 bits: exact in a float, 0 up to 1
}
void hexGrid(vec2 uv, out float w1, out float w2, out float w3,
             out vec2 v1, out vec2 v2, out vec2 v3) {
  const mat2 skew = mat2(1.0, 0.0, -0.5773502692, 1.1547005384); // column-major
  vec2 skewed = skew * (uv * HEX_GRID_SCALE);
  vec2 base = floor(skewed);
  vec3 t = vec3(fract(skewed), 0.0);
  t.z = 1.0 - t.x - t.y;
  if (t.z > 0.0) {
    w1 = t.z; w2 = t.y; w3 = t.x;
    v1 = base; v2 = base + vec2(0.0, 1.0); v3 = base + vec2(1.0, 0.0);
  } else {
    w1 = -t.z; w2 = 1.0 - t.y; w3 = 1.0 - t.x;
    v1 = base + vec2(1.0, 1.0); v2 = base + vec2(1.0, 0.0); v3 = base + vec2(0.0, 1.0);
  }
}
const float HEX_MIN_WEIGHT = 0.05;
vec3 sampleHexArray(sampler2DArray smp, vec2 uv, int layer, vec2 duvdx, vec2 duvdy) {
  // A material whose pattern is MEANT to line up (tiles, bricks, a grid) opts out: one plain
  // tap, no offsets. Materials come in large patches, so whole warps take the same branch.
  if (!matStochastic(layer)) return textureGrad(smp, vec3(uv, float(layer)), duvdx, duvdy).rgb;
  float w1, w2, w3; vec2 v1, v2, v3;
  hexGrid(uv, w1, w2, w3, v1, v2, v3);
  // Sharpen the barycentric weights so most of each triangle shows a single
  // tap; broad 3-way averaging visibly lowers contrast ("ghosting").
  vec3 w = pow(vec3(w1, w2, w3), vec3(3.0));
  w /= (w.x + w.y + w.z);
  // ...and past that, a tap under HEX_MIN_WEIGHT is cut the same continuous way as a
  // triplanar projection (subtract, clamp, renormalize) and not fetched at all. After the
  // cube most of each triangle is one tap already; measured 10.5 -> 8.6 ms at 4K.
  w = max(w - HEX_MIN_WEIGHT, 0.0);
  w /= (w.x + w.y + w.z);
  vec3 r = vec3(0.0);
  if (w.x > 0.0) r += textureGrad(smp, vec3(uv + hexHash22(v1), float(layer)), duvdx, duvdy).rgb * w.x;
  if (w.y > 0.0) r += textureGrad(smp, vec3(uv + hexHash22(v2), float(layer)), duvdx, duvdy).rgb * w.y;
  if (w.z > 0.0) r += textureGrad(smp, vec3(uv + hexHash22(v3), float(layer)), duvdx, duvdy).rgb * w.z;
  return r;
}

// The emissive colour lives in the HEIGHT array's G/B/A (height itself is .r) — there is no
// sampler to spare for a fifth array. Same hex grid + hash as every other map, so the glow
// sits exactly on the texel it was painted on. Bytes are sRGB, decoded after filtering.
vec3 sampleHexEmissive(vec2 uv, int layer, vec2 duvdx, vec2 duvdy) {
  if (!matStochastic(layer)) return textureGrad(u_heightArray, vec3(uv, float(layer)), duvdx, duvdy).gba;
  float w1, w2, w3; vec2 v1, v2, v3;
  hexGrid(uv, w1, w2, w3, v1, v2, v3);
  vec3 s1 = textureGrad(u_heightArray, vec3(uv + hexHash22(v1), float(layer)), duvdx, duvdy).gba;
  vec3 s2 = textureGrad(u_heightArray, vec3(uv + hexHash22(v2), float(layer)), duvdx, duvdy).gba;
  vec3 s3 = textureGrad(u_heightArray, vec3(uv + hexHash22(v3), float(layer)), duvdx, duvdy).gba;
  vec3 w = pow(vec3(w1, w2, w3), vec3(3.0));
  w /= (w.x + w.y + w.z);
  return s1 * w.x + s2 * w.y + s3 * w.z;
}

// ----- triplanar sampling --------------------------------------------------
//
// All triplanar samplers take `yProjXZ` as the world-XZ to use for the
// Y-projection sample. For non-POM callers it's just worldPos.xz; for POM
// callers it's worldPos.xz + parallax_offset, so micro-displacement only
// affects ground-facing samples and not X/Z (cliff) projections.
//
// All three projections are hex-tiled: cliffs (where X/Z dominate the blend)
// showed the raw periodic lattice that the Y-only hex tiling never touched,
// since plain world-axis projection is just as periodic vertically as it is
// on the ground. 9 taps per map per channel (3 hex × 3 projections). Each
// projection gets the screen-space derivatives of ITS OWN world-axis pair so
// textureGrad mip selection stays correct: Y uses world XZ (dWdx/dWdy), X uses
// world YZ (dPdx.yz/dPdy.yz), Z uses world XY (dPdx.xy/dPdy.xy). dWdx/dWdy and
// dPdx/dPdy are dFdx/dFdy from main() (uniform control flow); scaled by uvScale
// here to become UV-space derivatives.
vec3 triplanarAlbedo(int layer, vec3 worldPos, vec2 yProjXZ, vec3 w, float uvScale, vec2 dWdx, vec2 dWdy, vec3 dPdx, vec3 dPdy) {
  vec3 sX = w.x > 0.0 ? sampleHexArray(u_albedoArray, worldPos.yz * uvScale, layer, dPdx.yz * uvScale, dPdy.yz * uvScale) : vec3(0.0);
  vec3 sY = w.y > 0.0 ? sampleHexArray(u_albedoArray, alandMatUV(layer, yProjXZ) * uvScale, layer, alandMatD(layer, dWdx) * uvScale, alandMatD(layer, dWdy) * uvScale) : vec3(0.0);
  vec3 sZ = w.z > 0.0 ? sampleHexArray(u_albedoArray, worldPos.xy * uvScale, layer, dPdx.xy * uvScale, dPdy.xy * uvScale) : vec3(0.0);
  return sX * w.x + sY * w.y + sZ * w.z;
}

// ORM convention: R = ambient occlusion, G = roughness, B = metalness.
vec3 triplanarORM(int layer, vec3 worldPos, vec2 yProjXZ, vec3 w, float uvScale, vec2 dWdx, vec2 dWdy, vec3 dPdx, vec3 dPdy) {
  vec3 sX = w.x > 0.0 ? sampleHexArray(u_ormArray, worldPos.yz * uvScale, layer, dPdx.yz * uvScale, dPdy.yz * uvScale) : vec3(0.0);
  vec3 sY = w.y > 0.0 ? sampleHexArray(u_ormArray, alandMatUV(layer, yProjXZ) * uvScale, layer, alandMatD(layer, dWdx) * uvScale, alandMatD(layer, dWdy) * uvScale) : vec3(0.0);
  vec3 sZ = w.z > 0.0 ? sampleHexArray(u_ormArray, worldPos.xy * uvScale, layer, dPdx.xy * uvScale, dPdy.xy * uvScale) : vec3(0.0);
  return sX * w.x + sY * w.y + sZ * w.z;
}

// Triplanar normal in WORLD space, whiteout-style REORIENTED: each
// projection PERTURBS macroN with its tangent-plane components (swizzled
// per the projection's tangent plane: X-proj TS x,y → world Y,Z; Y-proj →
// world X,Z; Z-proj → world X,Y) while the out-of-surface component scales
// macroN's own axis, carrying its sign. A flat detail normal (0,0,1) makes
// every projection return macroN exactly, so the blend equals macroN for
// ANY projection weights — the weight sharpening can never collapse the
// result toward a cardinal axis on steep slopes (which used to read as a
// near-vertical wall normal: unlit/black faces in the 50-75° band).
// Perturbations are additive offsets (no per-projection renormalize);
// downstream normalizes once.
// Hex taps blend the encoded [0,1] normals linearly before decoding —
// valid because the offsets don't rotate the tangent frame.
vec3 triplanarNormalWorld(int layer, vec3 worldPos, vec2 yProjXZ, vec3 macroN, vec3 w, float uvScale, vec2 dWdx, vec2 dWdy, vec3 dPdx, vec3 dPdy) {
  vec3 nX = w.x > 0.0 ? sampleHexArray(u_normalArray, worldPos.yz * uvScale, layer, dPdx.yz * uvScale, dPdy.yz * uvScale) * 2.0 - 1.0 : vec3(0.0, 0.0, 1.0);
  vec3 nY = w.y > 0.0 ? sampleHexArray(u_normalArray, alandMatUV(layer, yProjXZ) * uvScale, layer, alandMatD(layer, dWdx) * uvScale, alandMatD(layer, dWdy) * uvScale) * 2.0 - 1.0 : vec3(0.0, 0.0, 1.0);
  vec3 nZ = w.z > 0.0 ? sampleHexArray(u_normalArray, worldPos.xy * uvScale, layer, dPdx.xy * uvScale, dPdy.xy * uvScale) * 2.0 - 1.0 : vec3(0.0, 0.0, 1.0);
  vec3 wX = vec3(abs(nX.z) * macroN.x, nX.x + macroN.y, nX.y + macroN.z);
  // On a trail's own material the tangent frame is the path's: nY.x runs along u, nY.y along v.
  vec2 pY = (g_ruOn && layer == g_ruMat) ? nY.x * g_ruU + nY.y * g_ruV : nY.xy;
  vec3 wY = vec3(pY.x + macroN.x, abs(nY.z) * macroN.y, pY.y + macroN.z);
  vec3 wZ = vec3(nZ.x + macroN.x, nZ.y + macroN.y, abs(nZ.z) * macroN.z);
  return wX * w.x + wY * w.y + wZ * w.z;
}

// PBR — Cook-Torrance microfacet specular with GGX (Trowbridge-Reitz)
// distribution, Smith-Schlick geometry, Schlick Fresnel. Energy-conserving
// against a Lambertian diffuse. Standard formulation; nothing exotic.
// metalness = 0 → dielectric (sand, dirt, grass, rock); F0 ≈ 0.04.
// metalness = 1 → conductor; F0 = albedo, diffuse cancels out.
vec3 ggxBRDF(vec3 N, vec3 V, vec3 L, vec3 albedo, float roughness, float metalness) {
  vec3 H = normalize(V + L);
  float NoL = max(dot(N, L), 0.0);
  float NoV = max(dot(N, V), 0.001);
  float NoH = max(dot(N, H), 0.0);
  float VoH = max(dot(V, H), 0.0);

  vec3 F0 = mix(vec3(g_dielectricF0), albedo, metalness);
  float alpha = roughness * roughness;
  float alpha2 = alpha * alpha;

  float denom = NoH * NoH * (alpha2 - 1.0) + 1.0;
  float D = alpha2 / (3.14159265 * denom * denom);

  float k = (roughness + 1.0) * (roughness + 1.0) / 8.0;
  float gV = NoV / (NoV * (1.0 - k) + k);
  float gL = NoL / (NoL * (1.0 - k) + k);
  float G = gV * gL;

  // Schlick Fresnel with a ROUGHNESS-DAMPED F90 (Sébastien Lagarde's
  // fresnelSchlickRoughness; the same substitution Filament and every IBL
  // implementation makes). Textbook Schlick pins F90 at 1.0, so F → 1.0 at
  // grazing incidence NO MATTER how rough the surface is — every dielectric
  // becomes a perfect mirror at the horizon. That is fine for a floor viewed
  // from standing height and badly wrong for terrain, because a landscape
  // view is almost ENTIRELY grazing angles: with a low sun, dirt and grass
  // picked up a full-strength white rim across every receding slope.
  //
  // f90 = max(1 - roughness, F0) says a rough surface has no mirror horizon:
  // at roughness 1 the term collapses to a constant F0 (no rim at all), at
  // roughness 0 it is bit-for-bit the classic Schlick above.
  //
  // This DOES depart from Three.js's direct-light F_Schlick, which keeps
  // f90 = 1. The divergence is deliberate and lives here only: object
  // materials are stock MeshStandardMaterial and stay the shared reference.
  // The physical justification is that a rough surface's microfacets shadow
  // each other at the horizon, which the Smith G above only partly captures.
  vec3 f90 = max(vec3(1.0 - roughness), F0);
  vec3 F = F0 + (f90 - F0) * pow(1.0 - VoH, 5.0);

  vec3 spec = (D * G * F) / max(4.0 * NoV * NoL, 0.001);
  vec3 kd = (1.0 - F) * (1.0 - metalness);
  vec3 diff = kd * albedo / 3.14159265;

  return (diff + spec) * NoL;
}

// ----- indirect specular: the sky, reflected ------------------------------
//
// Karis's analytic fit to the split-sum environment BRDF (SIGGRAPH 2013), transcribed
// from Three.js's DFGApprox in <bsdfs> — same reason the LTC block below is transcribed
// rather than #included: that chunk also declares BRDF_Lambert/BRDF_GGX and a
// PhysicalMaterial-shaped API that would collide with our hand-rolled pipeline.
//
// Returns (scale, bias) for F0: the reflectance integral over the hemisphere is
// F0 * fab.x + fab.y. The bias term is what carries the grazing-angle rim — it is
// nearly zero head-on and rises sharply toward the horizon, which is precisely the
// Fresnel behaviour a sky gives a surface and the thing this whole path exists for.
vec2 envDFGApprox(vec3 N, vec3 V, float roughness) {
  float dotNV = clamp(dot(N, V), 0.0, 1.0);
  const vec4 c0 = vec4(-1.0, -0.0275, -0.572,  0.022);
  const vec4 c1 = vec4( 1.0,  0.0425,  1.04,  -0.04);
  vec4 r = roughness * c0 + c1;
  float a004 = min(r.x * r.x, exp2(-9.28 * dotNV)) * r.x + r.y;
  return vec2(-1.04, 1.04) * a004 + r.zw;
}

// ----- rect-area lights (LTC) -------------------------------------------
//
// Area lights are NOT punctual: a rectangular panel is integrated analytically
// with Linearly Transformed Cosines (Heitz/Dupuy/Hill/Neubelt), the same method
// every stock Three.js material uses. The four functions below are transcribed
// VERBATIM from r173's lights_physical_pars_fragment — we can't #include that
// chunk because it also declares PhysicalMaterial/ReflectedLight/RE_Direct_*,
// which would collide with our hand-rolled ggxBRDF pipeline. The `ltc_1`/`ltc_2`
// BRDF lookup textures and the rectAreaLights[] uniform array come free from
// lights_pars_begin (already included) — but the A-Frame build does NOT populate
// the LTC textures, so src/js/vendor/rect-area-lights.js must be loaded before
// any RectAreaLight is created or these sample garbage.
//
// transpose() is the GLSL3 builtin; three r184 dropped its transposeMat3 helper from
// <common>, which this used to call. Rect area lights CANNOT cast shadows (a
// three.js engine limitation, not ours) — there is no shadow term below.
#if NUM_RECT_AREA_LIGHTS > 0
vec2 LTC_Uv(const in vec3 N, const in vec3 V, const in float roughness) {
  const float LUT_SIZE = 64.0;
  const float LUT_SCALE = (LUT_SIZE - 1.0) / LUT_SIZE;
  const float LUT_BIAS = 0.5 / LUT_SIZE;
  float dotNV = saturate(dot(N, V));
  vec2 uv = vec2(roughness, sqrt(1.0 - dotNV));
  uv = uv * LUT_SCALE + LUT_BIAS;
  return uv;
}

float LTC_ClippedSphereFormFactor(const in vec3 f) {
  float l = length(f);
  return max((l * l + f.z) / (l + 1.0), 0.0);
}

vec3 LTC_EdgeVectorFormFactor(const in vec3 v1, const in vec3 v2) {
  float x = dot(v1, v2);
  float y = abs(x);
  float a = 0.8543985 + (0.4965155 + 0.0145206 * y) * y;
  float b = 3.4175940 + (4.1616724 + y) * y;
  float v = a / b;
  float theta_sintheta = (x > 0.0) ? v : 0.5 * inversesqrt(max(1.0 - x * x, 1e-7)) - v;
  return cross(v1, v2) * theta_sintheta;
}

vec3 LTC_Evaluate(const in vec3 N, const in vec3 V, const in vec3 P, const in mat3 mInv, const in vec3 rectCoords[4]) {
  // bail if the point is behind the plane of the light (ccw winding ⇒ single-sided)
  vec3 v1 = rectCoords[1] - rectCoords[0];
  vec3 v2 = rectCoords[3] - rectCoords[0];
  vec3 lightNormal = cross(v1, v2);
  if (dot(lightNormal, P - rectCoords[0]) < 0.0) return vec3(0.0);

  vec3 T1, T2;
  T1 = normalize(V - N * dot(V, N));
  T2 = -cross(N, T1);

  mat3 mat = mInv * transpose(mat3(T1, T2, N));

  vec3 coords[4];
  coords[0] = mat * (rectCoords[0] - P);
  coords[1] = mat * (rectCoords[1] - P);
  coords[2] = mat * (rectCoords[2] - P);
  coords[3] = mat * (rectCoords[3] - P);

  coords[0] = normalize(coords[0]);
  coords[1] = normalize(coords[1]);
  coords[2] = normalize(coords[2]);
  coords[3] = normalize(coords[3]);

  vec3 vectorFormFactor = vec3(0.0);
  vectorFormFactor += LTC_EdgeVectorFormFactor(coords[0], coords[1]);
  vectorFormFactor += LTC_EdgeVectorFormFactor(coords[1], coords[2]);
  vectorFormFactor += LTC_EdgeVectorFormFactor(coords[2], coords[3]);
  vectorFormFactor += LTC_EdgeVectorFormFactor(coords[3], coords[0]);

  float result = LTC_ClippedSphereFormFactor(vectorFormFactor);
  return vec3(result);
}
#endif

// ----- material-height sampling + POM -----------------------------------
//
// Height for parallax-occlusion is sampled Y-projection only (the ground-
// facing direction). We don't run POM on the X/Z projections because (a) it
// quickly becomes incoherent across triplanar projections — different
// projections want different offset directions — and (b) cliffs are usually
// rendered far enough below the macro-normal threshold that they fall
// outside the close-distance POM window anyway. Cliffs end up sampling the
// material height map indirectly via the regular albedo/normal/ORM blend.

// Hex-tiled, same grid + hash as albedo/normal/ORM. If the height field
// kept plain sampling while the colour/normal break up the repeat, the POM
// displacement would tile on its own lattice and visibly disagree with the
// surface drawn over it. 3 taps per active channel per POM step.
float triplanarHeight(int layer, vec2 yProjXZ, float uvScale, vec2 dWdx, vec2 dWdy) {
  return sampleHexArray(u_heightArray, alandMatUV(layer, yProjXZ) * uvScale, layer, alandMatD(layer, dWdx) * uvScale, alandMatD(layer, dWdy) * uvScale).r;
}

// One slot's height-blend term: the material's own sampled height NORMALIZED to its
// measured range, or the neutral 0.5 for a material with no relief (strength 0) so it still
// competes fairly against a height-blended neighbour. Empty / zero-weight slots return 0 —
// they can't win the max and the caller masks them out.
//
// The normalization is the whole reason unequal coverage now blends by height at all.
// Candidates are `w_i + HB_S * h_i` over weights that sum to 1, so height can only reorder
// two materials if it spans a range comparable to the weight gap between them. A real height
// map does not: rock, sand and gravel all cluster around mid-grey and use maybe 0.3 of the
// byte range, so a 90/10 coverage split (gap 0.8) was arithmetically unreachable and the
// minority material went to EXACTLY zero — a plain cross-fade whatever heightBlend said.
// MaterialLibrary measures each map's 2%/98% span at atlas build and publishes (lo, gain) in
// matParams row 1; stretching by that gives every material the same authority regardless of
// how its author exposed it, and 90/10 now shows the minority's peaks poking through.
//
// `strength` still does NOT scale this term (it is not mix(0.5, h, strength), as it briefly
// was): it sets the WIDTH of the transition window instead, see hbDepth. Compressing the
// height signal AND keeping a fixed window is what made every value from 0.01 to 1.0 give
// the same knife edge.
float hbTerm(int layer, float strength, float w, float uvScale, vec2 worldXZ, vec2 dWdx, vec2 dWdy) {
  if (layer < 0 || w <= 0.001) return 0.0;
  if (strength < 0.001) return 0.5;
  vec4 hp = matParams2(layer);
  float h = triplanarHeight(layer, worldXZ, uvScale, dWdx, dWdy);
  return clamp((h - hp.r) * hp.g, 0.0, 1.0);
}

// Width of the height-blend keep-window, in weight units, from the strongest heightBlend
// present on the fragment.
//
// This is what makes heightBlend a real softness knob. The rule is
// w'_i = max(c_i - (max_j c_j - depth), 0): `depth` is how far below the leader a slot may
// fall and still contribute, so it IS the transition softness. It used to be a hard-coded
// 0.12 regardless of strength, which meant every value of heightBlend — 0.01 or 1.0 — gave
// the same knife edge, and only the amount of dither varied.
//
// depth >= HB_DEPTH_OFF spans the entire candidate range (weights are normalized to sum 1
// and the normalized height term adds at most HB_S, so no two candidates can differ by more
// than 1 + HB_S = 2.0), which culls nothing and leaves the plain linear cross-fade untouched.
// So strength 0 is now genuinely, arithmetically "off", and the caller skips the block.
//
// Reciprocal rather than a lerp between the two ends: the interesting depths all live down
// near HB_DEPTH_MIN (0.12 crisp, ~0.4 soft-but-visible, >1.6 off), so a linear ramp would
// spend almost its whole range in the dead zone — the 0.3 default would land at 1.44 and
// do nothing at all. HB_DEPTH_MIN/strength gives 1.0 -> 0.12, 0.3 -> 0.40, 0.1 -> 1.2,
// 0.06 -> off, which puts the usable range where the slider actually is.
const float HB_DEPTH_MIN = 0.12;   // strength 1: crisp interlock, cobbles poking through
const float HB_DEPTH_OFF = 2.0;    // wider than any possible spread => no-op
float hbDepth(float strength) {
  return min(HB_DEPTH_MIN / max(strength, 0.001), HB_DEPTH_OFF);
}

// Splat-weighted material height at a given world XZ. The POM ray-march hits
// this once per step. The slot arrays + derivatives match the dispatch site so
// the height agrees with what the surface samplers will see at the same XZ.
// Bounded by the materials actually present at this texel rather than by every
// material on the map, so the march got cheaper as the cap was lifted.
float sampleBlendedMaterialHeight(vec2 worldXZ, int ids[SPLAT_SLOTS], float wts[SPLAT_SLOTS],
                                  vec2 dWdx, vec2 dWdy) {
  float total = 0.0;
  float wsum  = 0.0;
  for (int i = 0; i < SPLAT_SLOTS; i++) {
    if (wts[i] <= 0.001) continue;
    total += triplanarHeight(ids[i], worldXZ, matParams(ids[i]).r, dWdx, dWdy) * wts[i];
    wsum  += wts[i];
  }
  return (wsum > 0.0) ? total / wsum : 1.0;
}

// Ray-march the splat-weighted material height field along the view ray
// (transformed into Y-projection tangent space) and return the world-XZ
// offset where the ray crosses the surface. 6-step linear search +
// 1-step lerp refinement; quality is OK for ~5cm depth.
//
// Result is faded by macroN.y (skip on cliffs) and by camera distance (POM
// taps don't resolve past the close ring). When both fades are zero, we
// fast-path return vec2(0) before sampling any heights.

// Parallax offset limiting: cap the lateral material-shift to the height-
// field depth. At grazing view angles the perspective term (1/depthRate)
// explodes toward ~20x the depth with the 0.05 floor, smearing the material
// by many texels — and because albedo/normal/ORM all sample at this same
// offset, that smear shows up as directional streaking in the surface, not
// just in the POM silhouette. Clamping length to u_pomDepth keeps the fake
// displacement to a believable ~45-degree-max shift.
vec2 limitParallax(vec2 off) {
  float m = length(off);
  return (m > u_pomDepth) ? off * (u_pomDepth / m) : off;
}

vec2 computeParallaxOffset(
  vec3 worldPos, vec3 macroN, int ids[SPLAT_SLOTS], float wts[SPLAT_SLOTS],
  vec3 cameraPos, vec2 dWdx, vec2 dWdy
){
  float groundness = smoothstep(0.4, 0.85, max(macroN.y, 0.0));
  if (groundness < 0.001) return vec2(0.0);

  float dist = distance(worldPos, cameraPos);
  float distFade = 1.0 - smoothstep(u_pomFadeStart, u_pomFadeEnd, dist);
  if (distFade < 0.001) return vec2(0.0);

  // Tangent-space view (Y projection): TS = (world.x, world.z, world.y), so
  // ray.ts = (ray.x, ray.z, ray.y). Surface normal is +Y (world); ray goes
  // INTO surface when ray.y is negative. Convert to positive "depth into".
  vec3 ray = normalize(worldPos - cameraPos);
  float depthRate = max(-ray.y, 0.05);    // clamp grazing angles
  vec2 perDepthXZ = vec2(ray.x, ray.z) / depthRate;

  // March from depth=0 (geometric surface, height=1) to depth=u_pomDepth
  // (deepest valley, height=0). Stop when ray depth exceeds (1 - h) at the
  // sampled XZ — that's the surface intersection.
  const int STEPS = 6;
  float layerStep = 1.0 / float(STEPS);
  float rayDepth   = 0.0;
  float prevRayDepth = 0.0;
  float prevH      = 1.0;
  vec2  prevOffset = vec2(0.0);
  for (int i = 0; i < STEPS; i++) {
    rayDepth += layerStep;
    vec2 offsetXZ = perDepthXZ * rayDepth * u_pomDepth;
    float h = sampleBlendedMaterialHeight(worldPos.xz + offsetXZ, ids, wts, dWdx, dWdy);
    if (rayDepth >= 1.0 - h) {
      // Linear interpolation between prev (above surface) and curr (below).
      // Solves for the parametric point where the two depth lines cross.
      float beforeGap = (1.0 - prevH) - prevRayDepth;       // > 0 (above)
      float afterGap  = rayDepth - (1.0 - h);               // > 0 (below)
      float t = beforeGap / (beforeGap + afterGap + 0.0001);
      vec2 refinedOffset = mix(prevOffset, offsetXZ, t);
      return limitParallax(refinedOffset) * groundness * distFade;
    }
    prevRayDepth = rayDepth;
    prevH        = h;
    prevOffset   = offsetXZ;
  }
  return limitParallax(perDepthXZ * u_pomDepth) * groundness * distFade;
}

// Macro normal from a 4-tap heightmap gradient on ONE LAYER of the tile height array.
// Stencil width: 2 texels each side (gradient spans 4 texels). Wider
// stencil averages over more 8-bit height steps to wash out quantization
// banding cheaply; the proper fix is a 16-bit heightmap decoder.
// worldSize is the world-space extent the heightmap covers (patch size for
// this-LOD, parent tile size for parent-LOD).
vec3 macroNormalFromHmap(float layer, vec2 local01, float worldSize) {
  float stencil = 2.0;
  vec2 uv = tileUV(local01, u_heightmapTexelSize);
  vec2 e = vec2(u_heightmapTexelSize * stencil, 0.0);
  // A central-difference stencil that runs off the tile edge used to be
  // clamp()ed back onto the edge texel — which silently HALVES the baseline
  // (the outer tap collapses onto the edge while worldStep still assumes the
  // full 2*stencil width), flattening the macro normal in a ~2-texel ring
  // around every tile and lighting it as a crease along tile seams. The
  // neighbour tile's data isn't bound here, so instead of clamping we REFLECT
  // the out-of-range tap across the center sample (h_outer = 2*h0 - h_inner):
  // a constant-slope extrapolation that preserves the full baseline, so the
  // gradient stays the true one-sided slope at the seam (no halving, no
  // crease). Same trick the SplatGPU border masks use.
  float h0 = tileHeight(layer, uv);
  vec2 uvL = uv - e.xy, uvR = uv + e.xy, uvD = uv - e.yx, uvU = uv + e.yx;
  float sL = tileHeight(layer, clamp(uvL, 0.0, 1.0));
  float sR = tileHeight(layer, clamp(uvR, 0.0, 1.0));
  float sD = tileHeight(layer, clamp(uvD, 0.0, 1.0));
  float sU = tileHeight(layer, clamp(uvU, 0.0, 1.0));
  float hL = (uvL.x < 0.0) ? (2.0 * h0 - sR) : sL;
  float hR = (uvR.x > 1.0) ? (2.0 * h0 - sL) : sR;
  float hD = (uvD.y < 0.0) ? (2.0 * h0 - sU) : sD;
  float hU = (uvU.y > 1.0) ? (2.0 * h0 - sD) : sU;
  // Edge-aligned texel pitch is worldSize/(N-1): one texel of UV offset
  // covers texelSize/(1-texelSize) of the tile's world extent.
  float worldStep = 2.0 * stencil * worldSize * u_heightmapTexelSize / (1.0 - u_heightmapTexelSize);
  return normalize(vec3(
    (hL - hR) * u_verticalScale,
    worldStep,
    (hD - hU) * u_verticalScale
  ));
}

// Seam-aware macro normal for the CURRENT tile. Reflect-extrapolation (above)
// preserves the gradient's baseline but extends each tile's OWN slope across
// the seam — any curvature across it makes the two sides light a ~2-texel band
// differently, and at coarse LODs (8-32 m texels) those bands read as the
// tile-grid seam lines. Real neighbour data IS bound, though: the PARENT tile
// covers this tile and its siblings continuously, and under the LOD-coherence
// invariant its coincident texels equal this tile's — so taps that fall off
// the tile sample the parent heightmap at the same WORLD position instead.
// Both sides of a seam then read the same parent data for their cross-border
// taps and the gradients agree (residual = this tile's odd-texel detail, one
// order quieter than the slope mismatch). Falls back to reflect when no
// DISTINCT parent is bound (sub-tile nodes and top-LOD/no-cache fallbacks bind
// this same tile as parent, where "parent" taps would re-read clamped self —
// the halved-baseline crease all over again). Parent-LOD normals keep the
// plain reflect path (no grandparent bound); their seams only show inside the
// morph band, one level sparser each ring.
float seamTap(vec2 tapLocal, float h0, float hInner, bool hasParent) {
  if (all(greaterThanEqual(tapLocal, vec2(0.0))) && all(lessThanEqual(tapLocal, vec2(1.0)))) {
    return tileHeight(u_heightLayers.x, tileUV(tapLocal, u_heightmapTexelSize));
  }
  if (hasParent) {
    vec2 wpos = u_tileOrigin + tapLocal * u_tileSize;
    vec2 pl = clamp((wpos - u_parentOrigin) / u_parentSize, 0.0, 1.0);
    return tileHeight(u_heightLayers.y, tileUV(pl, u_heightmapTexelSize));
  }
  return 2.0 * h0 - hInner;   // reflect: constant-slope extrapolation
}
vec3 macroNormalThisTile(vec2 local01) {
  float stencil = 2.0;
  // Tap offset in LOCAL [0,1] space: `stencil` texels of the remapped
  // texel-center range (see tileUV) span stencil*texel/(1-texel) of the tile.
  float eL = stencil * u_heightmapTexelSize / (1.0 - u_heightmapTexelSize);
  bool hasParent = u_parentSize > u_tileSize * 1.5;
  float h0 = tileHeight(u_heightLayers.x, tileUV(local01, u_heightmapTexelSize));
  vec2 tL = local01 - vec2(eL, 0.0), tR = local01 + vec2(eL, 0.0);
  vec2 tD = local01 - vec2(0.0, eL), tU = local01 + vec2(0.0, eL);
  // Inner samples double as the reflect partners (clamped inside the tile).
  float iL = tileHeight(u_heightLayers.x, tileUV(clamp(tL, 0.0, 1.0), u_heightmapTexelSize));
  float iR = tileHeight(u_heightLayers.x, tileUV(clamp(tR, 0.0, 1.0), u_heightmapTexelSize));
  float iD = tileHeight(u_heightLayers.x, tileUV(clamp(tD, 0.0, 1.0), u_heightmapTexelSize));
  float iU = tileHeight(u_heightLayers.x, tileUV(clamp(tU, 0.0, 1.0), u_heightmapTexelSize));
  float hL = seamTap(tL, h0, iR, hasParent);
  float hR = seamTap(tR, h0, iL, hasParent);
  float hD = seamTap(tD, h0, iU, hasParent);
  float hU = seamTap(tU, h0, iD, hasParent);
  float worldStep = 2.0 * stencil * u_tileSize * u_heightmapTexelSize / (1.0 - u_heightmapTexelSize);
  return normalize(vec3(
    (hL - hR) * u_verticalScale,
    worldStep,
    (hD - hU) * u_verticalScale
  ));
}

// Seam-aware macro normal for the PARENT heightmap — macroNormalThisTile's
// neighbour-data trick, one level up. The parent normal is blended in across
// EVERY morph band (and dominates on over-refined nodes, where morphT sits at
// 1 far beyond the node's own band), so its reflect-extrapolation creases
// painted a pale contour line along parent-tile edges, visible only in the
// narrow distance ring where the blend weight is high: approach and the
// quadtree reshuffles the node (line POPS out), recede and the weight/size
// fade it. Taps that run off the parent tile sample the GRANDPARENT (bound
// since the two-stage morph) at the same world position; reflect only when
// no DISTINCT grand is bound.
float seamTapParent(vec2 tapLocal, float h0, float hInner, bool hasGrand) {
  if (all(greaterThanEqual(tapLocal, vec2(0.0))) && all(lessThanEqual(tapLocal, vec2(1.0)))) {
    return tileHeight(u_heightLayers.y, tileUV(tapLocal, u_heightmapTexelSize));
  }
  if (hasGrand) {
    vec2 wpos = u_parentOrigin + tapLocal * u_parentSize;
    vec2 pl = clamp((wpos - u_grandOrigin) / u_grandSize, 0.0, 1.0);
    return tileHeight(u_heightLayers.z, tileUV(pl, u_heightmapTexelSize));
  }
  return 2.0 * h0 - hInner;   // reflect: constant-slope extrapolation
}
vec3 macroNormalParentTile(vec2 local01) {
  float stencil = 2.0;
  float eL = stencil * u_heightmapTexelSize / (1.0 - u_heightmapTexelSize);
  bool hasGrand = u_grandSize > u_parentSize * 1.5;
  float h0 = tileHeight(u_heightLayers.y, tileUV(local01, u_heightmapTexelSize));
  vec2 tL = local01 - vec2(eL, 0.0), tR = local01 + vec2(eL, 0.0);
  vec2 tD = local01 - vec2(0.0, eL), tU = local01 + vec2(0.0, eL);
  float iL = tileHeight(u_heightLayers.y, tileUV(clamp(tL, 0.0, 1.0), u_heightmapTexelSize));
  float iR = tileHeight(u_heightLayers.y, tileUV(clamp(tR, 0.0, 1.0), u_heightmapTexelSize));
  float iD = tileHeight(u_heightLayers.y, tileUV(clamp(tD, 0.0, 1.0), u_heightmapTexelSize));
  float iU = tileHeight(u_heightLayers.y, tileUV(clamp(tU, 0.0, 1.0), u_heightmapTexelSize));
  float hL = seamTapParent(tL, h0, iR, hasGrand);
  float hR = seamTapParent(tR, h0, iL, hasGrand);
  float hD = seamTapParent(tD, h0, iU, hasGrand);
  float hU = seamTapParent(tU, h0, iD, hasGrand);
  float worldStep = 2.0 * stencil * u_parentSize * u_heightmapTexelSize / (1.0 - u_heightmapTexelSize);
  return normalize(vec3(
    (hL - hR) * u_verticalScale,
    worldStep,
    (hD - hU) * u_verticalScale
  ));
}

// Blended macro normal: this-LOD and parent-LOD gradients mixed by morphT.
// Outside the morph zone (morphT = 0) only this-LOD contributes; inside,
// the lighting transitions smoothly to what the parent patch will render
// after the LOD swap.
vec3 macroNormalBlended(vec2 thisUV) {
  vec3 nThis = macroNormalThisTile(thisUV);
  vec2 parentUV = (v_worldXZ - u_parentOrigin) / u_parentSize;
  vec3 nParent = macroNormalParentTile(parentUV);
  // v_morphT is a CLAMPED LINEAR ramp: continuous but with slope kinks at
  // morphStart and morphEnd. Mixing two differing LOD gradients by it injects
  // those kinks into the normal direction, and a slope-discontinuity in a
  // normal field shows up as a sharp lit crease ring (debug view 2 — the line
  // along the LOD/morph band). Smoothstep makes the blend factor C1 (zero
  // derivative at both ends), so the macro normal eases between LODs with no
  // kink and the crease disappears. Geometry/height/splat still use the raw
  // linear v_morphT — this only smooths the lighting normal's crossfade.
  float nBlend = smoothstep(0.0, 1.0, v_morphT);
  vec3 n = normalize(mix(nThis, nParent, nBlend));
  // SECOND morph stage, mirroring the vertex shader's grandparent collapse.
  // Over-refined nodes (split reach = band + parent diagonal lands children
  // up to 2 lods finer than their distance wants) collapse their GEOMETRY to
  // the grandparent grid, but a one-stage normal still ends at the parent
  // heightmap — 2x too fine for that distance. The 2-texel stencil then
  // undersamples it: adjacent pixels tap texels far apart, and every
  // sub-texel camera shift resamples fresh gradient noise — the distant
  // shimmer/twitch (and, through slope-driven shading, material flips).
  // Blending on to the grandparent heightmap matches the taps' pitch to the
  // true LOD for the distance, and lights the patch exactly like the coarse
  // patch it swaps into.
  vec2 grandUV = (v_worldXZ - u_grandOrigin) / u_grandSize;
  vec3 nGrand = macroNormalFromHmap(u_heightLayers.z, grandUV, u_grandSize);
  float nBlend2 = smoothstep(0.0, 1.0, v_morphT2);
  return normalize(mix(n, nGrand, nBlend2));
}

// Triplanar emissive, LINEAR colour (0..1 per channel; the caller scales it to nits).
vec3 triplanarEmissive(int layer, vec3 worldPos, vec2 yProjXZ, vec3 w, float uvScale, vec2 dWdx, vec2 dWdy, vec3 dPdx, vec3 dPdy) {
  vec3 sX = sampleHexEmissive(worldPos.yz * uvScale, layer, dPdx.yz * uvScale, dPdy.yz * uvScale);
  vec3 sY = sampleHexEmissive(alandMatUV(layer, yProjXZ) * uvScale, layer, alandMatD(layer, dWdx) * uvScale, alandMatD(layer, dWdy) * uvScale);
  vec3 sZ = sampleHexEmissive(worldPos.xy * uvScale, layer, dPdx.xy * uvScale, dPdy.xy * uvScale);
  vec3 c = sX * w.x + sY * w.y + sZ * w.z;
  return pow(max(c, vec3(0.0)), vec3(2.2));
}

// One splat channel's contribution: hex-tiled triplanar albedo, normal, AND
// ORM, weighted by the channel weight and accumulated into the out params.
// All three maps share the same grid + hash so they stay coherent — if the
// albedo picks one offset and the normal another in the same fragment, the
// lighting disagrees with the colour and the trick breaks. yProjXZ is the
// world-XZ to sample the Y projection at (POM pre-offsets it; non-POM
// callers pass worldPos.xz).
void blendChannel(
  int layer, float weight, float uvScale, vec2 dWdx, vec2 dWdy, vec3 dPdx, vec3 dPdy,
  vec3 macroN, vec3 tpW, vec3 worldPos, vec2 yProjXZ,
  inout vec3 albedo, inout vec3 worldN, inout vec3 orm, inout vec3 avgAlbedo
){
  vec3 a = triplanarAlbedo(layer, worldPos, yProjXZ, tpW, uvScale, dWdx, dWdy, dPdx, dPdy);
  albedo += a * weight;
  // Layer average colour (top mip ≈ the whole texture box-filtered to one
  // texel; UV is irrelevant there). Used by the distance repeat fade. A material
  // with stochastic tiling off is a pattern meant to be SEEN repeating, so it
  // fades to itself (no fade): the mips already average it out at range.
  avgAlbedo += (matStochastic(layer) ? textureLod(u_albedoArray, vec3(0.5, 0.5, float(layer)), 16.0).rgb : a) * weight;
  worldN += triplanarNormalWorld(layer, worldPos, yProjXZ, macroN, tpW, uvScale, dWdx, dWdy, dPdx, dPdy) * weight;
  orm    += triplanarORM(layer, worldPos, yProjXZ, tpW, uvScale, dWdx, dWdy, dPdx, dPdy) * weight;
}

// Stand in for the three tone map when this draw is going into a render target. See
// u_offscreenTone. Both curves are transcribed from tonemapping_pars_fragment so a
// captured frame and the screen agree; drifting from that chunk is the one way this
// makes things worse than the bug it fixes.
vec3 alandRRTAndODTFit(vec3 v){
  vec3 a = v * (v + 0.0245786) - 0.000090537;
  vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return a / b;
}

vec3 alandOffscreenToneMap(vec3 color){
  float mode = u_offscreenTone.y;
  // On screen, or captured with tone mapping off. Either way, not ours to touch.
  if (mode < 0.5) return color;

  color *= u_offscreenTone.x;

  // MODE 3 - EXPOSURE ONLY, UNCLAMPED, NO CURVE. A consumer is capturing us linear and
  // will grade the result itself: a-water sets renderer.toneMapping to NoToneMapping around
  // its mirror and Snell-window targets (reflection-pass.js) for exactly that reason, then
  // applies its own ACES when it samples them. Our lux still has to be paid back or the
  // capture is ~55,000x hot, but applying a curve here would double-grade it, and clamping
  // would throw away the highlights the consumer is about to tone-map. So: exposure, nothing
  // else. This is the branch that stops a-water's underwater ceiling glowing.
  if (mode > 2.5) return color;

  // LinearToneMapping, and the fallback for the curves we do not transcribe (AgX,
  // Neutral, Cineon, Reinhard). A curve mismatch is a look difference; dropping the
  // exposure is four orders of magnitude, so the fallback still applies it.
  if (mode < 1.5) return clamp(color, 0.0, 1.0);

  // ACESFilmicToneMapping. The 0.6 is from three, not a fudge: it is where their fit
  // puts mid-grey.
  const mat3 ACESInputMat = mat3(
    vec3(0.59719, 0.07600, 0.02840),
    vec3(0.35458, 0.90834, 0.13383),
    vec3(0.04823, 0.01566, 0.83777));
  const mat3 ACESOutputMat = mat3(
    vec3( 1.60475, -0.10208, -0.00327),
    vec3(-0.53108,  1.10813, -0.07276),
    vec3(-0.07367, -0.00605,  1.07602));
  color /= 0.6;
  color = ACESInputMat * color;
  color = alandRRTAndODTFit(color);
  color = ACESOutputMat * color;
  return clamp(color, 0.0, 1.0);
}

void main() {
  // A sibling ocean's water-surface clip, FIRST so a cut fragment costs nothing
  // else — the splat resolve and POM below are the expensive part of this
  // shader. A uniform flag rather than a #define, so a viewer surfacing is a
  // value write and not a recompile of every patch. See u_waterClipOn.
  if (u_waterClipOn > 0.5 && v_worldPos.y > alandWaterFieldLevelAt(v_worldPos.xz)) {
    discard;
  }

  // This fragment's material slots, at TILE-local UV (node-local would be wrong on
  // sub-tile nodes, which render a sub-region of the tile's textures). Splat tiles
  // share the height tiles' resolution and edge-aligned bake, so the same
  // texel-center remap applies. resolveSplat does the 2x2 bilinear and the morph
  // toward the parent tile in one merge, both keyed by material id.
  vec2 localUV = (v_worldXZ - u_tileOrigin) / u_tileSize;
  vec2 splatParentUV = (v_worldXZ - u_parentOrigin) / u_parentSize;
  int   slotId[SPLAT_SLOTS];
  float slotW[SPLAT_SLOTS];
  resolveSplat(localUV, splatParentUV, v_morphT, slotId, slotW);

  // Macro normal from blended heightmaps, then triplanar weights derived
  // from it. Sharpened |macroN| keeps the projection blend tight enough
  // that nearly-horizontal cliff faces show the XY/YZ projection cleanly
  // instead of smearing across all three.
  vec3 macroN = macroNormalBlended(localUV);
  vec3 tpW = triplanarWeights(macroN);

  // World-XZ screen-space derivatives for the hex-tiled samplers, computed
  // here ONCE — dFdx/dFdy are undefined inside the non-uniform splat-channel
  // branches below. Each sampler scales these by its layer's uvScale to get
  // UV-space gradients for textureGrad.
  vec2 dWdx = dFdx(v_worldXZ);
  vec2 dWdy = dFdy(v_worldXZ);
  // Full 3D world-position derivatives for the X (world YZ) and Z (world XY)
  // triplanar projections' hex sampling. dWdx/dWdy above are dPdx.xz/dPdy.xz
  // (the Y projection's), kept separate so the POM-offset yProjXZ path is
  // unaffected.
  vec3 dPdx = dFdx(v_worldPos);
  vec3 dPdy = dFdy(v_worldPos);
  // A painted trail's own material samples in its path frame from here on (alandMatUV) —
  // set up before the height blend and POM, which sample material heights too.
  alandRoadUVSetup(v_worldXZ);

  // ---- Height-aware splat transitions --------------------------------------
  // A material that ships a height map fades by MATERIAL HEIGHT instead of a plain
  // cross-fade: inside the coverage blend zone the taller surface pokes through —
  // cobbles rise out of the dirt, mortar lines sink under it. Strength comes from
  // the material itself (paramsTex.g), which defaults to 0.3 when it has a height
  // map and 0 when it doesn't, so this turns itself on for the materials that can
  // actually do it. Standard height-blend-with-depth: candidate c_i = w_i + S·e_i;
  // keep w'_i = max(c_i − (max_j c_j − depth), 0), renormalize. e_i = the material
  // height for blended slots, neutral 0.5 otherwise (see hbTerm).
  // Runs BEFORE the POM march so parallax sees the same sharpened mix.
  //
  // `depth` is the softness, and it comes from the STRONGEST heightBlend on the
  // fragment (hbDepth). Taking the max rather than, say, the average means one crisp
  // material doesn't get softened by a smooth neighbour sharing the texel — the
  // sharper intent wins, which is what you want when a rock is meant to punch
  // through sand. At strength 0 the window is wider than any candidate spread, so
  // nothing is ever culled: hbMax <= 0 skips the block and the plain linear
  // cross-fade survives bit-exact, which is the case for every material with no
  // height map (and for every flat/constant height map, which MaterialLibrary now
  // reports as no height map at all — the scaffold placeholders are all flat 128,
  // and treating those as relief is what made transitions look binary).
  float hbMax = 0.0;
  for (int i = 0; i < SPLAT_SLOTS; i++) {
    if (slotW[i] > 0.001) hbMax = max(hbMax, matParams(slotId[i]).g);
  }
  float hbD = hbDepth(hbMax);     // transition softness: larger = mushier overlap
  if (hbMax > 0.001 && hbD < HB_DEPTH_OFF) {
    // Height term strength, in weight units per unit height. 1.0 puts the (now normalized,
    // full-range) height axis on exactly the same scale as the weight axis, which is what
    // makes the two ends Dante asked for fall out of one constant:
    //   sand 90 / rock 10 → rock wins where its height beats sand's by >0.8: its peaks;
    //   50 / 50           → a true interlock down the middle;
    //   sand 10 / rock 90 → sand survives only in the rock's grooves.
    // At the old 0.6 the height term could move a candidate by at most 0.6 against a weight
    // axis spanning 1.0, so any gap wider than 0.6 + hbD was unreachable no matter how much
    // relief the material had — the minority material's weight went to exactly zero.
    const float HB_S = 1.0;
    float cand[SPLAT_SLOTS];
    float hMax = -1e3;
    for (int i = 0; i < SPLAT_SLOTS; i++) {
      // Inactive slots can neither win the max nor keep weight.
      if (slotW[i] <= 0.001) { cand[i] = -1e3; continue; }
      vec4 mp = matParams(slotId[i]);
      cand[i] = slotW[i] + HB_S * hbTerm(slotId[i], mp.g, slotW[i], mp.r, v_worldXZ, dWdx, dWdy);
      hMax = max(hMax, cand[i]);
    }
    // Sharpened weights go to a temp first: the slot that won hMax always keeps
    // hbD, so hSum can't actually reach zero, but committing before the check
    // would turn any surprise into a fallback-coloured fragment.
    float sharp[SPLAT_SLOTS];
    float hSum = 0.0;
    for (int i = 0; i < SPLAT_SLOTS; i++) {
      sharp[i] = (slotW[i] > 0.001) ? max(cand[i] - (hMax - hbD), 0.0) : 0.0;
      hSum += sharp[i];
    }
    if (hSum > 0.0001) {
      for (int i = 0; i < SPLAT_SLOTS; i++) slotW[i] = sharp[i] / hSum;
    }
  }

  // Parallax-occlusion offset for the Y projection (ground-facing samples).
  // Ray-marches the splat-weighted material height field along the view ray
  // and returns the world-XZ offset where the ray hits the surface. Faded
  // out on cliffs (|macroN.y| low) and past u_pomFadeEnd. yProjXZ is what
  // every triplanar sampler uses for its Y-projection UV from here on.
  vec2 pomOffset = computeParallaxOffset(v_worldPos, macroN, slotId, slotW, u_cameraPos, dWdx, dWdy);
  vec2 yProjXZ   = v_worldPos.xz + pomOffset;

  // Splat-weighted triplanar blend across this texel's active materials. Detail
  // normal is accumulated in world space (triplanar already swizzled it), so no
  // separate TBN frame construction is needed. Albedo, normal, and ORM all
  // go through the same hex grid so they stay coherent per fragment.
  vec3 albedo = vec3(0.0);
  vec3 worldN = vec3(0.0);
  vec3 orm    = vec3(0.0);
  vec3 avgAlbedo = vec3(0.0);
  // Emitted light, in nits, splat-weighted like everything else. Only materials that HAVE an
  // emissive map (matParams3.a > 0) pay for the extra taps.
  vec3 emissive = vec3(0.0);
  bool any = false;
  float ruRestW = 0.0, ruRestScale = 0.0;   // a fading trail's world-tiled remainder (see below)
  for (int i = 0; i < SPLAT_SLOTS; i++) {
    if (slotW[i] <= 0.001) continue;
    float uvScaleI = matParams(slotId[i]).r;
    // ⚠ ONE blendChannel PER SLOT, AND IT MUST STAY ONE. blendChannel inlines nine-tap triplanar
    // lookups for three maps, and this loop is unrolled by most compilers (D3D's always, via
    // ANGLE) — so every extra call here costs eight copies of all that. Calling it twice or three
    // times in the loop for the trail fade made the program several times larger, and Firefox's
    // GPU process died compiling it. A painted trail fading back to world tiling takes its
    // path-aligned share HERE and its world-aligned remainder in ONE call after the loop.
    float wHere = slotW[i];
    if (g_ruOn && slotId[i] == g_ruMat && g_ruW < 0.999) { ruRestW += wHere * (1.0 - g_ruW); ruRestScale = uvScaleI; wHere *= g_ruW; }
    blendChannel(slotId[i], wHere, uvScaleI, dWdx, dWdy, dPdx, dPdy,
                 macroN, tpW, v_worldPos, yProjXZ, albedo, worldN, orm, avgAlbedo);
    vec4 ep = matParams3(slotId[i]);
    if (ep.a > 0.0) {
      emissive += triplanarEmissive(slotId[i], v_worldPos, yProjXZ, tpW, uvScaleI, dWdx, dWdy, dPdx, dPdy)
                  * ep.rgb * ep.a * slotW[i];
    }
    any = true;
  }
  if (ruRestW > 0.001) {
    // The world-tiled part of a painted trail that is fading out on a tight bend: the same
    // material, sampled the usual way (path frame off for this one call).
    g_ruOn = false;
    blendChannel(g_ruMat, ruRestW, ruRestScale, dWdx, dWdy, dPdx, dPdy,
                 macroN, tpW, v_worldPos, yProjXZ, albedo, worldN, orm, avgAlbedo);
    g_ruOn = true;
  }
  if (!any) {
    // No splat weights yet — fallback colour, no perturbation, dielectric.
    albedo = u_fallbackColor;
    worldN = macroN;
    orm    = vec3(1.0, 0.6, 0.0);
    avgAlbedo = u_fallbackColor;
  }

  // Distance-fade the detail-perturbed normal back toward pure macroN so
  // material detail dies out before mip aliasing kicks in and texture
  // repetition becomes visible.
  float distFromCam = distance(v_worldPos, u_cameraPos);
  float fadeT = smoothstep(u_detailFadeStart, u_detailFadeEnd, distFromCam);
  // Guard the detail normal: near-zero accumulations would normalize to
  // NaN, and a hostile detail-map texel can still push the perturbed normal
  // below the surface horizon — both read as black fragments on slopes.
  vec3 detailN = (dot(worldN, worldN) > 1e-6) ? normalize(worldN) : macroN;
  if (dot(detailN, macroN) < 0.0) detailN = macroN;
  vec3 N = normalize(mix(detailN, macroN, fadeT));

  // Repeat suppression: fade the albedo toward the splat-weighted material
  // average at range. Shape (macro normal), splat transitions, fog, and sun
  // still vary out there — only the tiled micro-pattern goes away.
  float repeatFade = smoothstep(u_repeatFadeStart, u_repeatFadeEnd, distFromCam);
  albedo = mix(albedo, avgAlbedo, repeatFade);

  // Wet ground (alandWetState). The albedo and the film's flattened normal go in BEFORE the
  // surface capture, so a-water's seabed and its reflections of the bank see wet ground too.
  // Nothing is counted twice: the water's absorption belongs to the water column, this to the
  // grains. Roughness and F0 are lit-path only and follow below.
  float wetDamp;
  float printSealDark = 0.0;   // a wet print on SEALED ground: darkens it too (below)
  float printDarkK = 0.0;      // a wet print's own darkening, on top of the wet look (below)
  vec4 wetS = alandWetState(v_worldPos, slotId, slotW, wetDamp);
  // FOOTPRINTS (ImpressionField: .r dent m, .g water a wet sole left, .b rim m). The print's
  // own slope bends the shading normal at the window's texel (1 cm near), so a sole's shape
  // (heel, ball, toes, tread, the heaped rim) reads in the light where the vertex dent is too
  // coarse to carry it; the slope is capped (~50 degrees) so a wall reads as a wall, not as
  // a black and a white band. The floor darkens a little (compacted), the rim lightens a
  // little (loose), and a wet print wets the ground with the bank's look: darker where
  // porous, glossy where sealed (wet stone).
  if (u_impressionOn > 0.5) {
    vec3 imp = alandImpression(v_worldXZ);
    if (imp.x + imp.y + imp.z > 0.0) {
      vec2 impUn = (v_worldXZ - u_impressionOrigin) / u_impressionExtent;
      float impE = alandImpInside(impUn) && alandImpFeather(impUn) > 0.5
        ? u_impressionExtent.x / u_fieldHRect[FH_IMP_NEAR].z
        : u_impressionFarExtent.x / u_fieldHRect[FH_IMP_FAR].z;
      vec2 impG = vec2(
        alandImpressionDrop(alandImpression(v_worldXZ + vec2(impE, 0.0))) - alandImpressionDrop(alandImpression(v_worldXZ - vec2(impE, 0.0))),
        alandImpressionDrop(alandImpression(v_worldXZ + vec2(0.0, impE))) - alandImpressionDrop(alandImpression(v_worldXZ - vec2(0.0, impE)))) / (2.0 * impE);
      float impGL = length(impG);
      if (impGL > 1.2) impG *= 1.2 / impGL;
      // the ground is y = -drop: its normal leans along +d(drop)/dx, +d(drop)/dz
      if (impGL > 1e-4) N = normalize(N + vec3(impG.x, 0.0, impG.y));
      albedo *= (1.0 - 0.12 * smoothstep(0.0, 0.05, imp.x)) * (1.0 + 0.06 * smoothstep(0.0, 0.01, imp.z));
      if (imp.y > 0.003) {
        float printWet = clamp(imp.y, 0.0, 1.0);
        if (u_wetOn < 0.5) wetS.y = alandPorosity(slotId, slotW);
        // A print is water soaked INTO the grain more than a film on it: it darkens far more than it
        // shines (David, 2026-11-27: "they have more reflection than a darkening effect"). A third of
        // a puddle's gloss, and its own darkening below.
        wetS.x = max(wetS.x, 0.35 * printWet);
        printDarkK = printWet;
        wetDamp = max(wetDamp, printWet);
        // A wet sole darkens stone and wood too, not only gloss it (David, 2026-11-27: dark
        // footprints on rock). Ground the wet look calls sealed (porosity 0) took the water
        // only as gloss; real rock drinks a little and goes visibly darker where a foot was.
        printSealDark = printWet * (1.0 - wetS.y);
      }
    }
  }
  if (wetDamp > 0.0) {
    float wp = wetDamp * wetS.y;
    albedo *= mix(1.0, u_wetLook.x, wp);
    float wLum = dot(albedo, vec3(0.2126, 0.7152, 0.0722));
    albedo = max(mix(vec3(wLum), albedo, 1.0 + u_wetLook.y * wp), 0.0);
    N = normalize(mix(N, macroN, wetS.z * u_wetLook.w));
  }
  if (printSealDark > 0.0) albedo *= mix(1.0, u_wetLook.x, 0.85 * printSealDark);
  if (printDarkK > 0.0) albedo *= mix(1.0, 0.8, printDarkK);

  // SURFACE CAPTURE returns HERE — the first point at which both albedo and N
  // are final, and before a single line of the PBR shading, the CSM lookups, the
  // tone map or the fog that the consumer does not want and would have to undo.
  // See the ALAND_SURFACE_CAPTURE banner at the top of this file.
#ifdef ALAND_SURFACE_CAPTURE
  fragColor       = vec4(albedo, 1.0);   // LINEAR, unlit — alpha 1 marks "ground here"
  gCaptureNormal  = vec4(N, 1.0);        // world space, the shading normal not the facet
  gCaptureDepth   = vec4(v_captureViewZ, 0.0, 0.0, 1.0);
  return;
#endif

  // PBR shading. AO modulates ambient; GGX BRDF for each scene light's
  // direct contribution. Roughness floor avoids the singularity at perfect
  // smoothness (which also gives chalky-shiny artifacts on materials whose
  // ORM is a placeholder).
  float ao        = orm.r;
  float roughness = max(orm.g, 0.05);
  float metalness = orm.b;
  // Wet gloss: a sealed surface (porosity 0) glosses with its wetness, a porous one only where
  // a film stands; under water there is no film. The film's F0 is water's, and submerged the
  // grain meets water rather than air (alandWetState).
  if (wetS.x > 0.0) {
    float gloss = mix(wetS.x, wetS.z, wetS.y) * (1.0 - wetS.w);
    roughness = mix(roughness, u_wetLook.z, gloss);
    g_dielectricF0 = mix(mix(0.04, 0.02, wetS.z), 0.004, wetS.w);
  }

  vec3 V = normalize(u_cameraPos - v_worldPos);
  vec3 dbgShimmer = vec3(0.0);   // debug view 12; set in the sun loop
  vec3 dbgShimmerFactors = vec3(0.0);   // debug view 13

  // Three.js puts light directions in VIEW space (transformDirection by
  // viewMatrix in WebGLLights.uploadLight). Our shading is in WORLD space
  // (v_worldPos, world-space N from triplanar), so we rotate each light's
  // direction back: world = (viewMatrix^T) * view. viewMatrix is pure
  // rotation+translation, so the transpose of its 3×3 rotation IS the
  // inverse for direction vectors. One mat3 build per fragment, reused
  // across every light loop.
  mat3 invViewRot = transpose(mat3(viewMatrix));

  // Baked lighting. One texture fetch pair, gated on u_lightBake so an unbaked
  // world pays nothing. skyOcc is the ONE occlusion the sky terms take (dome
  // visibility, multi-bounce compensated); bakedIrr is the extra irradiance the
  // runtime cannot produce (see the uniform block).
  vec3  skyOcc = vec3(1.0);
  vec3  bakedIrr = vec3(0.0);
  // Also read out for sunGroundBounce below. The defaults are the "fully open sky"
  // value (LightReader.DEFAULT_OPEN), which drives the bounce term to zero on its own —
  // so an unbaked world needs no separate gate for it.
  vec3  bentN = vec3(0.0, 1.0, 0.0);
  float skyVis = 1.0;
  if (u_lightBake > 0.5) {
    vec2 lightUV = (v_worldXZ - u_lightOrigin) / u_lightExtent;
    vec4 lm = texture(u_lightArray, vec3(lightUV, LIGHT_LAYER_OCCLUSION));
    // lm.r (contact AO) and lm.a (sky visibility) are the SAME cosine-hemisphere ray
    // fan — lm.r is that fan with the far hits forgiven, so it is a STRICT SUBSET of
    // lm.a's occluders. Multiplying both squares the occlusion, and squared occlusion
    // in a basin (where the ambient IS the only light) is the black hole this used to
    // paint. lm.a already counts the contact hits: it is the whole answer for the dome,
    // and lm.r stays out of the ambient term entirely. orm.r — the material's own
    // micro-AO, which the bake knows nothing about — still applies.
    skyOcc = skyMultiBounce(lm.a, albedo);
    // sqrt-encoded: square it back, scale by the range the bake wrote with.
    vec3 gi = texture(u_lightArray, vec3(lightUV, LIGHT_LAYER_GI)).rgb;
    bakedIrr = gi * gi * u_lightRange;
    // Bent normal: XZ arrive signed (LightTileExport.sn8), Y is reconstructed rather
    // than stored — it is a unit vector and a bent normal can never point INTO the
    // surface, so the positive root is the only candidate and the third byte is free.
    vec2 bxz = lm.gb * 2.0 - 1.0;
    bentN  = vec3(bxz.x, sqrt(max(1.0 - dot(bxz, bxz), 0.0)), bxz.y);
    skyVis = lm.a;
  }

  // a-starry-sky's clouds over this point (its world lighting; TerrainMaterial compiles this in
  // when the sky is there). x is how much of the sky's directional light gets through, applied
  // in the light loop below. The sky terms take one of two answers, because they come from two
  // different kinds of source:
  //   cloudSkyAbs  for the hemisphere/ambient lights, which a-starry-sky fills from its CLEAR
  //                sky tables and which know nothing about clouds: the full dimming under a deck.
  //   cloudSkyRel  for the captured dome, which already HAS the clouds in it on average: only
  //                this spot against the deck as a whole, or an even overcast is counted twice.
  // Neither touches skyVis itself, which also drives the ground bounce (1 - skyVis).
  vec3  starryCloud = vec3(1.0);
  float cloudSkyAbs = 1.0;
  float cloudSkyRel = 1.0;
  #ifdef ALAND_STARRY_CLOUD_SHADOW
    starryCloud = starryCloudDominantShadow(v_worldPos);
    cloudSkyAbs = starryCloudSkyVisibilityFrom(starryCloud);
    cloudSkyRel = starryCloudSkyContrastFrom(starryCloud);
  #endif

  // Ambient/hemisphere light colors are IRRADIANCE; the Lambertian surface
  // response is albedo/PI (BRDF_Lambert — what every stock Three.js material
  // applies in RE_IndirectDiffuse). Multiplying irradiance by bare albedo
  // overshoots by PI (~3.14x). a-starry-sky calibrates its HDR intensities
  // against stock materials, so without the 1/PI the terrain looks fine at
  // noon (sun-dominated; our direct GGX path already has the 1/PI) but blows
  // out to white at dusk/dawn when the bright-sky ambient fill takes over.
  //
  // The baked irradiance rides the SAME Lambert response — it is irradiance in
  // the same physical units (lux), so it goes through albedo/PI exactly like
  // the sky's, and is NOT occluded by ao/skyOcc: the bake already traced its
  // own visibility, and occluding it twice would darken the very shadows it
  // just drew correctly.
  // ONE SKY, COUNTED ONCE. The scene describes its sky's diffuse irradiance twice over: as
  // the captured dome (the textureCubeUV sample below) and as whatever analytic stand-in the
  // scene author mounted for it — an AmbientLight in a compiled build, or a-starry-sky's
  // three HemisphereLights, which ARE its SH ambient probe and nothing else. Those are two
  // representations of the same physical quantity, and for a while we added both: ~0.675 of
  // analytic sky on top of the captured one, a deliberate over-count taken when the world had
  // no sun and no horizon shadow and simply needed the light. Both of those exist now, so the
  // over-count is no longer paying for anything — it is just wrong, and it reads as washed-out
  // ambient with no shape to it.
  //
  // The rule, with no tuning constant in it: WHEN THERE IS AN ENVIRONMENT, THE ENVIRONMENT IS
  // THE SKY. It is the better of the two by every measure — a real prefiltered dome sampled
  // along the actual normal, rather than three axes of blend — so the analytic term stands
  // down to zero and is kept only for scenes with no environment at all.
  //
  // bakedIrr is NOT scaled by this: it is bounce from the placed lights, not sky, and no
  // environment ever contains it.
  float analyticSky = 1.0;
  #ifdef ENVMAP_TYPE_CUBE_UV
    analyticSky = (u_envOn > 0.5) ? 0.0 : 1.0;
  #endif

  vec3 lit = ambientLightColor * RECIPROCAL_PI * ao * skyOcc * albedo * analyticSky * cloudSkyAbs
           + bakedIrr * RECIPROCAL_PI * albedo;

  // The sky's DIFFUSE half — the same dome the reflection below samples, read at roughness
  // 1.0, which is the mip PMREM prefiltered to be exactly an irradiance map. Occluded by
  // ao * skyOcc like every other sky term here: skyOcc (multi-bounce compensated), not the
  // raw skyVis the specular takes, because this IS the diffuse argument that fit is for.
  //
  // ⚠ THE PI CANCELS — written out because the cancellation is the easy thing to "fix" back
  // into a bug. three's getIBLIrradiance returns PI * textureCubeUV(env, N, 1.0), and
  // RE_IndirectDiffuse then applies BRDF_Lambert = albedo * RECIPROCAL_PI, so the correct
  // pair is (PI * sample) * RECIPROCAL_PI * albedo, i.e. sample * albedo. The missing
  // RECIPROCAL_PI here is NOT the one the ambient term above needs; it is that same Lambert
  // response with its own PI already divided out. Adding a 1/PI would under-light by 3.14x.
  #ifdef ENVMAP_TYPE_CUBE_UV
    if (u_envOn > 0.5) {
      lit += alandEnvAt(N, 1.0).rgb * u_envScale * ao * skyOcc * albedo * cloudSkyRel;
    }
  #endif

  // Three.js's unroll preprocessor:
  //   (a) requires the loop variable named literally `i`,
  //   (b) substitutes NUM_DIR_LIGHTS → a digit before unrolling, so the
  //       loop is always fully unrolled,
  //   (c) only rewrites `[i]` and `UNROLLED_LOOP_INDEX` per iteration; bare
  //       `i` outside an index is left as an undefined identifier, so we
  //       use `#if UNROLLED_LOOP_INDEX < N` for any per-iteration logic
  //       instead of `if (i < N)`,
  //   (d) emits the loop body N times in the SAME block scope (no inner
  //       braces wrapping each iteration), so locals declared inside the
  //       loop collide across iterations. The cure that Three.js's own
  //       lighting code uses: declare locals OUTSIDE the loop and reassign
  //       inside.
  #if NUM_DIR_LIGHTS > 0
    // The sibling ocean's caustics on the sun's light while the viewer is under its surface
    // (1.0 everywhere else), and the sun reflected off its water onto what faces it from above
    // (0 everywhere else). See @aland-caustics-begin.
    vec3 sunCaustic = alandCausticUnder(v_worldPos);
    vec3 sunShimmer = alandShimmer(v_worldPos, N);
    dbgShimmer = sunShimmer;
    dbgShimmerFactors = g_shimmerFactors;
    DirectionalLight dl;
    vec3 dirL;
    vec3 dlColor;
    float dirShadow;
    #if defined(USE_SHADOWMAP) && NUM_DIR_LIGHT_SHADOWS > 0
      DirectionalLightShadow ds;
    #endif
    #pragma unroll_loop_start
    for (int i = 0; i < NUM_DIR_LIGHTS; i++) {
      dl = directionalLights[i];
      // Three.js's directionalLights[i].direction is ALREADY the direction
      // toward the light (computed as lightPos - targetPos, view-space), and
      // Three's own BRDF uses it directly as L in dot(N, L) with no negation.
      // We only rotate it view->world here. (The earlier negation flipped L
      // away from the sun, which zeroed direct sunlight on up-facing terrain
      // and left it lit by ambient/hemisphere fill only — dim and stepped.)
      dirL = invViewRot * dl.direction;
      // THE SUN'S MAGNITUDE, BUT NOT ITS DIRECTION. Index 0 only, and only when a-land has a
      // photometric answer for it: dl.color then carries a-starry-sky's own tuned intensity,
      // which is a few units against a fixed exposure, while everything else in this shader
      // (the baked bounce at u_lightRange lux, every authored lamp in candela) is already SI.
      // Substituting here rather than writing the sibling's light object is deliberate —
      // a-water reads that same object behind a tone curve it cannot expose-compensate.
      dlColor = dl.color;
      #if UNROLLED_LOOP_INDEX == 0
        if (u_sunLuxOn > 0.5) dlColor = u_sunLuxRGB;
      #endif
      dirShadow = 1.0;
      #if defined(USE_SHADOWMAP) && UNROLLED_LOOP_INDEX < NUM_DIR_LIGHT_SHADOWS
        ds = directionalLightShadows[i];
        // r173 getShadow signature carries shadowIntensity (the struct field
        // exists on every *LightShadow). This branch never compiled before the
        // editor enabled shadow maps, hiding the missing argument.
        dirShadow = getShadow(directionalShadowMap[i], ds.shadowMapSize, ds.shadowIntensity, ds.shadowBias, ds.shadowRadius, vDirectionalShadowCoord[i]);
      #endif
      // Terrain self-shadowing, from the horizon map. This MULTIPLIES the shadow
      // map rather than replacing it, because the two cover disjoint casters: the
      // shadow map carries objects (which the heightfield knows nothing about),
      // the horizon carries the land itself (which never rasterizes into a
      // cascade). Applied to every directional light, not just index 0 — a moon
      // is occluded by a ridge exactly like a sun is.
      #if UNROLLED_LOOP_INDEX == 0
        if (u_debugView == 15 || u_debugView == 16) g_dbgSun = vec4(horizonShadow(v_worldXZ, dirL), sunObjectShadow(v_worldPos), 1.0, dirShadow);
      #endif
      dirShadow *= horizonShadow(v_worldXZ, dirL);
      // Objects' sun shadow, from the EVSM cascades. Index 0 ONLY: the cascades were fitted
      // to ONE light direction (the sun's), so applying them to a second directional light —
      // a moon on the other side of the sky — would paint that light with the sun's shadows.
      // The horizon term above has no such limit; it is evaluated from each light's own
      // direction, which is why it sits outside this guard.
      #if UNROLLED_LOOP_INDEX == 0
        dirShadow *= sunObjectShadow(v_worldPos);
        dlColor *= sunCaustic;
      #endif
      // The clouds, on the sky's own light only (whichever index it landed at), and on dlColor
      // rather than dirShadow: under a cloud's shadow the ground around this point is shaded
      // too, so the shimmer and the ground bounce below lose the light with it.
      #ifdef ALAND_STARRY_CLOUD_SHADOW
        if (dot(dirL, starryLightDirectionWorld) > 0.9999) dlColor *= starryCloud.x;
        if (dot(dirL, starryLightDirectionWorld) > 0.9999) g_dbgSun.z = starryCloud.x;
      #endif
      lit += ggxBRDF(N, V, dirL, albedo, roughness, metalness) * dlColor * dirShadow;
      #if UNROLLED_LOOP_INDEX == 0
        // Water glow: diffuse only, and NOT under this point's own sun shadow (it comes off the
        // water; the water's own shadowing is inside alandShimmer).
        lit += (1.0 - metalness) * albedo * RECIPROCAL_PI * sunShimmer * dlColor;
      #endif
      // Ground bounce off THIS light. Inside the loop so a moon fills a valley the same
      // way a sun does, and outside every shadow term above on purpose (see the function).
      // albedo appears twice by construction: once as the ground's tint on the way out,
      // once as this surface's own Lambert response on the way in — which is why a
      // red-rock canyon glows red rather than grey.
      lit += sunGroundBounce(dirL, dlColor, albedo, bentN, skyVis) * RECIPROCAL_PI * albedo;
    }
    #pragma unroll_loop_end
  #endif

  // Hemisphere lights: sky/ground colour blend driven by surface-normal
  // alignment with the hemisphere axis. a-starry-sky adds three of these
  // (its SH ambient probe), so we have to honour them or the scene goes
  // black at night. Same declare-outside-reassign-inside pattern.
  #if NUM_HEMI_LIGHTS > 0
    HemisphereLight hl;
    vec3 hemiDir;
    float hemiBlend;
    vec3 hemiContrib;
    #pragma unroll_loop_start
    for (int i = 0; i < NUM_HEMI_LIGHTS; i++) {
      hl = hemisphereLights[i];
      hemiDir = invViewRot * hl.direction;
      hemiBlend = 0.5 * dot(N, hemiDir) + 0.5;
      hemiContrib = mix(hl.groundColor, hl.skyColor, hemiBlend);
      // Same dome, same occlusion: a-starry-sky's hemisphere lights ARE its sky
      // irradiance, so a point that cannot see the sky must not receive them either.
      // (Without skyOcc here the ambient went dark and the hemi fill stayed full
      // brightness, which is how a pit ended up lit by nothing but the ground colour.)
      //
      // ...and being its sky irradiance is exactly why analyticSky zeroes them the moment a
      // captured dome is bound: same quantity, better measurement, count it once. See the
      // note above the `lit` assignment.
      lit += hemiContrib * RECIPROCAL_PI * ao * skyOcc * albedo * analyticSky * cloudSkyAbs;
    }
    #pragma unroll_loop_end
  #endif

  // Punctual lights (the lighting chunk's placed point/spot lights, plus any
  // scene torches). Positions arrive in VIEW space (WebGLLights), our BRDF is
  // world-space, so distances/angles are measured view-side (lengths are
  // rotation-invariant) and only the final L rotates back through invViewRot.
  // Intensity is candela with decay 2 (r155+ physical units — see core/lights);
  // getDistanceAttenuation/getSpotAttenuation come from lights_pars_begin, so
  // falloff matches every stock material by construction. Same unroll rules as
  // the directional loop above: locals outside, literal `i`, UNROLLED_LOOP_INDEX
  // for per-iteration guards.
  #if NUM_POINT_LIGHTS > 0 || NUM_SPOT_LIGHTS > 0 || NUM_RECT_AREA_LIGHTS > 0
    vec3 punctualViewPos = (viewMatrix * vec4(v_worldPos, 1.0)).xyz;
  #endif

  #if NUM_POINT_LIGHTS > 0
    PointLight pl;
    vec3 plVec;
    float plDist;
    vec3 plL;
    float plAtt;
    float plShadow;
    #if defined(USE_SHADOWMAP) && NUM_POINT_LIGHT_SHADOWS > 0
      PointLightShadow pls;
    #endif
    #pragma unroll_loop_start
    for (int i = 0; i < NUM_POINT_LIGHTS; i++) {
      pl = pointLights[i];
      plVec = pl.position - punctualViewPos;
      plDist = length(plVec);
      plL = invViewRot * (plVec / plDist);
      plAtt = getDistanceAttenuation(plDist, pl.distance, pl.decay);
      plShadow = 1.0;
      #if defined(USE_SHADOWMAP) && UNROLLED_LOOP_INDEX < NUM_POINT_LIGHT_SHADOWS
        pls = pointLightShadows[i];
        plShadow = getPointShadow(pointShadowMap[i], pls.shadowMapSize, pls.shadowIntensity, pls.shadowBias, pls.shadowRadius, vPointShadowCoord[i], pls.shadowCameraNear, pls.shadowCameraFar);
      #endif
      lit += ggxBRDF(N, V, plL, albedo, roughness, metalness) * pl.color * plAtt * plShadow;
    }
    #pragma unroll_loop_end
  #endif

  // Spot lights, with cookie (light.map) support. Three.js orders the
  // spotLights array [shadows+maps, shadows-only, maps-only, plain] and the
  // vSpotLightCoord/spotLightMap arrays are indexed through the
  // SPOT_LIGHT_MAP_INDEX define dance below — transcribed VERBATIM from the
  // deployed r173 lights_fragment_begin (super-three, aframe 1.7.0), which is
  // proven to survive the unroller. vSpotLightCoord exists whenever
  // NUM_SPOT_LIGHT_COORDS > 0 (cookies work without shadow maps).
  #if NUM_SPOT_LIGHTS > 0
    SpotLight sl;
    vec3 slVec;
    float slDist;
    vec3 slL;
    float slAtt;
    float slShadow;
    vec3 slColor;
    vec3 slCoord;
    #if defined(USE_SHADOWMAP) && NUM_SPOT_LIGHT_SHADOWS > 0
      SpotLightShadow sls;
    #endif
    #pragma unroll_loop_start
    for (int i = 0; i < NUM_SPOT_LIGHTS; i++) {
      sl = spotLights[i];
      slVec = sl.position - punctualViewPos;
      slDist = length(slVec);
      slAtt = getSpotAttenuation(sl.coneCos, sl.penumbraCos, dot(slVec / slDist, sl.direction))
            * getDistanceAttenuation(slDist, sl.distance, sl.decay);
      slL = invViewRot * (slVec / slDist);
      slColor = sl.color;
      #if (UNROLLED_LOOP_INDEX < NUM_SPOT_LIGHT_SHADOWS_WITH_MAPS)
        #define SPOT_LIGHT_MAP_INDEX UNROLLED_LOOP_INDEX
      #elif (UNROLLED_LOOP_INDEX < NUM_SPOT_LIGHT_SHADOWS)
        #define SPOT_LIGHT_MAP_INDEX NUM_SPOT_LIGHT_MAPS
      #else
        #define SPOT_LIGHT_MAP_INDEX (UNROLLED_LOOP_INDEX - NUM_SPOT_LIGHT_SHADOWS + NUM_SPOT_LIGHT_SHADOWS_WITH_MAPS)
      #endif
      #if (SPOT_LIGHT_MAP_INDEX < NUM_SPOT_LIGHT_MAPS)
        slCoord = vSpotLightCoord[i].xyz / vSpotLightCoord[i].w;
        if (all(lessThan(abs(slCoord * 2. - 1.), vec3(1.0)))) {
          slColor *= texture2D(spotLightMap[SPOT_LIGHT_MAP_INDEX], slCoord.xy).rgb;
        }
      #endif
      #undef SPOT_LIGHT_MAP_INDEX
      slShadow = 1.0;
      #if defined(USE_SHADOWMAP) && UNROLLED_LOOP_INDEX < NUM_SPOT_LIGHT_SHADOWS
        sls = spotLightShadows[i];
        slShadow = getShadow(spotShadowMap[i], sls.shadowMapSize, sls.shadowIntensity, sls.shadowBias, sls.shadowRadius, vSpotLightCoord[i]);
      #endif
      lit += ggxBRDF(N, V, slL, albedo, roughness, metalness) * slColor * slAtt * slShadow;
    }
    #pragma unroll_loop_end
  #endif

  // Rect-area lights (the lighting chunk's 'area' kind — a real emissive panel,
  // not a point stand-in). LTC works entirely in VIEW space, which is also the
  // space WebGLLights hands us rectAreaLights[i].position/halfWidth/halfHeight
  // in — so unlike the punctual loops above, nothing rotates back through
  // invViewRot; we push N into view space instead and stay there. The camera
  // sits at the origin in view space, hence viewDir = normalize(-viewPos).
  //
  // Intensity is nits (cd/m²) — RectAreaLight's r155+ physical unit — and the
  // panel is SINGLE-SIDED: it emits along its local -Z (LTC_Evaluate returns 0
  // behind the plane), which is why LightInstancer builds the light's basis so
  // that -Z == the authored aim direction. No shadow term: RectAreaLight cannot
  // cast shadows in three.js.
  //
  // Same unroll rules as the loops above: locals declared outside, literal `i`.
  #if NUM_RECT_AREA_LIGHTS > 0
    RectAreaLight ral;
    vec3 ralN = normalize(mat3(viewMatrix) * N);
    vec3 ralV = normalize(-punctualViewPos);
    vec3 ralSpecColor = mix(vec3(g_dielectricF0), albedo, metalness);
    vec3 ralDiffColor = albedo * (1.0 - metalness);
    vec3 ralCoords[4];
    vec2 ralUv;
    vec4 ralT1;
    vec4 ralT2;
    mat3 ralMInv;
    vec3 ralFresnel;
    #pragma unroll_loop_start
    for (int i = 0; i < NUM_RECT_AREA_LIGHTS; i++) {
      ral = rectAreaLights[i];
      // counterclockwise winding — must match three's, or the single-sided test flips
      ralCoords[0] = ral.position + ral.halfWidth - ral.halfHeight;
      ralCoords[1] = ral.position - ral.halfWidth - ral.halfHeight;
      ralCoords[2] = ral.position - ral.halfWidth + ral.halfHeight;
      ralCoords[3] = ral.position + ral.halfWidth + ral.halfHeight;
      ralUv = LTC_Uv(ralN, ralV, roughness);
      ralT1 = alandFieldF(FF_LTC1, ralUv);
      ralT2 = alandFieldF(FF_LTC2, ralUv);
      ralMInv = mat3(vec3(ralT1.x, 0, ralT1.y), vec3(0, 1, 0), vec3(ralT1.z, 0, ralT1.w));
      // LTC Fresnel approximation (Stephen Hill)
      ralFresnel = ralSpecColor * ralT2.x + (vec3(1.0) - ralSpecColor) * ralT2.y;
      lit += ral.color * ralFresnel * LTC_Evaluate(ralN, ralV, punctualViewPos, ralMInv, ralCoords);
      lit += ral.color * ralDiffColor * LTC_Evaluate(ralN, ralV, punctualViewPos, mat3(1.0), ralCoords);
    }
    #pragma unroll_loop_end
  #endif

  // INDIRECT SPECULAR — the sky, reflected. The last light term, and the one that was
  // missing entirely: with no environment map anywhere in an a-land scene, every surface
  // was diffuse ambient plus analytic sun highlights, so nothing ever caught the sky.
  // That is the Fresnel you actually notice outdoors — the sheen along a receding slope,
  // the brightening of wet ground toward the horizon — and it lives here, in the indirect
  // term, not in the direct one.
  //
  // Split-sum: prefiltered radiance from the PMREM atlas at this roughness, times the
  // analytic environment BRDF. Occluded because a reflection of the sky is still the sky —
  // a pit that cannot SEE the dome must not reflect it either.
  //
  // Occluded by the RAW skyVis, not by skyOcc. skyOcc is that same visibility run through
  // the multi-bounce fit, which puts back the light the surrounding walls bounce into a
  // pocket — a DIFFUSE argument. Interreflected light arrives from every direction at once
  // and does not survive as a reflection, so boosting the specular by it would brighten
  // exactly the enclosed places a reflection should be dimmest. reflect(-V, N) because
  // reflect() wants the incident ray (eye toward surface) and V points the other way.
  #ifdef ENVMAP_TYPE_CUBE_UV
    if (u_envOn > 0.5) {
      vec3 envF0 = mix(vec3(g_dielectricF0), albedo, metalness);
      vec2 envAB = envDFGApprox(N, V, roughness);
      vec3 envPre = alandEnvAt(reflect(-V, N), roughness).rgb * u_envScale;
      lit += envPre * (envF0 * envAB.x + envAB.y) * skyVis * ao * cloudSkyRel;
    }
  #endif

  // Tone-map the HDR lighting result. a-starry-sky drives the scene lights
  // with physically-scaled HDR intensities (the sun is hundreds of "intensity"
  // units), expecting the renderer's tone mapping to compress them into the
  // displayable [0,1] range — every stock material does this via the
  // toneMapping() function Three.js auto-injects into the fragment prefix.
  // Our ShaderMaterial has to opt in by calling it. Guarded by TONE_MAPPING
  // (defined only when renderer.toneMapping != NoToneMapping, which is also
  // the only time toneMapping()/toneMappingExposure are injected) so the
  // shader still links under NoToneMapping.
  //
  // Clamp negatives first: at twilight the sky lib's directional/ambient
  // light-colour fit can drive a channel slightly below zero; without this it
  // survives the frame-buffer clamp as a saturated magenta cast on the
  // terrain once the sun drops below the horizon.
  //
  // EMISSIVE goes in here: after every lighting term (a glowing surface is not shadowed,
  // occluded or wetted), before aerial perspective and the tone map (it still fogs and is
  // exposed like everything else). `lit` is luminance with the sun in lux, so nits add as is.
  lit += emissive;
  lit = max(lit, 0.0);

  // AERIAL PERSPECTIVE, IN LINEAR, BEFORE THE CURVE.
  //
  // a-starry-sky composites aerial perspective here now, not in fog_fragment, because three's
  // chunk order runs fog after both the tone map and the colourspace encode — too late to add
  // physical radiance to anything. It patches <tonemapping_fragment> to call this for stock
  // materials; the terrain is a raw ShaderMaterial that runs its own tone map, so it has to
  // make the same call itself or it diverges from every object standing on it.
  //
  // That divergence was visible: once in-scatter moved to cd/m^2 the old post-tone-map block
  // below was adding ~1e4 to a display-referred [0,1] value and saturating, so the terrain
  // rendered pure white while objects rendered correctly.
  //
  // ONLY WHEN THE SIBLING EXPORTS IT. `applyAerialPerspective` is a-starry-sky's own linear,
  // pre-tone-map entry point, and it does not exist in every build of that library — the
  // shipped v1.2.0 fog chunk exports atmosphericFogMethod/betaExt and composites AFTER the
  // tone map instead. Calling it unconditionally is a link failure against that build, which
  // takes the whole terrain shader down. TerrainMaterial probes the chunk text and defines
  // ALAND_STARRY_AERIAL only when the function is there; the post-tone-map branch further
  // down carries the other build.
  #if defined(USE_FOG) && !defined(FOG_EXP2) && defined(ALAND_STARRY_AERIAL)
    lit = applyAerialPerspective(lit);
  #endif

  #ifdef TONE_MAPPING
    lit = toneMapping(lit);
  #else
    // Undefined means this draw is going into a render target (or the renderer has no
    // tone mapping at all). u_offscreenTone tells those two apart and carries the
    // exposure three would have applied. Without it the lux substitution above leaves
    // the target ~30,000x hot at noon. See the uniform.
    lit = alandOffscreenToneMap(lit);
  #endif

  fragColor = vec4(lit, 1.0);

  // Encode linear → output colorspace (sRGB under A-Frame's default color
  // management), exactly where stock materials run colorspace_fragment:
  // after tone mapping, before fog. Three.js declares linearToOutputTexel
  // in the fragment prefix but never calls it for a ShaderMaterial. NOTE:
  // this pairs with MaterialLibrary tagging the albedo array SRGBColorSpace
  // (decode on sample) — the two errors used to partially cancel; fixing
  // either one alone shifts the terrain's brightness.
  fragColor = linearToOutputTexel(fragColor);

  // Inline Three.js fog. `vFogDepth` comes from fog_vertex (declared by
  // fog_pars_fragment as a varying). USE_FOG + FOG_EXP2 are defined by
  // Three.js based on scene.fog type. Stock materials run fog AFTER tone
  // mapping + colorspace encode, so we do too.
  //
  // ALAND_STARRY_FOG is defined by TerrainMaterial (onBeforeCompile) when
  // a-starry-sky's "advanced" atmospheric perspective has replaced the fog
  // shader chunks. In that mode the standard fog uniforms are a DATA SIDE-
  // CHANNEL, not a color: fogColor = (sunAltitude, sunAzimuth, moonAltitude)
  // in radians, fogNear = moonAzimuth, fogFar = -moonIntensity. Running the
  // standard mix() against those values painted the terrain with literal sun
  // angles — cyan by day, magenta at night — and because fogFar < fogNear
  // the smoothstep inverted, hitting fragments CLOSEST to the camera.
  // Our vertex shader's <fog_vertex> include (their override) already decoded
  // the side-channel into vSunDirection/vSunE/vMoonDirection/vMoonE/
  // vMoonLightColor/vFogWorldPosition; this block inlines their fog_fragment
  // chunk (which we can't #include — it writes gl_FragColor, illegal in
  // GLSL3): single-scatter in-scatter along the view ray plus extinction of
  // the (tone-mapped, sRGB-encoded) surface color, re-graded through their
  // filmic curve. A non-negative fogFar means the app swapped in a plain
  // THREE.Fog, which their chunk (and ours) sends down the standard path.
  // A SIBLING OCEAN'S UNDERWATER FOG WINS OVER ALL OF IT. Checked first and
  // returning early, because while the viewer is submerged this ground is
  // underwater and the atmosphere above the surface has no say. It is a uniform
  // flag rather than a #define so surfacing is a value write, not a recompile.
  //
  // IT MUST ALSO PRE-EMPT THE PLAIN-FOG ELSE BELOW. a-water repurposes three's
  // fog uniforms as a data side-channel exactly as a-starry-sky does — waterline
  // in fogNear's magnitude, sun fraction in fogFar — so standard smoothstep math
  // against that pair saturates at every fragment and paints the terrain flat with
  // the fog colour, erasing its lighting (caustics included). See
  // TerrainMaterial._oceanFogUniforms.
  //
  // Textbook Beer-Lambert on parameters the ocean hands us; the model stays theirs.
  //   T    — transmittance along the view ray through water
  //   down — how much daylight reached this depth in the first place
  #ifdef USE_FOG
    if(u_uwFogOn > 0.5){
      // PATH LENGTH. Usually the whole camera->fragment ray, because the viewer is
      // in the water. Not in a sibling's planar MIRROR pass, though: there the
      // camera is the viewer reflected ABOVE the surface, and by the reflection
      // trick its straight line to a fragment is the real camera->surface->fragment
      // bounce. The pre-bounce leg is fogged by the water shader when it samples
      // that mirror, so fogging the whole length here would count it twice. Only
      // the post-bounce leg belongs to us. Mirrors the ocean fog chunk exactly.
      vec3  uwRay = v_worldPos - cameraPosition;
      float uwTotal = length(uwRay);
      float uwPath = uwTotal;
      // Keyed on the MIRROR pass (linear target), not on the camera's height alone: the level
      // is the STILL one, and a submerged camera in a wave trough can sit above it.
      if (u_uwLinearOut > 0.5 && cameraPosition.y >= u_uwSurfaceY) {
        // Guarded divide: a ray exactly parallel to the surface makes this 0/0, and
        // a NaN through clamp() is undefined — one stray white or black fragment
        // with no way to trace it. Such a ray never crosses the surface anyway.
        float uwDy = uwRay.y;
        float t = (abs(uwDy) > 1e-6)
                ? clamp((u_uwSurfaceY - cameraPosition.y) / uwDy, 0.0, 1.0)
                : 1.0;
        uwPath = (1.0 - t) * uwTotal;
      }
      // Downwelling depth from THIS fragment's still level (the field: a lake dims its own
      // bed), never a wave-displaced one: the seabed does not bob, and depth read from the
      // probe pumped the whole floor with every wave (a-water, 2026-09-26).
      float uwLevelHere = (u_waterFieldOn > 0.5) ? alandWaterFieldLevelAt(v_worldPos.xz) : u_uwSurfaceY;
      float uwDepth = max(0.0, uwLevelHere - v_worldPos.y);
      vec3 uwT = exp(-u_uwExtinction * uwPath);
      vec3 uwDown = exp(-u_uwExtinction * uwDepth * u_uwDownwell);

      // COMPOSITE IN LINEAR, THEN RE-GRADE. Everything above has already been
      // through linearToOutputTexel, so fragColor is display-encoded by the time
      // we get here — and u_uwMurk is a linear radiance. Mixing the two directly
      // (which this branch used to do) leaves the terrain asymptoting to a raw
      // linear number read as though it were sRGB: several times too dark, and
      // visibly a different colour at infinity from the water around it. The
      // ALAND_STARRY_FOG branch below already does this round-trip for exactly the
      // same reason; so does the ocean's own fog chunk for every other object in
      // the scene. This is the third copy of the same three lines, deliberately.
      //
      // ...unless the target is a linear RT (the mirror pass again), where nothing
      // encoded the colour on the way in and the consumer tone-maps once when it
      // samples. Grading here would double it.
      bool uwSRGB = (u_uwLinearOut < 0.5);
      vec3 uwLinear = uwSRGB ? alandSRGBToLinearV3(fragColor.rgb) : fragColor.rgb;
      // The light volume when this is its camera's pass (in-scatter only; T stays analytic).
      vec4 uwVol = uwSRGB ? alandUwVolume(v_worldPos) : vec4(0.0);
      if (uwVol.w > 0.5) {
        uwLinear = (u_uwVolOn > 1.5) ? uwVol.rgb : uwLinear * uwDown * uwT + uwVol.rgb;
      } else {
        uwLinear = uwLinear * uwDown * uwT + u_uwMurk * (vec3(1.0) - uwT);
      }
      fragColor.rgb = uwSRGB ? alandLinearToSRGBV3(alandAESFilmic(uwLinear)) : uwLinear;
    } else {
    #ifdef FOG_EXP2
      float fogFactor = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);
      fragColor.rgb = mix(fragColor.rgb, fogColor, clamp(fogFactor, 0.0, 1.0));
    #elif defined(ALAND_STARRY_FOG)
      if (fogFar <= 0.0) {
        #ifndef ALAND_STARRY_AERIAL
          // THE OTHER BUILD. When the sibling exports applyAerialPerspective, in-scatter has
          // already been added in linear just before toneMapping() above and there is nothing
          // to do here. When it does NOT (a-starry-sky v1.2.0), its fog_fragment chunk is what
          // lights every OBJECT in the scene, and that chunk composites here: un-do the sRGB
          // encode, add in-scatter, extinguish the surface, re-grade through their filmic
          // curve. Yes, that makes the result ACES(ACES(x)) — but the props standing on this
          // terrain get exactly that from the sibling's own chunk, and a terrain that grades
          // differently from the objects on it is a visible seam at every silhouette. Matching
          // them is the invariant; being righter than them is not.
          //
          // Inlined rather than #included because their chunk writes gl_FragColor, which is
          // illegal in GLSL3.
          vec3 fogInscatter = max(atmosphericFogMethod(), 0.0);
          vec3 groundColor = fogsRGBToLinear(fragColor).rgb;
          float distToGround = length(vFogWorldPosition - cameraPosition) * groundFexDistanceMultiplier;
          vec3 fexGround = clamp(exp(-betaExt * distToGround), 0.0, 1.0);
          fragColor.rgb = fogLinearTosRGB(vec4(MyAESFilmicToneMapping(fogInscatter + groundColor * fexGround), 1.0)).rgb;
        #endif
      } else {
        float fogFactor = smoothstep(fogNear, fogFar, vFogDepth);
        fragColor.rgb = mix(fragColor.rgb, fogColor, clamp(fogFactor, 0.0, 1.0));
      }
    #else
      float fogFactor = smoothstep(fogNear, fogFar, vFogDepth);
      fragColor.rgb = mix(fragColor.rgb, fogColor, clamp(fogFactor, 0.0, 1.0));
    #endif
    }   // closes the `else` of the u_uwFogOn test above
  #endif

  // ----- diagnostic overrides ------------------------------------------
  // Overwrites the shaded result (and skips fog/tonemapping) so each piece
  // can be inspected in isolation. Cycled from the aland-debug-render HUD.
  if (u_debugView != 0) {
    vec3 dbg = vec3(0.0);
    if (u_debugView == 1) {
      dbg = albedo;                                   // raw albedo, unlit
    } else if (u_debugView == 2) {
      dbg = macroN * 0.5 + 0.5;                        // terrain (heightmap) normal
    } else if (u_debugView == 3) {
      dbg = N * 0.5 + 0.5;                             // final normal (macro + material detail)
    } else if (u_debugView == 4) {
      dbg = orm;                                       // R=AO G=roughness B=metalness
    } else if (u_debugView == 5) {
      // Splat-weighted material height sampled at the POM-offset XZ. Shows the
      // parallax offset + the triplanar Y-projection feeding it.
      float h = sampleBlendedMaterialHeight(yProjXZ, slotId, slotW, dWdx, dWdy);
      dbg = vec3(h);
    } else if (u_debugView == 6) {
      // Neutral-lit: shade the real surface normal with a fixed white sun so
      // the normals are judgeable independent of a-starry-sky's HDR lights.
      vec3 Ld = normalize(vec3(0.4, 0.8, 0.45));
      float nl = max(dot(N, Ld), 0.0);
      dbg = albedo * (nl * 0.9 + 0.1);
    } else if (u_debugView == 7) {
      dbg = tpW;                                       // triplanar projection weights
    } else if (u_debugView == 8) {
      dbg = vec3(length(pomOffset) * 40.0);            // POM offset magnitude (scaled to be visible)
    } else if (u_debugView == 9) {
      // Solid / "clay": flat dull-red clay shaded with a fixed white key light off the
      // terrain's BASE (heightmap) normal only — material micro-normals are ignored so
      // the surface reads as smooth sculpting clay. No scene HDR lights / sky / fog.
      vec3 Ld = normalize(vec3(0.4, 0.85, 0.45));
      float nl = max(dot(macroN, Ld), 0.0);
      dbg = vec3(0.52, 0.30, 0.25) * (nl * 0.8 + 0.22);
    } else if (u_debugView == 10) {
      // Texture / "fullbright": the diffuse albedo with no lighting, but sRGB-encoded
      // like the normal output path (the raw mode-1 albedo is LINEAR, so it reads dark).
      dbg = linearToOutputTexel(vec4(albedo, 1.0)).rgb;
    } else if (u_debugView == 11) {
      // Wet ground (alandWetState): red = moisture (wet band + damp tail), green = standing film, blue =
      // submerged as a submerged viewer sees it (never from above: there it is film), over a
      // dim grey of the ground so the band reads against the terrain.
      dbg = mix(vec3(0.12) + 0.2 * max(dot(macroN, vec3(0.3, 0.9, 0.3)), 0.0),
                vec3(wetDamp * (1.0 - wetS.w), wetS.z, wetS.w), step(0.001, wetDamp));
    } else if (u_debugView == 12) {
      // Water glow (alandShimmer): the fraction of the sun's irradiance the nearby sunlit water
      // lends this point, x20 so faint values read; over dim ground.
      dbg = mix(vec3(0.1) + 0.15 * max(dot(macroN, vec3(0.3, 0.9, 0.3)), 0.0),
                min(dbgShimmer * 20.0, vec3(1.0)), step(1e-5, dot(dbgShimmer, vec3(1.0))));
    } else if (u_debugView == 13) {
      // The water glow's factors: red = sunlit fraction of the nearby water, green = distance
      // falloff, blue = faces the water. Black = an earlier test (sun, reach, no water) stopped it.
      dbg = dbgShimmerFactors;
    } else if (u_debugView == 14) {
      // The surf (alandWetState): red = the swash's territory (where the surf rules apply),
      // green = the recent high water's wetness, blue = the far map's share (0 on the near map),
      // over dim ground. Black ground = no surf map here at all (the still-level band).
      dbg = mix(vec3(0.12) + 0.2 * max(dot(macroN, vec3(0.3, 0.9, 0.3)), 0.0),
                g_dbgSwash, step(0.001, g_dbgSwash.x + g_dbgSwash.y + g_dbgSwash.z));
    }
    if (u_debugView == 15) {
      // The sun's shadow, term by term, as SHADOW (1 - lit): red = the land (horizon map),
      // green = the objects (sun cascades), blue = the clouds (a-starry-sky), over dim ground.
      // A shadow on screen that shows no colour here is none of the three (try view 16).
      vec3 shT = vec3(1.0) - clamp(g_dbgSun.xyz, 0.0, 1.0);
      dbg = mix(vec3(0.12) + 0.2 * max(dot(macroN, vec3(0.3, 0.9, 0.3)), 0.0), shT, step(0.02, max(shT.x, max(shT.y, shT.z))));
    } else if (u_debugView == 16) {
      // three's own shadow map on that light (one with castShadow): white = shadowed.
      float shM = 1.0 - clamp(g_dbgSun.w, 0.0, 1.0);
      dbg = mix(vec3(0.12) + 0.2 * max(dot(macroN, vec3(0.3, 0.9, 0.3)), 0.0), vec3(shM), step(0.02, shM));
    }
    fragColor = vec4(dbg, 1.0);
  }

  // ----- ambience bed overlay ------------------------------------------
  // LAST, deliberately after the diagnostic block: a soundscape region has to stay legible
  // whatever the terrain is being shaded as, and an author flipping to clay or fullbright is
  // not asking to lose the regions they are painting. Both branches write display-space
  // colour, matching what the debug overrides above already do.
#ifdef ALAND_BED_OVERLAY
  if (u_bedOn > 0.5) {
    vec2 bedUV = (v_worldXZ - u_bedOrigin) / u_bedExtent;
    if (all(greaterThan(bedUV, vec2(0.0))) && all(lessThan(bedUV, vec2(1.0)))) {
      vec4 bed = alandFieldH(FH_BED, bedUV);
      if (u_bedOn > 1.5) {
        // Map view: the same fixed key light the clay view uses (u_debugView == 9), so the
        // relief still reads, over a neutral grey wherever nothing is painted.
        vec3 Ld = normalize(vec3(0.4, 0.85, 0.45));
        float nl = max(dot(macroN, Ld), 0.0) * 0.8 + 0.22;
        fragColor.rgb = mix(vec3(0.17, 0.18, 0.20), bed.rgb, bed.a) * nl;
      } else {
        fragColor.rgb = mix(fragColor.rgb, bed.rgb, bed.a);
      }
    }
  }
#endif
}
