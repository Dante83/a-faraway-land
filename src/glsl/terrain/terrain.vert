// GLSL ES 3.00 gives sampler2D and samplerCube a DEFAULT precision and gives the array
// sampler types NONE, so an explicit qualifier is the only thing that pins what these are
// read at. It matters here beyond pedantry: u_splatArray carries material IDS beside the weights, and what
// decides whether (b/255)*255 comes back as b is the SAMPLER's precision, not the storage
// type -- at fp16, 254 of the 256 byte values fail to round-trip and floor() lands on an
// unrelated material. terrain.frag declares the same line for the same reason.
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

in float skirt;

// Node (geometry) rect vs tile (texture) rect. They coincide for lod >= 0
// nodes; for SUB-TILE nodes (negative lods — the quadtree recursing below
// streamed-tile level near the camera) the node is a quarter/sixteenth/...
// of its LOD-0 tile, so heightmap/splatmap UVs must be derived from the
// tile rect, not the patch rect.
uniform vec2 u_patchOrigin;
uniform float u_patchSize;
uniform vec2 u_tileOrigin;
uniform float u_tileSize;
// ONE ARRAY, THREE LAYERS: u_heightLayers is (self, parent, grandparent). The same three
// tiles the fragment stage reads, bound the same way -- see terrain.frag's banner for why
// these were never three textures in the first place.
uniform sampler2DArray u_tileHeightArray;
uniform vec3 u_heightLayers;
uniform float u_heightmapTexelSize;
uniform float u_verticalOffset;
uniform float u_verticalScale;
// The highest GROUND in the world, metres. Only the morph distance below reads it.
// It is NOT u_verticalOffset + u_verticalScale, which is the top of the storage
// ENVELOPE — a range like [-200, 4000] chosen once at project creation, sitting 4 km
// over terrain that actually peaks at 70 m. Using the envelope made the altitude term
// dead: the camera was never above it, so `dy` was always 0 and a camera 500 m up still
// tessellated the ground below it as if standing on it. Written from map.json's
// bounds.relief; falls back to the envelope top when a world has never been baked, which
// is exactly the old behaviour.
uniform float u_reliefTop;
uniform float u_skirtDepth;

// CDLOD morph between current LOD and its parent LOD. Snaps odd verts
// to the nearest even vert as morphT approaches 1, so the patch geometry
// collapses to match the parent vertex layout right before the LOD swap.
// Height is also blended from this-LOD → parent-LOD heightmap across the
// morph zone so the heightmap detail decays smoothly to match what the
// parent patch will render after the swap (instead of popping coarser).
// When the parent tile is not in cache, director binds this heightmap as
// the parent fallback, making the mix a no-op.
uniform float u_morphStart;
uniform float u_morphEnd;
// Spawn-collapse floor for LATE LOD splits: a child patch created after the
// camera already crossed its split distance starts at u_morphFloor = 1 —
// rendered fully collapsed to the parent it replaces — and the director
// decays the floor to 0 over ~1/3 s, easing the new detail in instead of
// popping it. 0 (the default) is a no-op for on-time swaps.
uniform float u_morphFloor;
uniform float u_patchResolution;
uniform vec3 u_cameraPos;

uniform vec2 u_parentOrigin;
uniform float u_parentSize;

// SECOND morph stage: collapse the (already parent-collapsed) grid onward to
// the GRANDPARENT grid across the parent lod's morph band. Needed because the
// quadtree splits all four children of a node together, so a far child can be
// over-refined for its own distance by up to two lods; clamping at the parent
// grid left it frozen at parent density while true parent-lod neighbours kept
// morphing toward THEIR parent — hard square density edges, T-junction cracks
// (the distant paint flicker) and two-level pops at swaps. Stage 2 runs the
// parent's own band, so an over-refined child renders bit-for-bit what a true
// parent-lod patch renders at the same distance. Defaults (1e9) disable it.
uniform float u_morphStart2;
uniform float u_morphEnd2;
uniform vec2 u_grandOrigin;
uniform float u_grandSize;
uniform float u_grandDisplacementScale;

