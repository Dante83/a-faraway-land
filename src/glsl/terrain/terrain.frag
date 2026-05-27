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

// Splatmap channel → array layer index. -1 = channel unused.
uniform int u_layerR;
uniform int u_layerG;
uniform int u_layerB;
uniform int u_layerA;

// Per-channel world-space UV scale, one entry per splatmap channel R/G/B/A.
// Director computes this from MaterialLibrary.tiling (map.json "tiling"
// field) as `1.0 / tiling` → "world units per texture repeat".
uniform vec4 u_layerTiling;

uniform vec3 u_lightDir;
uniform vec3 u_lightColor;
uniform vec3 u_ambient;
uniform vec3 u_fallbackColor;

// Camera position is already in vertex; binding again in frag so we can
// compute view vector (PBR) and distance-from-camera (detail fade).
uniform vec3 u_cameraPos;

// Detail-normal distance fade. Material normal perturbations are useful
// up close and turn into noise/shimmer at range; we lerp the tangent-
// space detail toward (0,0,1) between these two world-space distances.
uniform float u_detailFadeStart;
uniform float u_detailFadeEnd;

out vec4 fragColor;

// Three.js fog uniforms + USE_FOG / FOG_EXP2 defines arrive automatically
// when `material.fog = true` and a scene.fog is set; this chunk only
// declares uniforms + varying, no gl_FragColor refs, so it's safe to
// include in GLSL3. The matching `fog_fragment` chunk DOES touch
// gl_FragColor (illegal under GLSL3 — `gl_` is a reserved prefix), so we
// inline the fog math at the bottom of main() against our `fragColor`
// output instead.
//
// Colorspace conversion is auto-prepended by Three.js for ShaderMaterial
// in GLSL3, so we don't include it. Tonemapping is opt-in per material;
// skipping for now — revisit when we want HDR-style output.
#include <fog_pars_fragment>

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

vec3 triplanarAlbedo(int layer, vec3 worldPos, vec3 w, float uvScale) {
  vec3 sX = texture(u_albedoArray, vec3(worldPos.yz * uvScale, float(layer))).rgb;
  vec3 sY = texture(u_albedoArray, vec3(worldPos.xz * uvScale, float(layer))).rgb;
  vec3 sZ = texture(u_albedoArray, vec3(worldPos.xy * uvScale, float(layer))).rgb;
  return sX * w.x + sY * w.y + sZ * w.z;
}

