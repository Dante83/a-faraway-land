//AssetIcons — a little picture of a model or a terrain material, for the loading screen's Credits.
//
//MADE FROM WHAT THE PAGE ALREADY HOLDS. The world behind the curtain is loading these very assets,
//so an icon is one small draw of the model or texture that is already in memory: nothing extra is
//baked into a build. One exception is fetched for its picture: a model the streamer has put off
//because it stands far from the camera is loaded, drawn and freed again, one at a time
//(ObjectScene's `peek`), so opening Credits never fills memory with the whole world. It also means an
//encrypted build's models never need a second, plain copy just to have a picture.
//
//Drawn with the PAGE'S renderer into a small target. A second WebGL context would have to upload
//every texture again (see ObjectLibrary._renderThumbnail's note on what that costs). The shader is
//our own rather than the asset's material: those are patched for wind, sky light and shadows, none
//of which belongs in an icon, and the world's sun may not have risen when someone opens Credits.
//
//  material(director, name) → canvas, or null while it is not ready
//  object(director, id)     → canvas, null while it is not ready, or false: it never will be
//  release()                → let go of everything held between draws (the sheet has closed)
//
//Classic ES5, THREE from the A-Frame global.

window.ALand = window.ALand || {};
ALand.runtime = ALand.runtime || {};

