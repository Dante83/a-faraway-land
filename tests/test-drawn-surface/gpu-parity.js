//gpu-parity.js — the CPU twin of terrain.vert's material displacement samples what the GPU samples.
//
//TerrainDirector.getDisplacementAt mirrors the vertex stage's sampleHexHeight (hex stochastic tiling, the
//fract(sin(dot)) cell hash, trilinear mips of the height array) so feet can stand on the ground as DRAWN.
//The two places that can quietly disagree are the hash (precision-sensitive: sin of a large argument times
//43758) and the mip pyramid (the GPU builds its own with generateMipmap). So this runs the shader's OWN
//functions, cut out of src/glsl/terrain/terrain.vert at run time (so the test follows the shader), on a real
//WebGL2 context (headless Chromium) over a height array with mipmaps, and compares every sample with the
//CPU twin at the same uv and mip, at world-scale uvs (hundreds of metres in, where the hash is hardest).
//  node tests/test-drawn-surface/gpu-parity.js
const fs = require('fs'), path = require('path');
const { execSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..', '..');
const { chromium } = (() => { try{ return require(path.join(execSync('npm root -g').toString().trim(), 'playwright')); }catch(_){ return require('playwright'); } })();

//--- the CPU side: TerrainDirector's twin ---------------------------------------------------------------------
const ALand = { core: {}, runtime: { director: {} } };
new Function('ALand', 'THREE', fs.readFileSync(path.join(ROOT, 'src/js/core/tile-math.js'), 'utf8'))(ALand, {});
const THREE_STUB = {   //what TerrainDirector.js touches at load (tests/test-lod-coherence/common.js has the same)
  Raycaster: function(){ this.ray = { origin: {}, direction: {} }; },
  Vector2: function(){ this.set = function(){}; },
  Vector3: function(){ this.set = function(){}; this.copy = function(){ return this; }; }
};
new Function('ALand', 'THREE', fs.readFileSync(path.join(ROOT, 'src/js/runtime/director/TerrainDirector.js'), 'utf8'))(ALand, THREE_STUB);
const TD = ALand.runtime.director.TerrainDirector;
const sampleHex = TD._sampleHexHeight;
const samplePlain = TD._samplePlainHeight;

//A 256² height layer with structure at every scale (stones + a gradient + fine grain), like a real map.
const W = 256, H = 256;
const bytes = new Uint8Array(W * H * 4);
let seed = 7;
const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
for(let y = 0; y < H; y++){
  for(let x = 0; x < W; x++){
    const stone = Math.max(0, Math.sin(x / W * Math.PI * 8) * Math.sin(y / H * Math.PI * 6));
    const v = 0.15 + 0.6 * Math.pow(stone, 0.5) + 0.15 * (x / W) + 0.1 * rnd();
    bytes[(y * W + x) * 4] = Math.max(0, Math.min(255, Math.round(v * 255)));
    bytes[(y * W + x) * 4 + 3] = 255;
  }
}
//the CPU mip pyramid, through the director's own builder (a stub library with these bytes as layer 0)
const stub = Object.create(TD.prototype);
stub.materialLibrary = { _heightData: bytes, _w: W, _h: H };
const levels = stub._heightMips(0);
//...and the SAME bytes as the library now ships them when no material glows: R8, one byte per texel
//(MaterialLibrary._packHeight). The twin must read identical values through the stride.
const heightR8 = new Uint8Array(W * H);
for(let i = 0; i < W * H; i++) heightR8[i] = bytes[i * 4];
const stubR8 = Object.create(TD.prototype);
stubR8.materialLibrary = { _heightData: heightR8, _w: W, _h: H, _heightStride: 1 };
const levelsR8 = stubR8._heightMips(0);

//the sample points: uvs as a world point in a real map produces them (world metres x 1/tiling), and mips
const pts = [];
for(let i = 0; i < 64; i++){
  for(let j = 0; j < 16; j++){
    const wx = 37 + i * 13.7 + j * 0.31, wz = 412 + j * 9.3 + i * 0.17, inv = [1 / 2, 1 / 4, 1 / 1.5][j % 3];
    pts.push([wx * inv, wz * inv, [0, 1.5, 3, 4.2, 6][(i + j) % 5]]);
  }
}
const cpu = pts.map((p) => sampleHex(levels, p[0], p[1], p[2]));
const cpuR8 = pts.map((p) => sampleHex(levelsR8, p[0], p[1], p[2]));
//a material with stochastic tiling OFF (MaterialLibrary.stochasticOf): one plain tap, both sides
const cpuPlain = pts.map((p) => samplePlain(levels, p[0], p[1], p[2]));

//--- the GPU side: the shader's own functions -------------------------------------------------------------------
const vert = fs.readFileSync(path.join(ROOT, 'src/glsl/terrain/terrain.vert'), 'utf8');
const cut = (from, to) => { const a = vert.indexOf(from), b = vert.indexOf(to, a); if(a < 0 || b < 0){ throw new Error('terrain.vert changed: cannot find ' + from); } return vert.slice(a, b); };
//sampleHexHeight asks the param table (row 3) whether this layer tiles stochastically
const glsl = cut('bool matStochastic', '}') + '}\n' + cut('const float HEX_GRID_SCALE', '// One splat channel');

(async () => {
  const b = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const p = await b.newPage();
  const run = (r8, stochastic) => p.evaluate(({ glsl, bytes, W, H, pts, r8, stochastic }) => {
    const c = document.createElement('canvas'), gl = c.getContext('webgl2');
    if(!gl || !gl.getExtension('EXT_color_buffer_float')){ return { error: 'no WebGL2 float target' }; }
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
    if(r8){
      //what MaterialLibrary._makeArrayTex(…, 1) uploads: R8, rows unpadded
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.R8, W, H, 1, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array(bytes));
    } else {
      gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, W, H, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(bytes));
    }
    gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
    //the points ride in a float texture: one texel per point (u, v, mip)
    //MaterialLibrary.paramsTex for one material: 1 x 4 RGBA32F, row 3 r = the stochastic flag
    const mp = new Float32Array(16); mp[12] = stochastic ? 1 : 0;
    const mpT = gl.createTexture();
    gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, mpT);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1, 4, 0, gl.RGBA, gl.FLOAT, mp);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const N = pts.length, inp = new Float32Array(N * 4);
    pts.forEach((q, i) => { inp[i * 4] = q[0]; inp[i * 4 + 1] = q[1]; inp[i * 4 + 2] = q[2]; });
    const pt = gl.createTexture();
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, pt);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, N, 1, 0, gl.RGBA, gl.FLOAT, inp);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const vs = `#version 300 es
      in vec2 a; void main(){ gl_Position = vec4(a, 0.0, 1.0); }`;
    //the VERTEX stage samples it in the real terrain, so this does too: one point per vertex (POINTS), the
    //result handed to the fragment stage untouched
    const vs2 = `#version 300 es
      precision highp float; precision highp sampler2DArray;
      uniform sampler2DArray u_heightArray; uniform sampler2D u_pts; uniform int u_n; uniform sampler2D u_matParams;
      //the terrain reads its material table out of the field atlas; here it is a texture of its own
      #define FF_MATPARAMS 0
      vec4 alandFieldFTexel(int slot, ivec2 p){ return texelFetch(u_matParams, p, 0); }
      ${glsl}
      flat out float v_h;
      void main(){
        vec4 q = texelFetch(u_pts, ivec2(gl_VertexID, 0), 0);
        v_h = sampleHexHeight(q.xy, 0, q.z);
        gl_Position = vec4((float(gl_VertexID) + 0.5) / float(u_n) * 2.0 - 1.0, 0.0, 0.0, 1.0);
        gl_PointSize = 1.0;
      }`;
    const fs = `#version 300 es
      precision highp float; flat in float v_h; out vec4 o; void main(){ o = vec4(v_h, 0.0, 0.0, 1.0); }`;
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if(!gl.getShaderParameter(s, gl.COMPILE_STATUS)){ throw new Error(gl.getShaderInfoLog(s)); } return s; };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, vs2)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(prog);
    if(!gl.getProgramParameter(prog, gl.LINK_STATUS)){ return { error: gl.getProgramInfoLog(prog) }; }
    const fbT = gl.createTexture();
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, fbT);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, N, 1, 0, gl.RGBA, gl.FLOAT, null);
    const fb = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, fbT, 0);
    gl.viewport(0, 0, N, 1);
    gl.useProgram(prog);
    gl.uniform1i(gl.getUniformLocation(prog, 'u_heightArray'), 0);
    gl.uniform1i(gl.getUniformLocation(prog, 'u_pts'), 1);
    gl.uniform1i(gl.getUniformLocation(prog, 'u_n'), N);
    gl.uniform1i(gl.getUniformLocation(prog, 'u_matParams'), 3);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
    gl.drawArrays(gl.POINTS, 0, N);
    const out = new Float32Array(N * 4);
    gl.readPixels(0, 0, N, 1, gl.RGBA, gl.FLOAT, out);
    return { h: Array.from({ length: N }, (_, i) => out[i * 4]), renderer: gl.getParameter(gl.RENDERER) };
  }, { glsl, bytes: Array.from(r8 ? heightR8 : bytes), W, H, pts, r8, stochastic });
  const gpu = await run(false, true);
  const gpuR8 = gpu.error ? gpu : await run(true, true);
  const gpuPlain = gpu.error ? gpu : await run(false, false);
  await b.close();
  if(gpu.error){ console.log('SKIP: ' + gpu.error); process.exit(0); }
  if(gpuR8.error){ console.log('FAIL R8 height array: ' + gpuR8.error); process.exit(1); }
  if(gpuPlain.error){ console.log('FAIL stochastic tiling off: ' + gpuPlain.error); process.exit(1); }

  let failed = false;
  const ok = (c, m) => { console.log(c ? 'ok  ' : 'FAIL', m); if(!c){ failed = true; } };
  const d = cpu.map((v, i) => Math.abs(v - gpu.h[i])).sort((a, b) => a - b);
  const q = (f) => d[Math.min(d.length - 1, Math.floor(d.length * f))];
  const spread = Math.max(...cpu) - Math.min(...cpu);
  console.log('renderer: ' + gpu.renderer);
  console.log(`|cpu - gpu| over ${d.length} samples: median ${q(0.5).toFixed(4)}, p95 ${q(0.95).toFixed(4)}, max ${d[d.length - 1].toFixed(4)} (height values 0..1, spread ${spread.toFixed(3)})`);
  ok(q(0.5) < 0.004, 'the typical sample matches the shader (8-bit texels: 1/255 = 0.0039)');
  ok(q(0.95) < 0.02, 'nearly every sample is within 2 % of the height range');
  ok(d[d.length - 1] < 0.08, 'no sample lands on a different hex tap (a hash mismatch would be a jump of a whole texel pattern)');
  //in metres: a 0.15 m relief depth (MaterialLibrary's default) scales those to
  console.log(`at the default 0.15 m relief: p95 ${(q(0.95) * 0.15 * 1000).toFixed(1)} mm, max ${(d[d.length - 1] * 0.15 * 1000).toFixed(1)} mm`);
  //The single-channel height array (no material glows): same bytes, one per texel.
  ok(cpuR8.every((v, i) => v === cpu[i]), 'R8: the CPU twin reads the R8 array bit for bit as it read the RGBA8 one');
  ok(gpuR8.h.every((v, i) => v === gpu.h[i]), 'R8: the shader samples the R8 array bit for bit as it sampled the RGBA8 one');
  const dR8 = cpuR8.map((v, i) => Math.abs(v - gpuR8.h[i]));
  ok(Math.max(...dR8) === d[d.length - 1], 'R8: so CPU vs GPU parity is exactly what it was');
  //Stochastic tiling OFF: the shader takes one plain tap, and so must the twin.
  const dP = cpuPlain.map((v, i) => Math.abs(v - gpuPlain.h[i])).sort((a, b) => a - b);
  const qP = (f) => dP[Math.min(dP.length - 1, Math.floor(dP.length * f))];
  console.log(`stochastic off, |cpu - gpu|: median ${qP(0.5).toFixed(4)}, p95 ${qP(0.95).toFixed(4)}, max ${dP[dP.length - 1].toFixed(4)}`);
  ok(qP(0.5) < 0.004 && qP(0.95) < 0.02 && dP[dP.length - 1] < 0.08, 'stochastic off: the twin follows the plain tap');
  const moved = gpuPlain.h.filter((v, i) => Math.abs(v - gpu.h[i]) > 0.02).length;
  ok(moved > pts.length / 4, `stochastic off: the flag really switched the shader (${moved}/${pts.length} samples moved)`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
