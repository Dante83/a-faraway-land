in float skirt;

uniform vec2 u_patchOrigin;
uniform float u_patchSize;
uniform sampler2D u_heightmap;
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
// height (alpha of ORM array) at this vertex, weighted-blend, and add to
// worldY. Director sets u_displacementScale to 0 on patches coarser than
// LOD 0 (mesh too sparse for material-scale displacement to be useful),
// AND we fade the displacement across the morph zone, so the LOD 0 →
// LOD 1 swap has no pop in elevation.
uniform sampler2D u_splatmap;
uniform sampler2DArray u_ormArray;
uniform int u_layerR;
uniform int u_layerG;
uniform int u_layerB;
uniform int u_layerA;
uniform vec4 u_layerTiling;
uniform float u_displacementScale;

out vec3 v_worldPos;
out vec2 v_worldXZ;
out float v_morphT;

#include <fog_pars_vertex>

void main() {
  vec2 localXZ = position.xz;
  vec2 preWorldXZ = u_patchOrigin + localXZ * u_patchSize;

  // Morph factor (0 = full detail, 1 = collapsed to parent grid).
  float distToCam = distance(u_cameraPos.xz, preWorldXZ);
  float morphT = clamp((distToCam - u_morphStart) / max(0.001, u_morphEnd - u_morphStart), 0.0, 1.0);
  float parentRes = u_patchResolution * 0.5;
  vec2 parentXZ = floor(localXZ * parentRes + 0.5) / parentRes;
  vec2 morphedXZ = mix(localXZ, parentXZ, morphT);

  vec2 worldXZ = u_patchOrigin + morphedXZ * u_patchSize;

  // Sample both heightmaps at the morphed world position and blend.
  // Parent UV is computed in world space so it lines up correctly with
  // the parent tile (which covers 2x the world area at the same texel
  // count).
  float hThis = texture(u_heightmap, morphedXZ).r;
  vec2 parentUV = (worldXZ - u_parentOrigin) / u_parentSize;
  float hParent = texture(u_parentHeightmap, parentUV).r;
  float h = mix(hThis, hParent, morphT);
  float worldY = u_verticalOffset + h * u_verticalScale;

  // Per-material vertex displacement. Skips entirely when scale is 0
  // (coarser LODs). Fades to 0 across the morph zone so geometry matches
  // the parent (undisplaced) at LOD swap time.
  if (u_displacementScale > 0.0) {
    vec4 sw = texture(u_splatmap, morphedXZ);
    float wsum = sw.r + sw.g + sw.b + sw.a;
    if (wsum > 0.001) sw /= wsum;
    float hDisp = 0.0;
    if (u_layerR >= 0 && sw.r > 0.001) {
      hDisp += texture(u_ormArray, vec3(worldXZ * u_layerTiling.r, float(u_layerR))).a * sw.r;
    }
    if (u_layerG >= 0 && sw.g > 0.001) {
      hDisp += texture(u_ormArray, vec3(worldXZ * u_layerTiling.g, float(u_layerG))).a * sw.g;
    }
    if (u_layerB >= 0 && sw.b > 0.001) {
      hDisp += texture(u_ormArray, vec3(worldXZ * u_layerTiling.b, float(u_layerB))).a * sw.b;
    }
    if (u_layerA >= 0 && sw.a > 0.001) {
      hDisp += texture(u_ormArray, vec3(worldXZ * u_layerTiling.a, float(u_layerA))).a * sw.a;
    }
    worldY += hDisp * u_displacementScale * (1.0 - morphT);
  }

  worldY -= skirt * u_skirtDepth;

  v_worldPos = vec3(worldXZ.x, worldY, worldXZ.y);
  v_worldXZ = worldXZ;
  v_morphT = morphT;

  // Three.js fog_vertex chunk wants a vec4 named mvPosition in scope to
  // compute the per-vertex fog depth. Declare it once and reuse for both
  // the chunk and gl_Position.
  vec4 mvPosition = modelViewMatrix * vec4(v_worldPos, 1.0);
  gl_Position = projectionMatrix * mvPosition;

  #include <fog_vertex>
}