// Per-material vertex displacement: sample the splatmap + per-channel
// material height at this vertex, weighted-blend, and add to worldY. Director
// sets u_displacementScale to 0 on nodes whose vertex spacing is too coarse
// to resolve material-scale features, AND the morph zone blends toward the
// PARENT node's amplitude (u_parentDisplacementScale) — fading to zero only
// when the parent really has none — so LOD swaps have no pop in elevation.
//
// Height comes from the dedicated u_heightArray (the real *_height.png maps),
// the SAME source the fragment POM uses — so geometry and parallax agree. (It
// previously read the ORM alpha channel, but that was a lossy re-pack with
// wildly inconsistent per-material ranges, e.g. grass only spanned 63..133,
// so grass barely displaced while its full-detail height map went unused.)
// Splat weight + index halves. Same eight-(material id, weight)-slots-per-texel
// contract as the fragment stage — see the long note in terrain.frag; the resolve
// below is a stripped mirror of resolveSplat there, so geometry displaces with the
// same materials POM and shading render.
// (self 0-3, self 4-7, parent 0-3, parent 4-7), weights and ids both layers of the one array.
// Layer 0 is the reserved zero weight; layer 1 is all-255 ids, every slot empty.
uniform sampler2DArray u_splatArray;
uniform vec4 u_splatLayers;
uniform vec4 u_splatIdxLayers;
uniform sampler2DArray u_heightArray;
// Per-material parameter table — r = 1/tiling, g = heightBlend, b = relief depth in
// world metres (displacementScale), a = hasHeight. u_displacementScale /
// u_parentDisplacementScale are the director's LOD gate (0 or 1), morph-blended so
// displacement fades where the parent node has none.
// (FieldAtlas slot FF_MATPARAMS: matParams() and friends below.)
uniform int u_materialCount;
uniform float u_displacementScale;
uniform float u_parentDisplacementScale;

// How many materials can blend at one texel. MUST match terrain.frag's SPLAT_SLOTS
// or geometry and shading disagree about which materials are on the surface.
#define SPLAT_SLOTS 8

// Runtime body impressions (ImpressionField): footprints/seat prints pressed into the
// surface by contact events. Two world-space RGBA16F windows that follow the visitor, drawn
// on the GPU from the field's list of prints: .r = dent (m), SUBTRACTED from the displaced
// surface, .b = the rim heaped round it (m, added where nothing is dented); .g, the water a
// wet sole left, is the fragment stage's. u_impressionOn gates the whole path (0 = costs
// nothing). The same helpers are in terrain.frag.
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

// FLOWING WATER FLATTENS THE MATERIAL RELIEF. A sibling ocean's water field (the same
// shared uniforms terrain.frag clips with; see TerrainMaterial.setWaterField) says where
// creeks run. Under a creek and across a bank band beside it, the per-material
// displacement fades out and the ground is the heightfield the water was solved against.
// Why: the water solve sees only the ~1 m heightfield, while displacement moves the drawn
// ground by up to half a material's relief (Rock 0.8 m, Island 0.4 m on island-sholes).
// Creeks there are 0.22 m deep at the median, 95% under 0.4 m (2026-09-18 audit), so the
// relief poked through the water and left hollows under the bank edge where it floated.
// Still water (sea, lakes) keeps its relief: its shoreline is cut by this terrain's depth,
// and the relief is what makes that shoreline look natural.
//
// Cascade 0 only (1 m texels, +-256 m around the camera, fading over its outer tenth): the
// far cascades are too coarse to place a creek's bank, and displacement itself
// is gated off by the lod-0 morph ring not far past it. RT0 layout (a-water
// WaterFieldPass): .b = shore distance in metres (+ over water), .a = packed flow weight
// (-w wet, 1 + w_nearest known dry, 0 unknown). The weight is decoded per texel BEFORE
// interpolating: a bilinear read between a creek (-1) and its bank (2) passes through
// (0, 1), which decodes as still water. u_waterDispFlattenBandM = 0 turns this off (and
// is 0 whenever no field is bound).
// (FieldAtlas slot FF_WATER0)
uniform vec2  u_waterFieldCenter[3];
uniform float u_waterFieldHalfWidth[3];
uniform float u_waterDispFlattenBandM;

