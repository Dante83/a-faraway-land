//SplatGPU — Tier-3 GPU texture compositor: folds the texture layer stack into the
//live splat tiles on the GPU instead of on the CPU.
//
//Why this exists (see TextureCompositor for the CPU model it mirrors): the CPU fold
//rebuilds every texel's material slots and re-uploads full RGBA DataTextures per
//touched tile on every recompute. For large brushes (many tiles) and full-chain
//rebuilds (opacity/visibility/order/material changes fold every loaded tile) that is
//the stall — and texture painting had NO live preview at all because there was no
//cheap incremental splat write. This module keeps each splat tile RESIDENT on the GPU
//in a WebGLRenderTarget and runs the fold as a shader pass over only the dirty tiles,
//so painting updates live and a chain rebuild never touches CPU fold math. CPU readback
//happens only at SAVE time (readSplatBytes), never on the paint path.
//
//Division of labour with TextureCompositor:
//  • TextureCompositor still resolves each layer's COVERAGE (op-log replay + the Tier-1
//    cache/tail-append/checkpoint machinery) and still computes procedural MASKS with the
//    tested L.LayerMask.compute — both as CPU Float32 buffers. Keeping masks on the CPU
//    guarantees bit-for-bit parity with the headless CPU fold path (only the deterministic
//    painter's-over + normalize math is ported to GLSL here).
//  • SplatGPU packs those per-layer coverage buffers into ONE RGBA8 array texture (a channel
//    per layer that has painted coverage on the tile) and the per-layer mask/opacity/material
//    specs — including where each layer's coverage comes from — into a small
//    RGBA32F table, then renders the fold in a single pass into the tile's four-attachment
//    render target (weights 0-3, weights 4-7, ids 0-3, ids 4-7). An array plus a table
//    rather than fixed samplers and uniform float[8] arrays because the layer stack has no
//    ceiling any more — the uniform arrays were what actually capped it at eight.
//
//Orientation note: cov/mask input DataTextures, the render target, and readRenderTargetPixels
//all use THREE's flipY=false, index-0-first GL-native convention, exactly like the CPU splat
//DataTexture the terrain shader samples today. So the GPU result aligns with the CPU fold
//with no vertical flip — in-shader sampling AND save-time readback both land byte-for-byte.
//
//Classic ES5. Constructed by the director once sceneEl.renderer exists.

ALand.runtime = ALand.runtime || {};
ALand.runtime.layers = ALand.runtime.layers || {};

