precision highp float;
precision highp sampler2DArray;

in vec3 v_worldPos;
in vec2 v_worldXZ;
in float v_morphT;

uniform vec2 u_patchOrigin;
uniform float u_patchSize;

// Heightmaps re-bound at fragment stage so we can derive the macro normal
// at fragment frequency (per-pixel) instead of at the LOD-tessellated
// vertex frequency. Both this-LOD and parent-LOD heightmaps are sampled
// so the gradient (and therefore lighting) blends smoothly across the
// morph zone, matching what the vertex shader does for positions.
uniform sampler2D u_heightmap;
uniform float u_heightmapTexelSize;
uniform float u_verticalScale;

uniform sampler2D u_parentHeightmap;
uniform vec2 u_parentOrigin;
uniform float u_parentSize;

uniform sampler2D u_splatmap;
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

// Splatmap channel → array layer index. -1 = channel unused.
uniform int u_layerR;
uniform int u_layerG;
uniform int u_layerB;
uniform int u_layerA;

// Per-channel world-space UV scale, one entry per splatmap channel R/G/B/A.
// Director computes this from MaterialLibrary.tiling (map.json "tiling"
// field) as `1.0 / tiling` → "world units per texture repeat".
uniform vec4 u_layerTiling;

uniform vec3 u_fallbackColor;

// Camera position is already in vertex; binding again in frag so we can
// compute view vector (PBR) and distance-from-camera (detail fade).
uniform vec3 u_cameraPos;

// Detail-normal distance fade. Material normal perturbations are useful
// up close and turn into noise/shimmer at range; we lerp the tangent-
// space detail toward (0,0,1) between these two world-space distances.
uniform float u_detailFadeStart;
uniform float u_detailFadeEnd;

// Diagnostic view selector, driven by the aland-debug-render HUD. 0 = normal
// shading; non-zero overrides fragColor with an isolated channel so we can
// inspect the pieces (albedo, macro normal, final normal, ORM, material
// height, triplanar weights, POM offset) and a neutral-lit pass that shades
// the real surface normal with a fixed white sun — bypassing the scene's HDR
// lights so we can judge the normals without the tone-mapped blowout.
uniform int u_debugView;

out vec4 fragColor;

// Three.js fog + lights + shadow uniforms arrive via the merged
// UniformsLib chunks and the material's fog/lights flags. The _pars_
// chunks below declare uniforms + structs + helpers; the corresponding
// non-pars chunks have gl_FragColor refs (illegal under GLSL3 — `gl_` is
// reserved), so we inline the equivalent math at the bottom of main()
// against our `fragColor` output instead.
//
// Colorspace conversion is auto-prepended by Three.js for ShaderMaterial
// in GLSL3, so we don't include it. Tonemapping is opt-in per material;
// skipping for now — revisit when we want HDR-style output.
#include <common>
#include <packing>
#include <fog_pars_fragment>
#include <lights_pars_begin>
#include <shadowmap_pars_fragment>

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
vec3 triplanarWeights(vec3 macroN) {
  vec3 w = pow(abs(macroN), vec3(4.0));
  return w / (w.x + w.y + w.z + 0.0001);
}

// All triplanar samplers take `yProjXZ` as the world-XZ to use for the
// Y-projection sample. For non-POM callers it's just worldPos.xz; for POM
// callers it's worldPos.xz + parallax_offset, so micro-displacement only
// affects ground-facing samples and not X/Z (cliff) projections.
vec3 triplanarAlbedo(int layer, vec3 worldPos, vec2 yProjXZ, vec3 w, float uvScale) {
  vec3 sX = texture(u_albedoArray, vec3(worldPos.yz * uvScale, float(layer))).rgb;
  vec3 sY = texture(u_albedoArray, vec3(yProjXZ     * uvScale, float(layer))).rgb;
  vec3 sZ = texture(u_albedoArray, vec3(worldPos.xy * uvScale, float(layer))).rgb;
  return sX * w.x + sY * w.y + sZ * w.z;
}

