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
uniform sampler2D u_heightmap;
uniform float u_heightmapTexelSize;
uniform float u_verticalOffset;
uniform float u_verticalScale;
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
uniform float u_patchResolution;
uniform vec3 u_cameraPos;

uniform sampler2D u_parentHeightmap;
uniform vec2 u_parentOrigin;
uniform float u_parentSize;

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
uniform sampler2D u_splatmap;
uniform sampler2DArray u_heightArray;
uniform int u_layerR;
uniform int u_layerG;
uniform int u_layerB;
uniform int u_layerA;
uniform vec4 u_layerTiling;
uniform float u_displacementScale;
uniform float u_parentDisplacementScale;

out vec3 v_worldPos;
out vec2 v_worldXZ;
out float v_morphT;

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

// Hex stochastic tiling — vertex-stage twin of the fragment shader's
// sampleHex* helpers (same triangle grid, same hash, so displaced geometry
// agrees with the parallax + shading the fragment stage computes). Each
// sample point blends 3 taps of the same texture at per-grid-cell random UV
// OFFSETS, which destroys the periodic repeat without rotating the content.
const float HEX_GRID_SCALE = 3.4641016; // 2*sqrt(3): grid cells per UV unit
vec2 hexHash22(vec2 p) {
  p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
  return fract(sin(p) * 43758.5453);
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
  float w1, w2, w3; vec2 v1, v2, v3;
  hexGrid(uv, w1, w2, w3, v1, v2, v3);
  float s1 = textureLod(u_heightArray, vec3(uv + hexHash22(v1), float(layer)), mip).r;
  float s2 = textureLod(u_heightArray, vec3(uv + hexHash22(v2), float(layer)), mip).r;
  float s3 = textureLod(u_heightArray, vec3(uv + hexHash22(v3), float(layer)), mip).r;
  vec3 w = pow(vec3(w1, w2, w3), vec3(3.0));
  w /= (w.x + w.y + w.z);
  return s1 * w.x + s2 * w.y + s3 * w.z;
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
  float dy = max(u_cameraPos.y - (u_verticalOffset + u_verticalScale), 0.0);
  float distToCam = sqrt(dXZ * dXZ + dy * dy);
  float morphT = clamp((distToCam - u_morphStart) / max(0.001, u_morphEnd - u_morphStart), 0.0, 1.0);
  float parentRes = u_patchResolution * 0.5;
  vec2 parentXZ = floor(localXZ * parentRes + 0.5) / parentRes;
  vec2 morphedXZ = mix(localXZ, parentXZ, morphT);

  vec2 worldXZ = u_patchOrigin + morphedXZ * u_patchSize;

  // Heightmap + splatmap UVs come from the TILE rect, not the node rect:
  // sub-tile nodes render a sub-region of their LOD-0 tile's textures.
  vec2 tileLocal = (worldXZ - u_tileOrigin) / u_tileSize;

  // Sample both heightmaps at the morphed world position and blend.
  // Parent UV is computed in world space so it lines up correctly with
  // the parent tile (which covers 2x the world area at the same texel
  // count). For sub-tile nodes the parent rect is usually this same tile,
  // making the height blend a no-op — by design.
  float hThis = texture(u_heightmap, tileUV(tileLocal, u_heightmapTexelSize)).r;
  vec2 parentUV = (worldXZ - u_parentOrigin) / u_parentSize;
  float hParent = texture(u_parentHeightmap, tileUV(parentUV, u_heightmapTexelSize)).r;
  float h = mix(hThis, hParent, morphT);
  float worldY = u_verticalOffset + h * u_verticalScale;

  // Per-material vertex displacement. Skips entirely when neither this node
  // nor its parent displaces. The morph zone blends this node's amplitude
  // toward the parent's so the LOD swap has no elevation pop.
  float dispScale = mix(u_displacementScale, u_parentDisplacementScale, morphT);
  if (max(u_displacementScale, u_parentDisplacementScale) > 0.0) {
    // Splat tiles share the height tiles' resolution + edge-aligned bake.
    vec4 sw = texture(u_splatmap, tileUV(tileLocal, u_heightmapTexelSize));
    float wsum = sw.r + sw.g + sw.b + sw.a;
    if (wsum > 0.001) sw /= wsum;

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
    float vertexSpacing = (u_patchSize / u_patchResolution) * (1.0 + morphT);
    float heightTexSize = float(textureSize(u_heightArray, 0).x);
    float hDisp = 0.0;
    if (u_layerR >= 0 && sw.r > 0.001) {
      hDisp += sampleHexHeight(worldXZ * u_layerTiling.r, u_layerR,
                 log2(max(vertexSpacing * u_layerTiling.r * heightTexSize, 1.0))) * sw.r;
    }
    if (u_layerG >= 0 && sw.g > 0.001) {
      hDisp += sampleHexHeight(worldXZ * u_layerTiling.g, u_layerG,
                 log2(max(vertexSpacing * u_layerTiling.g * heightTexSize, 1.0))) * sw.g;
    }
    if (u_layerB >= 0 && sw.b > 0.001) {
      hDisp += sampleHexHeight(worldXZ * u_layerTiling.b, u_layerB,
                 log2(max(vertexSpacing * u_layerTiling.b * heightTexSize, 1.0))) * sw.b;
    }
    if (u_layerA >= 0 && sw.a > 0.001) {
      hDisp += sampleHexHeight(worldXZ * u_layerTiling.a, u_layerA,
                 log2(max(vertexSpacing * u_layerTiling.a * heightTexSize, 1.0))) * sw.a;
    }
    worldY += hDisp * dispScale;
  }

  worldY -= skirt * u_skirtDepth;

  v_worldPos = vec3(worldXZ.x, worldY, worldXZ.y);
  v_worldXZ = worldXZ;
  v_morphT = morphT;

  // Three.js stock fog_vertex wants `mvPosition`; shadowmap_vertex wants
  // `worldPosition`; a-starry-sky's fog_vertex override wants `transformed`
  // (the local-space post-skinning position it then multiplies by modelMatrix
  // to get world). Our terrain mesh sits at identity modelMatrix and we've
  // already done the patch→world math, so `transformed` and `worldPosition`
  // both collapse to v_worldPos. Provide all three so any combination of
  // chunk overrides finds what it expects.
  vec3 transformed = v_worldPos;
  vec4 worldPosition = vec4(v_worldPos, 1.0);
  vec4 mvPosition = modelViewMatrix * worldPosition;
  gl_Position = projectionMatrix * mvPosition;

  #include <fog_vertex>
  #include <shadowmap_vertex>
}