float alandFlowWeightDecode(float a) {
  return a < 0.0 ? -a : (a > 1.0 ? a - 1.0 : 0.0);
}
// 1 = keep the full material relief, 0 = flat heightfield.
float alandWaterDispKeep(vec2 worldXZ) {
  if (u_waterDispFlattenBandM <= 0.0) return 1.0;
  vec2 rel = worldXZ - u_waterFieldCenter[0];
  float hw = u_waterFieldHalfWidth[0];
  float m = max(abs(rel.x), abs(rel.y));
  if (m >= hw) return 1.0;
  ivec2 size = ivec2(u_fieldFRect[FF_WATER0].zw);
  vec2 p = (rel / (2.0 * hw) + 0.5) * vec2(size) - 0.5;
  vec2 i = floor(p);
  vec2 f = p - i;
  ivec2 lo = clamp(ivec2(i), ivec2(0), size - 1);
  ivec2 hi = clamp(ivec2(i) + 1, ivec2(0), size - 1);
  vec4 t00 = alandFieldFTexel(FF_WATER0, lo);
  vec4 t10 = alandFieldFTexel(FF_WATER0, ivec2(hi.x, lo.y));
  vec4 t01 = alandFieldFTexel(FF_WATER0, ivec2(lo.x, hi.y));
  vec4 t11 = alandFieldFTexel(FF_WATER0, hi);
  float w = mix(mix(alandFlowWeightDecode(t00.a), alandFlowWeightDecode(t10.a), f.x),
                mix(alandFlowWeightDecode(t01.a), alandFlowWeightDecode(t11.a), f.x), f.y);
  if (w <= 0.0) return 1.0;
  float shore = mix(mix(t00.b, t10.b, f.x), mix(t01.b, t11.b, f.x), f.y);
  float nearWater = 1.0 - smoothstep(0.0, u_waterDispFlattenBandM, -shore);
  float inCascade = 1.0 - smoothstep(hw * 0.9, hw, m);
  return 1.0 - w * nearWater * inCascade;
}

// KIT ROADS FLATTEN THE MATERIAL RELIEF TOO. A road's kit pieces (paving stones, cobbles,
// sleepers) sit on the smooth carved bed, which is the heightfield; the per-material displacement
// above then moved the drawn ground by up to half a material's relief around them, so thin stones
// drowned in the bumps and hovered over the dips. RouteMeshBuilder's road relief field marks
// where pieces lie (R8, 1 = under a piece, feathered at the sides), centred on the camera like
// the water cascade, and the relief fades out under it. TerrainDirector.getDisplacementAt reads
// the same bytes so feet plant on what is drawn. u_roadFlatOn = 0 whenever no field is bound.
// (FieldAtlas slot FH_ROADFLAT)
uniform vec2  u_roadFlatCenter;
uniform float u_roadFlatHalfWidth;
uniform float u_roadFlatOn;
// 1 = keep the full material relief, 0 = flat heightfield (under a kit piece).
float alandRoadDispKeep(vec2 worldXZ) {
  if (u_roadFlatOn < 0.5) return 1.0;
  vec2 rel = worldXZ - u_roadFlatCenter;
  if (max(abs(rel.x), abs(rel.y)) >= u_roadFlatHalfWidth) return 1.0;
  return 1.0 - alandFieldH(FH_ROADFLAT, rel / (2.0 * u_roadFlatHalfWidth) + 0.5).r;
}

out vec3 v_worldPos;
out vec2 v_worldXZ;
out float v_morphT;
out float v_morphT2;
// SURFACE CAPTURE (see terrain.frag's ALAND_SURFACE_CAPTURE banner). A sibling's
// G-buffer wants linear view depth, and it has to be the depth of the geometry we
// actually rasterised — reconstructing it in the fragment stage from v_worldPos
// would be wrong on skirt walls, whose v_worldPos is deliberately pinned to the
// pre-drop edge so lighting stays continuous.
#ifdef ALAND_SURFACE_CAPTURE
out float v_captureViewZ;
#endif

#include <common>
#include <fog_pars_vertex>

// Tile textures are baked EDGE-ALIGNED (texel 0 ON the tile's min edge,
// texel N-1 ON the max edge; adjacent tiles share their boundary sample —
// see bake-test-world.py), so a [0,1] patch-local coordinate maps to texel
// CENTERS spanning [0.5/N, 1 - 0.5/N]. Mirrors tileUV in terrain.frag;
// sampling with the raw coordinate drifts up to half a texel across the
// tile, which desynced vertex heights from the fragment-stage maps.
vec2 tileUV(vec2 local01, float texelSize) {
  return local01 * (1.0 - texelSize) + 0.5 * texelSize;
}

