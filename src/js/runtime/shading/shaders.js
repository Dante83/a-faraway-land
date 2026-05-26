//Phase C terrain shaders, inlined as JS template strings.
//Phase D switches to src/python/create-shader.py pipeline when shaders gain
//splatmap, triplanar, and PBR layers. The "// @inject:foo" hookpoints survive
//the switch unchanged — siblings register chunks against them via core/material-extensions.

ALand.runtime = ALand.runtime || {};
ALand.runtime.shaders = ALand.runtime.shaders || {};

//Note: three.js ShaderMaterial auto-prepends `precision highp float;` and
//`attribute vec3 position;` (plus normal/uv, modelViewMatrix, projectionMatrix,
//etc.). Do NOT redeclare any of those — GLSL treats it as a redeclaration error.

ALand.runtime.shaders.terrainVert = [
  'attribute float skirt;',
  '',
  'uniform vec2 u_patchOrigin;',
  'uniform float u_patchSize;',
  'uniform sampler2D u_heightmap;',
  'uniform float u_heightmapTexelSize;',
  'uniform float u_verticalOffset;',
  'uniform float u_verticalScale;',
  'uniform float u_skirtDepth;',
  '',
  'varying vec3 v_worldPos;',
  'varying vec3 v_normal;',
  '',
  'void main() {',
  '  vec2 localXZ = position.xz;',
  '  vec2 worldXZ = u_patchOrigin + localXZ * u_patchSize;',
  '',
  '  float h = texture2D(u_heightmap, localXZ).r;',
  '  float worldY = u_verticalOffset + h * u_verticalScale;',
  '  worldY -= skirt * u_skirtDepth;',
  '',
  '  // Sobel-style normal from heightmap neighbours.',
  '  vec2 e = vec2(u_heightmapTexelSize, 0.0);',
  '  float hL = texture2D(u_heightmap, clamp(localXZ - e.xy, 0.0, 1.0)).r;',
  '  float hR = texture2D(u_heightmap, clamp(localXZ + e.xy, 0.0, 1.0)).r;',
  '  float hD = texture2D(u_heightmap, clamp(localXZ - e.yx, 0.0, 1.0)).r;',
  '  float hU = texture2D(u_heightmap, clamp(localXZ + e.yx, 0.0, 1.0)).r;',
  '  vec3 n = vec3(',
  '    (hL - hR) * u_verticalScale,',
  '    2.0 * u_heightmapTexelSize * u_patchSize,',
  '    (hD - hU) * u_verticalScale',
  '  );',
  '  v_normal = normalize(n);',
  '  v_worldPos = vec3(worldXZ.x, worldY, worldXZ.y);',
  '',
  '  gl_Position = projectionMatrix * modelViewMatrix * vec4(v_worldPos, 1.0);',
  '}'
].join('\n');

ALand.runtime.shaders.terrainFrag = [
  'varying vec3 v_worldPos;',
  'varying vec3 v_normal;',
  '',
  'uniform vec3 u_lightDir;',
  'uniform vec3 u_lightColor;',
  'uniform vec3 u_ambient;',
  'uniform vec3 u_baseColor;',
  '',
  'void main() {',
  '  vec3 n = normalize(v_normal);',
  '  float ndotl = max(0.0, dot(n, -u_lightDir));',
  '  vec3 col = u_baseColor * (u_ambient + u_lightColor * ndotl);',
  '  // @inject:atmosphericFog',
  '  gl_FragColor = vec4(col, 1.0);',
  '}'
].join('\n');
