//SplatGPU — Tier-3 GPU texture compositor: folds the texture layer stack into the
//live splat tiles on the GPU instead of on the CPU.
//
//Why this exists (see TextureCompositor for the CPU model it mirrors): the CPU fold
//rebuilds the 8-channel splat per texel and re-uploads a full RGBA DataTexture per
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
//  • SplatGPU packs those per-layer coverage/mask buffers into two RGBA float input
//    textures each (covA/covB, maskA/maskB — channel k = fold-order layer k), then renders
//    the fold into the splat tile's render target (pass 1 → channels 0..3, pass 2 →
//    channels 4..7 into splat2).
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
  var CHANS = 8;   //fold-order channels: 0..3 → splat R,G,B,A; 4..7 → splat2 R,G,B,A.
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
  //painter's-over of per-layer alpha = coverage × opacity × mask, each layer's weight to
  //its OWN channel, then normalize across all 8 weights. `outOffset` selects which 4
  //weights this pass writes (0 → splat, 4 → splat2); both passes read the same inputs.
  //
  //Coverage is pre-baked per layer (base/fill → 1, paint → painted value, unused → 0). The
  //MASK is computed here on the GPU — a direct port of LayerMask.compute reading the height
  //texture — so the CPU no longer runs LayerMask.compute or uploads a mask texture per tile
  //(the dominant sculpt-recompute cost). Shared slope/aspect/curvature come from one neighbour
  //sample of u_height; each layer then applies its own band/ramp by maskType.
  var FRAG = [
    'precision highp float;',
    'precision highp int;',
    'in vec2 vUv;',
    'out vec4 fragColor;',
    'uniform sampler2D covA;',        //RGBA = coverage of fold layers 0,1,2,3
    'uniform sampler2D covB;',        //RGBA = coverage of fold layers 4,5,6,7
    'uniform sampler2D u_height;',    //RedFormat height tile (same grid as the splat)
    'uniform vec2  u_texel;',         //1/width, 1/height — neighbour step
    'uniform float u_spacingWorld;',  //world units between adjacent texels
    'uniform float u_vScale;',        //world height for a normalized 0..1 height
    'uniform int   maskType[8];',     //0 none,1 height,2 slope,3 aspect,4 curvature,5 insolation,6 wind (LayerMask)
    'uniform float maskMin[8];',
    'uniform float maskMax[8];',
    'uniform float maskFeather[8];',     //low-edge fade width
    'uniform float maskFeatherHi[8];',   //high-edge fade width (defaults to maskFeather)
    'uniform int   maskInvert[8];',
    'uniform float maskAzimuth[8];',  //insolation = sun dir, wind = source dir (deg, 0 = N)
    'uniform float maskAltitude[8];', //insolation sun elevation (deg)
    'uniform float opacity[8];',
    'uniform int nLayers;',
    'uniform int outOffset;',         //0 → write channels 0..3, 4 → write channels 4..7
    'uniform sampler2D u_insolation;',//baked single-state insolation field (whole map), R = 0..1 exposure
    'uniform vec4  u_insolUV;',       //field-UV: xy = origin at vUv 0, zw = span over vUv [0,1] (edge-aligned to u_height)
    'uniform int   u_hasInsol;',      //1 → an insolation bake is present; sample it instead of the analytic sun
    'uniform float u_seaLevel;',      //waterline, NORMALIZED height (shoreline/water masks)
    'uniform int   u_hasSea;',        //0 → no sea level set: shoreline/water masks read 0
    'const float DEG = 57.29577951308232;',
    'const float CURV_GAIN = 3.0;',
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
    '  if(vUv.x < u_texel.x)        hL = 2.0*h0 - hR;',   //left edge: mirror the right neighbour
    '  else if(vUv.x > 1.0 - u_texel.x) hR = 2.0*h0 - hL;',  //right edge: mirror the left neighbour
    '  if(vUv.y < u_texel.y)        hD = 2.0*h0 - hU;',   //bottom edge
    '  else if(vUv.y > 1.0 - u_texel.y) hU = 2.0*h0 - hD;',  //top edge
    '  float dzdx = (hR - hL) * u_vScale / (2.0 * u_spacingWorld);',
    '  float dzdy = (hU - hD) * u_vScale / (2.0 * u_spacingWorld);',
    '  float slopeDeg = atan(sqrt(dzdx*dzdx + dzdy*dzdy)) * DEG;',
    '  float az = mod(atan(-dzdx, -dzdy) * DEG + 360.0, 360.0);',
    '  float lap = (hL + hR + hD + hU - 4.0*h0) * u_vScale / (u_spacingWorld*u_spacingWorld);',
    '  float curv = clamp(lap * CURV_GAIN, -1.0, 1.0);',
    '  vec4 ca = texture(covA, vUv), cb = texture(covB, vUv);',
    '  float cov[8];  float w[8];',
    '  cov[0]=ca.r; cov[1]=ca.g; cov[2]=ca.b; cov[3]=ca.a;',
    '  cov[4]=cb.r; cov[5]=cb.g; cov[6]=cb.b; cov[7]=cb.a;',
    '  for(int k=0;k<8;k++) w[k]=0.0;',
    '  float remaining = 1.0;',
    '  for(int k=7;k>=0;k--){',                         //top → bottom (painter's over)
    '    if(k>=nLayers) continue;',
    '    int t = maskType[k];',
    '    float msk = 1.0;',
    '    if(t != 0){',
    '      float mn = maskMin[k], mx = maskMax[k], f = maskFeather[k], fHi = maskFeatherHi[k];',
    '      if(t == 3){',                                //aspect: invert hits dw before the slope gate
    '        float dw = 1.0 - ramp(angDist(az, mn), mx, mx + f);',
    '        if(maskInvert[k] == 1) dw = 1.0 - dw;',
    '        msk = dw * ramp(slopeDeg, 0.0, 3.0);',
    '      } else if(t == 5){',                          //insolation
    '        float ins;',
    '        if(u_hasInsol == 1){',                        //BAKED: real shadow-cast exposure (InsolationBake)
    '          ins = texture(u_insolation, u_insolUV.xy + vUv * u_insolUV.zw).r;',
    '        } else {',                                    //analytic fallback: max(0, surfaceNormal · sun)
    '          float A = maskAzimuth[k] * 0.0174532925, al = maskAltitude[k] * 0.0174532925, cAl = cos(al);',
    '          float sE = sin(A) * cAl, sN = cos(A) * cAl, sU = sin(al);',
    '          float nx = -dzdx, nv = -dzdy, nl = sqrt(nx*nx + nv*nv + 1.0);',
    '          ins = max((nx*sE + nv*sN + sU) / nl, 0.0);',
    '        }',
    '        msk = band(ins, mn, mx, f, fHi);',
    '        if(maskInvert[k] == 1) msk = 1.0 - msk;',
    '      } else if(t == 6){',                          //wind: 0.5 + windward facing + convexity
    '        float W = maskAzimuth[k] * 0.0174532925, wE = sin(W), wN = cos(W);',
    '        float g = sqrt(dzdx*dzdx + dzdy*dzdy), sf = g / sqrt(1.0 + g*g);',
    '        float fac = g > 1e-6 ? (-dzdx*wE - dzdy*wN) / g : 0.0;',
    '        float ex = clamp(0.5 + 0.5*(0.7*fac*sf + 0.3*curv), 0.0, 1.0);',
    '        msk = band(ex, mn, mx, f, fHi);',
    '        if(maskInvert[k] == 1) msk = 1.0 - msk;',
    '      } else if(t == 7){',                          //shoreline: (height−sea)/slope band (LayerMask mirror)
    '        if(u_hasSea == 0){ msk = 0.0; }',
    '        else {',
    '          float sg = max(sqrt(dzdx*dzdx + dzdy*dzdy), 0.02);',
    '          float dh = (h0 - u_seaLevel) * u_vScale / sg;',
    '          msk = band(dh, -mx, mn, f, fHi);',
    '        }',
    '        if(maskInvert[k] == 1) msk = 1.0 - msk;',
    '      } else if(t == 8){',                          //water: depth band in meters
    '        msk = (u_hasSea == 0) ? 0.0 : band((u_seaLevel - h0) * u_vScale, mn, mx, f, fHi);',
    '        if(maskInvert[k] == 1) msk = 1.0 - msk;',
    '      } else {',
    '        float x = (t == 1) ? h0 : (t == 2 ? slopeDeg : curv);',
    '        msk = band(x, mn, mx, f, fHi);',
    '        if(maskInvert[k] == 1) msk = 1.0 - msk;',
    '      }',
    '      msk = clamp(msk, 0.0, 1.0);',
    '    }',
    '    float a = clamp(cov[k]*opacity[k]*msk, 0.0, 1.0);',
    '    float add = remaining*a;',
    '    w[k] += add;',
    '    remaining -= add;',
    '  }',
    '  float sum = 0.0;',
    '  for(int k=0;k<8;k++) sum += w[k];',
    '  float inv = sum > 0.0001 ? 1.0/sum : 0.0;',
    '  fragColor = vec4(w[outOffset]*inv, w[outOffset+1]*inv, w[outOffset+2]*inv, w[outOffset+3]*inv);',
    '}'
  ].join('\n');

  //Downsample fragment shader (GLSL3). Overwrites ONE quadrant of a coarse splat tile with a
  //2×2 box average of a finer child tile's already-folded splat. Why: a coarse splat tile
  //computes its slope/curvature masks from a SMOOTHED coarse height tile, so slope-gated layers
  //(rock-on-slope) back off and distant/morph texturing drifts lighter than the LOD-0 surface
  //shows up close. When a coarse tile's finer children are resident we re-derive each child's
  //quadrant from the child's full-resolution splat instead, so far matches near. Fragments
  //outside this child's quadrant are discarded — the coarse mask fold underneath is preserved,
  //so quadrants without a resident child keep full coverage. Box-averaging 4 channels preserves
  //the per-texel sum-to-1 normalization (it's linear), so splat + splat2 stay consistent.
  var DOWN_FRAG = [
    'precision highp float;',
    'in vec2 vUv;',
    'out vec4 fragColor;',
    'uniform sampler2D u_child;',
    'uniform vec2 u_quad;',     //quadrant within the parent: (qx,qy) each 0 or 1
    'uniform vec2 u_texel;',    //1/width, 1/height of the (equal-sized) tiles
    'void main(){',
    '  vec2 q0 = u_quad * 0.5;',                                   //quadrant origin in parent uv
    '  if(vUv.x < q0.x || vUv.x > q0.x + 0.5 ||',
    '     vUv.y < q0.y || vUv.y > q0.y + 0.5) discard;',          //keep the coarse fold elsewhere
    '  vec2 cu = (vUv - q0) * 2.0;',                               //parent quadrant → child [0,1]
    '  vec2 o = 0.5 * u_texel;',
    '  vec4 c = texture(u_child, cu + vec2(-o.x, -o.y))',
    '         + texture(u_child, cu + vec2( o.x, -o.y))',
    '         + texture(u_child, cu + vec2(-o.x,  o.y))',
    '         + texture(u_child, cu + vec2( o.x,  o.y));',
    '  fragColor = c * 0.25;',
    '}'
  ].join('\n');

  //--- constructor ----------------------------------------------------------------
  function SplatGPU(renderer){
    this.renderer = renderer;
    this._scene = null;
    this._camera = null;
    this._mat = null;
    this._inW = 0; this._inH = 0;     //size of the reusable coverage input textures
    this._covA = null; this._covB = null;
    this._covAbuf = null; this._covBbuf = null;
    this._dummyHeight = null;         //bound to u_height when no layer has an active mask
    //Reused per-fold mask-spec uniform arrays (avoid per-tile allocation).
    this._mType = [0,0,0,0,0,0,0,0]; this._mMin = [0,0,0,0,0,0,0,0];
    this._mMax = [0,0,0,0,0,0,0,0]; this._mFeather = [0,0,0,0,0,0,0,0];
    this._mFeatherHi = [0,0,0,0,0,0,0,0];
    this._mInvert = [0,0,0,0,0,0,0,0]; this._opac = [0,0,0,0,0,0,0,0];
    this._mAzim = [0,0,0,0,0,0,0,0]; this._mAlt = [0,0,0,0,0,0,0,0];
  }

  //Build the fullscreen-triangle scene/material once (lazy — needs THREE present).
  SplatGPU.prototype._ensureQuad = function(){
    if(this._mat) return;
    var geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(
      new Float32Array([-1, -1, 0,  3, -1, 0,  -1, 3, 0]), 3));
    this._mat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: {
        covA:   { value: null }, covB:  { value: null },
        u_height: { value: null }, u_texel: { value: [1/256, 1/256] },
        u_spacingWorld: { value: 1 }, u_vScale: { value: 1 },
        maskType:    { value: [0,0,0,0,0,0,0,0] },
        maskMin:     { value: [0,0,0,0,0,0,0,0] },
        maskMax:     { value: [0,0,0,0,0,0,0,0] },
        maskFeather: { value: [0,0,0,0,0,0,0,0] },
        maskFeatherHi:{ value: [0,0,0,0,0,0,0,0] },
        maskInvert:  { value: [0,0,0,0,0,0,0,0] },
        maskAzimuth: { value: [0,0,0,0,0,0,0,0] },
        maskAltitude:{ value: [0,0,0,0,0,0,0,0] },
        opacity:   { value: [1, 1, 1, 1, 1, 1, 1, 1] },
        nLayers:   { value: 0 },
        outOffset: { value: 0 },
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

  //Reusable RGBA8 coverage input textures sized to the current tile (NearestFilter: the fold
  //renders 1:1, so each output texel samples its own input texel — no interpolation). 8-bit:
  //coverage is [0,1] and the splat output is itself 8-bit, so float buys no visible precision.
  //Masks are NOT uploaded — they're computed in the shader from u_height (see FRAG).
  SplatGPU.prototype._ensureInput = function(w, h){
    if(this._inW === w && this._inH === h && this._covA) return;
    this._disposeInput();
    var n = w * h;
    this._covAbuf  = new Uint8Array(n * 4);
    this._covBbuf  = new Uint8Array(n * 4);
    this._covA  = _byteTex(this._covAbuf,  w, h);
    this._covB  = _byteTex(this._covBbuf,  w, h);
    this._inW = w; this._inH = h;
  };

  SplatGPU.prototype._disposeInput = function(){
    if(this._covA)  this._covA.dispose();
    if(this._covB)  this._covB.dispose();
    this._covA = this._covB = null;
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

  //Resident RGBA8 render target for a splat tile. tile.texture becomes rt.texture so the
  //terrain shader (via director.refreshSplatBindings → patch.refreshSplat) samples it.
  SplatGPU.prototype._ensureRT = function(tile){
    var rt = tile._splatRT;
    if(rt && rt.width === tile.width && rt.height === tile.height) return rt;
    if(rt) rt.dispose();
    rt = new THREE.WebGLRenderTarget(tile.width, tile.height, {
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
    rt.texture.colorSpace = THREE.NoColorSpace;
    rt.texture.generateMipmaps = false;
    var old = tile.texture;
    tile._splatRT = rt;
    tile.texture = rt.texture;
    if(old && old.dispose && old !== rt.texture) old.dispose();
    return rt;
  };

  //Pack the per-layer [0,1] coverage Float32 buffers into the two RGBA8 input textures (×255)
  //and fill the reused mask-spec uniform arrays. `layers` is fold order (bottom→top), each
  //{ mode:'base'|'fill'|'paint', coverage, maskSpec, opacity }. Channels ≥ nLayers stay cov=0
  //(inert) / maskType=0. Masks are computed GPU-side from maskSpec, not uploaded as pixels.
  SplatGPU.prototype._pack = function(layers, n){
    var covA = this._covAbuf, covB = this._covBbuf;
    covA.fill(0); covB.fill(0);   //cov default 0 (inert) — native fill, not a per-texel loop
    var mt = this._mType, mn = this._mMin, mx = this._mMax, mf = this._mFeather, mfh = this._mFeatherHi, mi = this._mInvert, opac = this._opac;
    var maz = this._mAzim, malt = this._mAlt;
    for(var z = 0; z < CHANS; z++){ mt[z] = 0; mn[z] = 0; mx[z] = 0; mf[z] = 0; mfh[z] = 0; mi[z] = 0; maz[z] = 0; malt[z] = 0; opac[z] = 0; }
    var nLayers = Math.min(layers.length, CHANS);
    for(var k = 0; k < nLayers; k++){
      var lay = layers[k];
      var covBuf = (k < 4) ? covA : covB;
      var ch = k & 3;
      var paint = lay.mode === 'paint';
      var cov = paint ? lay.coverage : null;
      if(paint){
        for(var p = 0; p < n; p++) covBuf[p * 4 + ch] = cov ? _u8(cov[p]) : 0;
      } else {
        for(var q = 0; q < n; q++) covBuf[q * 4 + ch] = 255;   //base / fill → cov 1
      }
      //Mask spec → uniforms (base layers ignore masks; null spec → type 0 → mask 1.0).
      var ms = (lay.mode !== 'base') ? lay.maskSpec : null;
      if(ms){
        mt[k] = _MASK_T[ms.type] || 0; mn[k] = +ms.min || 0;
        mx[k] = (ms.max == null ? 1 : +ms.max); mf[k] = +ms.feather || 0; mi[k] = ms.invert ? 1 : 0;
        mfh[k] = (ms.featherHi != null ? +ms.featherHi : (+ms.feather || 0));   //high-edge fade (asymmetric)
        maz[k] = (ms.azimuth == null ? 180 : +ms.azimuth); malt[k] = (ms.altitude == null ? 45 : +ms.altitude);
      }
      opac[k] = (lay.opacity != null ? lay.opacity : 1);
    }
    this._covA.needsUpdate = true; this._covB.needsUpdate = true;
    return nLayers;
  };

  //Fold one tile's layer stack into its splat (and splat2) render targets on the GPU.
  //`layers` = fold order (bottom→top) of { mode, coverage:Float32|null, maskSpec:obj|null,
  //opacity }. `geom` = { heightTex, spacing (world units/texel), vScale } feeds the GPU mask.
  //splat2Tile may be null (≤4 materials). After this, tile.texture is the RT.
  SplatGPU.prototype.foldTile = function(splatTile, splat2Tile, layers, n, geom){
    if(!this.renderer) return false;
    this._ensureQuad();
    var w = splatTile.width, h = splatTile.height;
    this._ensureInput(w, h);
    var nLayers = this._pack(layers, n);

    var u = this._mat.uniforms;
    u.covA.value = this._covA; u.covB.value = this._covB;
    u.u_height.value = (geom && geom.heightTex) ? geom.heightTex : this._ensureDummyHeight();
    u.u_texel.value[0] = 1 / w; u.u_texel.value[1] = 1 / h;
    u.u_spacingWorld.value = (geom && geom.spacing) ? geom.spacing : 1;
    u.u_vScale.value = (geom && geom.vScale) ? geom.vScale : 1;
    u.maskType.value = this._mType; u.maskMin.value = this._mMin; u.maskMax.value = this._mMax;
    u.maskFeather.value = this._mFeather; u.maskFeatherHi.value = this._mFeatherHi; u.maskInvert.value = this._mInvert;
    u.maskAzimuth.value = this._mAzim; u.maskAltitude.value = this._mAlt;
    u.opacity.value = this._opac;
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

    var rt = this._ensureRT(splatTile);
    u.outOffset.value = 0;
    renderer.setRenderTarget(rt);
    renderer.render(this._scene, this._camera);

    if(splat2Tile){
      var rt2 = this._ensureRT(splat2Tile);
      u.outOffset.value = 4;
      renderer.setRenderTarget(rt2);
      renderer.render(this._scene, this._camera);
    }

    renderer.setRenderTarget(prevRT);
    renderer.autoClear = prevAutoClear;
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
        u_child: { value: null },
        u_quad:  { value: [0, 0] },
        u_texel: { value: [1/256, 1/256] }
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
  SplatGPU.prototype.downsampleChildrenInto = function(destTile, kids){
    if(!this.renderer || !kids || !kids.length) return false;
    this._ensureQuad();   //guarantees this._camera exists
    this._ensureDown();
    var rt = destTile._splatRT;
    if(!rt) return false;
    var u = this._downMat.uniforms;
    u.u_texel.value[0] = 1 / destTile.width; u.u_texel.value[1] = 1 / destTile.height;
    var renderer = this.renderer;
    var prevRT = renderer.getRenderTarget();
    var prevAutoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.setRenderTarget(rt);
    for(var i = 0; i < kids.length; i++){
      var kid = kids[i];
      u.u_child.value = kid.tex;
      u.u_quad.value[0] = kid.qx; u.u_quad.value[1] = kid.qy;
      renderer.render(this._downScene, this._camera);
    }
    renderer.setRenderTarget(prevRT);
    renderer.autoClear = prevAutoClear;
    return true;
  };

  //Save path: copy a tile's GPU splat back to CPU bytes (RGBA Uint8) and stash on
  //tile.data so exportSplatTilePng works unchanged. Bottom-up GL rows already match the
  //CPU index-0-first convention (see Orientation note), so no flip. Returns the bytes.
  SplatGPU.prototype.readSplatBytes = function(tile){
    var rt = tile._splatRT;
    if(!rt || !this.renderer) return null;
    var bytes = new Uint8Array(tile.width * tile.height * 4);
    this.renderer.readRenderTargetPixels(rt, 0, 0, tile.width, tile.height, bytes);
    tile.data = bytes;
    return bytes;
  };

  SplatGPU.prototype.disposeTile = function(tile){
    if(tile && tile._splatRT){ tile._splatRT.dispose(); tile._splatRT = null; }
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