// One height tile out of the array -- the vertex twin of terrain.frag's tileHeight, and it
// has to stay identical to it: this is where the SURFACE is, and the fragment stage derives
// its macro normal from the same taps. `layer` is a component of u_heightLayers.
float tileHeight(float layer, vec2 uv) {
  return texture(u_tileHeightArray, vec3(uv, layer)).r;
}

vec4 matParams(int id) {
  return alandFieldFTexel(FF_MATPARAMS, ivec2(id, 0));
}
// Row 3 r: stochastic tiling on (1, the default) or off (0). See terrain.frag matStochastic.
bool matStochastic(int id) {
  return alandFieldFTexel(FF_MATPARAMS, ivec2(id, 3)).r > 0.5;
}

// ---- Splat resolve — vertex-stage mirror of terrain.frag ---------------------
// Same contract, same merge-by-material-id, same 2x2 kernel. Kept in step with the
// fragment version by hand (the shader build stringifies the two files
// independently; there is no include mechanism), because a vertex stage that
// displaced by different materials than the fragment stage shades would put the
// parallax and the geometry on different surfaces.
void splatAccum(int id, float w, inout int ids[SPLAT_SLOTS], inout float wts[SPLAT_SLOTS]) {
  if (w <= 0.0005 || id < 0 || id >= u_materialCount) return;
  int weakest = 0;
  float weakestW = 1e9;
  for (int i = 0; i < SPLAT_SLOTS; i++) {
    if (ids[i] == id) { wts[i] += w; return; }
    if (wts[i] < weakestW) { weakestW = wts[i]; weakest = i; }
  }
  if (w > weakestW) { ids[weakest] = id; wts[weakest] = w; }
}

void gatherSplatTile(float wLayer, float wLayer2, float iLayer, float iLayer2,
                     vec2 local01, float lodW,
                     inout int ids[SPLAT_SLOTS], inout float wts[SPLAT_SLOTS]) {
  if (lodW <= 0.001) return;
  vec2 uv = tileUV(local01, u_heightmapTexelSize);
  int wL = int(wLayer), wL2 = int(wLayer2), iL = int(iLayer), iL2 = int(iLayer2);
  // .xy: the third component of an array's textureSize is its DEPTH, not a resolution.
  ivec2 wSize = textureSize(u_splatArray, 0).xy;
  vec2 tc = uv * vec2(wSize) - 0.5;
  ivec2 base = ivec2(floor(tc));
  vec2 f = tc - floor(tc);
  vec4 kernel = vec4((1.0 - f.x) * (1.0 - f.y), f.x * (1.0 - f.y),
                     (1.0 - f.x) * f.y,         f.x * f.y);
  // textureLod: the vertex stage has no derivatives to pick a mip from. Splat tiles
  // carry no mipmaps, so lod 0 is the only level.
  bool hi = dot(textureLod(u_splatArray, vec3(uv, wLayer2), 0.0), vec4(1.0)) > 0.002;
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
  if (wsum > 0.001) {
    for (int i = 0; i < SPLAT_SLOTS; i++) wts[i] /= wsum;
  } else {
    for (int i = 0; i < SPLAT_SLOTS; i++) wts[i] = 0.0;
  }
}

