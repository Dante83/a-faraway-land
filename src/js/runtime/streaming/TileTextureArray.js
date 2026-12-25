//ONE ARRAY TEXTURE PER TILE FAMILY, and a free list of layers over it.
//
//WHY. terrain.frag bound ELEVEN separate tile samplers — three heightmaps (self, parent,
//grandparent) and eight splat halves (weights 0-3 / 4-7 and their index halves, each for
//this tile and its parent). That is eleven of the twenty-eight texture units the shader
//asked for, against a WebGL2 guarantee of SIXTEEN. A program that wants more than the device
//offers does not link at all, so this was not a performance question.
//
//WHY IT IS CHEAP HERE. The director never COPIES a parent tile: u_parentHeightmap is
//literally the same THREE.Texture another patch binds as its own u_heightmap, pulled out of
//the same TileCache by a different key. So every member of a family already lives in exactly
//one place, and the conversion is not "blit four tiles per patch" — it is "give the cache one
//array and let a tile own a LAYER". The parent/grand uniforms stop being samplers and become
//integers. VRAM is unchanged (a resident tile held a texture either way), and the editor's
//"an in-place paint reaches every patch that references the tile, for free" property
//survives, because the layer index IS the identity.
//
//ARRAYS, NOT AN ATLAS. An atlas gives up per-member wrapping and clean mips: sub-rects bleed
//at every mip level, and tiling one needs hand-rolled fract() that also defeats anisotropy.
//sampler2DArray keeps both and costs one extra coordinate. (a-land already uses this for its
//per-material PBR maps — MaterialLibrary._makeArrayTex. This is the streamed-tile twin of it,
//and it needs a render target rather than a DataArrayTexture because splat tiles arrive as
//ImageBitmaps that only exist on the GPU: compositing them on the CPU would mean a <canvas>
//round trip, which PREMULTIPLIES and destroys exactly the alpha the splat encodes.)
//
//⚠⚠ SET THE VIEWPORT ON THE RENDER TARGET, NEVER WITH renderer.setViewport(). A bound target
//takes its viewport and scissor from renderTarget.viewport / renderTarget.scissor, and that
//path is NOT scaled by the device pixel ratio. setViewport IS, so at pixelRatio 2 a 256x256
//member silently lands as 512x512 — half of it off the edge of the layer. This is the same
//bug as the wind bake's: right magnitude, uncorrelated result, invisible at ratio 1.
//
//⚠ Binding a target also restores SCISSOR from the target, which is what keeps a rect A-Frame
//left behind while rendering a VR eye from clipping the blit.

ALand.runtime = ALand.runtime || {};
ALand.runtime.streaming = ALand.runtime.streaming || {};

