//FIELD ATLAS: the small world-space fields the shaders read, packed into TWO array textures.
//
//WHY. A fragment shader may bind 16 textures on Windows: Chrome, Edge and Firefox run WebGL
//through ANGLE on Direct3D 11, which reports MAX_TEXTURE_IMAGE_UNITS = 16 whatever the GPU is. A
//program that wants more does not link, and the ground is simply not there. The lit terrain wanted
//25 before the scene's own lights and clouds added theirs. Most of those were small, clamped,
//un-mipped maps with nothing in common but their pixel format, which is all an array texture asks.
//
//  F  RGBA32F  a-water's level field (3 cascades), its live surf (near, far), its current, the
//              painted trails' UV field, the per-material parameter table, three's two area-light
//              tables
//  H  RGBA16F  footprints (near, far), the moving objects' sun shadows (8), the sky's reflection,
//              the sunlit water, a-water's underwater light volume, the road relief mask, the
//              editor's painted-region overlay
//
//HOW. Each field has a SLOT: a rectangle in one layer. Its owner still renders or uploads its own
//texture; this copies that into the slot (a texelFetch per texel, so nothing is resampled) before
//the next draw that reads it. The cost is the copy, and the memory: a field in here exists twice.
//
//⚠ SAMPLING IS CLAMPED PER SLOT. alandFieldF/H hold the lookup half a texel inside the slot's own
//rectangle, which is exactly what ClampToEdge + bilinear gave each separate texture. Never sample
//the array directly: the neighbouring texels belong to another field.
//
//⚠ AN EMPTY SLOT READS ZERO, as an unbound sampler does: it points at a reserved zero texel.
//
//WHO WRITES. put(slot, texture, opts) binds a source; opts.dirty says its pixels changed. Say it
//for every render target you redraw, because a render target carries no version. A DataTexture's
//needsUpdate is noticed by itself. flush(renderer) does the copying: the director calls it each
//tick, and every material that reads the atlas calls it as it is about to draw, so a sibling that
//hands a field over in its own tick, or renders us in its own pass, is covered whatever the order.
//
//⚠ GLSL below is the source of truth for the lookups. terrain.vert and terrain.frag carry a
//commented copy between their @aland-fields markers; tests/test-sampler-budget/check-fields.js
//compares them.

ALand.runtime = ALand.runtime || {};