// Hex stochastic tiling — vertex-stage twin of the fragment shader's
// sampleHex* helpers (same triangle grid, same hash, so displaced geometry
// agrees with the parallax + shading the fragment stage computes). Each
// sample point blends 3 taps of the same texture at per-grid-cell random UV
// OFFSETS, which destroys the periodic repeat without rotating the content.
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
// No screen-space derivatives in the vertex stage, so the caller passes an
// explicit mip level chosen from the vertex grid's spacing (see main).
float sampleHexHeight(vec2 uv, int layer, float mip) {
  // Plain tiling: one tap, no offsets. TerrainDirector.getDisplacementAt mirrors this branch
  // (MaterialLibrary.stochasticOf), or feet would plant on a surface the eye does not see.
  if (!matStochastic(layer)) return textureLod(u_heightArray, vec3(uv, float(layer)), mip).r;
  float w1, w2, w3; vec2 v1, v2, v3;
  hexGrid(uv, w1, w2, w3, v1, v2, v3);
  float s1 = textureLod(u_heightArray, vec3(uv + hexHash22(v1), float(layer)), mip).r;
  float s2 = textureLod(u_heightArray, vec3(uv + hexHash22(v2), float(layer)), mip).r;
  float s3 = textureLod(u_heightArray, vec3(uv + hexHash22(v3), float(layer)), mip).r;
  vec3 w = pow(vec3(w1, w2, w3), vec3(3.0));
  w /= (w.x + w.y + w.z);
  return s1 * w.x + s2 * w.y + s3 * w.z;
}
// One splat channel's displacement contribution, ZERO-MEAN: the raw 0..1
// height sample is re-centred on 0.5 so the weighted field oscillates AROUND
// the macro surface instead of riding ~half the relief depth above it. With
// a nonzero mean the whole surface sank by that mean wherever displacement
// fades — across the lod-0 morph ring (~260-300m, where _displacementForLod
// gates relief off) the sink formed a ~30m camera-following slope band lit
// as a pale line; it also stepped the ground up along high-relief material
// mask borders. Zero-mean also keeps the displaced GPU surface centred on
// the CPU heightfield that raycasts/physics use. textureLod-only, so the
// guard branches are safe in the vertex stage (no derivative requirements).
float dispChannel(int layer, float w, float tiling, vec2 worldXZ,
                  float vertexSpacing, float heightTexSize) {
  if (layer < 0 || w <= 0.001) return 0.0;
  return (sampleHexHeight(worldXZ * tiling, layer,
           log2(max(vertexSpacing * tiling * heightTexSize, 1.0))) - 0.5) * w;
}
// shadowmap_pars_vertex declares vDirectionalShadowCoord[] etc. so the
// fragment shader can sample shadow maps. shadowmap_vertex (in main) fills
// them in from worldPosition × directionalShadowMatrix[i] per directional
// shadow-casting light. Three.js sizes the arrays via NUM_DIR_LIGHT_SHADOWS
// + friends, defined automatically when lights: true is set on the material.
#include <shadowmap_pars_vertex>