(function(){

  //A plain 1:1 copy. Shared across every array instance — it holds no per-array state, only
  //the source texture, which is rebound per blit.
  var _quadScene = null, _quadCam = null, _quadMat = null;

  function quad(){
    if(_quadMat) return _quadMat;
    _quadMat = new THREE.ShaderMaterial({
      uniforms: {u_src: {value: null}},
      vertexShader: [
        'out vec2 vUv;',
        'void main(){',
        '  vUv = uv;',
        '  gl_Position = vec4(position.xy, 0.0, 1.0);',
        '}'
      ].join('\n'),
      //highp on purpose: a splat INDEX byte is data, and the only thing that protects
      //b/255 -> b is the sampler's precision qualifier, not the storage type. At mediump
      //254 of the 256 byte values fail to round-trip.
      fragmentShader: [
        'precision highp float;',
        'precision highp sampler2D;',
        'uniform sampler2D u_src;',
        'in vec2 vUv;',
        'out vec4 fragColor;',
        'void main(){ fragColor = texture(u_src, vUv); }'
      ].join('\n'),
      glslVersion: THREE.GLSL3,
      depthTest: false,
      depthWrite: false
    });
    _quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    _quadScene = new THREE.Scene();
    var quadMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), _quadMat);
    //The vertex shader ignores the camera entirely, so a cull test against one is not just
    //pointless, it is a way to silently write nothing.
    quadMesh.frustumCulled = false;
    _quadScene.add(quadMesh);
    return _quadMat;
  }

  //opts: renderer, width, height, capacity, reserved (layers held back for constants),
  //      format, type, minFilter, magFilter, name (for diagnostics).
  ALand.runtime.streaming.TileTextureArray = function(opts){
    opts = opts || {};
    this.renderer = opts.renderer;
    this.name     = opts.name || 'tiles';
    this.width    = opts.width  | 0;
    this.height   = opts.height | 0;
    this.reserved = opts.reserved | 0;
    //What "nothing here" looks like in THIS family: zero weight for a splat, all-255 (every
    //slot empty) for an index, zero height. A layer is recycled between tiles, so a layer
    //handed out with nothing to put in it MUST be cleared to this -- otherwise it still
    //holds the previous tenant's pixels and the patch renders another tile's ground, which
    //is wrong in a way that looks plausible.
    this.emptyFill = opts.emptyFill || [0, 0, 0, 0];

    var gl = this.renderer.getContext();
    var maxLayers = gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS);
    var want = this.reserved + (opts.capacity | 0);
    //ES3 guarantees 256 layers and a cache of 192 + a few constants fits, but a driver is
    //allowed to say less and a silently truncated array would evict tiles that are still
    //bound. Clamp loudly instead.
    if(want > maxLayers){
      console.warn('[a-land] TileTextureArray "' + this.name + '": wanted ' + want
                 + ' layers, device allows ' + maxLayers + ' — capacity clamped.');
      want = maxLayers;
    }
    this.depth = want;

    var filter = opts.minFilter || THREE.LinearFilter;
    //⚠⚠ WebGLArrayRenderTarget THROWS AWAY THE TEXTURE OPTIONS. Its constructor calls
    //super(width, height, options) -- which does build a texture from them -- and then
    //REPLACES this.texture with a fresh DataArrayTexture(null, w, h, depth) carrying that
    //class's own defaults: RGBAFormat, UnsignedByteType, NearestFilter. Everything you
    //passed about the pixels is silently gone.
    //
    //It cost a day. A float heightmap array came back as RGBA8 + Nearest, so heights were
    //quantized to 256 levels AND point-sampled, and greenfield's smooth hills rendered as
    //contour plateaus with cliffs between them. It is silent because the options ARE valid
    //and the target DOES render -- into the wrong format. Only a readback says so, which is
    //what check-array-target.mjs now does.
    //
    //So: depthBuffer/stencilBuffer go in the options (they live on the TARGET and survive),
    //and every pixel property is set on the texture afterwards, by hand.
    this.rt = new THREE.WebGLArrayRenderTarget(this.width, this.height, this.depth, {
      depthBuffer: false,
      stencilBuffer: false
    });
    var t = this.rt.texture;
    t.format = opts.format || THREE.RGBAFormat;
    t.type = opts.type || THREE.UnsignedByteType;
    t.minFilter = filter;
    t.magFilter = opts.magFilter || filter;
    t.wrapS = THREE.ClampToEdgeWrapping;
    t.wrapT = THREE.ClampToEdgeWrapping;
    t.colorSpace = THREE.NoColorSpace;   //tile data is never colour
    t.generateMipmaps = false;
    this.texture = t;

    //Free list, highest first so the first allocations are contiguous and easy to read in
    //a capture. Reserved layers are never handed out.
    this._free = [];
    for(var i = this.depth - 1; i >= this.reserved; i--) this._free.push(i);
    this._inUse = 0;
  };

  var P = ALand.runtime.streaming.TileTextureArray.prototype;

  //-1 when the array is full. The caller (TileCache) evicts and retries; a tile that cannot
  //get a layer must not be made resident, or it would render as whatever the previous owner
  //of some other layer left behind.
  P.allocate = function(){
    if(!this._free.length) return -1;
    this._inUse++;
    return this._free.pop();
  };

  P.release = function(layer){
    if(!(layer >= this.reserved) || layer >= this.depth) return;
    //Guard against a double release handing the same layer to two tiles.
    for(var i = 0; i < this._free.length; i++) if(this._free[i] === layer) return;
    this._free.push(layer);
    this._inUse--;
  };

  //Reset a layer to this family's "nothing here" constant. See emptyFill.
  //`fill` overrides it for one family of a shared array.
  P.clearLayer = function(layer, fill){
    var f = fill || this.emptyFill;
    return this.fill(layer, f[0], f[1], f[2], f[3]);
  };

  P.free = function(){ return this._free.length; };
  P.used = function(){ return this._inUse; };

  //Copy a source texture into one layer, on the GPU.
  //
  //The blit RESAMPLES: a source smaller than the layer is stretched to fill it. That is
  //deliberate and it is what makes the legacy 1x1 constant index pair work unchanged — blown
  //up under NearestFilter it becomes a full-size constant layer, which is precisely the
  //"this tile declares no per-texel indices" behaviour it always had.
  P.blit = function(layer, srcTexture){
    if(!srcTexture || layer < 0 || layer >= this.depth) return false;
    var r = this.renderer;
    var mat = quad();
    mat.uniforms.u_src.value = srcTexture;

    var prevTarget = r.getRenderTarget();
    var prevCube   = r.getActiveCubeFace();
    var prevMip    = r.getActiveMipmapLevel();
    var prevAuto   = r.autoClear;
    var prevXr     = r.xr && r.xr.enabled;
    var prevShadow = r.shadowMap && r.shadowMap.autoUpdate;

    if(r.xr) r.xr.enabled = false;
    if(r.shadowMap) r.shadowMap.autoUpdate = false;
    r.autoClear = false;

    //⚠ On the TARGET, not renderer.setViewport — see the banner. Full-layer, every time.
    this.rt.viewport.set(0, 0, this.width, this.height);
    this.rt.scissor.set(0, 0, this.width, this.height);
    this.rt.scissorTest = false;

    r.setRenderTarget(this.rt, layer);
    r.render(_quadScene, _quadCam);
    r.setRenderTarget(prevTarget, prevCube, prevMip);

    r.autoClear = prevAuto;
    if(r.xr) r.xr.enabled = prevXr;
    if(r.shadowMap) r.shadowMap.autoUpdate = prevShadow;
    mat.uniforms.u_src.value = null;
    return true;
  };

  //Fill a layer with one constant. Used for the reserved layers: an all-zero weight layer
  //(which is what "this patch has no splat tile" means, and still drives the shader's
  //u_fallbackColor path) and the all-255 empty index layer.
  P.fill = function(layer, r0, g0, b0, a0){
    if(layer < 0 || layer >= this.depth) return false;
    var r = this.renderer;
    var prevTarget = r.getRenderTarget();
    var prevCube   = r.getActiveCubeFace();
    var prevMip    = r.getActiveMipmapLevel();
    var prevClear  = new THREE.Color();
    r.getClearColor(prevClear);
    var prevAlpha  = r.getClearAlpha();

    this.rt.viewport.set(0, 0, this.width, this.height);
    this.rt.scissor.set(0, 0, this.width, this.height);
    this.rt.scissorTest = false;

    r.setRenderTarget(this.rt, layer);
    r.setClearColor(new THREE.Color(r0, g0, b0), a0);
    r.clear(true, false, false);
    r.setClearColor(prevClear, prevAlpha);
    r.setRenderTarget(prevTarget, prevCube, prevMip);
    return true;
  };

  P.dispose = function(){
    if(this.rt) this.rt.dispose();
    this.rt = null;
    this.texture = null;
    this._free = [];
    this._inUse = 0;
  };

})();
