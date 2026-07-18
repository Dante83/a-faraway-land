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
//onProgress? } — the same spec NoiseField.generate takes (params normalized via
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
    'uniform vec2  u_gridOrigin;',  //this pass\'s global texel offset
    'uniform vec2  u_cell;',        //world units per grid cell (worldX/n, worldZ/n)',
    'uniform float u_invV;',        //1/vScale — meters → normalized height
    'uniform float u_prm[6];',      //params in Object.keys(defaults(type)) order',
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
    'float fbm(vec2 p, int sd, int oct, float pers){',
    '  float v = 0.0, a = 1.0, nrm = 0.0;',
    '  vec2 q = p;',
    '  for(int o = 0; o < 8; o++){',
    '    if(o >= oct) break;',
    '    v += vnoise(q, sd + o * 127) * a;',
    '    nrm += a; q *= 2.0; a *= pers;',
    '  }',
    '  return v / nrm;',
    '}',
    'float ridged(vec2 p, int sd, int oct, float sharp){',
    '  float sum = 0.0, a = 0.5, nrm = 0.0, w = 1.0;',
    '  vec2 q = p;',
    '  for(int o = 0; o < 8; o++){',
    '    if(o >= oct) break;',
    '    float n = vnoise(q, sd + o * 197) * 2.0 - 1.0;',
    '    float r = pow(max(1.0 - abs(n), 0.0), sharp) * w;',
    '    w = clamp(r * 2.0, 0.0, 1.0);',
    '    sum += r * a; nrm += a; q *= 2.0; a *= 0.5;',
    '  }',
    '  return sum / nrm;',
    '}',
    //f1 / f2 / nearest cell hash — jitter matches the CPU worley (0.85, two hashes).
    'vec3 worley(vec2 p, int sd){',
    '  vec2 c = floor(p);',
    '  float f1 = 1e9, f2 = 1e9, h1 = 0.0;',
    '  for(int dz = -1; dz <= 1; dz++){',
    '    for(int dx = -1; dx <= 1; dx++){',
    '      int ix = int(c.x) + dx, iz = int(c.y) + dz;',
    '      float ha = hashv(ix, iz, sd);',
    '      float hb = hashv(ix, iz, sd ^ (-1640531527));',   //0x9e3779b9 as int32
    '      vec2 fp = vec2(float(ix), float(iz)) + 0.5 + (vec2(ha, hb) - 0.5) * 0.85;',
    '      float d = distance(p, fp);',
    '      if(d < f1){ f2 = f1; f1 = d; h1 = ha; }',
    '      else if(d < f2){ f2 = d; }',
    '    }',
    '  }',
    '  return vec3(f1, f2, h1);',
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
    '  float u = rx + (fbm(w / u_prm[0] * 0.5, u_seed + 7, 3, 0.5) * 2.0 - 1.0) * u_prm[4] * 1.6;',
    '  float t = u - floor(u);',
    '  float a = 0.5 + 0.45 * u_prm[3];',
    '  float p = (t < a) ? 0.5 - 0.5 * cos(PI * t / a) : 0.5 + 0.5 * cos(PI * (t - a) / (1.0 - a));',
    '  float m = 0.35 + 0.65 * fbm(w / (u_prm[0] * 6.0), u_seed + 11, 3, 0.5);',
    '  return p * m * u_prm[1];',
    '}',
    'float shHills(vec2 w){',                       //octaves, persistence
    '  return (fbm(w / u_prm[0], u_seed, int(u_prm[2]), u_prm[3]) * 2.0 - 1.0) * u_prm[1];',
    '}',
    'float shMountains(vec2 w){',                   //sharpness, warp
    '  vec2 p = w / u_prm[0];',
    '  if(u_prm[3] > 0.0){',
    '    p.x += (fbm(p * 0.4, u_seed + 1013, 3, 0.5) * 2.0 - 1.0) * u_prm[3] * 1.5;',
    '    p.y += (fbm(p * 0.4, u_seed + 2027, 3, 0.5) * 2.0 - 1.0) * u_prm[3] * 1.5;',
    '  }',
    '  return (ridged(p, u_seed, 6, u_prm[2]) - 0.25) * u_prm[1];',
    '}',
    'float shMesas(vec2 w){',                       //plateau, edge, roughness
    '  float f = warpedFbm(w / u_prm[0], u_seed, 5, 0.35);',
    '  float th = 0.75 - 0.5 * u_prm[2];',
    '  float m = smoothstep(th, th + u_prm[3], f);',
    '  float rough = fbm(w / u_prm[0] * 9.0, u_seed + 71, 3, 0.5) * 2.0 - 1.0;',
    '  return m * u_prm[1] * (1.0 + rough * u_prm[4] * 0.2);',
    '}',
    'float shCanyons(vec2 w){',                     //width, steps
    '  vec2 p = w / u_prm[0];',
    '  p.x += (fbm(p * 0.5, u_seed + 1013, 3, 0.5) * 2.0 - 1.0) * 0.6;',
    '  p.y += (fbm(p * 0.5, u_seed + 2027, 3, 0.5) * 2.0 - 1.0) * 0.6;',
    '  float r = ridged(p, u_seed, 5, 2.0);',
    '  float c = smoothstep(1.0 - u_prm[2], 1.0, r);',
    '  float q = terraceQ(c * u_prm[3], 0.45) / u_prm[3];',
    '  return -clamp(q, 0.0, 1.0) * u_prm[1];',
    '}',
    'float shKarst(vec2 w){',                       //density, sinkDepth
    '  vec3 w1 = worley(w / u_prm[0], u_seed);',
    '  float tower = (w1.z < u_prm[2]) ? pow(clamp(1.0 - w1.x / 0.55, 0.0, 1.0), 1.7) : 0.0;',
    '  vec3 w2 = worley(w / (u_prm[0] * 0.8) + vec2(37.7, -11.3), u_seed + 5501);',
    '  float sink = (w2.z < 0.4) ? (1.0 - smoothstep(0.0, 0.33, w2.x)) : 0.0;',
    '  return (tower - sink * u_prm[3]) * u_prm[1];',
    '}',
    'float shBadlands(vec2 w){',                    //step, fluting
    '  float r = ridged(w / u_prm[0], u_seed, 5, 2.0);',
    '  float h = r * u_prm[1];',
    '  float u = h / u_prm[2];',
    '  float band = floor(u);',
    '  float q = terraceQ(u, 0.12) * u_prm[2];',
    '  q += (hashv(int(band), 977, u_seed + 31) - 0.5) * u_prm[2] * 0.35;',
    '  float flute = ridged(w / (u_prm[0] * 0.06), u_seed + 613, 3, 1.5);',
    '  return q + (flute - 0.5) * u_prm[3] * u_prm[2];',
    '}',
    'float shGlacial(vec2 w){',                     //width, floor, relief
    '  float macro = (fbm(w / u_prm[0], u_seed, 4, 0.5) * 2.0 - 1.0) * u_prm[4] * u_prm[1];',
    '  float v = ridged(w / u_prm[0], u_seed + 409, 4, 1.6);',
    '  float m = smoothstep(1.0 - u_prm[2], 1.0, v);',
    '  float floorAt = max(0.05, 1.0 - u_prm[3]);',
    '  float carve = min(1.0, (m * m) / (floorAt * floorAt));',
    '  return macro - carve * u_prm[1];',
    '}',
    'float shVolcanic(vec2 w){',                    //density, coneRadius, calderaRadius, calderaDepth
    '  vec3 w1 = worley(w / u_prm[0], u_seed);',
    '  float shape = 0.0;',
    '  if(w1.z < u_prm[2]){',
    '    float hm = 0.55 + 0.45 * hashv(int(floor(w1.z * 65536.0)), 331, u_seed + 17);',
    '    float cone = smoothstep(0.0, 1.0, clamp(1.0 - w1.x / u_prm[3], 0.0, 1.0));',
    '    float caldera = (1.0 - smoothstep(u_prm[4] * 0.35, u_prm[4], w1.x)) * u_prm[5];',
    '    shape = (cone - caldera * cone) * hm;',
    '  }',
    '  float plains = (fbm(w / u_prm[0] * 0.7, u_seed + 907, 4, 0.5) * 2.0 - 1.0) * 0.06;',
    '  return (shape + plains) * u_prm[1];',
    '}',
    'float shTerraces(vec2 w){',                    //step, edge
    '  float f = warpedFbm(w / u_prm[0], u_seed, 5, 0.4);',
    '  float h = f * u_prm[1];',
    '  float q = terraceQ(h / u_prm[2], u_prm[3]) * u_prm[2];',
    '  return q - u_prm[1] * 0.5;',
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
    '  else                 d = shTerraces(w);',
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
          u_gridOrigin: { value: [0, 0] },
          u_cell:       { value: [1, 1] },
          u_invV:       { value: 1 },
          u_prm:        { value: [0, 0, 0, 0, 0, 0] }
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
      u.u_cell.value[0] = spec.worldX / n;
      u.u_cell.value[1] = spec.worldZ / n;
      u.u_invV.value = 1 / Math.max(1e-6, spec.vScale);
      for(var k = 0; k < 6; k++) u.u_prm.value[k] = (k < keys.length) ? P[keys[k]] : 0;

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