// Second-sample variants for the two-scale rotated blend that breaks up the
// obvious wallpaper-repeat at distance. Same triplanar layout, but UVs are
// scaled larger (~2.3x) and rotated (~27°) so the same texture looks like a
// different texture; main() then mixes between original and alt by a low-
// freq noise mask. Applied to albedo, normal, AND ORM — if any one of the
// three keeps single-scale sampling the eye locks onto its repeat lattice
// and the trick collapses (the previous "albedo-only" implementation was
// betrayed by the normal map). Cost: +3 taps per map per channel.
const float ALT_SCALE_MUL = 2.3;
const float ALT_ANGLE     = 0.47;

mat2 altRot() {
  float s = sin(ALT_ANGLE), c = cos(ALT_ANGLE);
  return mat2(c, -s, s, c);
}

vec3 triplanarAlbedoAlt(int layer, vec3 worldPos, vec2 yProjXZ, vec3 w, float uvScale) {
  mat2 rot = altRot();
  vec2 uvX = rot * (worldPos.yz * uvScale * ALT_SCALE_MUL);
  vec2 uvY = rot * (yProjXZ     * uvScale * ALT_SCALE_MUL);
  vec2 uvZ = rot * (worldPos.xy * uvScale * ALT_SCALE_MUL);
  vec3 sX = texture(u_albedoArray, vec3(uvX, float(layer))).rgb;
  vec3 sY = texture(u_albedoArray, vec3(uvY, float(layer))).rgb;
  vec3 sZ = texture(u_albedoArray, vec3(uvZ, float(layer))).rgb;
  return sX * w.x + sY * w.y + sZ * w.z;
}

vec3 triplanarNormalWorldAlt(int layer, vec3 worldPos, vec2 yProjXZ, vec3 macroN, vec3 w, float uvScale) {
  mat2 rot = altRot();
  vec2 uvX = rot * (worldPos.yz * uvScale * ALT_SCALE_MUL);
  vec2 uvY = rot * (yProjXZ     * uvScale * ALT_SCALE_MUL);
  vec2 uvZ = rot * (worldPos.xy * uvScale * ALT_SCALE_MUL);
  vec3 nX = texture(u_normalArray, vec3(uvX, float(layer))).xyz * 2.0 - 1.0;
  vec3 nY = texture(u_normalArray, vec3(uvY, float(layer))).xyz * 2.0 - 1.0;
  vec3 nZ = texture(u_normalArray, vec3(uvZ, float(layer))).xyz * 2.0 - 1.0;
  vec3 wX = vec3(nX.z * sign(macroN.x), nX.x, nX.y);
  vec3 wY = vec3(nY.x, nY.z * sign(macroN.y), nY.y);
  vec3 wZ = vec3(nZ.x, nZ.y, nZ.z * sign(macroN.z));
  return wX * w.x + wY * w.y + wZ * w.z;
}

vec3 triplanarORMAlt(int layer, vec3 worldPos, vec2 yProjXZ, vec3 w, float uvScale) {
  mat2 rot = altRot();
  vec2 uvX = rot * (worldPos.yz * uvScale * ALT_SCALE_MUL);
  vec2 uvY = rot * (yProjXZ     * uvScale * ALT_SCALE_MUL);
  vec2 uvZ = rot * (worldPos.xy * uvScale * ALT_SCALE_MUL);
  vec3 sX = texture(u_ormArray, vec3(uvX, float(layer))).rgb;
  vec3 sY = texture(u_ormArray, vec3(uvY, float(layer))).rgb;
  vec3 sZ = texture(u_ormArray, vec3(uvZ, float(layer))).rgb;
  return sX * w.x + sY * w.y + sZ * w.z;
}

// Cheap procedural noise for the two-scale blend mask. No new texture
// taps; just hash + bilinear smoothstep. Single sample per fragment at a
// low world-space frequency (~80m wavelength here) is plenty to break up
// the repeat pattern.
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise2D(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i + vec2(0.0, 0.0)), hash21(i + vec2(1.0, 0.0)), u.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