(function(){
  var L = ALand.runtime.layers;
  //Mask-type string → shader int (matches LayerMask.MASK_TYPES order / the FRAG branches).
  var _MASK_T = { none: 0, height: 1, slope: 2, aspect: 3, curvature: 4, insolation: 5, wind: 6, shoreline: 7, water: 8 };

  //Fullscreen-triangle vertex shader (GLSL3). RawShaderMaterial prepends only the
  //#version directive, so we declare position + precision ourselves. The triangle
  //(-1,-1)(3,-1)(-1,3) covers clip space; vUv = pos*0.5+0.5 spans the tile 1:1.
  var VERT = [
    'precision highp float;',
    'in vec3 position;',
    'out vec2 vUv;',
    'void main(){',
    '  vUv = position.xy * 0.5 + 0.5;',
    '  gl_Position = vec4(position.xy, 0.0, 1.0);',
    '}'
  ].join('\n');

  //Fold fragment shader (GLSL3). Ports TextureCompositor.foldTile exactly: top→bottom
  //painter's-over of per-layer alpha = coverage × opacity × mask, each layer's weight
  //accumulated into its MATERIAL, then the strongest SLOTS materials kept and normalized.
  //All four tile halves (both weight halves + both id halves) are written in ONE pass via
  //four colour attachments.
  //
  //Coverage is pre-baked per layer (base/fill → 1, paint → painted value, unused → 0). The
  //MASK is computed here on the GPU — a direct port of LayerMask.compute reading the height
  //texture — so the CPU no longer runs LayerMask.compute or uploads a mask texture per tile
  //(the dominant sculpt-recompute cost). Shared slope/aspect/curvature come from one neighbour
  //sample of u_height; each layer then applies its own band/ramp by maskType.
  //Shared slot accumulator + emit, textually included by both the fold and the downsample
  //shaders. Mirrors TextureCompositor.foldTile's selection exactly: weight accumulates into
  //the MATERIAL (so two layers naming one material sum), each texel keeps its SLOTS
  //strongest materials, and the slots are sorted descending before emit — the descending
  //order is what lets terrain.frag decide with one filtered tap whether slots 4..7 are worth
  //fetching. EMPTY_ID (255) marks an unused slot and is never accumulated.
  var SLOTS_GLSL = [
    '#define SLOTS 8',
    'const int EMPTY_ID = 255;',
    'int   sid[SLOTS];',
    'float sw[SLOTS];',
    'void slotsInit(){ for(int i=0;i<SLOTS;i++){ sid[i]=EMPTY_ID; sw[i]=0.0; } }',
    'void slotsAccum(int id, float w){',
    '  if(w <= 0.0 || id < 0 || id >= EMPTY_ID) return;',
    '  int weakest = 0; float weakestW = 1e9;',
    '  for(int i=0;i<SLOTS;i++){',
    '    if(sid[i] == id){ sw[i] += w; return; }',
    '    if(sw[i] < weakestW){ weakestW = sw[i]; weakest = i; }',
    '  }',
    '  if(w > weakestW){ sid[weakest] = id; sw[weakest] = w; }',
    '}',
    //Selection sort, descending by weight. SLOTS is 8, so this is 28 compares.
    'void slotsSort(){',
    '  for(int a=0;a<SLOTS;a++){',
    '    int best = a;',
    '    for(int b=a+1;b<SLOTS;b++) if(sw[b] > sw[best]) best = b;',
    '    if(best != a){',
    '      float tw = sw[a]; sw[a] = sw[best]; sw[best] = tw;',
    '      int ti = sid[a]; sid[a] = sid[best]; sid[best] = ti;',
    '    }',
    '  }',
    '}',
    //Normalize to sum 1 and write the four halves. Ids go out as id/255 so the unorm8
    //conversion round-trips the byte exactly.
    'void slotsEmit(out vec4 oW, out vec4 oW2, out vec4 oI, out vec4 oI2){',
    '  slotsSort();',
    '  float sum = 0.0;',
    '  for(int i=0;i<SLOTS;i++) sum += sw[i];',
    '  float inv = sum > 0.0001 ? 1.0/sum : 0.0;',
    '  oW  = vec4(sw[0], sw[1], sw[2], sw[3]) * inv;',
    '  oW2 = vec4(sw[4], sw[5], sw[6], sw[7]) * inv;',
    '  oI  = vec4(float(sid[0]), float(sid[1]), float(sid[2]), float(sid[3])) / 255.0;',
    '  oI2 = vec4(float(sid[4]), float(sid[5]), float(sid[6]), float(sid[7])) / 255.0;',
    '}'
  ].join('\n');

  var FRAG = [
    'precision highp float;',
    'precision highp int;',
    'precision highp sampler2DArray;',
    'in vec2 vUv;',
    //Four attachments of one MRT: the tile's weight halves and their material ids. Writing
    //all four in one pass is what keeps ids and weights consistent by construction.
    'layout(location = 0) out vec4 outW;',
    'layout(location = 1) out vec4 outW2;',
    'layout(location = 2) out vec4 outIdx;',
    'layout(location = 3) out vec4 outIdx2;',
    //Per-layer painted coverage, 4 channels per array slice. The channel is NOT k — only
    //layers with a painted buffer on this tile get one (see _assignCovSlots); the rest carry
    //a constant in the spec. An array texture rather than two RGBA samplers because the
    //layer stack is unbounded.
    'uniform sampler2DArray u_cov;',
    //Per-layer spec rows, nLayers wide x 3 tall (RGBA32F). Same reason: uniform arrays
    //would reimpose a fixed layer ceiling.
    //  row 0: maskType, maskMin, maskMax, maskFeather
    //  row 1: maskFeatherHi, maskInvert, maskAzimuth, maskAltitude
    //  row 2: opacity, materialIdx, covSlot, covConst
    //  row 3: kind (0 layer, 1 folder BEGIN = its bottom, 2 folder END = its top), -, -, -
    'uniform sampler2D u_spec;',
    'uniform sampler2D u_height;',    //RedFormat height tile (same grid as the splat)
    //The four edge-adjacent height tiles (-x, +x, -z, +z), same lod. u_hasNbr.xyzw = 1 when bound.
    'uniform sampler2D u_hNbrL;',
    'uniform sampler2D u_hNbrR;',
    'uniform sampler2D u_hNbrD;',
    'uniform sampler2D u_hNbrU;',
    'uniform vec4  u_hasNbr;',
    'uniform vec2  u_texel;',         //1/width, 1/height — neighbour step
    'uniform float u_spacingWorld;',  //world units between adjacent texels
    'uniform float u_vScale;',        //world height for a normalized 0..1 height
    'uniform int nLayers;',
    'uniform sampler2D u_insolation;',//baked single-state insolation field (whole map), R = 0..1 exposure
    'uniform vec4  u_insolUV;',       //field-UV: xy = origin at vUv 0, zw = span over vUv [0,1] (edge-aligned to u_height)
    'uniform int   u_hasInsol;',      //1 → an insolation bake is present; sample it instead of the analytic sun
    'uniform float u_seaLevel;',      //waterline, NORMALIZED height (shoreline/water masks)
    'uniform int   u_hasSea;',        //0 → no sea level set: shoreline/water masks read 0
    'const float DEG = 57.29577951308232;',
    'const float CURV_GAIN = 3.0;',
    '#define MAX_GDEPTH 6',
    SLOTS_GLSL,
    //smoothstep across [e0,e1] (matches LayerMask._ramp, incl. the e1<=e0 step case).
    'float ramp(float x, float e0, float e1){',
    '  if(e1 <= e0) return x >= e1 ? 1.0 : 0.0;',
    '  float t = clamp((x-e0)/(e1-e0), 0.0, 1.0);',
    '  return t*t*(3.0-2.0*t);',
    '}',
    //Trapezoid window (LayerMask._band): [min,max] outer bounds, fLo/fHi ease each edge inward
    //INDEPENDENTLY (ramp treats a 0-width edge as a hard step, so fLo/fHi=0 work).
    'float band(float x, float mn, float mx, float fLo, float fHi){',
    '  float lo = ramp(x, mn, mn+fLo);',
    '  float hi = 1.0 - ramp(x, mx-fHi, mx);',
    '  return max(min(lo, hi), 0.0);',
    '}',
    'float angDist(float a, float b){',
    '  float d = mod(abs(a-b), 360.0);',
    '  return d > 180.0 ? 360.0 - d : d;',
    '}',
    'void main(){',
    //One neighbour sample of the height surface → slope / aspect / curvature, shared by all
    //layers. Central differences, but each tile only binds its OWN height texture (clamp-to-
    //edge): at a tile-border texel the outward tap clamps back to h0, which HALVES the central-
    //difference slope (and corrupts the laplacian) in a one-texel ring around every seam. On
    //steep (e.g. painted) terrain that underestimate flips slope/curvature-gated layers off at
    //the border, so the base layer bleeds through as a thin seam line. Fix: reflect the clamped
    //tap across h0 (hL := 2*h0 - hR). That makes (hR - hL) = 2*(hR - h0), so the same dzdx
    //formula yields the TRUE one-sided slope over a single spacing (no halving), and the
    //laplacian's edge term (hL + hR - 2*h0) goes to 0 (neutral) instead of wrong.
    '  float h0 = texture(u_height, vUv).r;',
    '  float hL = texture(u_height, vUv - vec2(u_texel.x, 0.0)).r;',
    '  float hR = texture(u_height, vUv + vec2(u_texel.x, 0.0)).r;',
    '  float hD = texture(u_height, vUv - vec2(0.0, u_texel.y)).r;',
    '  float hU = texture(u_height, vUv + vec2(0.0, u_texel.y)).r;',
    //Better than the mirror when the neighbour tile is resident: read ITS texel one step past
    //the shared edge, so both tiles take the SAME central difference at the shared texel and
    //agree on slope/curvature there. Tiles are edge-aligned (texel N-1 here IS texel 0 there),
    //so one step past our texel 0 is the left tile's texel N-2, and past N-1 is the right
    //tile's texel 1. Without it each side computed a one-sided slope and the two tiles'
    //splats disagreed along every seam, which the vertex displacement turned into a height step.
    '  if(vUv.x < u_texel.x)        hL = u_hasNbr.x > 0.5 ? texture(u_hNbrL, vec2(1.0 - 1.5*u_texel.x, vUv.y)).r : 2.0*h0 - hR;',
    '  else if(vUv.x > 1.0 - u_texel.x) hR = u_hasNbr.y > 0.5 ? texture(u_hNbrR, vec2(1.5*u_texel.x, vUv.y)).r : 2.0*h0 - hL;',
    '  if(vUv.y < u_texel.y)        hD = u_hasNbr.z > 0.5 ? texture(u_hNbrD, vec2(vUv.x, 1.0 - 1.5*u_texel.y)).r : 2.0*h0 - hU;',
    '  else if(vUv.y > 1.0 - u_texel.y) hU = u_hasNbr.w > 0.5 ? texture(u_hNbrU, vec2(vUv.x, 1.5*u_texel.y)).r : 2.0*h0 - hD;',
    '  float dzdx = (hR - hL) * u_vScale / (2.0 * u_spacingWorld);',
    '  float dzdy = (hU - hD) * u_vScale / (2.0 * u_spacingWorld);',
    '  float slopeDeg = atan(sqrt(dzdx*dzdx + dzdy*dzdy)) * DEG;',
    '  float az = mod(atan(-dzdx, -dzdy) * DEG + 360.0, 360.0);',
    '  float lap = (hL + hR + hD + hU - 4.0*h0) * u_vScale / (u_spacingWorld*u_spacingWorld);',
    '  float curv = clamp(lap * CURV_GAIN, -1.0, 1.0);',
    '  ivec2 px = ivec2(gl_FragCoord.xy);',            //the fold renders 1:1, so this is the texel
    '  slotsInit();',
    '  float remaining = 1.0;',
    //Isolated folders (TextureCompositor.foldTile's stack machine, exactly): walking top-down
    //a folder's END comes first — save (remaining, mul, s) and let its layers composite as if
    //alone (remaining 1, everything they add scaled by mul); at its BEGIN, the folder's own
    //coverage 1 − remaining comes off what is left below, scaled by s. Deeper than
    //MAX_GDEPTH folds as pass-through (`over` counts the levels skipped).
    '  float mul = 1.0;',
    '  int depth = 0, over = 0;',
    '  float stR[MAX_GDEPTH]; float stM[MAX_GDEPTH]; float stS[MAX_GDEPTH];',
    '  for(int k = nLayers - 1; k >= 0; k--){',        //top → bottom (painter's over)
    '    int kind = int(texelFetch(u_spec, ivec2(k, 3), 0).x + 0.5);',
    '    if(kind == 1){',
    '      if(over > 0){ over--; continue; }',
    '      if(depth > 0){',
    '        depth--;',
    '        float ag = 1.0 - remaining, rO = stR[depth];',
    '        remaining = rO - rO * stS[depth] * ag;',
    '        mul = stM[depth];',
    '      }',
    '      continue;',
    '    }',
    '    vec4 s0 = texelFetch(u_spec, ivec2(k, 0), 0);',
    '    vec4 s1 = texelFetch(u_spec, ivec2(k, 1), 0);',
    '    vec4 s2 = texelFetch(u_spec, ivec2(k, 2), 0);',
    //Coverage: either a channel of the array texture, or a constant carried in the spec.
    //Base/fill layers are 1 everywhere and a paint layer with no buffer on this tile is 0
    //everywhere — neither needs a channel, so _pack allocates channels only to layers with
    //an actual painted buffer here (s2.z = the channel, or -1 with the constant in s2.w).
    '    int covSlot = int(s2.z);',
    '    float cov = covSlot >= 0 ? texelFetch(u_cov, ivec3(px, covSlot >> 2), 0)[covSlot & 3] : s2.w;',
    '    int t = int(s0.x);',
    '    float msk = 1.0;',
    '    if(t != 0){',
    '      float mn = s0.y, mx = s0.z, f = s0.w, fHi = s1.x;',
    '      int inv8 = int(s1.y);',
    '      float mAz = s1.z, mAlt = s1.w;',
    '      if(t == 3){',                                //aspect: invert hits dw before the slope gate
    '        float dw = 1.0 - ramp(angDist(az, mn), mx, mx + f);',
    '        if(inv8 == 1) dw = 1.0 - dw;',
    '        msk = dw * ramp(slopeDeg, 0.0, 3.0);',
    '      } else if(t == 5){',                          //insolation
    '        float ins;',
    '        if(u_hasInsol == 1){',                        //BAKED: real shadow-cast exposure (InsolationBake)
    '          ins = texture(u_insolation, u_insolUV.xy + vUv * u_insolUV.zw).r;',
    '        } else {',                                    //analytic fallback: max(0, surfaceNormal · sun)
    '          float A = mAz * 0.0174532925, al = mAlt * 0.0174532925, cAl = cos(al);',
    '          float sE = sin(A) * cAl, sN = cos(A) * cAl, sU = sin(al);',
    '          float nx = -dzdx, nv = -dzdy, nl = sqrt(nx*nx + nv*nv + 1.0);',
    '          ins = max((nx*sE + nv*sN + sU) / nl, 0.0);',
    '        }',
    '        msk = band(ins, mn, mx, f, fHi);',
    '        if(inv8 == 1) msk = 1.0 - msk;',
    '      } else if(t == 6){',                          //wind: 0.5 + windward facing + convexity
    '        float W = mAz * 0.0174532925, wE = sin(W), wN = cos(W);',
    '        float g = sqrt(dzdx*dzdx + dzdy*dzdy), sf = g / sqrt(1.0 + g*g);',
    '        float fac = g > 1e-6 ? (-dzdx*wE - dzdy*wN) / g : 0.0;',
    '        float ex = clamp(0.5 + 0.5*(0.7*fac*sf + 0.3*curv), 0.0, 1.0);',
    '        msk = band(ex, mn, mx, f, fHi);',
    '        if(inv8 == 1) msk = 1.0 - msk;',
    '      } else if(t == 7){',                          //shoreline: (height−sea)/slope band (LayerMask mirror)
    '        if(u_hasSea == 0){ msk = 0.0; }',
    '        else {',
    '          float sg = max(sqrt(dzdx*dzdx + dzdy*dzdy), 0.02);',
    '          float dh = (h0 - u_seaLevel) * u_vScale / sg;',
    '          msk = band(dh, -mx, mn, f, fHi);',
    '        }',
    '        if(inv8 == 1) msk = 1.0 - msk;',
    '      } else if(t == 8){',                          //water: depth band in meters
    '        msk = (u_hasSea == 0) ? 0.0 : band((u_seaLevel - h0) * u_vScale, mn, mx, f, fHi);',
    '        if(inv8 == 1) msk = 1.0 - msk;',
    '      } else {',
    '        float x = (t == 1) ? h0 : (t == 2 ? slopeDeg : curv);',
    '        msk = band(x, mn, mx, f, fHi);',
    '        if(inv8 == 1) msk = 1.0 - msk;',
    '      }',
    '      msk = clamp(msk, 0.0, 1.0);',
    '    }',
    '    float a = clamp(cov * s2.x * msk, 0.0, 1.0);',
    '    if(kind == 2){',
    '      if(depth >= MAX_GDEPTH){ over++; continue; }',
    '      stR[depth] = remaining; stM[depth] = mul; stS[depth] = a; depth++;',
    '      mul = mul * remaining * a; remaining = 1.0;',
    '      continue;',
    '    }',
    '    float add = mul * remaining * a;',
    '    slotsAccum(int(s2.y + 0.5), add);',
    '    remaining -= remaining * a;',
    '    if(depth == 0 && over == 0 && remaining <= 0.0001) break;',   //fully occluded — nothing below can show
    '  }',
    '  slotsEmit(outW, outW2, outIdx, outIdx2);',
    '}'
  ].join('\n');

  //Downsample fragment shader (GLSL3). Overwrites ONE quadrant of a coarse splat tile by
  //re-deriving it from a finer child tile's already-folded splat. Why: a coarse splat tile
  //computes its slope/curvature masks from a SMOOTHED coarse height tile, so slope-gated layers
  //(rock-on-slope) back off and distant/morph texturing drifts lighter than the LOD-0 surface
  //shows up close. When a coarse tile's finer children are resident we re-derive each child's
  //quadrant from the child's full-resolution splat instead, so far matches near. Fragments
  //outside this child's quadrant are discarded — the coarse mask fold underneath is preserved,
  //so quadrants without a resident child keep full coverage.
  //
  //This is NOT a box average any more. Averaging index bytes is meaningless, so the 2x2 is
  //merged BY MATERIAL ID: each of the four child texels contributes its (id, weight) pairs at
  //a quarter share, matching ids sum, and the coarse texel keeps the strongest SLOTS. Where
  //the four children agree on their materials that reduces to exactly the old box average
  //(the merge is linear in the weights), which is what keeps a uniform region byte-stable
  //across LODs.
  var DOWN_FRAG = [
    'precision highp float;',
    'precision highp int;',
    'in vec2 vUv;',
    'layout(location = 0) out vec4 outW;',
    'layout(location = 1) out vec4 outW2;',
    'layout(location = 2) out vec4 outIdx;',
    'layout(location = 3) out vec4 outIdx2;',
    'uniform sampler2D u_childW;',
    'uniform sampler2D u_childW2;',
    'uniform sampler2D u_childIdx;',
    'uniform sampler2D u_childIdx2;',
    'uniform ivec2 u_quad;',    //quadrant within the parent: (qx,qy) each 0 or 1
    'uniform ivec2 u_size;',    //width/height of the (equal-sized) tiles
    SLOTS_GLSL,
    'void main(){',
    '  ivec2 p = ivec2(gl_FragCoord.xy);',
    '  ivec2 halfSize = u_size / 2;',
    '  ivec2 lp = p - u_quad * halfSize;',
    '  if(lp.x < 0 || lp.y < 0 || lp.x >= halfSize.x || lp.y >= halfSize.y) discard;',
    '  slotsInit();',
    '  ivec2 c0 = lp * 2;',
    '  for(int dy = 0; dy < 2; dy++){',
    '    for(int dx = 0; dx < 2; dx++){',
    '      ivec2 cp = min(c0 + ivec2(dx, dy), u_size - ivec2(1));',
    '      vec4 w0 = texelFetch(u_childW, cp, 0);',
    '      vec4 d0 = texelFetch(u_childIdx, cp, 0) * 255.0 + 0.5;',
    '      slotsAccum(int(d0.r), w0.r * 0.25);',
    '      slotsAccum(int(d0.g), w0.g * 0.25);',
    '      slotsAccum(int(d0.b), w0.b * 0.25);',
    '      slotsAccum(int(d0.a), w0.a * 0.25);',
    '      vec4 w1 = texelFetch(u_childW2, cp, 0);',
    '      vec4 d1 = texelFetch(u_childIdx2, cp, 0) * 255.0 + 0.5;',
    '      slotsAccum(int(d1.r), w1.r * 0.25);',
    '      slotsAccum(int(d1.g), w1.g * 0.25);',
    '      slotsAccum(int(d1.b), w1.b * 0.25);',
    '      slotsAccum(int(d1.a), w1.a * 0.25);',
    '    }',
    '  }',
    '  slotsEmit(outW, outW2, outIdx, outIdx2);',
    '}'
  ].join('\n');

  //--- constructor ----------------------------------------------------------------
  function SplatGPU(renderer){
    this.renderer = renderer;
    this._scene = null;
    this._camera = null;
    this._mat = null;
    this._inW = 0; this._inH = 0; this._inD = 0;   //size/depth of the coverage array texture
    this._cov = null; this._covBuf = null;
    this._specW = 0; this._spec = null; this._specBuf = null;
    this._dummyHeight = null;         //bound to u_height when no layer has an active mask
  }

  //Rows in the per-layer spec texture (see FRAG).
  var SPEC_ROWS = 4;

  //Build the fullscreen-triangle scene/material once (lazy — needs THREE present).
  SplatGPU.prototype._ensureQuad = function(){
    if(this._mat) return;
    var geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(
      new Float32Array([-1, -1, 0,  3, -1, 0,  -1, 3, 0]), 3));
    this._mat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: {
        u_cov:  { value: null }, u_spec: { value: null },
        u_height: { value: null }, u_texel: { value: [1/256, 1/256] },
        u_hNbrL: { value: null }, u_hNbrR: { value: null }, u_hNbrD: { value: null }, u_hNbrU: { value: null },
        u_hasNbr: { value: [0, 0, 0, 0] },
        u_spacingWorld: { value: 1 }, u_vScale: { value: 1 },
        nLayers:   { value: 0 },
        u_insolation: { value: null }, u_insolUV: { value: [0, 0, 1, 1] }, u_hasInsol: { value: 0 },
        u_seaLevel: { value: 0 }, u_hasSea: { value: 0 }
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      depthTest: false, depthWrite: false
    });
    var mesh = new THREE.Mesh(geom, this._mat);
    mesh.frustumCulled = false;
    this._scene = new THREE.Scene();
    this._scene.add(mesh);
    this._camera = new THREE.Camera();   //vertex shader writes clip space; camera unused
  };

  //Reusable RGBA8 coverage input, one array SLICE per 4 layers (NearestFilter: the fold
  //renders 1:1, so each output texel fetches its own input texel — no interpolation). 8-bit:
  //coverage is [0,1] and the splat output is itself 8-bit, so float buys no visible precision.
  //Masks are NOT uploaded — they're computed in the shader from u_height (see FRAG).
  //DataArrayTexture depth is immutable, so a deeper stack rebuilds it.
  //`nCov` is the number of layers that need a coverage CHANNEL on this tile (see _pack) —
  //not the stack size. Depth drives both the per-tile zero-fill and the array texture's
  //full re-upload, so sizing it by the channels actually in use is what keeps a deep layer
  //stack from costing per-tile bandwidth it never reads.
  SplatGPU.prototype._ensureInput = function(w, h, nCov){
    var depth = Math.max(1, Math.ceil(nCov / 4));
    if(this._inW === w && this._inH === h && this._inD === depth && this._cov) return;
    this._disposeInput();
    this._covBuf = new Uint8Array(w * h * 4 * depth);
    var t = new THREE.DataArrayTexture(this._covBuf, w, h, depth);
    t.format = THREE.RGBAFormat;
    t.type = THREE.UnsignedByteType;
    t.minFilter = THREE.NearestFilter;
    t.magFilter = THREE.NearestFilter;
    t.wrapS = THREE.ClampToEdgeWrapping;
    t.wrapT = THREE.ClampToEdgeWrapping;
    t.generateMipmaps = false;
    t.colorSpace = THREE.NoColorSpace;
    t.needsUpdate = true;
    this._cov = t;
    this._inW = w; this._inH = h; this._inD = depth;
  };

  //Reusable nLayers x SPEC_ROWS RGBA32F spec table. Replaces the old uniform float[8] arrays,
  //which were what actually capped the stack at eight layers.
  SplatGPU.prototype._ensureSpec = function(nLayers){
    var wNeeded = Math.max(1, nLayers);
    if(this._specW === wNeeded && this._spec) return;
    if(this._spec) this._spec.dispose();
    this._specBuf = new Float32Array(wNeeded * SPEC_ROWS * 4);
    var t = new THREE.DataTexture(this._specBuf, wNeeded, SPEC_ROWS, THREE.RGBAFormat, THREE.FloatType);
    t.minFilter = THREE.NearestFilter;
    t.magFilter = THREE.NearestFilter;
    t.wrapS = THREE.ClampToEdgeWrapping;
    t.wrapT = THREE.ClampToEdgeWrapping;
    t.generateMipmaps = false;
    t.needsUpdate = true;
    this._spec = t;
    this._specW = wNeeded;
  };

  SplatGPU.prototype._disposeInput = function(){
    if(this._cov) this._cov.dispose();
    this._cov = null;
    this._inW = this._inH = this._inD = 0;
  };

  //1×1 RedFloat texture bound to u_height when no active mask needs the real height (the
  //shader never samples it meaningfully then, but the sampler must be non-null).
  SplatGPU.prototype._ensureDummyHeight = function(){
    if(this._dummyHeight) return this._dummyHeight;
    var t = new THREE.DataTexture(new Float32Array([0]), 1, 1, THREE.RedFormat, THREE.FloatType);
    t.minFilter = THREE.NearestFilter; t.magFilter = THREE.NearestFilter;
    t.needsUpdate = true;
    this._dummyHeight = t;
    return t;
  };

  //Resident RGBA8 render target for one splat tile's FOUR halves — a single MRT with four
  //colour attachments, in the order [weights 0-3, weights 4-7, ids 0-3, ids 4-7]. One target
  //rather than four because the fold writes all four in one pass: that is what makes a
  //weight and the id it belongs to physically impossible to get out of step.
  //
  //The RT is owned jointly. Each half's tile object carries _splatRT (for the cache's
  //eviction hook) plus _splatRTIndex (which attachment is its texture), and the target is
  //REFERENCE COUNTED — the four caches evict independently, and disposing on the first
  //eviction would blank three tiles that are still resident and still bound to patches.
  var RT_ORDER = ['splat', 'splat2', 'idx', 'idx2'];

  SplatGPU.prototype._ensureQuadRT = function(halves){
    var splat = halves.splat;
    var rt = splat._splatRT;
    if(!(rt && rt.width === splat.width && rt.height === splat.height &&
         rt.textures && rt.textures.length === 4)){
      if(rt) SplatGPU.releaseRT(splat);
      rt = new THREE.WebGLRenderTarget(splat.width, splat.height, {
        count: 4,
        format: THREE.RGBAFormat,
        type: THREE.UnsignedByteType,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        wrapS: THREE.ClampToEdgeWrapping,
        wrapT: THREE.ClampToEdgeWrapping,
        depthBuffer: false,
        stencilBuffer: false,
        generateMipmaps: false
      });
      if(!rt.textures || rt.textures.length !== 4){
        rt.dispose();
        throw new Error('a-land SplatGPU: multiple render targets unavailable (need 4 attachments)');
      }
      for(var i = 0; i < 4; i++){
        var tx = rt.textures[i];
        tx.colorSpace = THREE.NoColorSpace;
        tx.generateMipmaps = false;
        //Index attachments are read with texelFetch and must never be filtered — a lerped
        //material id is an unrelated material.
        if(i >= 2){ tx.minFilter = THREE.NearestFilter; tx.magFilter = THREE.NearestFilter; }
      }
      rt._alandRefs = 0;
    }
    for(var k = 0; k < 4; k++){
      var tile = halves[RT_ORDER[k]];
      if(!tile) continue;
      if(tile._splatRT !== rt){
        if(tile._splatRT) SplatGPU.releaseRT(tile);
        tile._splatRT = rt;
        rt._alandRefs++;
      }
      tile._splatRTIndex = k;
      var old = tile.texture;
      tile.texture = rt.textures[k];
      if(old && old.dispose && old !== rt.textures[k]) old.dispose();
    }
    return rt;
  };

  //PUBLISH THE FOLD. The four halves live in this shared render target, but what the terrain
  //shader reads is the splat/index ARRAYS, one layer per tile -- so a fold is not visible
  //until its four attachments have been copied into their layers. The layer INDICES do not
  //change, so no patch is re-bound: this is purely the pixels catching up.
  //
  //⚠ This is the GPU twin of the CPU fold's _writeSplat. If a new path ever writes these
  //attachments without coming through here, its edits render as the previous fold.
  function _publishHalves(halves){
    var touch = ALand.runtime.streaming && ALand.runtime.streaming.tileTouched;
    if(!touch) return;
    for(var i = 0; i < 4; i++){
      var t = halves[RT_ORDER[i]];
      if(t) touch(t);
    }
  }

  //Drop one tile's claim on its shared render target, disposing only when the last of the
  //four halves lets go. Called by TileCache on evict/clear.
  SplatGPU.releaseRT = function(tile){
    if(!tile || !tile._splatRT) return;
    var rt = tile._splatRT;
    tile._splatRT = null;
    tile._splatRTIndex = 0;
    rt._alandRefs = (rt._alandRefs == null ? 1 : rt._alandRefs) - 1;
    if(rt._alandRefs <= 0 && rt.dispose) rt.dispose();
  };

  //Pack the per-layer [0,1] coverage Float32 buffers into the coverage array texture (×255,
  //layer k → slice k>>2 channel k&3) and fill the spec table. `layers` is fold order
  //(bottom→top), each { mode:'base'|'fill'|'paint', coverage, maskSpec, opacity, materialIdx }.
  //Masks are computed GPU-side from maskSpec, not uploaded as pixels.
  //Decide which layers need a coverage CHANNEL on this tile, and how many. Runs before
  //_ensureInput (which sizes the array texture from the count) and before _pack (which fills
  //the channels it hands out). A layer needs a channel only when it has a per-texel painted
  //buffer here; base/fill (constant 1) and unpainted paint layers (constant 0) are expressed
  //in the spec table instead. Returns nCov and leaves the map in this._slotBuf.
  SplatGPU.prototype._assignCovSlots = function(layers){
    var nLayers = layers.length;
    var slots = this._slotBuf;
    if(!slots || slots.length < nLayers) slots = this._slotBuf = new Int32Array(Math.max(nLayers, 16));
    var nCov = 0;
    for(var i = 0; i < nLayers; i++){
      var lay = layers[i];
      slots[i] = ((lay.mode === 'paint' || lay.mode === 'gend') && lay.coverage) ? nCov++ : -1;
    }
    return nCov;
  };

  SplatGPU.prototype._pack = function(layers, n){
    var nLayers = layers.length;
    var cov = this._covBuf, spec = this._specBuf;
    cov.fill(0);    //cov default 0 (inert) — native fill, not a per-texel loop
    spec.fill(0);
    var sliceStride = n * 4;
    var specW = this._specW;
    //Coverage CHANNELS are allocated only to layers that actually have a painted buffer on
    //this tile. Everything else is expressed in the spec table instead of as pixels:
    //  • base / fill layers are constant 1 across the tile — the shader now reads that from
    //    the spec (covSlot < 0) rather than us writing 255 into 65,536 texels per tile;
    //  • a paint layer with no coverage buffer HERE (painted somewhere else — the common
    //    case for any tile away from the strokes) is constant 0, which cov.fill(0) already
    //    established, so it needs no channel and no loop either.
    //This runs per TILE, so both loops were O(texels x layers) of pure redundancy on every
    //streamed-in tile, and the array texture's depth (hence its full re-upload below) was
    //sized by the whole stack rather than by the layers with something to say.
    var covSlot = this._slotBuf;   //filled by _assignCovSlots, which foldTile runs first
    for(var k = 0; k < nLayers; k++){
      var lay = layers[k];
      var slot = covSlot[k];
      if(slot >= 0){
        var base = (slot >> 2) * sliceStride, ch = slot & 3;
        var cbuf = lay.coverage;
        for(var p = 0; p < n; p++) cov[base + p * 4 + ch] = _u8(cbuf[p]);
      }
      //Mask spec → spec rows (base layers ignore masks; null spec → type 0 → mask 1.0).
      var ms = (lay.mode !== 'base' && lay.mode !== 'gbegin') ? lay.maskSpec : null;
      var r0 = k * 4, r1 = (specW + k) * 4, r2 = (2 * specW + k) * 4, r3 = (3 * specW + k) * 4;
      //Folder markers (TextureCompositor's fold program): END carries the folder's opacity,
      //procedural mask (rows 0-1) and linked mask (its coverage channel, else constant 1).
      spec[r3] = lay.mode === 'gbegin' ? 1 : (lay.mode === 'gend' ? 2 : 0);
      if(ms){
        spec[r0]     = _MASK_T[ms.type] || 0;
        spec[r0 + 1] = +ms.min || 0;
        spec[r0 + 2] = (ms.max == null ? 1 : +ms.max);
        spec[r0 + 3] = +ms.feather || 0;
        spec[r1]     = (ms.featherHi != null ? +ms.featherHi : (+ms.feather || 0));  //asymmetric high-edge fade
        spec[r1 + 1] = ms.invert ? 1 : 0;
        spec[r1 + 2] = (ms.azimuth == null ? 180 : +ms.azimuth);
        spec[r1 + 3] = (ms.altitude == null ? 45 : +ms.altitude);
      }
      spec[r2]     = (lay.opacity != null ? lay.opacity : 1);
      //Which MATERIAL this layer's weight lands in. -1 (no material) is dropped upstream by
      //TextureCompositor; EMPTY_ID keeps a stray one out of the accumulator.
      spec[r2 + 1] = (lay.materialIdx != null && lay.materialIdx >= 0) ? lay.materialIdx : 255;
      //Where this layer's coverage lives. >= 0 → that channel of the array texture;
      //< 0 → constant, given by row2.w (1 for base/fill, 0 for an unpainted paint layer).
      spec[r2 + 2] = slot;
      spec[r2 + 3] = (slot >= 0) ? 0 : (lay.mode === 'paint' ? 0 : 1);
      if(lay.mode === 'gbegin' || lay.mode === 'gend') spec[r2 + 1] = 255;
    }
    this._cov.needsUpdate = true;
    this._spec.needsUpdate = true;
    return nLayers;
  };

  //Fold one tile's layer stack into its splat (and splat2) render targets on the GPU.
  //`layers` = fold order (bottom→top) of { mode, coverage:Float32|null, maskSpec:obj|null,
  //opacity }. `geom` = { heightTex, spacing (world units/texel), vScale } feeds the GPU mask.
  //splat2Tile may be null (≤4 materials). After this, tile.texture is the RT.
  SplatGPU.prototype.foldTile = function(halves, layers, n, geom){
    if(!this.renderer) return false;
    var splatTile = halves.splat;
    this._ensureQuad();
    var w = splatTile.width, h = splatTile.height;
    var nCov = this._assignCovSlots(layers);   //must precede _ensureInput: it sizes the depth
    this._ensureInput(w, h, nCov);
    this._ensureSpec(layers.length);
    var nLayers = this._pack(layers, n);

    var u = this._mat.uniforms;
    u.u_cov.value = this._cov; u.u_spec.value = this._spec;
    u.u_height.value = (geom && geom.heightTex) ? geom.heightTex : this._ensureDummyHeight();
    u.u_texel.value[0] = 1 / w; u.u_texel.value[1] = 1 / h;
    //geom.nbrHeight = [L, R, D, U] textures, null where that neighbour is not resident. An
    //unbound slot gets the dummy so the sampler is always valid; u_hasNbr says which are real.
    var nb = (geom && geom.nbrHeight) || [null, null, null, null];
    var nbU = ['u_hNbrL', 'u_hNbrR', 'u_hNbrD', 'u_hNbrU'];
    for(var ni = 0; ni < 4; ni++){
      u[nbU[ni]].value = nb[ni] || this._ensureDummyHeight();
      u.u_hasNbr.value[ni] = nb[ni] ? 1 : 0;
    }
    u.u_spacingWorld.value = (geom && geom.spacing) ? geom.spacing : 1;
    u.u_vScale.value = (geom && geom.vScale) ? geom.vScale : 1;
    u.nLayers.value = nLayers;

    //Baked insolation: a whole-map field bound once (same texture for every tile) with a
    //per-tile UV rect that maps this tile's vUv onto the field, edge-aligned to u_height.
    //Absent → bind the dummy sampler and leave u_hasInsol 0 so the analytic sun path runs.
    if(geom && geom.insolationTex && geom.insolUV){
      u.u_insolation.value = geom.insolationTex;
      u.u_insolUV.value[0] = geom.insolUV[0]; u.u_insolUV.value[1] = geom.insolUV[1];
      u.u_insolUV.value[2] = geom.insolUV[2]; u.u_insolUV.value[3] = geom.insolUV[3];
      u.u_hasInsol.value = 1;
    } else {
      u.u_insolation.value = this._ensureDummyHeight();
      u.u_hasInsol.value = 0;
    }
    //Waterline for the shoreline/water masks (normalized; absent → those masks read 0).
    if(geom && geom.seaLevelN != null){ u.u_seaLevel.value = geom.seaLevelN; u.u_hasSea.value = 1; }
    else { u.u_seaLevel.value = 0; u.u_hasSea.value = 0; }

    var renderer = this.renderer;
    var prevRT = renderer.getRenderTarget();
    var prevAutoClear = renderer.autoClear;
    renderer.autoClear = true;   //full-screen triangle overwrites the whole tile

    //One pass, four attachments: weights and the ids they belong to are written together.
    var rt = this._ensureQuadRT(halves);
    renderer.setRenderTarget(rt);
    renderer.render(this._scene, this._camera);

    renderer.setRenderTarget(prevRT);
    renderer.autoClear = prevAutoClear;
    //Any CPU copy pulled back by an earlier save is now stale.
    for(var i = 0; i < 4; i++){ if(halves[RT_ORDER[i]]) halves[RT_ORDER[i]].data = null; }
    _publishHalves(halves);
    return true;
  };

  //Build the downsample fullscreen-triangle scene/material once (separate mesh from the fold
  //so we can render either without rebuilding state).
  SplatGPU.prototype._ensureDown = function(){
    if(this._downMat) return;
    var geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(
      new Float32Array([-1, -1, 0,  3, -1, 0,  -1, 3, 0]), 3));
    this._downMat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: {
        u_childW:   { value: null }, u_childW2:   { value: null },
        u_childIdx: { value: null }, u_childIdx2: { value: null },
        u_quad: { value: new THREE.Vector2(0, 0) },
        u_size: { value: new THREE.Vector2(256, 256) }
      },
      vertexShader: VERT,
      fragmentShader: DOWN_FRAG,
      depthTest: false, depthWrite: false
    });
    var mesh = new THREE.Mesh(geom, this._downMat);
    mesh.frustumCulled = false;
    this._downScene = new THREE.Scene();
    this._downScene.add(mesh);
  };

  //Sharpen a coarse splat tile by overwriting resident children's quadrants with a box
  //downsample of their full-resolution splats (see DOWN_FRAG). `destTile` must already have a
  //GPU render target — i.e. its mask fold ran first (foldTile). `kids` = [{ tex, qx, qy }] for
  //each resident child (qx/qy ∈ {0,1} select the quadrant). Children NOT supplied keep the
  //coarse fold already in the render target. Renders with autoClear OFF so that fold survives.
  //`halves` is the coarse tile's four halves; `kids` = [{ w, w2, idx, idx2, qx, qy }] for each
  //resident child (qx/qy ∈ {0,1} select the quadrant). Children NOT supplied keep the coarse
  //fold already in the render target. Renders with autoClear OFF so that fold survives, and
  //the shader discards outside the quadrant — which, with MRT, skips all four attachments
  //together, so a quadrant is either fully re-derived or fully left alone.
  SplatGPU.prototype.downsampleChildrenInto = function(halves, kids){
    if(!this.renderer || !kids || !kids.length) return false;
    this._ensureQuad();   //guarantees this._camera exists
    this._ensureDown();
    var destTile = halves.splat;
    var rt = destTile._splatRT;
    if(!rt || !rt.textures || rt.textures.length !== 4) return false;
    var u = this._downMat.uniforms;
    u.u_size.value.set(destTile.width, destTile.height);
    var renderer = this.renderer;
    var prevRT = renderer.getRenderTarget();
    var prevAutoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.setRenderTarget(rt);
    for(var i = 0; i < kids.length; i++){
      var kid = kids[i];
      u.u_childW.value = kid.w; u.u_childW2.value = kid.w2;
      u.u_childIdx.value = kid.idx; u.u_childIdx2.value = kid.idx2;
      u.u_quad.value.set(kid.qx, kid.qy);
      renderer.render(this._downScene, this._camera);
    }
    renderer.setRenderTarget(prevRT);
    renderer.autoClear = prevAutoClear;
    for(var j = 0; j < 4; j++){ if(halves[RT_ORDER[j]]) halves[RT_ORDER[j]].data = null; }
    _publishHalves(halves);
    return true;
  };

  //Save path: copy one half's GPU attachment back to CPU bytes (RGBA Uint8) and stash on
  //tile.data. Bottom-up GL rows already match the CPU index-0-first convention (see
  //Orientation note), so no flip. Returns the bytes.
  //
  //⚠ WHY THIS DOES NOT USE readRenderTargetPixels' textureIndex ARGUMENT. The four halves
  //share one MRT, so reading half k means reading COLOR_ATTACHMENT0+k. three.js grew an 8th
  //`textureIndex` parameter for that — but the three bundled with A-Frame 1.7.0 (the version
  //the editor and every dist build load) still has the SEVEN-parameter signature, and a JS
  //function simply IGNORES extra arguments. So the call succeeded, reported nothing, and
  //returned ATTACHMENT 0 — the first weight half — for all four halves.
  //
  //Measured on greenfield after the encoder fix landed: all 64 authored lod-0 tiles wrote
  //four BYTE-IDENTICAL files, each holding valid weights (255,0,0,0 dominant). The data was
  //no longer destroyed, it was the WRONG HALF three times over — so every texel claimed
  //material id 255 at weight 0 and the ground drew its fallback colour anyway. Two different
  //root causes, one identical symptom (see check-splat-export-encoder.js for the first).
  //
  //readBuffer is per-framebuffer WebGL2 state and MRT requires WebGL2 anyway, so binding the
  //target and selecting the attachment ourselves is both exact (no resample, no blit) and
  //version-independent. Restored to ATTACHMENT0 after, since the FBO outlives this call.
  SplatGPU.prototype.readSplatBytes = function(tile){
    var rt = tile._splatRT;
    if(!rt || !this.renderer) return null;
    var idx = tile._splatRTIndex || 0;
    var bytes = new Uint8Array(tile.width * tile.height * 4);
    var gl = this.renderer.getContext();
    if(idx === 0){
      //Attachment 0 is what an unaugmented readRenderTargetPixels reads anyway.
      this.renderer.readRenderTargetPixels(rt, 0, 0, tile.width, tile.height, bytes);
    } else if(gl && gl.readBuffer && gl.COLOR_ATTACHMENT0 !== undefined){
      var prev = this.renderer.getRenderTarget();
      this.renderer.setRenderTarget(rt);
      gl.readBuffer(gl.COLOR_ATTACHMENT0 + idx);
      gl.readPixels(0, 0, tile.width, tile.height, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
      gl.readBuffer(gl.COLOR_ATTACHMENT0);
      this.renderer.setRenderTarget(prev);
    } else if(this.renderer.readRenderTargetPixels.length >= 8){
      this.renderer.readRenderTargetPixels(rt, 0, 0, tile.width, tile.height, bytes,
                                           undefined, idx);
    } else {
      //Loud, because the silent version of this is exactly the bug above: a plausible-looking
      //tile full of the wrong half's bytes, which no amount of staring at the encoder finds.
      throw new Error('a-land SplatGPU: cannot read MRT attachment ' + idx +
                      ' — no WebGL2 readBuffer and this three.js readRenderTargetPixels takes ' +
                      this.renderer.readRenderTargetPixels.length + ' args (needs 8)');
    }
    tile.data = bytes;
    return bytes;
  };

  SplatGPU.prototype.disposeTile = function(tile){
    SplatGPU.releaseRT(tile);
  };

  //[0,1] float → [0,255] byte, rounded + clamped (matches foldTile's output quantization).
  function _u8(v){ v = (v * 255 + 0.5) | 0; return v < 0 ? 0 : (v > 255 ? 255 : v); }

  function _byteTex(buf, w, h){
    var t = new THREE.DataTexture(buf, w, h, THREE.RGBAFormat, THREE.UnsignedByteType);
    t.minFilter = THREE.NearestFilter;
    t.magFilter = THREE.NearestFilter;
    t.wrapS = THREE.ClampToEdgeWrapping;
    t.wrapT = THREE.ClampToEdgeWrapping;
    t.generateMipmaps = false;
    t.colorSpace = THREE.NoColorSpace;
    t.needsUpdate = true;
    return t;
  }

  L.SplatGPU = SplatGPU;
})();