void main() {
  vec2 localXZ = position.xz;
  vec2 preWorldXZ = u_patchOrigin + localXZ * u_patchSize;

  // Morph factor (0 = full detail, 1 = collapsed to parent grid). The
  // distance includes camera altitude ABOVE the terrain's max height, the
  // same metric the director's quadtree selection uses — both sides must
  // agree or patches sit in the wrong band and morph seams open up.
  float dXZ = distance(u_cameraPos.xz, preWorldXZ);
  float dy = max(u_cameraPos.y - u_reliefTop, 0.0);
  float distToCam = sqrt(dXZ * dXZ + dy * dy);
  float morphT = clamp((distToCam - u_morphStart) / max(0.001, u_morphEnd - u_morphStart), 0.0, 1.0);
  morphT = max(morphT, u_morphFloor);
  float parentRes = u_patchResolution * 0.5;
  vec2 parentXZ = floor(localXZ * parentRes + 0.5) / parentRes;

  // Stage 2 (parent band; starts only after stage 1 completed — the director
  // sizes the bands so the zones never overlap). Everything is derived from
  // PARENTXZ, not localXZ: the snap target, so odd verts stay glued to the
  // even vert they collapsed onto and merged pairs travel to the same
  // grandparent slot; and the DISTANCE, so a merged pair shares one morphT2
  // (evaluated at raw grid positions they'd tear apart mid-morph) — and so an
  // over-refined child evaluates stage 2 at exactly the grid positions a true
  // parent-lod patch has, making the two byte-identical at any distance.
  vec2 parentWorldXZ = u_patchOrigin + parentXZ * u_patchSize;
  float dXZ2 = distance(u_cameraPos.xz, parentWorldXZ);
  float distToCam2 = sqrt(dXZ2 * dXZ2 + dy * dy);
  float morphT2 = clamp((distToCam2 - u_morphStart2) / max(0.001, u_morphEnd2 - u_morphStart2), 0.0, 1.0);
  float grandRes = u_patchResolution * 0.25;
  vec2 grandXZ = floor(parentXZ * grandRes + 0.5) / grandRes;
  vec2 morphedXZ = mix(mix(localXZ, parentXZ, morphT), grandXZ, morphT2);

  vec2 worldXZ = u_patchOrigin + morphedXZ * u_patchSize;

  // Heightmap + splatmap UVs come from the TILE rect, not the node rect:
  // sub-tile nodes render a sub-region of their LOD-0 tile's textures.
  vec2 tileLocal = (worldXZ - u_tileOrigin) / u_tileSize;

  // Sample both heightmaps at the morphed world position and blend.
  // Parent UV is computed in world space so it lines up correctly with
  // the parent tile (which covers 2x the world area at the same texel
  // count). For sub-tile nodes the parent rect is usually this same tile,
  // making the height blend a no-op — by design.
  float hThis = tileHeight(u_heightLayers.x, tileUV(tileLocal, u_heightmapTexelSize));
  vec2 parentUV = (worldXZ - u_parentOrigin) / u_parentSize;
  float hParent = tileHeight(u_heightLayers.y, tileUV(parentUV, u_heightmapTexelSize));
  vec2 grandUV = (worldXZ - u_grandOrigin) / u_grandSize;
  float hGrand = tileHeight(u_heightLayers.z, tileUV(grandUV, u_heightmapTexelSize));
  float h = mix(mix(hThis, hParent, morphT), hGrand, morphT2);
  float worldY = u_verticalOffset + h * u_verticalScale;

  // Per-material vertex displacement. Skips entirely when neither this node
  // nor its parent displaces. The morph zone blends this node's amplitude
  // toward the parent's so the LOD swap has no elevation pop.
  float dispScale = mix(mix(u_displacementScale, u_parentDisplacementScale, morphT),
                        u_grandDisplacementScale, morphT2);
  if (max(u_displacementScale, u_parentDisplacementScale) > 0.0) {
    // Splat tiles share the height tiles' resolution + edge-aligned bake.
    // The slots morph toward the parent tile's — same merge the fragment
    // stage applies — so a spawning child (morphT = 1) displaces exactly
    // what the outgoing parent displaced.
    int   slotId[SPLAT_SLOTS];
    float slotW[SPLAT_SLOTS];
    resolveSplat(tileLocal, parentUV, morphT, slotId, slotW);
    float wsum = 0.0;
    for (int i = 0; i < SPLAT_SLOTS; i++) wsum += slotW[i];
    if (wsum > 0.001) {
      // Band-limit the displacement field to the vertex grid. At material
      // tiling scales one vertex step crosses HUNDREDS of height-map texels;
      // point-sampling mip 0 at that stride aliases, and because the morph
      // slides sample positions as the camera moves, the aliased heights
      // crawl frame-to-frame — the near-field shimmer. Pick the mip whose
      // texel pitch matches the (morph-widened) vertex spacing: the grid
      // carries only frequencies it can represent, and POM + normal maps
      // restore the rest per-fragment. The morph factor also doubles the
      // spacing toward the parent's, so the mip matches the parent's at the
      // swap — no height pop.
      float vertexSpacing = (u_patchSize / u_patchResolution) * (1.0 + morphT) * (1.0 + morphT2);
      float heightTexSize = float(textureSize(u_heightArray, 0).x);
      float hDisp = 0.0;
      for (int i = 0; i < SPLAT_SLOTS; i++) {
        if (slotW[i] <= 0.001) continue;
        vec4 mp = matParams(slotId[i]);   // r = 1/tiling, b = relief depth (metres)
        hDisp += dispChannel(slotId[i], slotW[i], mp.r, worldXZ, vertexSpacing, heightTexSize) * mp.b;
      }
      worldY += hDisp * dispScale * alandWaterDispKeep(worldXZ) * alandRoadDispKeep(worldXZ);
    }
  }

  // Body impressions dent the surface AFTER material displacement (a footprint in mud
  // presses the mud's own relief down with it), and heap the rim round it.
  // BAND-LIMITED TO THE VERTEX GRID, like the material relief above: near the camera the
  // vertices stand ~6 cm apart and a sole is ~10 cm wide, so a vertex reading the print at
  // its own point turned a 3 cm sole into a jagged pit as wide as its triangles ("like I
  // crashed into it", 2026-11-17). The mesh takes the print averaged over a vertex's own
  // spacing (a gentle dip that keeps the print's volume); terrain.frag's normal draws the
  // sole itself at the window's 5 mm.
  if (u_impressionOn > 0.5) {
    float impSpan = 0.5 * (u_patchSize / u_patchResolution) * (1.0 + morphT) * (1.0 + morphT2);
    float impDrop = 0.5 * alandImpressionDrop(alandImpression(worldXZ))
      + 0.125 * (alandImpressionDrop(alandImpression(worldXZ + vec2(impSpan, impSpan)))
               + alandImpressionDrop(alandImpression(worldXZ + vec2(-impSpan, impSpan)))
               + alandImpressionDrop(alandImpression(worldXZ + vec2(impSpan, -impSpan)))
               + alandImpressionDrop(alandImpression(worldXZ + vec2(-impSpan, -impSpan))));
    worldY -= impDrop;
  }

  // Skirt walls SHADE AS THE SURFACE POINT AT THEIR TOP. The wall geometry
  // must exist (it plugs hairline cracks between patches), but wherever a
  // wall pixel becomes visible — a crack, a grazing brow silhouette, or two
  // coincident neighbour walls z-fighting — it used to shade as a point up
  // to u_skirtDepth UNDERGROUND: shadow lookups landed beneath the terrain
  // (black), rendering exposed slivers as dark speckles whose per-pixel
  // coverage flips as the camera moves — the ragged twitch that crawled
  // along distant creases ("as if z-fighting" — it was). So: gl_Position
  // gets the true dropped wall, while every shading input — v_worldPos/v_worldXZ
  // (macro normal, splat, triplanar, POM, view vector) and the chunk inputs
  // worldPosition/transformed (shadow + fog) — is pinned to the pre-drop
  // edge position. An exposed wall pixel then renders the exact color of
  // the ground beside it and disappears. For surface verts (skirt = 0) the
  // two positions are identical and nothing changes.
  // Walls hang STRAIGHT DOWN. An earlier fix slanted the bottoms inward so
  // adjacent patches' coincident walls wouldn't z-fight — but shade-pinning
  // makes that fight invisible anyway (both walls render as ground color),
  // and the slant POKED walls out of cliff faces steeper than ~73°, where
  // they showed as top-edge-colored streaks fighting the cliff surface.
  // Vertical walls can never exit their own heightfield.
  float shadeY = worldY;
  worldY -= skirt * u_skirtDepth;

  v_worldPos = vec3(worldXZ.x, shadeY, worldXZ.y);
  v_worldXZ = worldXZ;
  v_morphT = morphT;
  v_morphT2 = morphT2;

  // Three.js stock fog_vertex wants `mvPosition`; shadowmap_vertex wants
  // `worldPosition`; a-starry-sky's fog_vertex override wants `transformed`
  // (the local-space post-skinning position it then multiplies by modelMatrix
  // to get world). Our terrain mesh sits at identity modelMatrix and we've
  // already done the patch→world math, so `transformed` and `worldPosition`
  // both collapse to v_worldPos (the SHADING position — see the skirt note
  // above). Only mvPosition/gl_Position use the true dropped wall geometry.
  vec3 transformed = v_worldPos;
  vec4 worldPosition = vec4(v_worldPos, 1.0);
  // shadowmap_vertex additionally wants `transformedNormal` (VIEW-space) for
  // its shadowNormalBias offset — required the moment any shadow-casting
  // point/spot/dir light or spot cookie exists. The terrain's real normal is
  // derived per-FRAGMENT from the height texture, so give the vertex side a
  // world-up proxy: the bias only nudges the shadow lookup off the surface,
  // and terrain is up-facing wherever acne is visible (cliffs mis-bias by a
  // texel and rarely receive placed-light shadows). modelMatrix is identity,
  // so normalMatrix maps this world-up straight into view space.
  vec3 transformedNormal = normalMatrix * vec3(0.0, 1.0, 0.0);
  vec4 mvPosition = modelViewMatrix * vec4(worldXZ.x, worldY, worldXZ.y, 1.0);
  gl_Position = projectionMatrix * mvPosition;
#ifdef ALAND_SURFACE_CAPTURE
  v_captureViewZ = -mvPosition.z;
#endif

  #include <fog_vertex>
  #include <shadowmap_vertex>
}