// ORM convention: R = ambient occlusion, G = roughness, B = metalness.
vec3 triplanarORM(int layer, vec3 worldPos, vec2 yProjXZ, vec3 w, float uvScale) {
  vec3 sX = texture(u_ormArray, vec3(worldPos.yz * uvScale, float(layer))).rgb;
  vec3 sY = texture(u_ormArray, vec3(yProjXZ     * uvScale, float(layer))).rgb;
  vec3 sZ = texture(u_ormArray, vec3(worldPos.xy * uvScale, float(layer))).rgb;
  return sX * w.x + sY * w.y + sZ * w.z;
}

// Triplanar normal in WORLD space. Each projection's tangent-space sample
// (RGB in [0,1] → XYZ in [-1,+1]) is swizzled into world space according
// to which axis was its "out of surface" direction. macroN's sign per axis
// flips the projection direction when the surface faces -X / -Y / -Z.
// Result is the world-space perturbation including the macro alignment;
// downstream code uses it directly (no extra TBN math needed).
vec3 triplanarNormalWorld(int layer, vec3 worldPos, vec2 yProjXZ, vec3 macroN, vec3 w, float uvScale) {
  vec3 nX = texture(u_normalArray, vec3(worldPos.yz * uvScale, float(layer))).xyz * 2.0 - 1.0;
  vec3 nY = texture(u_normalArray, vec3(yProjXZ     * uvScale, float(layer))).xyz * 2.0 - 1.0;
  vec3 nZ = texture(u_normalArray, vec3(worldPos.xy * uvScale, float(layer))).xyz * 2.0 - 1.0;
  // X-projection: tangent plane = YZ. (nx,ny,nz) in TS → (z * sign, x, y) in world.
  // Y-projection: tangent plane = XZ. (nx,ny,nz) in TS → (x, z * sign, y) in world.
  // Z-projection: tangent plane = XY. (nx,ny,nz) in TS → (x, y, z * sign) in world.
  vec3 wX = vec3(nX.z * sign(macroN.x), nX.x, nX.y);
  vec3 wY = vec3(nY.x, nY.z * sign(macroN.y), nY.y);
  vec3 wZ = vec3(nZ.x, nZ.y, nZ.z * sign(macroN.z));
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

  vec3 F0 = mix(vec3(0.04), albedo, metalness);
  float alpha = roughness * roughness;
  float alpha2 = alpha * alpha;

  float denom = NoH * NoH * (alpha2 - 1.0) + 1.0;
  float D = alpha2 / (3.14159265 * denom * denom);

  float k = (roughness + 1.0) * (roughness + 1.0) / 8.0;
  float gV = NoV / (NoV * (1.0 - k) + k);
  float gL = NoL / (NoL * (1.0 - k) + k);
  float G = gV * gL;

  vec3 F = F0 + (1.0 - F0) * pow(1.0 - VoH, 5.0);

  vec3 spec = (D * G * F) / max(4.0 * NoV * NoL, 0.001);
  vec3 kd = (1.0 - F) * (1.0 - metalness);
  vec3 diff = kd * albedo / 3.14159265;

  return (diff + spec) * NoL;
}

// ----- material-height sampling + POM -----------------------------------
//
// Height for parallax-occlusion is sampled Y-projection only (the ground-
// facing direction). We don't run POM on the X/Z projections because (a) it
// quickly becomes incoherent across triplanar projections — different
// projections want different offset directions — and (b) cliffs are usually
// rendered far enough below the macro-normal threshold that they fall
// outside the close-distance POM window anyway. Cliffs end up sampling the
// material height map indirectly via the regular albedo/normal/ORM blend.

