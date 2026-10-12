//NoiseGenGPU — GPU fast path for the NoiseField archetype generator.
//
//Mirrors src/js/runtime/terrain/NoiseField.js in GLSL (same hash constants, same
//lattice/shaper structure) and renders the whole-world delta grid with the
//SplatGPU pattern: RawShaderMaterial GLSL3, fullscreen triangle, float render
//target, readRenderTargetPixels in THREE's flipY=false index-0-first convention
//(no vertical flip anywhere).
//
//CHUNKING / SEAMS. A grid larger than CHUNK² renders in multiple passes into ONE
//reused CHUNK² RGBA32F target. Every texel's world position derives from its
//GLOBAL grid index (u_gridOrigin + gl_FragCoord → cell centre), and chunks
//PARTITION the grid — no texel is computed twice, nothing is stitched, so no
//chunk layout can seam. There are no neighbour taps in any shaper (all analytic
//per-texel), so no apron is needed either (contrast SplatGPU's mirror-tap fix).
//
//CONSISTENCY. Bit parity with the CPU reference is NOT required: the caller
//caches the generated grid by content hash and that grid is the single producer
//for every downstream consumer (replay, stream-in, LOD box-filter), so CPU/GPU
//float drift can only ever mean a whole-field regenerate, never a seam.
//
//generate(spec) → Float32Array(n²) | null (null → caller falls back to
//NoiseField.generate). spec = { type, seed, params, n, worldX, worldZ, vScale,
//version?, onProgress? } — the same spec NoiseField.generate takes (params normalized via
//NoiseField.normalize; the uniform pack order is Object.keys(NoiseField.defaults),
//the one param-order truth both sides share).
//
//Classic ES5. Constructed by the editor bridge once a renderer exists.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){

  var CHUNK = 2048;   //render-target budget per pass (2048² RGBA32F = 64 MB readback buffer)

  var VERT = [
    'precision highp float;',
    'in vec3 position;',
    'void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }'
  ].join('\n');

  //Direct GLSL port of NoiseField's primitives + shapers. uint arithmetic wraps
  //mod 2^32 exactly like Math.imul's int32 wrap, so the lattice structure matches
  //the CPU reference (float rounding differs — accepted, see header).
  var FRAG = [
    'precision highp float;',
    'precision highp int;',
    'out vec4 fragColor;',
    'uniform int   u_type;',        //index into NoiseField.TYPES order
    'uniform int   u_seed;',
    'uniform int   u_version;',     //payload.v (NoiseField VERSIONING; 1 = original shapers)
    'uniform vec2  u_gridOrigin;',  //this pass\'s global texel offset
    'uniform vec2  u_cell;',        //world units per grid cell (worldX/n, worldZ/n)',
    'uniform vec2  u_world;',       //world spans (strato resolves its fractional centre)',
    'uniform float u_invV;',        //1/vScale — meters → normalized height
    'uniform float u_prm[8];',      //params in Object.keys(defaults(type)) order',
    'uniform float u_drv[4];',      //NoiseField.derive() — v3 per-field thresholds
    'uniform float u_cal[6];',      //NoiseField.CALIB: MOUNT3, BAD3, TER3
    'uniform float u_texel;',       //world units per texel (v3 octave / alias limits)
    '',
    'float hashv(int ix, int iz, int sd){',
    '  uint h = (uint(ix) * 73856093u) ^ (uint(iz) * 19349663u) ^ (uint(sd) * 83492791u);',
    '  h ^= h >> 16u;',
    '  h *= 0x45d9f3bu;',
    '  h ^= h >> 16u;',
    '  return float(h) * (1.0 / 4294967295.0);',
    '}',
    'float vnoise(vec2 p, int sd){',
    '  vec2 f = floor(p);',
    '  int ix0 = int(f.x), iz0 = int(f.y);',
    '  vec2 u = p - f;',
    '  u = u * u * (3.0 - 2.0 * u);',
    '  float v00 = hashv(ix0, iz0, sd),     v10 = hashv(ix0 + 1, iz0, sd);',
    '  float v01 = hashv(ix0, iz0 + 1, sd), v11 = hashv(ix0 + 1, iz0 + 1, sd);',
    '  return mix(mix(v00, v10, u.x), mix(v01, v11, u.x), u.y);',
    '}',
    //v3 (u_version >= 3): each octave rotated 36.87° (3-4-5) against the last,
    //and ridged on gradient noise — see NoiseField's v3 primitives.
    'vec2 octStep(vec2 q){',
    '  if(u_version >= 3) return vec2(q.x * 0.8 - q.y * 0.6, q.x * 0.6 + q.y * 0.8) * 2.0;',
    '  return q * 2.0;',
    '}',
    'float gnoise(vec2 p, int sd){',
    '  vec2 f = floor(p);',
    '  int ix0 = int(f.x), iz0 = int(f.y);',
    '  vec2 d = p - f;',
    '  float a00 = hashv(ix0, iz0, sd) * 6.283185307179586;',
    '  float a10 = hashv(ix0 + 1, iz0, sd) * 6.283185307179586;',
    '  float a01 = hashv(ix0, iz0 + 1, sd) * 6.283185307179586;',
    '  float a11 = hashv(ix0 + 1, iz0 + 1, sd) * 6.283185307179586;',
    '  float g00 = dot(vec2(cos(a00), sin(a00)), d);',
    '  float g10 = dot(vec2(cos(a10), sin(a10)), d - vec2(1.0, 0.0));',
    '  float g01 = dot(vec2(cos(a01), sin(a01)), d - vec2(0.0, 1.0));',
    '  float g11 = dot(vec2(cos(a11), sin(a11)), d - vec2(1.0, 1.0));',
    '  vec2 u = d * d * d * (d * (d * 6.0 - 15.0) + 10.0);',
    '  return mix(mix(g00, g10, u.x), mix(g01, g11, u.x), u.y) * 1.4142135623730951;',
    '}',
    'float fbm(vec2 p, int sd, int oct, float pers){',
    '  float v = 0.0, a = 1.0, nrm = 0.0;',
    '  vec2 q = p;',
    '  for(int o = 0; o < 12; o++){',
    '    if(o >= oct) break;',
    '    v += vnoise(q, sd + o * 127) * a;',
    '    nrm += a; q = octStep(q); a *= pers;',
    '  }',
    '  return v / nrm;',
    '}',
    'float ridged(vec2 p, int sd, int oct, float sharp){',
    '  float sum = 0.0, a = 0.5, nrm = 0.0, w = 1.0;',
    '  vec2 q = p;',
    '  for(int o = 0; o < 12; o++){',
    '    if(o >= oct) break;',
    '    float n = (u_version >= 3) ? gnoise(q, sd + o * 197) : vnoise(q, sd + o * 197) * 2.0 - 1.0;',
    '    float r = pow(max(1.0 - abs(n), 0.0), sharp) * w;',
    '    w = clamp(r * 2.0, 0.0, 1.0);',
    '    sum += r * a; nrm += a; q = octStep(q); a *= 0.5;',
    '  }',
    '  return sum / nrm;',
    '}',
    'int octFor(float period, int lo, int hi){',
    '  int n = int(floor(log2(period / (2.0 * u_texel)))) + 1;',
    '  return clamp(n, lo, hi);',
    '}',
    'float nyq(float period, float k){ return clamp(period / (u_texel * k) - 1.0, 0.0, 1.0); }',
    //Jittered lattice feature point of one cell — the shared scatter primitive
    //(karst domes / volcanic cones accumulate per-point contributions over the
    //3×3 neighbourhood; nothing nearest-cell — see the Voronoi-cliff note in
    //NoiseField.js).
    'vec2 featPt(int ix, int iz, int sd){',
    '  float ha = hashv(ix, iz, sd);',
    '  float hb = hashv(ix, iz, sd ^ (-1640531527));',   //0x9e3779b9 as int32
    '  return vec2(float(ix), float(iz)) + 0.5 + (vec2(ha, hb) - 0.5) * 0.85;',
    '}',
    //p.x warps FIRST, then p.y\'s warp fbm reads the warped x — mirrors the CPU order.
    'float warpedFbm(vec2 p, int sd, int oct, float wrp){',
    '  if(wrp > 0.0){',
    '    p.x += (fbm(p * 0.5, sd + 1013, 3, 0.5) * 2.0 - 1.0) * wrp * 2.0;',
    '    p.y += (fbm(p * 0.5, sd + 2027, 3, 0.5) * 2.0 - 1.0) * wrp * 2.0;',
    '  }',
    '  return fbm(p, sd, oct, 0.5);',
    '}',
    'float terraceQ(float u, float edge){',
    '  float b = floor(u);',
    '  return b + smoothstep(1.0 - max(1e-4, edge), 1.0, u - b);',
    '}',
    '',
    //--- shapers: delta in METERS at world pos w. u_prm order per type =
    //--- Object.keys(NoiseField.defaults(type)): [0]=scale, [1]=amplitude, then extras.
    'const float PI = 3.141592653589793;',
    'float shDunes(vec2 w){',                       //orientation, asymmetry, warp
    '  float ca = cos(u_prm[2] * PI / 180.0), sa = sin(u_prm[2] * PI / 180.0);',
    '  float rx = (w.x * ca + w.y * sa) / u_prm[0];',
    '  float ry = (w.y * ca - w.x * sa) / u_prm[0];',
    '  float u = rx + (fbm(vec2(rx, ry) * 0.35, u_seed + 7, 3, 0.5) * 2.0 - 1.0) * u_prm[4] * 2.2;',
    '  float t = u - floor(u);',
    '  float a = 0.45 + 0.35 * u_prm[3];',
    '  float s = 0.10;',
    '  float fieldM = smoothstep(0.32, 0.6, fbm(w / (u_prm[0] * 14.0), u_seed + 11, 3, 0.5));',
    '  float hVar = 0.45 + 0.55 * fbm(w / (u_prm[0] * 4.0), u_seed + 19, 3, 0.5);',
    '  bool v3 = u_version >= 3;',
    '  if(v3) s = clamp(fieldM * hVar * u_prm[1] / (0.6745 * u_prm[0]), 0.01, max(0.01, 1.0 - a));',
    '  float p = (t < a) ? pow(t / a, 1.7) : ((t < a + s) ? 1.0 - (t - a) / s : 0.0);',
    '  float u2 = u * 5.0, t2 = u2 - floor(u2);',
    '  float rip = ((t2 < 0.7) ? pow(t2 / 0.7, 1.5) : 1.0 - (t2 - 0.7) / 0.3) * 0.08;',
    '  if(v3) rip *= nyq(u_prm[0] / 5.0, 4.0) * ((t < a) ? 1.0 - smoothstep(a * 0.85, a, t) : 0.0);',
    '  return p * (1.0 + rip) * fieldM * hVar * u_prm[1];',
    '}',
    'float shHills(vec2 w){',                       //octaves, persistence
    '  int oct = int(u_prm[2]);',
    '  if(u_version >= 3) oct = min(oct, octFor(u_prm[0], 1, 8));',
    '  return (fbm(w / u_prm[0], u_seed, oct, u_prm[3]) * 2.0 - 1.0) * u_prm[1];',
    '}',
    'float shMountains(vec2 w){',                   //sharpness, warp
    '  vec2 p = w / u_prm[0];',
    '  if(u_prm[3] > 0.0){',
    '    p.x += (fbm(p * 0.4, u_seed + 1013, 3, 0.5) * 2.0 - 1.0) * u_prm[3] * 1.5;',
    '    p.y += (fbm(p * 0.4, u_seed + 2027, 3, 0.5) * 2.0 - 1.0) * u_prm[3] * 1.5;',
    '  }',
    '  if(u_version >= 3) return (ridged(p, u_seed, octFor(u_prm[0], 1, 12), u_prm[2]) - u_cal[0]) * u_cal[1] * u_prm[1];',
    '  return (ridged(p, u_seed, 6, u_prm[2]) - 0.25) * u_prm[1];',
    '}',
    'float shMesas(vec2 w){',                       //plateau, edge, roughness
    '  float f = warpedFbm(w / u_prm[0], u_seed, 5, 0.35);',
    '  float th = 0.75 - 0.5 * u_prm[2];',
    '  float m = (u_version >= 3) ? smoothstep(u_drv[0], u_drv[1], f) : smoothstep(th, th + u_prm[3], f);',
    '  float rough = fbm(w / u_prm[0] * 9.0, u_seed + 71, 3, 0.5) * 2.0 - 1.0;',
    '  return m * u_prm[1] * (1.0 + rough * u_prm[4] * 0.2);',
    '}',
    'float shCanyons(vec2 w){',                     //width, steps
    '  vec2 p = w / u_prm[0];',
    '  p.x += (fbm(p * 0.6, u_seed + 1013, 3, 0.5) * 2.0 - 1.0) * 0.55;',
    '  p.y += (fbm(p * 0.6, u_seed + 2027, 3, 0.5) * 2.0 - 1.0) * 0.55;',
    '  float w1 = (u_version >= 3) ? u_drv[0] : max(0.02, u_prm[2]) * 0.5;',
    '  float F1 = fbm(p, u_seed, 4, 0.5) * 2.0 - 1.0;',
    '  float F2 = fbm(p * 2.3 + vec2(17.1, -8.7), u_seed + 901, 4, 0.5) * 2.0 - 1.0;',
    '  float c1 = max(1.0 - abs(F1) / w1, 0.0);',
    '  float c2 = max(1.0 - abs(F2) / (w1 * 0.55), 0.0);',
    '  float c = max(c1, 0.55 * c2);',
    '  float q = terraceQ(clamp(c, 0.0, 1.0) * u_prm[3], 0.45) / u_prm[3];',
    '  return -clamp(q, 0.0, 1.0) * u_prm[1];',
    '}',
    'float shKarst(vec2 w){',                       //density, sinkDepth
    '  vec2 p = w / u_prm[0];',
    '  p.x += (fbm(p * 1.7, u_seed + 1013, 3, 0.5) * 2.0 - 1.0) * 0.22;',
    '  p.y += (fbm(p * 1.7, u_seed + 2027, 3, 0.5) * 2.0 - 1.0) * 0.22;',
    '  float cluster = smoothstep(0.34, 0.62, fbm(p * 0.22, u_seed + 23, 3, 0.5));',
    '  vec2 c = floor(p);',
    '  float tower = 0.0;',
    '  for(int dz = -1; dz <= 1; dz++){',
    '    for(int dx = -1; dx <= 1; dx++){',
    '      int ix = int(c.x) + dx, iz = int(c.y) + dz;',
    '      if(hashv(ix, iz, u_seed + 3) >= u_prm[2]) continue;',
    '      float r = 0.34 + 0.28 * hashv(ix, iz, u_seed + 7);',
    '      float t = 1.0 - distance(p, featPt(ix, iz, u_seed)) / r;',
    '      if(t <= 0.0) continue;',
    '      float f = clamp(t, 0.0, 1.0); f = f * f * (3.0 - 2.0 * f);',
    '      tower = max(tower, pow(f, 0.45) * (0.55 + 0.45 * hashv(ix, iz, u_seed + 9)));',
    '    }',
    '  }',
    '  vec2 sp = p * 1.25 + vec2(37.7, -11.3);',
    '  vec2 sc = floor(sp);',
    '  float sink = 0.0;',
    '  for(int dz2 = -1; dz2 <= 1; dz2++){',
    '    for(int dx2 = -1; dx2 <= 1; dx2++){',
    '      int jx = int(sc.x) + dx2, jz = int(sc.y) + dz2;',
    '      if(hashv(jx, jz, u_seed + 5503) >= 0.4) continue;',
    '      float st = 1.0 - distance(sp, featPt(jx, jz, u_seed + 5501)) / 0.38;',
    '      if(st <= 0.0) continue;',
    '      float sf = clamp(st, 0.0, 1.0); sf = sf * sf * (3.0 - 2.0 * sf);',
    '      sink = max(sink, sf);',
    '    }',
    '  }',
    '  float plain = (fbm(p * 3.1, u_seed + 907, 3, 0.5) * 2.0 - 1.0) * 0.05;',
    '  return (tower * cluster - sink * u_prm[3] * 0.5 + plain) * u_prm[1];',
    '}',
    'float shBadlands(vec2 w){',                    //step, fluting
    '  bool v3 = u_version >= 3;',
    '  float r = ridged(w / u_prm[0], u_seed, v3 ? octFor(u_prm[0], 1, 8) : 5, 2.0);',
    '  if(v3) r = (r - u_cal[2]) * u_cal[3];',
    '  float h = r * u_prm[1];',
    '  float u = h / u_prm[2];',
    '  float band = floor(u);',
    '  float rp = smoothstep(1.0 - 0.12, 1.0, u - band);',
    '  float q = (band + rp) * u_prm[2];',
    '  float j0 = hashv(int(band), 977, u_seed + 31) - 0.5;',
    '  float j1 = hashv(int(band) + 1, 977, u_seed + 31) - 0.5;',
    '  q += (j0 + (j1 - j0) * rp) * u_prm[2] * 0.35;',
    '  float fp = u_prm[0] * 0.06;',
    '  float flute = ridged(w / fp, u_seed + 613, v3 ? octFor(fp, 1, 3) : 3, 1.5);',
    '  return q + (flute - 0.5) * u_prm[3] * u_prm[2] * (v3 ? nyq(fp, 2.0) : 1.0);',
    '}',
    'float shGlacial(vec2 w){',                     //width, floor, relief
    '  vec2 p = w / u_prm[0];',
    '  float upland = fbm(p * 1.6, u_seed, 4, 0.5);',
    '  float base = (upland - 0.35) * u_prm[4] * 2.2 * u_prm[1];',
    '  float F = fbm(p + vec2(31.7, -12.3), u_seed + 409, 3, 0.5) * 2.0 - 1.0;',
    '  float hw = max(0.02, u_prm[2]) * 0.45;',
    '  float q = min(1.0, abs(F) / hw);',
    '  float fQ = min(0.9, u_prm[3]);',
    '  float carve = min(1.0, (1.0 - q * q) / max(0.1, 1.0 - fQ * fQ));',
    '  float floorL = -u_prm[1];',
    '  if(u_version >= 3) floorL += (fbm(p * 0.35 + vec2(7.3, -4.1), u_seed + 733, 3, 0.5) * 2.0 - 1.0) * u_prm[1] * 0.3 * u_prm[5];',
    '  return base + (floorL - base) * carve;',
    '}',
    'float shVolcanic(vec2 w){',                    //density, coneRadius, calderaRadius, calderaDepth
    '  vec2 p = w / u_prm[0];',
    '  vec2 c = floor(p);',
    '  float coneR = min(1.05, u_prm[3]);',
    '  float shape = 0.0, pit = 0.0;',
    '  for(int dz = -1; dz <= 1; dz++){',
    '    for(int dx = -1; dx <= 1; dx++){',
    '      int ix = int(c.x) + dx, iz = int(c.y) + dz;',
    '      if(hashv(ix, iz, u_seed + 3) >= u_prm[2]) continue;',
    '      float d = distance(p, featPt(ix, iz, u_seed));',
    '      if(d >= coneR) continue;',
    '      float hm = 0.55 + 0.45 * hashv(ix, iz, u_seed + 17);',
    '      float cone, caldera;',
    '      if(u_version >= 3){',   //v3: caldera ∝ cone; flank reaches full height at the rim
    '        float cr = u_prm[4] * coneR;',
    '        cone = pow(clamp((coneR - d) / (coneR - cr), 0.0, 1.0), 1.8);',
    '        caldera = (1.0 - smoothstep(cr * 0.35, cr, d)) * u_prm[5];',
    '      } else {',
    '        cone = pow(clamp(1.0 - d / coneR, 0.0, 1.0), 1.8);',
    '        caldera = (1.0 - smoothstep(u_prm[4] * 0.35, u_prm[4], d)) * u_prm[5];',
    '      }',
    '      float v = (cone - caldera * cone) * hm;',
    '      if(v > shape) shape = v;',
    '      else if(u_version >= 2 && v < pit) pit = v;',   //v2: calderas dig below the plain
    '    }',
    '  }',
    '  float plains = (fbm(p * 0.7, u_seed + 907, 4, 0.5) * 2.0 - 1.0) * 0.06;',
    '  return (shape + pit + plains) * u_prm[1];',
    '}',
    'float shTerraces(vec2 w){',                    //step, edge
    '  float f = warpedFbm(w / u_prm[0], u_seed, 5, 0.4);',
    '  if(u_version >= 3) f = clamp((f - u_cal[4]) / (u_cal[5] - u_cal[4]), 0.0, 1.0);',
    '  float h = f * u_prm[1];',
    '  float q = terraceQ(h / u_prm[2], u_prm[3]) * u_prm[2];',
    '  return q - u_prm[1] * 0.5;',
    '}',
    'float shStrato(vec2 w){',                      //centerX, centerZ, crater, craterDepth, gullies, satellites
    '  vec2 c = u_world * vec2(u_prm[2], u_prm[3]);',
    '  float R = u_prm[0];',
    '  vec2 o = w - c;',
    '  vec2 nrm = o / R;',
    '  o.x += (fbm(nrm * 1.9 + vec2(5.1, -2.7), u_seed + 1013, 3, 0.5) * 2.0 - 1.0) * R * 0.12;',
    '  o.y += (fbm(nrm * 1.9 + vec2(-3.3, 4.9), u_seed + 2027, 3, 0.5) * 2.0 - 1.0) * R * 0.12;',
    '  float d = length(o);',
    '  float h = 0.0;',
    '  if(d < R){',
    '    float t = 1.0 - d / R;',
    '    float flank = pow(t, 2.4);',
    '    if(u_version >= 3) flank = min(1.0, flank / pow(1.0 - u_prm[4], 2.4));',
    '    float ang = atan(o.y, o.x) + 0.35 * (d / R);',
    '    float v = fbm(vec2(cos(ang) * 2.0 + 11.3, sin(ang) * 2.0 - 7.7), u_seed + 53, 3, 0.5) * 2.0 - 1.0;',
    '    float ravine = pow(1.0 - abs(v), 3.0);',
    '    flank -= ravine * t * (1.0 - t) * 4.0 * u_prm[6] * 0.22 * flank;',
    '    float crR = u_prm[4] * R;',
    '    float crater = (1.0 - smoothstep(crR * 0.35, crR, d)) * u_prm[5];',
    '    h = flank * (1.0 - crater);',
    '    h *= 1.0 + (fbm(w / (R * 0.12), u_seed + 71, 3, 0.5) * 2.0 - 1.0) * 0.06;',
    '  }',
    '  float ss = R * 0.35;',
    '  vec2 p = w / ss;',
    '  vec2 cc = floor(p);',
    '  float cone = 0.0;',
    '  for(int dz = -1; dz <= 1; dz++){',
    '    for(int dx = -1; dx <= 1; dx++){',
    '      int ix = int(cc.x) + dx, iz = int(cc.y) + dz;',
    '      if(hashv(ix, iz, u_seed + 3) >= u_prm[7]) continue;',
    '      vec2 fp = featPt(ix, iz, u_seed + 5);',
    '      vec2 g = fp * ss - c;',
    '      if(dot(g, g) > 4.84 * R * R) continue;',
    '      float cr = 0.16 + 0.14 * hashv(ix, iz, u_seed + 7);',
    '      float ct = 1.0 - distance(p, fp) / cr;',
    '      if(ct <= 0.0) continue;',
    '      cone = max(cone, clamp(ct, 0.0, 1.0) * (0.05 + 0.06 * hashv(ix, iz, u_seed + 9)));',
    '    }',
    '  }',
    '  return (h + cone) * u_prm[1];',
    '}',
    '',
    'void main(){',
    //Global texel index → world cell centre. gl_FragCoord is pixel-centre (i+0.5),
    //so origin + fragcoord IS (gx + 0.5) with no further offset.
    '  vec2 w = (u_gridOrigin + gl_FragCoord.xy) * u_cell;',
    '  float d = 0.0;',
    '  if(u_type == 0)      d = shDunes(w);',
    '  else if(u_type == 1) d = shHills(w);',
    '  else if(u_type == 2) d = shMountains(w);',
    '  else if(u_type == 3) d = shMesas(w);',
    '  else if(u_type == 4) d = shCanyons(w);',
    '  else if(u_type == 5) d = shKarst(w);',
    '  else if(u_type == 6) d = shBadlands(w);',
    '  else if(u_type == 7) d = shGlacial(w);',
    '  else if(u_type == 8) d = shVolcanic(w);',
    '  else if(u_type == 9) d = shTerraces(w);',
    '  else                 d = shStrato(w);',
    '  fragColor = vec4(d * u_invV, 0.0, 0.0, 1.0);',
    '}'
  ].join('\n');

  function NoiseGenGPU(renderer){
    this.renderer = renderer || null;
    this._mat = null;
    this._scene = null;
    this._camera = null;
    this._geom = null;
    this._rt = null;
    this._rtSize = 0;
  }

  NoiseGenGPU.CHUNK = CHUNK;

  NoiseGenGPU.prototype._ensure = function(chunk){
    if(!this._mat){
      this._geom = new THREE.BufferGeometry();
      this._geom.setAttribute('position', new THREE.BufferAttribute(
        new Float32Array([-1, -1, 0,  3, -1, 0,  -1, 3, 0]), 3));
      this._mat = new THREE.RawShaderMaterial({
        glslVersion: THREE.GLSL3,
        uniforms: {
          u_type:       { value: 0 },
          u_seed:       { value: 1 },
          u_version:    { value: 1 },
          u_gridOrigin: { value: [0, 0] },
          u_cell:       { value: [1, 1] },
          u_world:      { value: [1, 1] },
          u_invV:       { value: 1 },
          u_prm:        { value: [0, 0, 0, 0, 0, 0, 0, 0] },
          u_drv:        { value: [0, 0, 0, 0] },
          u_cal:        { value: [0, 0, 0, 0, 0, 0] },
          u_texel:      { value: 1 }
        },
        vertexShader: VERT,
        fragmentShader: FRAG,
        depthTest: false, depthWrite: false
      });
      var mesh = new THREE.Mesh(this._geom, this._mat);
      mesh.frustumCulled = false;
      this._scene = new THREE.Scene();
      this._scene.add(mesh);
      this._camera = new THREE.Camera();
    }
    if(!this._rt || this._rtSize !== chunk){
      if(this._rt) this._rt.dispose();
      this._rt = new THREE.WebGLRenderTarget(chunk, chunk, {
        format: THREE.RGBAFormat,
        type: THREE.FloatType,
        minFilter: THREE.NearestFilter,
        magFilter: THREE.NearestFilter,
        depthBuffer: false,
        stencilBuffer: false,
        generateMipmaps: false
      });
      this._rt.texture.colorSpace = THREE.NoColorSpace;
      this._rtSize = chunk;
    }
  };

  //Render the n×n grid in ≤CHUNK² passes and read it back. Returns null on any
  //GPU failure so the caller can fall back to the CPU reference.
  NoiseGenGPU.prototype.generate = function(spec){
    if(!this.renderer || typeof THREE === 'undefined') return null;
    var NF = ALand.runtime.terrain.NoiseField;
    if(!NF) return null;
    var renderer = this.renderer;
    var prevRT = renderer.getRenderTarget();
    var prevAutoClear = renderer.autoClear;
    try {
      var n = spec.n | 0;
      var chunk = Math.min(n, CHUNK);
      this._ensure(chunk);

      var type = NF.TYPES.indexOf(spec.type);
      if(type < 0) type = NF.TYPES.indexOf('hills');
      var P = NF.normalize(spec.type, spec.params);
      var keys = Object.keys(NF.defaults(spec.type));   //the shared param-pack order
      var u = this._mat.uniforms;
      u.u_type.value = type;
      u.u_seed.value = (spec.seed | 0) || 1;
      u.u_version.value = (spec.version | 0) || 1;
      u.u_cell.value[0] = spec.worldX / n;
      u.u_cell.value[1] = spec.worldZ / n;
      u.u_world.value[0] = spec.worldX;
      u.u_world.value[1] = spec.worldZ;
      u.u_invV.value = 1 / Math.max(1e-6, spec.vScale);
      for(var k = 0; k < 8; k++) u.u_prm.value[k] = (k < keys.length) ? P[keys[k]] : 0;
      var ver = (spec.version | 0) || 1;
      var drv = NF.derive(spec.type, P, ver);
      for(k = 0; k < 4; k++) u.u_drv.value[k] = drv[k];
      var C = NF.CALIB;
      u.u_cal.value = [C.MOUNT3[0], C.MOUNT3[1], C.BAD3[0], C.BAD3[1], C.TER3[0], C.TER3[1]];
      u.u_texel.value = Math.min(spec.worldX, spec.worldZ) / n;

      renderer.autoClear = true;
      var out = new Float32Array(n * n);
      var pix = new Float32Array(chunk * chunk * 4);
      var passes = Math.ceil(n / chunk), total = passes * passes, done = 0;
      for(var cy = 0; cy < passes; cy++){
        for(var cx = 0; cx < passes; cx++){
          var x0 = cx * chunk, y0 = cy * chunk;
          var cw = Math.min(chunk, n - x0), ch = Math.min(chunk, n - y0);
          u.u_gridOrigin.value[0] = x0;
          u.u_gridOrigin.value[1] = y0;
          this._rt.viewport.set(0, 0, cw, ch);
          renderer.setRenderTarget(this._rt);
          renderer.render(this._scene, this._camera);
          var view = pix.subarray(0, cw * ch * 4);
          renderer.readRenderTargetPixels(this._rt, 0, 0, cw, ch, view);
          //GL rows are index-0-first (flipY=false) — copy straight through, R channel.
          for(var j = 0; j < ch; j++){
            var src = j * cw * 4, dst = (y0 + j) * n + x0;
            for(var i = 0; i < cw; i++) out[dst + i] = view[src + i * 4];
          }
          done++;
          if(spec.onProgress) spec.onProgress(done / total);
        }
      }
      renderer.setRenderTarget(prevRT);
      renderer.autoClear = prevAutoClear;
      return out;
    } catch(err){
      try { renderer.setRenderTarget(prevRT); renderer.autoClear = prevAutoClear; } catch(e2){}
      console.warn('[a-land] NoiseGenGPU generate failed — falling back to CPU:', err);
      return null;
    }
  };

  NoiseGenGPU.prototype.dispose = function(){
    if(this._rt){ this._rt.dispose(); this._rt = null; this._rtSize = 0; }
    if(this._mat){ this._mat.dispose(); this._mat = null; }
    if(this._geom){ this._geom.dispose(); this._geom = null; }
    this._scene = null; this._camera = null;
  };

  ALand.runtime.terrain.NoiseGenGPU = NoiseGenGPU;
})();
