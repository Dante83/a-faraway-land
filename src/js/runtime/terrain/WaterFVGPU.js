//WaterFVGPU — the GPU stepper for the finite-volume shallow-water solver (milestone 2).
//
//WHAT IT IS. The same scheme as WaterFVReference.js, cell for cell, as WebGL2 fragment
//passes: hydrostatic reconstruction (Audusse 2004) + HLL + MUSCL/minmod + Heun + semi-
//implicit Manning. The CPU reference stays the specification and the test oracle; this is
//the one that has to run a 2400 s river bake in seconds instead of 36 minutes.
//
//WHY IT IS A PORT AND NOT A REWRITE. Every line of the update here mirrors a line there, so
//tests/test-water-lbm/check-gpu-parity.mjs can run both on the same scene and diff the
//fields. Where the two deliberately differ, it is written down in DIVERGENCES below.
//
//THE SHAPE OF A STEP. Three grid-sized RGBA32F targets (h, hu, hv, clipped) with fixed roles
//— no ping-pong bookkeeping to get wrong:
//   RT0 = the state at the start of the step (and where the step lands)
//   RT1 = stage 1 (Euler)
//   RT2 = stage 2 (Heun, + body force + Manning)
//   order 1 skips RT2 and does the friction in stage 1.
//Then the boundary pass reads the last stage and writes RT0, and the optional accumulator
//pass compares the two to bank what the sinks took and the sources gave.
//
//dt NEVER ROUND-TRIPS THROUGH THE CPU. The CFL time step needs a global max of
//|u|+|v|+2*sqrt(gh); reading that back each step would stall the pipeline on every one of
//~10^5 steps. Instead a reduction chain (8x8 per pass) lands the max in a 1x1 RGBA32F
//"control" target holding (dt, time, steps, smax), which every other pass samples. The CPU
//only reads it when someone asks for s.time — see SYNC below.
//
//STENCIL. A cell's update needs the face fluxes on its four faces; each face needs the
//MUSCL reconstruction of both cells sharing it; each reconstruction needs that cell's two
//neighbours ALONG THAT AXIS ONLY (the west/east reconstruction uses x-slopes, the
//south/north one y-slopes). So the footprint is the plus-shape out to distance 2 — nine
//cells, no diagonals. Reconstructions are recomputed rather than stored in an intermediate
//target: it is the same arithmetic in both repos' copies of a cell, so neighbouring pixels
//cannot disagree about a shared face, and it costs bandwidth instead of a pass.
//
//PRECISION. fp32, so the bed is stored RELATIVE to opts.bedOffset (default: the minimum bed
//in the domain). Hydrostatic reconstruction subtracts bed heights from surface heights; at a
//bed of 10^2 m an fp32 ulp is 10^-5 m, which is 1e-4 of a 10 cm creek, and the whole point
//of the well-balanced scheme is that those cancellations are exact. Keeping the numbers near
//zero is what makes "lake at rest" hold on a GPU at all. Levels come back with the offset
//added, so callers never see it.
//
//DIVERGENCES from the CPU reference, all measured, none silent:
//  1. NO MASS-DEBT REDISTRIBUTION. The reference clips negative depths and then rescales the
//     whole field to put the clipped volume back. Instrumented on the hero-creek crop it
//     fired in 0 of 2024 steps — the scheme is positivity-preserving under its CFL, and the
//     clip is a safety net, not physics. A global sum per stage is a poor trade for that, so
//     the GPU clips locally and BANKS the clipped depth in the state's .w channel; the
//     accumulator sums it into s.clippedTotal, which a caller can watch. If it ever moves,
//     that is a real signal.
//  2. The discharge inlet reads its `next` cell from the PRE-boundary state, where the CPU
//     loop would see any earlier boundary cell's new value. `next` is an interior cell in
//     every harness we have, so the two agree; a next-cell that is itself a boundary cell
//     would differ by one step.
//  3. fp32 vs fp64 throughout. Parity is graded as agreement to tolerance, not bitwise.
//
//UNITS: SI, and the same opts as WaterFVReference plus { renderer, bedOffset, accumulate,
//dtInterval }. dtInterval > 1 reuses one dt for that many steps (cheaper, no longer
//step-for-step with the CPU); default 1.
//
//Classic ES5 + WebGL2 via THREE (the editor's renderer). Built by the caller once a renderer
//exists; nothing here touches the DOM beyond the render targets.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){

  var G = 9.81;
  var RF = 8;            //reduction factor per axis per pass

  //flag bits in bedTex.z
  var F_SINK = 1, F_INLET_Q = 2, F_INLET_STATE = 4, F_SOURCE = 8, F_FIXED = 16;

  var VERT = [
    'precision highp float;',
    'in vec3 position;',
    'void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }'
  ].join('\n');

  //Shared preamble: the state layout, the grid, and the two primitives (desingularized
  //velocity, minmod) that both the physics pass and the boundary pass need.
  var COMMON = [
    'precision highp float;',
    'precision highp int;',
    //GLSL ES defaults sampler2D to LOWP in the fragment stage, and RawShaderMaterial adds no
    //precision header of its own. Without this line every texelFetch comes back quantised to
    //about fp16 (1.2 reads as 1.2001953125) and the well-balanced scheme loses still water.
    'precision highp sampler2D;',
    'out vec4 fragColor;',
    'uniform sampler2D u_state;',   //h, hu, hv, clipped
    'uniform sampler2D u_orig;',    //state at the start of the step (Heun)
    'uniform sampler2D u_bed;',     //bed-offset, fixedLevel-offset, flags, 0
    'uniform sampler2D u_bc;',      //boundary payload, meaning set by the flags
    'uniform sampler2D u_ctl;',     //1x1: dt, time, steps, smax
    'uniform vec2  u_size;',
    'uniform float u_dx, u_g, u_hDry, u_hMin, u_manningN, u_accelX, u_accelY;',
    'uniform int   u_edge;',        //0 wall (free-slip), 1 open (zero-gradient), 2 periodic
    'uniform int   u_order, u_stage, u_final;',
    '',
    'ivec2 SZ(){ return ivec2(u_size + 0.5); }',
    'bool inside(ivec2 c){ ivec2 n = SZ(); return c.x >= 0 && c.y >= 0 && c.x < n.x && c.y < n.y; }',
    '',
    '//Cell state as (h, hu, hv, bed). false = outside the domain (periodic wraps instead).',
    'bool cellS(sampler2D src, ivec2 c, out vec4 o){',
    '  ivec2 n = SZ();',
    '  if(u_edge == 2) c = ivec2((c.x + n.x) % n.x, (c.y + n.y) % n.y);',
    '  else if(!inside(c)){ o = vec4(0.0); return false; }',
    '  vec3 st = texelFetch(src, c, 0).xyz;',
    '  o = vec4(st, texelFetch(u_bed, c, 0).x);',
    '  return true;',
    '}',
    '',
    '//Kurganov & Petrova desingularization: u = sqrt2 h (hu) / sqrt(h^4 + max(h^4, eps^4)).',
    'float vel(float h, float m){',
    '  if(h < u_hDry) return 0.0;',
    '  float h4 = h * h * h * h, e4 = u_hMin * u_hMin * u_hMin * u_hMin;',
    '  return 1.4142135623730951 * h * m / sqrt(h4 + max(h4, e4));',
    '}',
    'float mm(float a, float b){ return (a * b <= 0.0) ? 0.0 : (abs(a) < abs(b) ? a : b); }'
  ];

  //The physics pass: one Runge-Kutta stage of the finite-volume update.
  var FRAG_STEP = COMMON.concat([
    '',
    '//MUSCL reconstruction of cell c along ax (1,0) or (0,1). M = the minus side (west or',
    '//south), P = the plus side, each packed (h, b, normal u, tangential u) for that axis.',
    '//Slopes are dropped next to a dry cell and at the domain rim, which is where the',
    '//reconstruction would overshoot into negative depth (Audusse et al. 2004, section 3).',
    'bool recon(sampler2D src, ivec2 c, ivec2 ax, out vec4 M, out vec4 P){',
    '  vec4 C;',
    '  if(!cellS(src, c, C)) return false;',
    '  float h = C.x, b = C.w, eta = h + b;',
    '  float u = vel(h, C.y), v = vel(h, C.z);',
    '  bool xAxis = (ax.x == 1);',
    '  float un = xAxis ? u : v, ut = xAxis ? v : u;',
    '  float sh = 0.0, se = 0.0, sun = 0.0, sut = 0.0;',
    '  if(u_order == 2 && h >= u_hDry){',
    '    vec4 A, B;',
    '    bool va = cellS(src, c - ax, A), vb = cellS(src, c + ax, B);',
    '    if(va && vb && A.x >= u_hDry && B.x >= u_hDry){',
    '      float uA = vel(A.x, A.y), vA = vel(A.x, A.z);',
    '      float uB = vel(B.x, B.y), vB = vel(B.x, B.z);',
    '      float unA = xAxis ? uA : vA, utA = xAxis ? vA : uA;',
    '      float unB = xAxis ? uB : vB, utB = xAxis ? vB : uB;',
    '      sh  = mm(h - A.x, B.x - h);',
    '      se  = mm(eta - (A.x + A.w), (B.x + B.w) - eta);',
    '      sun = mm(un - unA, unB - un);',
    '      sut = mm(ut - utA, utB - ut);',
    '      if(h - 0.5 * abs(sh) < 0.0) sh = 0.0;',
    '    }',
    '  }',
    '  float hM = h - 0.5 * sh, hP = h + 0.5 * sh;',
    '  M = vec4(hM, (eta - 0.5 * se) - hM, un - 0.5 * sun, ut - 0.5 * sut);',
    '  P = vec4(hP, (eta + 0.5 * se) - hP, un + 0.5 * sun, ut + 0.5 * sut);',
    '  return true;',
    '}',
    '',
    '//HLL with Einfeldt speeds, on states already reconstructed to the face.',
    'vec3 hll(float hL, float unL, float utL, float hR, float unR, float utR){',
    '  if(hL <= 0.0 && hR <= 0.0) return vec3(0.0);',
    '  float g = u_g;',
    '  float cL = sqrt(g * hL), cR = sqrt(g * hR);',
    '  float sqL = sqrt(hL), sqR = sqrt(hR);',
    '  float uRoe = (sqL + sqR) > 0.0 ? (sqL * unL + sqR * unR) / (sqL + sqR) : 0.0;',
    '  float cRoe = sqrt(0.5 * g * (hL + hR));',
    '  float sL = hL > 0.0 ? min(unL - cL, uRoe - cRoe) : unR - 2.0 * cR;',
    '  float sR = hR > 0.0 ? max(unR + cR, uRoe + cRoe) : unL + 2.0 * cL;',
    '  vec3 fL = vec3(hL * unL, hL * unL * unL + 0.5 * g * hL * hL, hL * unL * utL);',
    '  vec3 fR = vec3(hR * unR, hR * unR * unR + 0.5 * g * hR * hR, hR * unR * utR);',
    '  if(sL >= 0.0) return fL;',
    '  if(sR <= 0.0) return fR;',
    '  float inv = 1.0 / (sR - sL);',
    '  return vec3((sR * fL.x - sL * fR.x + sL * sR * (hR - hL)) * inv,',
    '              (sR * fL.y - sL * fR.y + sL * sR * (hR * unR - hL * unL)) * inv,',
    '              (sR * fL.z - sL * fR.z + sL * sR * (hR * utR - hL * utL)) * inv);',
    '}',
    '',
    '//Hydrostatic reconstruction at one face, then HLL. oL is the flux the LEFT cell sees and',
    '//oR the RIGHT one: they differ only by each side\'s g/2 (h^2 - h*^2), which is what makes',
    '//still water over a step exactly still and a dry bank carry nothing.',
    'void faceFlux(vec4 L, vec4 R, out vec3 oL, out vec3 oR){',
    '  float bS = max(L.y, R.y);',
    '  float hLs = max(0.0, L.x + L.y - bS), hRs = max(0.0, R.x + R.y - bS);',
    '  vec3 F = hll(hLs, L.z, L.w, hRs, R.z, R.w);',
    '  oL = vec3(F.x, F.y + 0.5 * u_g * (L.x * L.x - hLs * hLs), F.z);',
    '  oR = vec3(F.x, F.y + 0.5 * u_g * (R.x * R.x - hRs * hRs), F.z);',
    '}',
    '',
    'vec4 ghost(vec4 v){ return (u_edge == 0) ? vec4(v.x, v.y, -v.z, v.w) : v; }',
    '',
    '//dU/dt for one cell: four faces, plus the centred bed source that keeps rest exact.',
    'vec3 rhs(sampler2D src, ivec2 c){',
    '  vec4 Xm, Xp, Ym, Yp, Am, Ap, Bm, Bp;',
    '  recon(src, c, ivec2(1, 0), Xm, Xp);',
    '  recon(src, c, ivec2(0, 1), Ym, Yp);',
    '  vec3 fL, fR, west, east, south, north;',
    '  //west face: this cell is the RIGHT side',
    '  if(recon(src, c - ivec2(1, 0), ivec2(1, 0), Am, Ap)) faceFlux(Ap, Xm, fL, fR);',
    '  else                                                 faceFlux(ghost(Xm), Xm, fL, fR);',
    '  west = fR;',
    '  //east face: this cell is the LEFT side',
    '  if(recon(src, c + ivec2(1, 0), ivec2(1, 0), Bm, Bp)) faceFlux(Xp, Bm, fL, fR);',
    '  else                                                 faceFlux(Xp, ghost(Xp), fL, fR);',
    '  east = fL;',
    '  if(recon(src, c - ivec2(0, 1), ivec2(0, 1), Am, Ap)) faceFlux(Ap, Ym, fL, fR);',
    '  else                                                 faceFlux(ghost(Ym), Ym, fL, fR);',
    '  south = fR;',
    '  if(recon(src, c + ivec2(0, 1), ivec2(0, 1), Bm, Bp)) faceFlux(Yp, Bm, fL, fR);',
    '  else                                                 faceFlux(Yp, ghost(Yp), fL, fR);',
    '  north = fL;',
    '  float srcX = -u_g * 0.5 * (Xm.x + Xp.x) * (Xp.y - Xm.y);',
    '  float srcY = -u_g * 0.5 * (Ym.x + Yp.x) * (Yp.y - Ym.y);',
    '  float inv = 1.0 / u_dx;',
    '  //x-momentum crosses a y-face as the TANGENTIAL component, and vice versa.',
    '  return vec3(-inv * ((east.x - west.x) + (north.x - south.x)),',
    '              -inv * ((east.y - west.y) + (north.z - south.z) - srcX),',
    '              -inv * ((east.z - west.z) + (north.y - south.y) - srcY));',
    '}',
    '',
    'void main(){',
    '  ivec2 c = ivec2(gl_FragCoord.xy);',
    '  float dt = texelFetch(u_ctl, ivec2(0, 0), 0).x;',
    '  vec3 U = texelFetch(u_state, c, 0).xyz;',
    '  vec3 R = rhs(u_state, c);',
    '  vec3 N;',
    '  if(u_stage == 0) N = U + dt * R;',
    '  else { vec3 O = texelFetch(u_orig, c, 0).xyz; N = 0.5 * (O + U + dt * R); }',
    '  float clipped = max(0.0, -N.x);',
    '  N.x = max(N.x, 0.0);',
    '  if(N.x < u_hDry){ N.y = 0.0; N.z = 0.0; }',
    '  if(u_final == 1 && N.x >= u_hDry){',
    '    N.y += dt * N.x * u_accelX;',
    '    N.z += dt * N.x * u_accelY;',
    '    float nG = u_g * u_manningN * u_manningN;',
    '    if(nG > 0.0){',
    '      float uu = N.y / N.x, vv = N.z / N.x;',
    '      float k2 = 1.0 / (1.0 + dt * nG * sqrt(uu * uu + vv * vv) / pow(max(N.x, 1e-4), 4.0 / 3.0));',
    '      N.y *= k2; N.z *= k2;',
    '    }',
    '  }',
    '  fragColor = vec4(N, clipped);',
    '}'
  ]).join('\n');

  //Boundaries, in the reference's order: sinks, held levels, inlets, sources.
  var FRAG_BOUND = COMMON.concat([
    'void main(){',
    '  ivec2 c = ivec2(gl_FragCoord.xy);',
    '  vec4 S = texelFetch(u_state, c, 0);',
    '  vec3 U = S.xyz;',
    '  vec4 B = texelFetch(u_bed, c, 0);',
    '  int f = int(B.z + 0.5);',
    '  if(f != 0){',
    '    vec4 P = texelFetch(u_bc, c, 0);',
    '    float dt = texelFetch(u_ctl, ivec2(0, 0), 0).x;',
    '    if((f & 1) != 0) U = vec3(0.0);',
    '    if((f & 16) != 0){',
    '      float hN = max(B.y - B.x, 0.0);',
    '      float uo = vel(U.x, U.y), vo = vel(U.x, U.z);',
    '      U = vec3(hN, hN * uo, hN * vo);',
    '    }',
    '    if((f & 2) != 0){',
    '      int p = int(P.w + 0.5);',
    '      ivec2 nb = c + ivec2(p % 128 - 64, p / 128 - 64);',
    '      float hs = max(texelFetch(u_state, nb, 0).x, u_hMin);',
    '      U = vec3(hs, P.y * P.x / u_dx, P.z * P.x / u_dx);',
    '    }',
    '    if((f & 4) != 0) U = vec3(P.x, P.x * P.y, P.x * P.z);',
    '    if((f & 8) != 0) U.x += P.x * dt / (u_dx * u_dx);',
    '  }',
    '  fragColor = vec4(U, S.w);',
    '}'
  ]).join('\n');

  //Max of |u|+|v|+2 sqrt(gh) for the CFL condition. Pass 1 reads the state (u_first), the
  //rest fold the previous level. Dry cells contribute nothing, as on the CPU.
  var FRAG_REDUCE = [
    'precision highp float;',
    'precision highp int;',
    //GLSL ES defaults sampler2D to LOWP in the fragment stage, and RawShaderMaterial adds no
    //precision header of its own. Without this line every texelFetch comes back quantised to
    //about fp16 (1.2 reads as 1.2001953125) and the well-balanced scheme loses still water.
    'precision highp sampler2D;',
    'out vec4 fragColor;',
    'uniform sampler2D u_src;',
    'uniform vec2  u_srcSize;',
    'uniform float u_dx, u_g, u_hDry, u_hMin;',
    'uniform int   u_first;',
    'float vel(float h, float m){',
    '  if(h < u_hDry) return 0.0;',
    '  float h4 = h * h * h * h, e4 = u_hMin * u_hMin * u_hMin * u_hMin;',
    '  return 1.4142135623730951 * h * m / sqrt(h4 + max(h4, e4));',
    '}',
    'void main(){',
    '  ivec2 n = ivec2(u_srcSize + 0.5);',
    '  ivec2 o = ivec2(gl_FragCoord.xy) * ' + RF + ';',
    '  float m = 0.0;',
    '  for(int j = 0; j < ' + RF + '; j++){',
    '    for(int i = 0; i < ' + RF + '; i++){',
    '      ivec2 c = o + ivec2(i, j);',
    '      if(c.x >= n.x || c.y >= n.y) continue;',
    '      vec4 t = texelFetch(u_src, c, 0);',
    '      float v;',
    '      if(u_first == 1) v = (t.x < u_hDry) ? 0.0 : abs(vel(t.x, t.y)) + abs(vel(t.x, t.z)) + 2.0 * sqrt(u_g * t.x);',
    '      else v = t.x;',
    '      m = max(m, v);',
    '    }',
    '  }',
    '  fragColor = vec4(m, 0.0, 0.0, 0.0);',
    '}'
  ].join('\n');

  //1x1 control: dt from the reduced max, and the clock the CPU reads when it asks.
  var FRAG_CTL = [
    'precision highp float;',
    'precision highp sampler2D;',
    'out vec4 fragColor;',
    'uniform sampler2D u_red, u_ctl;',
    'uniform float u_cfl, u_dx, u_dtMax;',
    'uniform int u_hold;',           //1 = keep the current dt (dtInterval > 1)
    'void main(){',
    '  vec4 p = texelFetch(u_ctl, ivec2(0, 0), 0);',
    '  float smax = max(texelFetch(u_red, ivec2(0, 0), 0).x, 1e-6);',
    '  float dt = (u_hold == 1) ? p.x : min(u_cfl * u_dx / smax, u_dtMax);',
    '  fragColor = vec4(dt, p.y + dt, p.z + 1.0, smax);',
    '}'
  ].join('\n');

  //Bank what the boundaries moved: sink outflow, source inflow, clipped depth.
  var FRAG_ACC = [
    'precision highp float;',
    'precision highp int;',
    //GLSL ES defaults sampler2D to LOWP in the fragment stage, and RawShaderMaterial adds no
    //precision header of its own. Without this line every texelFetch comes back quantised to
    //about fp16 (1.2 reads as 1.2001953125) and the well-balanced scheme loses still water.
    'precision highp sampler2D;',
    'out vec4 fragColor;',
    'uniform sampler2D u_acc, u_pre, u_post, u_bed;',
    'uniform float u_dx;',
    'void main(){',
    '  ivec2 c = ivec2(gl_FragCoord.xy);',
    '  vec4 a = texelFetch(u_acc, c, 0);',
    '  vec4 pre = texelFetch(u_pre, c, 0), post = texelFetch(u_post, c, 0);',
    '  int f = int(texelFetch(u_bed, c, 0).z + 0.5);',
    '  float cell = u_dx * u_dx;',
    '  if((f & 1) != 0) a.x += pre.x * cell;',
    '  if((f & 14) != 0) a.y += (post.x - pre.x) * cell;',
    '  a.z += pre.w;',
    '  fragColor = a;',
    '}'
  ].join('\n');

  var FRAG_BLIT = [
    'precision highp float;',
    'precision highp sampler2D;',
    'out vec4 fragColor;',
    'uniform sampler2D u_src;',
    'void main(){ fragColor = texelFetch(u_src, ivec2(gl_FragCoord.xy), 0); }'
  ].join('\n');

  function rt(w, h){
    var t = new THREE.WebGLRenderTarget(w, h, {
      format: THREE.RGBAFormat, type: THREE.FloatType,
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
      wrapS: THREE.ClampToEdgeWrapping, wrapT: THREE.ClampToEdgeWrapping,
      depthBuffer: false, stencilBuffer: false, generateMipmaps: false
    });
    t.texture.colorSpace = THREE.NoColorSpace;
    return t;
  }

  function dataTex(data, w, h){
    var t = new THREE.DataTexture(data, w, h, THREE.RGBAFormat, THREE.FloatType);
    t.minFilter = THREE.NearestFilter; t.magFilter = THREE.NearestFilter;
    t.colorSpace = THREE.NoColorSpace;
    t.needsUpdate = true;
    return t;
  }

  function mat(frag, uniforms){
    return new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3, uniforms: uniforms,
      vertexShader: VERT, fragmentShader: frag,
      depthTest: false, depthWrite: false
    });
  }

  //Is this renderer able to run the solver at all? (fp32 colour attachments.)
  function available(renderer){
    if(!renderer || typeof THREE === 'undefined') return false;
    try {
      var gl = renderer.getContext();
      if(!gl || typeof WebGL2RenderingContext === 'undefined' || !(gl instanceof WebGL2RenderingContext)) return false;
      return !!gl.getExtension('EXT_color_buffer_float');
    } catch(e){ return false; }
  }

  function create(opts){
    var renderer = opts.renderer;
    if(!available(renderer)) throw new Error('WaterFVGPU: no WebGL2 float render targets');
    var w = opts.w, hN = opts.h, N = w * hN;
    var dx = opts.dx || 1;
    var arr = function(v, i){ return (v && v.length !== undefined) ? v[i] : (v || 0); };

    //fp32 wants the bed near zero (see PRECISION).
    var bedOffset = opts.bedOffset;
    if(bedOffset === undefined){
      bedOffset = Infinity;
      for(var b = 0; b < N; b++) if(opts.bed[b] < bedOffset) bedOffset = opts.bed[b];
      if(!isFinite(bedOffset)) bedOffset = 0;
    }

    var s = {
      gpu: true, w: w, h: hN, N: N, dx: dx, g: opts.g || G,
      manningN: (opts.manningN === undefined) ? 0.035 : opts.manningN,
      hDry: opts.hDry || 1e-3, hMin: opts.hMin || 0.01,
      edge: opts.edge || 'wall', accelX: opts.accelX || 0, accelY: opts.accelY || 0,
      bed: opts.bed, bedOffset: bedOffset,
      order: opts.order || 2,
      cfl: opts.cfl || ((opts.order || 2) === 2 ? 0.3 : 0.45), dtMax: opts.dtMax || 1.0,
      dtInterval: Math.max(1, opts.dtInterval || 1),
      //Reusing one dt for several steps means stepping on a CFL number measured from an older
      //state, so the margin has to be bought back: the flow can only accelerate so far in a
      //few steps. 1 = no discount, which is only honest at dtInterval 1.
      dtSafety: (opts.dtSafety === undefined) ? 0.8 : opts.dtSafety,
      renderer: renderer,
      _time: 0, _steps: 0, _dt: 0, _smax: 0, _clippedTotal: 0,
      _sinkOut: 0, _sourceIn: 0, _sinkOutByCell: null,
      _dirty: true, _ctlDirty: true, _accDirty: true,
      depth: new Float64Array(N), ux: new Float64Array(N), uy: new Float64Array(N),
      hh: new Float64Array(N), hu: new Float64Array(N), hv: new Float64Array(N)
    };
    s.accumulate = (opts.accumulate === undefined)
      ? !!((opts.sinks && opts.sinks.length) || (opts.sources && opts.sources.length) || (opts.inlets && opts.inlets.length))
      : !!opts.accumulate;

    //Static per-cell data: bed/held level/flags, and the boundary payload.
    var bedData = new Float32Array(N * 4), bcData = new Float32Array(N * 4);
    for(var i = 0; i < N; i++) bedData[i * 4] = opts.bed[i] - bedOffset;
    if(opts.fixedLevel){
      for(i = 0; i < N; i++){
        var Lv = opts.fixedLevel[i];
        if(Lv !== Lv) continue;                       //NaN = not held
        bedData[i * 4 + 1] = Lv - bedOffset;
        bedData[i * 4 + 2] += F_FIXED;
      }
    }
    var k, e;
    var sinks = opts.sinks || [];
    for(k = 0; k < sinks.length; k++) bedData[sinks[k].i * 4 + 2] += F_SINK;
    var inlets = opts.inlets || [];
    for(k = 0; k < inlets.length; k++){
      e = inlets[k];
      if(e.q !== undefined){
        var ox = (e.next % w) - (e.i % w), oy = Math.floor(e.next / w) - Math.floor(e.i / w);
        if(ox < -64 || ox > 63 || oy < -64 || oy > 63) throw new Error('WaterFVGPU: inlet `next` more than 64 cells away');
        bedData[e.i * 4 + 2] += F_INLET_Q;
        bcData[e.i * 4] = e.q; bcData[e.i * 4 + 1] = e.dirX; bcData[e.i * 4 + 2] = e.dirY;
        bcData[e.i * 4 + 3] = (oy + 64) * 128 + (ox + 64);
      } else {
        bedData[e.i * 4 + 2] += F_INLET_STATE;
        bcData[e.i * 4] = e.h; bcData[e.i * 4 + 1] = e.ux; bcData[e.i * 4 + 2] = e.uy;
      }
    }
    var sources = opts.sources || [];
    for(k = 0; k < sources.length; k++){
      bedData[sources[k].i * 4 + 2] += F_SOURCE;
      bcData[sources[k].i * 4] = sources[k].q;
    }

    var state0 = new Float32Array(N * 4);
    for(i = 0; i < N; i++){
      var d = Math.max(0, arr(opts.depth0, i));
      state0[i * 4] = d; state0[i * 4 + 1] = d * arr(opts.ux0, i); state0[i * 4 + 2] = d * arr(opts.uy0, i);
    }

    s._tex = { bed: dataTex(bedData, w, hN), bc: dataTex(bcData, w, hN), seed: dataTex(state0, w, hN),
               ctl0: dataTex(new Float32Array([0, 0, 0, 0]), 1, 1) };
    s._rt = [rt(w, hN), rt(w, hN), rt(w, hN)];
    s._ctl = [rt(1, 1), rt(1, 1)];
    s._acc = [rt(w, hN), rt(w, hN)];
    s._accI = 0;

    //Reduction chain down to 1x1.
    s._red = [];
    var rw = Math.ceil(w / RF), rh = Math.ceil(hN / RF);
    for(;;){
      s._red.push(rt(rw, rh));
      if(rw === 1 && rh === 1) break;
      rw = Math.ceil(rw / RF); rh = Math.ceil(rh / RF);
    }

    s._geom = new THREE.BufferGeometry();
    s._geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    s._scene = new THREE.Scene();
    s._camera = new THREE.Camera();
    s._mesh = new THREE.Mesh(s._geom, null);
    s._mesh.frustumCulled = false;
    s._scene.add(s._mesh);

    var common = {
      u_state: { value: null }, u_orig: { value: null },
      u_bed: { value: s._tex.bed }, u_bc: { value: s._tex.bc }, u_ctl: { value: null },
      u_size: { value: [w, hN] },
      u_dx: { value: dx }, u_g: { value: s.g }, u_hDry: { value: s.hDry }, u_hMin: { value: s.hMin },
      u_manningN: { value: s.manningN }, u_accelX: { value: s.accelX }, u_accelY: { value: s.accelY },
      u_edge: { value: s.edge === 'periodic' ? 2 : (s.edge === 'open' ? 1 : 0) },
      u_order: { value: s.order }, u_stage: { value: 0 }, u_final: { value: 0 }
    };
    var boundU = {};
    for(var kk in common) boundU[kk] = { value: common[kk].value };
    s._u = { step: common, bound: boundU };
    s._m = {
      step: mat(FRAG_STEP, common),
      bound: mat(FRAG_BOUND, boundU),
      reduce: mat(FRAG_REDUCE, { u_src: { value: null }, u_srcSize: { value: [w, hN] },
        u_dx: { value: dx }, u_g: { value: s.g }, u_hDry: { value: s.hDry }, u_hMin: { value: s.hMin }, u_first: { value: 1 } }),
      ctl: mat(FRAG_CTL, { u_red: { value: null }, u_ctl: { value: null },
        u_cfl: { value: s.cfl * (s.dtInterval > 1 ? s.dtSafety : 1) }, u_dx: { value: dx }, u_dtMax: { value: s.dtMax }, u_hold: { value: 0 } }),
      acc: mat(FRAG_ACC, { u_acc: { value: null }, u_pre: { value: null }, u_post: { value: null },
        u_bed: { value: s._tex.bed }, u_dx: { value: dx } }),
      blit: mat(FRAG_BLIT, { u_src: { value: null } })
    };

    //Seed the state, the clock and the accumulators.
    draw(s, s._m.blit, { u_src: s._tex.seed }, s._rt[0]);
    draw(s, s._m.blit, { u_src: s._tex.ctl0 }, s._ctl[0]);
    draw(s, s._m.blit, { u_src: s._tex.ctl0 }, s._acc[0]);
    draw(s, s._m.blit, { u_src: s._tex.ctl0 }, s._acc[1]);
    sync(s);
    return s;
  }

  function draw(s, material, uniforms, target){
    var r = s.renderer, prev = r.getRenderTarget(), prevAuto = r.autoClear;
    for(var k in uniforms) if(material.uniforms[k]) material.uniforms[k].value = uniforms[k];
    s._mesh.material = material;
    r.autoClear = false;
    r.setRenderTarget(target);
    r.render(s._scene, s._camera);
    r.setRenderTarget(prev);
    r.autoClear = prevAuto;
  }

  //One step: CFL reduction -> stage(s) -> boundaries -> accumulate. Nothing reads back.
  function step(s){
    var hold = (s.dtInterval > 1 && (s._steps % s.dtInterval) !== 0) ? 1 : 0;
    if(!hold){
      var src = s._rt[0].texture, size = [s.w, s.h], first = 1;
      for(var i = 0; i < s._red.length; i++){
        draw(s, s._m.reduce, { u_src: src, u_srcSize: size, u_first: first }, s._red[i]);
        src = s._red[i].texture; size = [s._red[i].width, s._red[i].height]; first = 0;
      }
    }
    var ctlIn = s._ctl[0], ctlOut = s._ctl[1];
    draw(s, s._m.ctl, { u_red: s._red[s._red.length - 1].texture, u_ctl: ctlIn.texture, u_hold: hold }, ctlOut);
    s._ctl[0] = ctlOut; s._ctl[1] = ctlIn;
    var ctl = s._ctl[0].texture;

    var two = (s.order === 2);
    draw(s, s._m.step, { u_state: s._rt[0].texture, u_orig: s._rt[0].texture, u_ctl: ctl,
                         u_stage: 0, u_final: two ? 0 : 1 }, s._rt[1]);
    var pre = s._rt[1];
    if(two){
      draw(s, s._m.step, { u_state: s._rt[1].texture, u_orig: s._rt[0].texture, u_ctl: ctl,
                           u_stage: 1, u_final: 1 }, s._rt[2]);
      pre = s._rt[2];
    }
    draw(s, s._m.bound, { u_state: pre.texture, u_ctl: ctl }, s._rt[0]);
    if(s.accumulate){
      var a = s._acc[s._accI], bAcc = s._acc[1 - s._accI];
      draw(s, s._m.acc, { u_acc: a.texture, u_pre: pre.texture, u_post: s._rt[0].texture }, bAcc);
      s._accI = 1 - s._accI;
      s._accDirty = true;
    }
    s._steps++;
    s._dirty = true; s._ctlDirty = true;
  }

  function run(s, nSteps){ for(var k = 0; k < nSteps; k++) step(s); return s; }

  //Step until the simulated clock passes tEnd, checking it every `chunk` steps (one 1x1
  //readback each). Returns the number of steps taken.
  function runUntil(s, tEnd, chunk){
    chunk = chunk || 64;
    var n = 0, guard = 0;
    while(syncControl(s)._time < tEnd){
      run(s, chunk); n += chunk;
      if(++guard > 1e7) break;
    }
    return n;
  }

  //1x1 readback: the clock, the step count, dt and the CFL max.
  function syncControl(s){
    if(!s._ctlDirty) return s;
    var p = new Float32Array(4);
    s.renderer.readRenderTargetPixels(s._ctl[0], 0, 0, 1, 1, p);
    s._dt = p[0]; s._time = p[1]; s._smax = p[3];
    s._ctlDirty = false;
    return s;
  }

  //Full readback into the reference's field arrays (h, hu, hv -> depth, ux, uy).
  function sync(s){
    syncControl(s);
    if(!s._dirty) return s;
    var N = s.N, buf = s._buf || (s._buf = new Float32Array(N * 4));
    s.renderer.readRenderTargetPixels(s._rt[0], 0, 0, s.w, s.h, buf);
    for(var i = 0; i < N; i++){
      var h = buf[i * 4], m = buf[i * 4 + 1], n = buf[i * 4 + 2];
      s.hh[i] = h; s.hu[i] = m; s.hv[i] = n;
      s.depth[i] = h;
      if(h < s.hDry){ s.ux[i] = 0; s.uy[i] = 0; }
      else {
        var h4 = h * h * h * h, e4 = Math.pow(s.hMin, 4), den = Math.sqrt(h4 + Math.max(h4, e4));
        s.ux[i] = Math.SQRT2 * h * m / den; s.uy[i] = Math.SQRT2 * h * n / den;
      }
    }
    s._dirty = false;
    return s;
  }

  //Accumulators: sink outflow, source inflow, and the clipped-depth watchdog.
  function syncAccum(s){
    if(!s.accumulate || !s._accDirty) return s;
    var N = s.N, buf = s._abuf || (s._abuf = new Float32Array(N * 4));
    s.renderer.readRenderTargetPixels(s._acc[s._accI], 0, 0, s.w, s.h, buf);
    var out = 0, into = 0, clip = 0, by = {};
    for(var i = 0; i < N; i++){
      if(buf[i * 4] !== 0){ out += buf[i * 4]; by[i] = buf[i * 4]; }
      into += buf[i * 4 + 1]; clip += buf[i * 4 + 2];
    }
    s._sinkOut = out; s._sourceIn = into; s._clippedTotal = clip; s._sinkOutByCell = by;
    s._accDirty = false;
    return s;
  }

  function volume(s){ sync(s); var v = 0; for(var i = 0; i < s.N; i++) v += s.hh[i]; return v * s.dx * s.dx; }
  function sinkVolume(s, cells){ syncAccum(s); var v = 0; for(var k = 0; k < cells.length; k++) v += s._sinkOutByCell[cells[k]] || 0; return v; }
  function level(s, i){ return s.bed[i] + s.hh[i]; }

  function dispose(s){
    var k;
    for(k in s._tex) s._tex[k].dispose();
    for(k = 0; k < s._rt.length; k++) s._rt[k].dispose();
    for(k = 0; k < s._ctl.length; k++) s._ctl[k].dispose();
    for(k = 0; k < s._acc.length; k++) s._acc[k].dispose();
    for(k = 0; k < s._red.length; k++) s._red[k].dispose();
    for(k in s._m) s._m[k].dispose();
    s._geom.dispose();
  }

  //The clock and the tallies read like the reference's plain fields, but each one pulls only
  //what it needs off the GPU (and only when something has changed since the last pull).
  var API = {
    available: available, create: create, step: step, run: run, runUntil: runUntil,
    macroscopic: sync, sync: sync, syncControl: syncControl, syncAccum: syncAccum,
    volume: volume, sinkVolume: sinkVolume, level: level, dispose: dispose
  };

  //Property shims so harnesses written against WaterFVReference read the same names.
  var protoProps = {
    time:     function(s){ return syncControl(s)._time; },
    steps:    function(s){ return s._steps; },
    dt:       function(s){ return syncControl(s)._dt; },
    sinkOut:  function(s){ return syncAccum(s)._sinkOut; },
    sourceIn: function(s){ return syncAccum(s)._sourceIn; },
    clippedTotal: function(s){ return syncAccum(s)._clippedTotal; }
  };
  var _create = API.create;
  API.create = function(opts){
    var s = _create(opts);
    Object.keys(protoProps).forEach(function(name){
      Object.defineProperty(s, name, { get: (function(fn){ return function(){ return fn(this); }; })(protoProps[name]), enumerable: true });
    });
    return s;
  };

  ALand.runtime.terrain.WaterFVGPU = API;
})();