// Second-sample variant for the two-scale rotated blend that breaks up
// the obvious wallpaper-repeat at distance. Same triplanar layout but UVs
// are scaled larger (~2.3x) and rotated (~27°) so the same texture looks
// like a different texture, then we mix between the two by a low-freq
// noise mask in main(). Costs +3 taps per channel = +12 per fragment.
vec3 triplanarAlbedoAlt(int layer, vec3 worldPos, vec3 w, float uvScale) {
  const float scaleMul = 2.3;
  const float angle    = 0.47;
  float s = sin(angle), c = cos(angle);
  mat2 rot = mat2(c, -s, s, c);
  vec2 uvX = rot * (worldPos.yz * uvScale * scaleMul);
  vec2 uvY = rot * (worldPos.xz * uvScale * scaleMul);
  vec2 uvZ = rot * (worldPos.xy * uvScale * scaleMul);
  vec3 sX = texture(u_albedoArray, vec3(uvX, float(layer))).rgb;
  vec3 sY = texture(u_albedoArray, vec3(uvY, float(layer))).rgb;
  vec3 sZ = texture(u_albedoArray, vec3(uvZ, float(layer))).rgb;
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
vec3 triplanarORM(int layer, vec3 worldPos, vec3 w, float uvScale) {
  vec3 sX = texture(u_ormArray, vec3(worldPos.yz * uvScale, float(layer))).rgb;
  vec3 sY = texture(u_ormArray, vec3(worldPos.xz * uvScale, float(layer))).rgb;
  vec3 sZ = texture(u_ormArray, vec3(worldPos.xy * uvScale, float(layer))).rgb;
  return sX * w.x + sY * w.y + sZ * w.z;
}

// Triplanar normal in WORLD space. Each projection's tangent-space sample
// (RGB in [0,1] → XYZ in [-1,+1]) is swizzled into world space according
// to which axis was its "out of surface" direction. macroN's sign per axis
// flips the projection direction when the surface faces -X / -Y / -Z.
// Result is the world-space perturbation including the macro alignment;
// downstream code uses it directly (no extra TBN math needed).
vec3 triplanarNormalWorld(int layer, vec3 worldPos, vec3 macroN, vec3 w, float uvScale) {
  vec3 nX = texture(u_normalArray, vec3(worldPos.yz * uvScale, float(layer))).xyz * 2.0 - 1.0;
  vec3 nY = texture(u_normalArray, vec3(worldPos.xz * uvScale, float(layer))).xyz * 2.0 - 1.0;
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

  // Splat-weighted triplanar blend across the active channels. Detail
  // normal is accumulated in world space (triplanar already swizzled it),
  // so no separate TBN frame construction is needed. Albedo is two-scale-
  // blended to hide the obvious repeat lattice; normal and ORM keep the
  // single-scale sampling to save taps (their repeats are less visible).
  vec3 albedo = vec3(0.0);
  vec3 worldN = vec3(0.0);
  vec3 orm    = vec3(0.0);
  bool any = false;
  if (u_layerR >= 0 && weights.r > 0.001) {
    vec3 a1 = triplanarAlbedo(u_layerR,    v_worldPos, tpW, u_layerTiling.r);
    vec3 a2 = triplanarAlbedoAlt(u_layerR, v_worldPos, tpW, u_layerTiling.r);
    albedo += mix(a1, a2, tileMask) * weights.r;
    worldN += triplanarNormalWorld(u_layerR, v_worldPos, macroN, tpW, u_layerTiling.r) * weights.r;
    orm    += triplanarORM(u_layerR, v_worldPos, tpW, u_layerTiling.r) * weights.r;
    any = true;
  }
  if (u_layerG >= 0 && weights.g > 0.001) {
    vec3 a1 = triplanarAlbedo(u_layerG,    v_worldPos, tpW, u_layerTiling.g);
    vec3 a2 = triplanarAlbedoAlt(u_layerG, v_worldPos, tpW, u_layerTiling.g);
    albedo += mix(a1, a2, tileMask) * weights.g;
    worldN += triplanarNormalWorld(u_layerG, v_worldPos, macroN, tpW, u_layerTiling.g) * weights.g;
    orm    += triplanarORM(u_layerG, v_worldPos, tpW, u_layerTiling.g) * weights.g;
    any = true;
  }
  if (u_layerB >= 0 && weights.b > 0.001) {
    vec3 a1 = triplanarAlbedo(u_layerB,    v_worldPos, tpW, u_layerTiling.b);
    vec3 a2 = triplanarAlbedoAlt(u_layerB, v_worldPos, tpW, u_layerTiling.b);
    albedo += mix(a1, a2, tileMask) * weights.b;
    worldN += triplanarNormalWorld(u_layerB, v_worldPos, macroN, tpW, u_layerTiling.b) * weights.b;
    orm    += triplanarORM(u_layerB, v_worldPos, tpW, u_layerTiling.b) * weights.b;
    any = true;
  }
  if (u_layerA >= 0 && weights.a > 0.001) {
    vec3 a1 = triplanarAlbedo(u_layerA,    v_worldPos, tpW, u_layerTiling.a);
    vec3 a2 = triplanarAlbedoAlt(u_layerA, v_worldPos, tpW, u_layerTiling.a);
    albedo += mix(a1, a2, tileMask) * weights.a;
    worldN += triplanarNormalWorld(u_layerA, v_worldPos, macroN, tpW, u_layerTiling.a) * weights.a;
    orm    += triplanarORM(u_layerA, v_worldPos, tpW, u_layerTiling.a) * weights.a;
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

  // PBR shading. AO modulates ambient; GGX BRDF for the direct light
  // term. Roughness floor avoids the singularity at perfect smoothness
  // (which also gives chalky-shiny artifacts on materials whose ORM is
  // a placeholder).
  float ao        = orm.r;
  float roughness = max(orm.g, 0.05);
  float metalness = orm.b;

  vec3 V = normalize(u_cameraPos - v_worldPos);
  vec3 L = -u_lightDir;
  vec3 lit = u_ambient * ao * albedo +
            ggxBRDF(N, V, L, albedo, roughness, metalness) * u_lightColor;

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
}