(function(){
  var F_SLOTS = ['WATER0', 'WATER1', 'WATER2', 'SWASH', 'SWASH_FAR', 'FLOW', 'ROADUV', 'MATPARAMS', 'LTC1', 'LTC2'];
  var H_SLOTS = ['IMP_NEAR', 'IMP_FAR', 'MOVER0', 'MOVER1', 'MOVER2', 'MOVER3', 'MOVER4', 'MOVER5', 'MOVER6',
                 'MOVER7', 'ENV', 'WATERLIGHT', 'UWVOL', 'ROADFLAT', 'BED'];
  //Small layers would only mean more of them; and a table that grows a row should not re-pack.
  var MIN_LAYER = 512, GRAIN = 64;
  //The underwater volume is re-tiled to fit a layer this wide (a-water's own atlas is 2560).
  var VOLUME_ACROSS = 2048;

  function names(slots){
    var o = {};
    for(var i = 0; i < slots.length; i++) o[slots[i]] = i;
    return o;
  }

  function glslFor(letter, slots){
    var U = 'u_field' + letter, out = [
      'uniform sampler2DArray ' + U + ';',
      'uniform vec4 ' + U + 'Rect[' + slots.length + '];',
      'uniform float ' + U + 'Layer[' + slots.length + '];'
    ];
    for(var i = 0; i < slots.length; i++) out.push('#define F' + letter + '_' + slots[i] + ' ' + i);
    return out.concat([
      'vec4 alandField' + letter + '(int slot, vec2 uv) {',
      '  vec4 r = ' + U + 'Rect[slot];',
      '  vec2 p = r.xy + clamp(uv * r.zw, vec2(0.5), r.zw - 0.5);',
      '  return textureLod(' + U + ', vec3(p / vec2(textureSize(' + U + ', 0).xy), ' + U + 'Layer[slot]), 0.0);',
      '}'
    ]);
  }
  var GLSL = ['precision highp sampler2DArray;'].concat(glslFor('F', F_SLOTS), [
    'vec4 alandFieldFTexel(int slot, ivec2 p) {',
    '  return texelFetch(u_fieldF, ivec3(ivec2(u_fieldFRect[slot].xy) + p, int(u_fieldFLayer[slot])), 0);',
    '}'
  ], glslFor('H', H_SLOTS), [
    'vec4 alandFieldHLevel(int slot, vec2 uv, float level) {',
    '  vec4 r = u_fieldHRect[slot];',
    '  float n = r.w * exp2(-level);',
    '  vec2 o = level < 0.5 ? vec2(0.0) : vec2(r.w, r.w - 2.0 * n);',
    '  vec2 p = r.xy + o + clamp(uv * n, vec2(0.5), vec2(max(n - 0.5, 0.5)));',
    '  return textureLod(u_fieldH, vec3(p / vec2(textureSize(u_fieldH, 0).xy), u_fieldHLayer[slot]), 0.0);',
    '}',
    'vec4 alandFieldHMip(int slot, vec2 uv, float lod) {',
    '  float top = log2(max(u_fieldHRect[slot].w, 1.0));',
    '  float l = clamp(lod, 0.0, top);',
    '  float l0 = floor(l);',
    '  vec4 a = alandFieldHLevel(slot, uv, l0);',
    '  return l > l0 ? mix(a, alandFieldHLevel(slot, uv, l0 + 1.0), l - l0) : a;',
    '}'
  ]).join('\n');

  //three's bilinearCubeUV / textureCubeUV (r173) over the ENV slot. Goes in after three's
  //cube_uv_reflection_fragment, whose helpers and CUBEUV_* defines it uses.
  var ENV_GLSL = [
    'vec3 alandEnvBilinear(vec3 direction, float mipInt) {',
    '  float face = getFace(direction);',
    '  float filterInt = max(cubeUV_minMipLevel - mipInt, 0.0);',
    '  mipInt = max(mipInt, cubeUV_minMipLevel);',
    '  float faceSize = exp2(mipInt);',
    '  highp vec2 uv = getUV(direction, face) * (faceSize - 2.0) + 1.0;',
    '  if (face > 2.0) {',
    '    uv.y += faceSize;',
    '    face -= 3.0;',
    '  }',
    '  uv.x += face * faceSize;',
    '  uv.x += filterInt * 3.0 * cubeUV_minTileSize;',
    '  uv.y += 4.0 * (exp2(CUBEUV_MAX_MIP) - faceSize);',
    '  uv.x *= CUBEUV_TEXEL_WIDTH;',
    '  uv.y *= CUBEUV_TEXEL_HEIGHT;',
    '  return alandFieldH(FH_ENV, uv).rgb;',
    '}',
    'vec4 alandEnvAt(vec3 sampleDir, float roughness) {',
    '  float mip = clamp(roughnessToMip(roughness), cubeUV_m0, CUBEUV_MAX_MIP);',
    '  float mipF = fract(mip);',
    '  float mipInt = floor(mip);',
    '  vec3 color0 = alandEnvBilinear(sampleDir, mipInt);',
    '  if (mipF == 0.0) return vec4(color0, 1.0);',
    '  return vec4(mix(color0, alandEnvBilinear(sampleDir, mipInt + 1.0), mipF), 1.0);',
    '}'
  ].join('\n');

  //--- the copy ---------------------------------------------------------------------------------
  var _scene = null, _cam = null, _mesh = null, _mats = {};
  function copyMaterial(array, half){
    var key = (array ? 'a' : 't') + (half ? 'h' : 'f');
    if(_mats[key]) return _mats[key];
    return (_mats[key] = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, depthTest: false, depthWrite: false, toneMapped: false,
      blending: THREE.NoBlending,             //alpha is data here (a flow weight, a material id)
      uniforms: {u_src: {value: null}, u_layer: {value: 0}, u_lod: {value: 0}, u_org: {value: new THREE.Vector2()},
                 u_tile: {value: new THREE.Vector4()}},
      vertexShader: 'void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: [
        'precision highp float; precision highp int;',
        'precision highp sampler2D; precision highp sampler2DArray;',
        'uniform ' + (array ? 'sampler2DArray' : 'sampler2D') + ' u_src;',
        'uniform int u_layer; uniform int u_lod;',
        'uniform vec2 u_org;',
        'uniform vec4 u_tile;',               //re-tiling: cell w, cell h, cells across in the source, and here
        'out vec4 o;',
        'void main(){',
        '  ivec2 p = ivec2(gl_FragCoord.xy) - ivec2(u_org);',
        '  if (u_tile.x > 0.0) {',
        '    ivec2 cell = ivec2(u_tile.xy), c = p / cell;',
        '    int k = c.y * int(u_tile.w) + c.x, across = int(u_tile.z);',
        '    p = p - c * cell + ivec2(k % across, k / across) * cell;',
        '  }',
        '  o = texelFetch(u_src, ' + (array ? 'ivec3(p, u_layer)' : 'p') + ', u_lod);',
        half ? '  o = clamp(o, -65504.0, 65504.0);' : '',
        '}'
      ].join('\n')
    }));
  }
  function quad(){
    if(_scene) return;
    _cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    _scene = new THREE.Scene();
    _mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), null);
    _mesh.frustumCulled = false;
    _scene.add(_mesh);
  }

  //--- one array --------------------------------------------------------------------------------
  function Atlas(letter, slots, half){
    this.letter = letter;
    this.half = half;
    this.names = slots;
    this.index = names(slots);
    this.rt = null;
    this.copies = 0;                          //texels copied since load, for a console or a test
    this._stale = false;                      //something needs flushing
    this._slots = [];
    var rects = [], layers = [];
    for(var i = 0; i < slots.length; i++){
      this._slots.push({src: null, dirty: false, version: -1, w: 0, h: 0, rw: 0, rh: 0,
                        x: 0, y: 0, layer: 0, srcLayer: 0, mips: false, tile: null});
      rects.push(new THREE.Vector4(0, 0, 1, 1));
      layers.push(0);
    }
    var self = this, U = this.uniforms = {};
    //A getter, so a re-pack (a new texture) reaches every material without being written to each.
    U['u_field' + letter] = {get value(){ return self.rt ? self.rt.texture : null; }, set value(v){}};
    U['u_field' + letter + 'Rect'] = {value: rects};
    U['u_field' + letter + 'Layer'] = {value: layers};
  }

  //Bind `tex` to a slot, or empty the slot with null. opts:
  //  dirty   its pixels changed (a render target that was redrawn)
  //  layer   which layer, when `tex` is an array texture
  //  mips    keep its whole mip chain (square power-of-two sources), for alandFieldHMip
  //  tile    {w, h, count, across}: a sheet of cells, re-tiled to fit (the underwater volume)
  Atlas.prototype.put = function(slot, tex, opts){
    var s = this._slots[this.index[slot]];
    if(!s) throw new Error('FieldAtlas ' + this.letter + ': no slot "' + slot + '"');
    tex = tex || null;
    if(!tex){
      if(s.src){ s.src = null; s.dirty = false; this._stale = true; }
      return;
    }
    var img = tex.image, w = img ? img.width : 0, h = img ? img.height : 0, t = opts && opts.tile, tile = null;
    if(t){
      var across = Math.max(1, Math.min(t.count, Math.floor(VOLUME_ACROSS / t.w)));
      tile = [t.w, t.h, t.across, across];
      w = across * t.w; h = Math.ceil(t.count / across) * t.h;
    }
    var mips = !!(opts && opts.mips), srcLayer = (opts && opts.layer) || 0;
    if(mips) w = h + Math.ceil(h / 2);        //level 0, then the smaller levels stacked beside it
    if(!(w > 0 && h > 0)){ this.put(slot, null); return; }
    if(s.src !== tex || s.w !== w || s.h !== h || s.srcLayer !== srcLayer || s.mips !== mips ||
       (tile ? tile.join() : '') !== (s.tile ? s.tile.join() : '')){
      s.src = tex; s.w = w; s.h = h; s.srcLayer = srcLayer; s.mips = mips; s.tile = tile;
      s.dirty = true;
    }
    if(opts && opts.dirty) s.dirty = true;
    if(s.dirty) this._stale = true;
  };

  //Shelf-pack every slot that has ever been filled. A slot keeps its place when emptied, so a
  //field that comes and goes (the viewer surfacing) does not re-pack everything each time.
  Atlas.prototype._pack = function(){
    var W = MIN_LAYER, H = MIN_LAYER, list = [], i, s;
    for(i = 0; i < this._slots.length; i++){
      s = this._slots[i];
      if(s.rw > 0){ list.push(s); W = Math.max(W, s.rw); H = Math.max(H, s.rh); }
    }
    list.sort(function(a, b){ return b.rh - a.rh || b.rw - a.rw; });
    //The zero texel empty slots read goes first, in a corner of its own.
    var shelves = [{layer: 0, y: 0, h: 1, x: 1}], tops = [1];
    for(i = 0; i < list.length; i++){
      s = list[i];
      var put = null, j;
      for(j = 0; j < shelves.length && !put; j++) if(s.rh <= shelves[j].h && shelves[j].x + s.rw <= W) put = shelves[j];
      for(j = 0; j < tops.length && !put; j++) if(tops[j] + s.rh <= H){
        put = {layer: j, y: tops[j], h: s.rh, x: 0}; tops[j] += s.rh; shelves.push(put);
      }
      if(!put){ put = {layer: tops.length, y: 0, h: s.rh, x: 0}; tops.push(s.rh); shelves.push(put); }
      s.x = put.x; s.y = put.y; s.layer = put.layer;
      put.x += s.rw;
    }
    return {w: W, h: H, layers: tops.length};
  };

  Atlas.prototype._allocate = function(renderer, size){
    if(this.rt) this.rt.dispose();
    this.rt = new THREE.WebGLArrayRenderTarget(size.w, size.h, size.layers, {depthBuffer: false, stencilBuffer: false});
    //⚠ On the texture, afterwards: the constructor throws the options away (TileTextureArray.js).
    var t = this.rt.texture;
    t.format = THREE.RGBAFormat;
    t.type = this.half ? THREE.HalfFloatType : THREE.FloatType;
    var f = (this.half || renderer.extensions.has('OES_texture_float_linear')) ? THREE.LinearFilter : THREE.NearestFilter;
    t.minFilter = f; t.magFilter = f;
    t.wrapS = THREE.ClampToEdgeWrapping; t.wrapT = THREE.ClampToEdgeWrapping;
    t.colorSpace = THREE.NoColorSpace;
    t.generateMipmaps = false;
    this.rt.viewport.set(0, 0, size.w, size.h);
    this.rt.scissorTest = false;
    for(var i = 0; i < size.layers; i++){ renderer.setRenderTarget(this.rt, i); renderer.clear(true, false, false); }
  };

  Atlas.prototype._copy = function(renderer, s){
    var mat = copyMaterial(!!s.src.isDataArrayTexture, this.half), u = mat.uniforms, vp = this.rt.viewport;
    _mesh.material = mat;
    u.u_src.value = s.src;
    u.u_layer.value = s.srcLayer;
    if(s.tile) u.u_tile.value.fromArray(s.tile); else u.u_tile.value.set(0, 0, 0, 0);
    var n = s.h, x = s.x, y = s.y;
    for(var lod = 0; ; lod++){
      var w = s.mips ? n : s.w;
      //⚠ On the TARGET, never renderer.setViewport(), which scales by the pixel ratio.
      vp.set(x, y, w, n);
      u.u_org.value.set(x, y);
      u.u_lod.value = lod;
      renderer.setRenderTarget(this.rt, s.layer);
      renderer.render(_scene, _cam);
      this.copies += w * n;
      if(!s.mips || n <= 1) break;
      if(lod === 0) x += s.h; else y += n;
      n >>= 1;
    }
    u.u_src.value = null;
  };

  Atlas.prototype.source = function(slot){ return this._slots[this.index[slot]].src; };

  Atlas.prototype.pending = function(){
    if(this._stale) return true;
    for(var i = 0; i < this._slots.length; i++){
      var s = this._slots[i];
      if(s.src && !s.src.isRenderTargetTexture && s.src.version !== s.version) return true;
    }
    return false;
  };

  //The GL half of flush(), with the renderer's state already put aside.
  Atlas.prototype._flush = function(renderer){
    var i, s, live = false, grew = false;
    for(i = 0; i < this._slots.length; i++){
      s = this._slots[i];
      if(!s.src) continue;
      live = true;
      if(!s.src.isRenderTargetTexture && s.src.version !== s.version) s.dirty = true;
      if(s.w > s.rw || s.h > s.rh){
        s.rw = Math.max(s.rw, Math.ceil(s.w / GRAIN) * GRAIN);
        s.rh = Math.max(s.rh, s.h);
        grew = true;
      }
    }
    if(live && (grew || !this.rt)){
      this._allocate(renderer, this._pack());
      for(i = 0; i < this._slots.length; i++) if(this._slots[i].src) this._slots[i].dirty = true;
    }
    var rects = this.uniforms['u_field' + this.letter + 'Rect'].value;
    var layers = this.uniforms['u_field' + this.letter + 'Layer'].value;
    for(i = 0; i < this._slots.length; i++){
      s = this._slots[i];
      if(s.src && s.dirty){ this._copy(renderer, s); s.dirty = false; s.version = s.src.version; }
      if(s.src){ rects[i].set(s.x, s.y, s.w, s.h); layers[i] = s.layer; }
      else { rects[i].set(0, 0, 1, 1); layers[i] = 0; }
    }
    this._stale = false;
  };

  Atlas.prototype.dispose = function(){
    if(this.rt) this.rt.dispose();
    this.rt = null;
    this._stale = true;
  };

  //What is in here and what it costs, for a console: ALand.runtime.FieldAtlas.report().
  Atlas.prototype.report = function(){
    var out = {size: null, megabytes: 0, slots: {}}, i, s;
    if(this.rt){
      out.size = [this.rt.width, this.rt.height, this.rt.depth];
      out.megabytes = Math.round(this.rt.width * this.rt.height * this.rt.depth * (this.half ? 8 : 16) / 1048576);
    }
    for(i = 0; i < this._slots.length; i++){
      s = this._slots[i];
      if(s.src) out.slots[this.names[i]] = {x: s.x, y: s.y, w: s.w, h: s.h, layer: s.layer};
    }
    return out;
  };

  //--- the pair ---------------------------------------------------------------------------------
  var F = new Atlas('F', F_SLOTS, false), H = new Atlas('H', H_SLOTS, true);
  var _owner = null, _busy = false, _vp = new THREE.Vector4(), _clear = new THREE.Color();

  //three keeps the area-light tables on UniformsLib once something has initialised them.
  function ltc(){
    var L = THREE.UniformsLib;
    if(!L || F._slots[F.index.LTC1].src) return;
    var a = L.LTC_FLOAT_1 || L.LTC_HALF_1, b = L.LTC_FLOAT_2 || L.LTC_HALF_2;
    if(a && b){ F.put('LTC1', a); F.put('LTC2', b); }
  }

  var api = ALand.runtime.FieldAtlas = {
    F: F,
    H: H,
    GLSL: GLSL,
    ENV_GLSL: ENV_GLSL,
    //Every uniform the GLSL needs, to splice into a material BY REFERENCE.
    uniforms: Object.assign({}, F.uniforms, H.uniforms),

    //Copy whatever changed. Cheap when nothing did. Safe in the middle of a render: three stacks
    //nested renders, and the target and viewport in force are put back.
    //`claim`: this is the world's renderer. An array lives in one GL context, so a preview's
    //renderer drawing an object must not take it over.
    flush: function(renderer, claim){
      if(_busy || !renderer) return false;
      if(_owner && _owner !== renderer){
        if(!claim) return false;
        F.dispose(); H.dispose();
        _owner = null;
      }
      ltc();
      var f = F.pending(), h = H.pending();
      if(!f && !h) return false;
      _owner = renderer;
      _busy = true;
      quad();
      var target = renderer.getRenderTarget(), face = renderer.getActiveCubeFace(), mip = renderer.getActiveMipmapLevel();
      var auto = renderer.autoClear, xr = renderer.xr && renderer.xr.enabled;
      var sm = renderer.shadowMap, smAuto = sm && sm.autoUpdate, smNeeds = sm && sm.needsUpdate;
      var alpha = renderer.getClearAlpha();
      renderer.getClearColor(_clear);
      renderer.getCurrentViewport(_vp);
      try {
        if(renderer.xr) renderer.xr.enabled = false;
        if(sm){ sm.autoUpdate = false; sm.needsUpdate = false; }
        renderer.autoClear = false;
        renderer.setClearColor(0x000000, 0);
        if(f) F._flush(renderer);
        if(h) H._flush(renderer);
      } finally {
        renderer.setClearColor(_clear, alpha);
        renderer.autoClear = auto;
        if(sm){ sm.autoUpdate = smAuto; sm.needsUpdate = smNeeds; }
        if(renderer.xr) renderer.xr.enabled = xr;
        renderer.setRenderTarget(target, face, mip);
        //One eye's viewport, mid-render in XR, is narrower than its target's: hand it back.
        if(renderer.state && renderer.state.viewport) renderer.state.viewport(_vp);
        _busy = false;
      }
      return true;
    },

    //The moving objects' shadow tiles: `n` layers of one array texture, redrawn this frame.
    //Room is taken four at a time (one 2048 layer), so a flock arriving re-packs twice, not eight times.
    putMovers: function(tex, n){
      var room = n ? Math.min(8, Math.ceil(n / 4) * 4) : 0;
      for(var i = 0; i < 8; i++){
        if(i < n) H.put('MOVER' + i, tex, {layer: i, dirty: true});
        else if(!tex || i >= room) H.put('MOVER' + i, null);
        else {
          H.put('MOVER' + i, tex, {layer: i});     //holds its place; its stale tile is never read
        }
      }
    },

    report: function(){ return {F: F.report(), H: H.report()}; }
  };
})();