(function(){
  var OUT = 128;      //icon pixels: 64 CSS px, sharp on a 2x screen
  var DRAW = 256;     //drawn at twice that and scaled down, which is the antialiasing

  var ENCODE = 'vec3 enc(vec3 c){ c = clamp(c, 0.0, 1.0);' +
    ' return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }\n';

  var _rt = null;
  //Null while the GPU context is lost too: a draw then "succeeds" and reads back a blank picture.
  function _renderer(director){
    var r = (director && director.sceneEl && director.sceneEl.renderer) || null;
    return r && r.getContext().isContextLost() ? null : r;
  }

  //Draw `scene` into a canvas, leaving the page's renderer as it was found.
  function _draw(renderer, scene, camera){
    if(!_rt) _rt = new THREE.WebGLRenderTarget(DRAW, DRAW, {depthBuffer: true});
    var px = new Uint8Array(DRAW * DRAW * 4);
    var oldRt = renderer.getRenderTarget(), oldAuto = renderer.autoClear;
    var oldXr = renderer.xr ? renderer.xr.enabled : false;
    var oldCol = renderer.getClearColor(new THREE.Color()), oldA = renderer.getClearAlpha();
    try {
      if(renderer.xr) renderer.xr.enabled = false;
      renderer.autoClear = true;
      renderer.setClearColor(0x000000, 0);
      renderer.setRenderTarget(_rt);
      renderer.render(scene, camera);
      renderer.readRenderTargetPixels(_rt, 0, 0, DRAW, DRAW, px);
    } finally {
      renderer.setRenderTarget(oldRt);
      renderer.setClearColor(oldCol, oldA);
      renderer.autoClear = oldAuto;
      if(renderer.xr) renderer.xr.enabled = oldXr;
    }
    var big = document.createElement('canvas'); big.width = big.height = DRAW;
    var g = big.getContext('2d'), im = g.createImageData(DRAW, DRAW), row = DRAW * 4;
    for(var y = 0; y < DRAW; y++) im.data.set(px.subarray((DRAW - 1 - y) * row, (DRAW - y) * row), y * row);
    g.putImageData(im, 0, 0);
    return _shrink(big);
  }

  //The middle square of an image or canvas, at icon size.
  function _shrink(img){
    var w = img.naturalWidth || img.width, h = img.naturalHeight || img.height, s = Math.min(w, h);
    if(!s) return null;
    var c = document.createElement('canvas'); c.width = c.height = OUT;
    var g = c.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(img, (w - s) / 2, (h - s) / 2, s, s, 0, 0, OUT, OUT);
    return c;
  }

  //--- terrain materials: one layer of the albedo array -------------------------------------------
  function material(director, name){
    var lib = director && director.materialLibrary, renderer = _renderer(director);
    if(!lib || !lib.ready || !renderer) return null;
    var k = lib.getIndex(name), m = lib.materials[k];
    if(!m) return false;
    //The PNG path keeps the source image; the KTX2 path has only the GPU array.
    if(m._sources && m._sources.albedo) return _shrink(m._sources.albedo) || false;
    if(!lib.albedoArray) return false;
    var mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, depthTest: false, depthWrite: false,
      uniforms: {tex: {value: lib.albedoArray}, layer: {value: k}},
      vertexShader: 'out vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: 'precision highp sampler2DArray; uniform sampler2DArray tex; uniform float layer;\n' +
        'in vec2 vUv; out vec4 o;\n' + ENCODE +
        'void main(){ o = vec4(enc(texture(tex, vec3(vUv, layer)).rgb), 1.0); }'
    });
    var geo = new THREE.PlaneGeometry(2, 2), quad = new THREE.Mesh(geo, mat), scene = new THREE.Scene();
    quad.frustumCulled = false;
    scene.add(quad);
    try { return _draw(renderer, scene, new THREE.Camera()); }
    finally { geo.dispose(); mat.dispose(); }
  }

  //--- placed models --------------------------------------------------------------------------------
  var OBJ_VERT = 'uniform mat3 uvm; varying vec2 vUv; varying vec3 vN;\n' +
    'void main(){ vUv = (uvm * vec3(uv, 1.0)).xy; vN = mat3(modelMatrix) * normal;\n' +
    '  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }';
  var OBJ_FRAG = 'uniform sampler2D map; uniform bool hasMap; uniform vec3 tint; uniform float cut;\n' +
    'varying vec2 vUv; varying vec3 vN;\n' + ENCODE +
    'void main(){ vec4 c = vec4(tint, 1.0); if(hasMap) c *= texture2D(map, vUv);\n' +
    '  if(c.a < cut) discard;\n' +
    '  vec3 n = normalize(vN + vec3(0.0, 1e-5, 0.0)); if(!gl_FrontFacing) n = -n;\n' +
    '  float l = 0.62 + 0.28 * n.y + 0.75 * max(dot(n, normalize(vec3(0.75, 0.9, 0.55))), 0.0);\n' +
    '  gl_FragColor = vec4(enc(c.rgb * l), 1.0); }';

  function _iconMaterial(src){
    src = (Array.isArray(src) ? src[0] : src) || {};
    var map = src.map || null;
    if(map && map.matrixAutoUpdate && map.updateMatrix) map.updateMatrix();
    return new THREE.ShaderMaterial({
      side: src.side !== undefined ? src.side : THREE.FrontSide,
      uniforms: {
        map: {value: map}, hasMap: {value: !!map},
        uvm: {value: map ? map.matrix : new THREE.Matrix3()},
        tint: {value: src.color ? src.color.clone() : new THREE.Color(0.8, 0.8, 0.8)},
        //Leaves and fences: cut where the asset cuts; a blended (glass, card) material at a half.
        cut: {value: src.alphaTest > 0 ? src.alphaTest : (src.transparent && map ? 0.5 : 0)}
      },
      vertexShader: OBJ_VERT, fragmentShader: OBJ_FRAG
    });
  }

  //[{geometry, material, cl}] of the finest level loaded. The instancer's own list when the model
  //is placed (up axis corrected, water-mask nodes left out); a road's kit pieces have none.
  function _partsOf(director, id, st){
    var e = director._objectInstancer && director._objectInstancer._byAsset && director._objectInstancer._byAsset[id];
    var i;
    if(e) for(i = 0; i < e.levels.length; i++) if(e.levels[i].protos.length) return e.levels[i].protos;
    for(i = 0; i < st.scenes.length; i++) if(st.scenes[i]) return _partsIn(st.scenes[i], st.a && st.a.config);
    return [];
  }

  function _partsIn(scene, config){
    var fix = new THREE.Matrix4(), parts = [];
    if(config && config.upAxis === 'z') fix.makeRotationX(-Math.PI / 2);
    scene.updateMatrixWorld(true);
    scene.traverse(function(o){
      if(o.isMesh && o.geometry && o.geometry.attributes.position){
        parts.push({geometry: o.geometry, material: o.material, cl: fix.clone().multiply(o.matrixWorld)});
      }
    });
    return parts;
  }

  var _peeking = false, _peeked = {};     //id → canvas, or false when it could not be drawn
  var _visit = 0;                         //bumped by release(): a model landing later is not drawn

  function release(){
    _visit++;
    _peeked = {};
    if(_rt){ _rt.dispose(); _rt = null; }
  }

  function object(director, id){
    var renderer = _renderer(director), os = director && director._objectStream;
    if(!os || !renderer) return null;
    if(_peeked[id] !== undefined) return _peeked[id];
    var st = os.stream[id];
    if(!st){
      if(!os.deferred[id] || _peeking) return null;
      _peeking = true;
      var visit = _visit;
      os.peek(id, function(scene){
        _peeking = false;
        if(visit !== _visit) return;
        _peeked[id] = false;
        var r = _renderer(director);
        if(!scene) return;
        if(!r){ delete _peeked[id]; return; }
        _peeked[id] = _drawParts(r, _partsIn(scene, os.configOf(id)));
      });
      return null;
    }
    if(st.state.indexOf('loaded') < 0){
      return st.state.indexOf('loading') < 0 && st.state.indexOf('idle') < 0 ? false : null;
    }
    return _drawParts(renderer, _partsOf(director, id, st));
  }

  function _drawParts(renderer, parts){
    if(!parts.length) return false;
    var scene = new THREE.Scene(), box = new THREE.Box3(), mats = [];
    parts.forEach(function(p){
      if(!p.geometry.boundingBox) p.geometry.computeBoundingBox();
      box.union(p.geometry.boundingBox.clone().applyMatrix4(p.cl));
      var mat = _iconMaterial(p.material), mesh = new THREE.Mesh(p.geometry, mat);
      mats.push(mat);
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(p.cl);
      mesh.frustumCulled = false;
      scene.add(mesh);
    });
    if(box.isEmpty()) return false;
    var c = box.getCenter(new THREE.Vector3()), r = box.getSize(new THREE.Vector3()).length() / 2 || 1;
    var cam = new THREE.PerspectiveCamera(30, 1, r * 0.1, r * 12);
    //Far enough that the bounding sphere nearly fills the frame, from the editor thumbnail's angle.
    cam.position.set(0.75, 0.5, 0.95).normalize().multiplyScalar(r * 4).add(c);
    cam.lookAt(c);
    cam.updateMatrixWorld(true);
    //The geometry and maps belong to the world; only the icon's own materials are freed.
    try { return _draw(renderer, scene, cam); }
    finally { mats.forEach(function(m){ m.dispose(); }); }
  }

  ALand.runtime.AssetIcons = {material: material, object: object, release: release};
})();