// Two-scale rotated blend, same as albedo/normal/ORM. If the height field
// keeps single-scale sampling while the colour/normal break up the repeat,
// the POM displacement tiles on its own lattice and visibly disagrees with
// the surface under it. Costs a second tap per active channel inside the
// POM march; the user opted in for the coherence. tileMask is the same low-
// freq mask main() uses, threaded down so every sampler picks the same scale.
float triplanarHeight(int layer, vec2 yProjXZ, float uvScale, float tileMask) {
  float h1 = texture(u_heightArray, vec3(yProjXZ * uvScale, float(layer))).r;
  vec2 uvAlt = altRot() * (yProjXZ * uvScale * ALT_SCALE_MUL);
  float h2 = texture(u_heightArray, vec3(uvAlt, float(layer))).r;
  return mix(h1, h2, tileMask);
}

// Splat-weighted material height at a given world XZ. The POM ray-march hits
// this once per step, two taps per active channel (two-scale blend). uvScale
// + splatWeights + tileMask match the dispatch site so the height agrees with
// what the surface samplers will see at the same XZ.
float sampleBlendedMaterialHeight(vec2 worldXZ, vec4 splatWeights, vec4 layerTiling, float tileMask) {
  float total = 0.0;
  float wsum  = 0.0;
  if (u_layerR >= 0 && splatWeights.r > 0.001) {
    total += triplanarHeight(u_layerR, worldXZ, layerTiling.r, tileMask) * splatWeights.r;
    wsum  += splatWeights.r;
  }
  if (u_layerG >= 0 && splatWeights.g > 0.001) {
    total += triplanarHeight(u_layerG, worldXZ, layerTiling.g, tileMask) * splatWeights.g;
    wsum  += splatWeights.g;
  }
  if (u_layerB >= 0 && splatWeights.b > 0.001) {
    total += triplanarHeight(u_layerB, worldXZ, layerTiling.b, tileMask) * splatWeights.b;
    wsum  += splatWeights.b;
  }
  if (u_layerA >= 0 && splatWeights.a > 0.001) {
    total += triplanarHeight(u_layerA, worldXZ, layerTiling.a, tileMask) * splatWeights.a;
    wsum  += splatWeights.a;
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
  vec3 worldPos, vec3 macroN, vec4 splatWeights, vec4 layerTiling, vec3 cameraPos, float tileMask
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
    float h = sampleBlendedMaterialHeight(worldPos.xz + offsetXZ, splatWeights, layerTiling, tileMask);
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

// Macro normal from 4-tap heightmap gradient on a single heightmap.
// Stencil width: 2 texels each side (gradient spans 4 texels). Wider
// stencil averages over more 8-bit height steps to wash out quantization
// banding cheaply; the proper fix is a 16-bit heightmap decoder.
// worldSize is the world-space extent the heightmap covers (patch size for
// this-LOD, parent tile size for parent-LOD).
vec3 macroNormalFromHmap(sampler2D hmap, vec2 hmapUV, float worldSize) {
  float stencil = 2.0;
  vec2 e = vec2(u_heightmapTexelSize * stencil, 0.0);
  float hL = texture(hmap, clamp(hmapUV - e.xy, 0.0, 1.0)).r;
  float hR = texture(hmap, clamp(hmapUV + e.xy, 0.0, 1.0)).r;
  float hD = texture(hmap, clamp(hmapUV - e.yx, 0.0, 1.0)).r;
  float hU = texture(hmap, clamp(hmapUV + e.yx, 0.0, 1.0)).r;
  float worldStep = 2.0 * u_heightmapTexelSize * stencil * worldSize;
  return normalize(vec3(
    (hL - hR) * u_verticalScale,
    worldStep,
    (hD - hU) * u_verticalScale
  ));
}

// Blended macro normal: this-LOD and parent-LOD gradients mixed by morphT.
// Outside the morph zone (morphT = 0) only this-LOD contributes; inside,
// the lighting transitions smoothly to what the parent patch will render
// after the LOD swap. 8 taps total per fragment.
vec3 macroNormalBlended(vec2 thisUV) {
  vec3 nThis = macroNormalFromHmap(u_heightmap, thisUV, u_patchSize);
  vec2 parentUV = (v_worldXZ - u_parentOrigin) / u_parentSize;
  vec3 nParent = macroNormalFromHmap(u_parentHeightmap, parentUV, u_parentSize);
  return normalize(mix(nThis, nParent, v_morphT));
}

// One splat channel's contribution: two-scale rotated blend on albedo,
// normal, AND ORM, weighted by the channel weight and accumulated into the
// out params. yProjXZ is the world-XZ to sample the Y projection at (POM
// pre-offsets it; non-POM callers pass worldPos.xz).
void blendChannel(
  int layer, float weight, float uvScale, float tileMask,
  vec3 macroN, vec3 tpW, vec3 worldPos, vec2 yProjXZ,
  inout vec3 albedo, inout vec3 worldN, inout vec3 orm
){
  vec3 a1 = triplanarAlbedo(layer,        worldPos, yProjXZ, tpW, uvScale);
  vec3 a2 = triplanarAlbedoAlt(layer,     worldPos, yProjXZ, tpW, uvScale);
  albedo += mix(a1, a2, tileMask) * weight;
  vec3 n1 = triplanarNormalWorld(layer,    worldPos, yProjXZ, macroN, tpW, uvScale);
  vec3 n2 = triplanarNormalWorldAlt(layer, worldPos, yProjXZ, macroN, tpW, uvScale);
  worldN += mix(n1, n2, tileMask) * weight;
  vec3 o1 = triplanarORM(layer,    worldPos, yProjXZ, tpW, uvScale);
  vec3 o2 = triplanarORMAlt(layer, worldPos, yProjXZ, tpW, uvScale);
  orm    += mix(o1, o2, tileMask) * weight;
}

void main() {
  // Splatmap weights at this fragment's patch-local UV.
  vec2 localUV = (v_worldXZ - u_patchOrigin) / u_patchSize;
  vec4 weights = texture(u_splatmap, localUV);
  float wsum = weights.r + weights.g + weights.b + weights.a;
  if (wsum > 0.001) weights /= wsum;

  // Macro normal from blended heightmaps, then triplanar weights derived
  // from it. Sharpened |macroN| keeps the projection blend tight enough
  // that nearly-horizontal cliff faces show the XY/YZ projection cleanly
  // instead of smearing across all three.
  vec3 macroN = macroNormalBlended(localUV);
  vec3 tpW = triplanarWeights(macroN);

  // Tiling-breakup mask: low-freq procedural noise (~80m wavelength) used
  // to mix between two sample scales of each material's albedo. Sampled
  // once per fragment.
  float tileMask = noise2D(v_worldXZ * 0.0125);

  // Parallax-occlusion offset for the Y projection (ground-facing samples).
  // Ray-marches the splat-weighted material height field along the view ray
  // and returns the world-XZ offset where the ray hits the surface. Faded
  // out on cliffs (|macroN.y| low) and past u_pomFadeEnd. yProjXZ is what
  // every triplanar sampler uses for its Y-projection UV from here on.
  vec2 pomOffset = computeParallaxOffset(v_worldPos, macroN, weights, u_layerTiling, u_cameraPos, tileMask);
  vec2 yProjXZ   = v_worldPos.xz + pomOffset;

  // Splat-weighted triplanar blend across the active channels. Detail normal
  // is accumulated in world space (triplanar already swizzled it), so no
  // separate TBN frame construction is needed. All three maps are now two-
  // scale-blended via the same tileMask so they stay coherent — if albedo
  // is at scale-A and normal at scale-B in the same fragment, the lighting
  // disagrees with the colour and the trick breaks.
  vec3 albedo = vec3(0.0);
  vec3 worldN = vec3(0.0);
  vec3 orm    = vec3(0.0);
  bool any = false;
  if (u_layerR >= 0 && weights.r > 0.001) {
    blendChannel(u_layerR, weights.r, u_layerTiling.r, tileMask, macroN, tpW, v_worldPos, yProjXZ, albedo, worldN, orm);
    any = true;
  }
  if (u_layerG >= 0 && weights.g > 0.001) {
    blendChannel(u_layerG, weights.g, u_layerTiling.g, tileMask, macroN, tpW, v_worldPos, yProjXZ, albedo, worldN, orm);
    any = true;
  }
  if (u_layerB >= 0 && weights.b > 0.001) {
    blendChannel(u_layerB, weights.b, u_layerTiling.b, tileMask, macroN, tpW, v_worldPos, yProjXZ, albedo, worldN, orm);
    any = true;
  }
  if (u_layerA >= 0 && weights.a > 0.001) {
    blendChannel(u_layerA, weights.a, u_layerTiling.a, tileMask, macroN, tpW, v_worldPos, yProjXZ, albedo, worldN, orm);
    any = true;
  }
  if (!any) {
    // No splat weights yet — fallback colour, no perturbation, dielectric.
    albedo = u_fallbackColor;
    worldN = macroN;
    orm    = vec3(1.0, 0.6, 0.0);
  }

  // Distance-fade the detail-perturbed normal back toward pure macroN so
  // material detail dies out before mip aliasing kicks in and texture
  // repetition becomes visible.
  float distFromCam = distance(v_worldPos, u_cameraPos);
  float fadeT = smoothstep(u_detailFadeStart, u_detailFadeEnd, distFromCam);
  vec3 N = normalize(mix(normalize(worldN), macroN, fadeT));

  // PBR shading. AO modulates ambient; GGX BRDF for each scene light's
  // direct contribution. Roughness floor avoids the singularity at perfect
  // smoothness (which also gives chalky-shiny artifacts on materials whose
  // ORM is a placeholder).
  float ao        = orm.r;
  float roughness = max(orm.g, 0.05);
  float metalness = orm.b;

  vec3 V = normalize(u_cameraPos - v_worldPos);

  // Three.js puts light directions in VIEW space (transformDirection by
  // viewMatrix in WebGLLights.uploadLight). Our shading is in WORLD space
  // (v_worldPos, world-space N from triplanar), so we rotate each light's
  // direction back: world = (viewMatrix^T) * view. viewMatrix is pure
  // rotation+translation, so the transpose of its 3×3 rotation IS the
  // inverse for direction vectors. One mat3 build per fragment, reused
  // across every light loop.
  mat3 invViewRot = transpose(mat3(viewMatrix));

  vec3 lit = ambientLightColor * ao * albedo;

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
    DirectionalLight dl;
    vec3 dirL;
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
      dirShadow = 1.0;
      #if defined(USE_SHADOWMAP) && UNROLLED_LOOP_INDEX < NUM_DIR_LIGHT_SHADOWS
        ds = directionalLightShadows[i];
        dirShadow = getShadow(directionalShadowMap[i], ds.shadowMapSize, ds.shadowBias, ds.shadowRadius, vDirectionalShadowCoord[i]);
      #endif
      lit += ggxBRDF(N, V, dirL, albedo, roughness, metalness) * dl.color * dirShadow;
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
      lit += hemiContrib * ao * albedo;
    }
    #pragma unroll_loop_end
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
  lit = max(lit, 0.0);
  #ifdef TONE_MAPPING
    lit = toneMapping(lit);
  #endif

  fragColor = vec4(lit, 1.0);

  // Inline Three.js fog. `vFogDepth` comes from fog_vertex (declared by
  // fog_pars_fragment as a varying). USE_FOG + FOG_EXP2 are defined by
  // Three.js based on scene.fog type; we handle both.
  #ifdef USE_FOG
    #ifdef FOG_EXP2
      float fogFactor = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);
    #else
      float fogFactor = smoothstep(fogNear, fogFar, vFogDepth);
    #endif
    fragColor.rgb = mix(fragColor.rgb, fogColor, clamp(fogFactor, 0.0, 1.0));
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
      float h = sampleBlendedMaterialHeight(yProjXZ, weights, u_layerTiling, tileMask);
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
    }
    fragColor = vec4(dbg, 1.0);
  }
}
