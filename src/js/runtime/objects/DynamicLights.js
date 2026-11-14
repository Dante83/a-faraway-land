//DynamicLights — lights a visitor carries (a torch, a lantern, a phone's light), lent out by the world.
//
//Placed lamps are the world's own (LightInstancer, from lights.json). A visitor's light is not placed: it moves
//every frame, comes and goes, and belongs to someone else's code. This pool lends those out through
//land-terrain's api (addDynamicLight), so a sibling never adds a THREE light to the scene itself.
//
//⚠ THE LIGHT COUNT NEVER CHANGES. Every lights:true material compiles its program for the number of point and
//spot lights in the scene; adding or removing one (or toggling .visible) recompiles all of them, which is a
//visible hitch with a world's worth of materials. So the pool is built ONCE, on the first request, at its full size,
//and a light that is lent out, switched off or handed back only changes its intensity. One recompile, at the
//moment a visitor first switches a torch on, and never again.
//
//Physical units, as everywhere in a-land: intensity IS candela (three r155+, decay locked to 2), so the exposure
//meter reads a torch beside the sun correctly. A pocket LED torch is ~1,000-5,000 cd on its beam; a candle ~1.
//No shadows from these yet (a moving shadow-casting spot re-renders its map every frame: the budget decision is
//the world's, later).
//
//COOKIES (a spot's projection texture: a torch's hotspot, spill and rings). Every pooled spot is BORN with one, plain
//white, for the same reason the count is fixed: the number of spot maps is compiled into every lit material too. A
//visitor brings its own pattern as bytes (configure({ cookie: { size, data } }): size * size luminance, or RGBA),
//copied into the spot's own texture, so no texture object crosses from the visitor's code into the world's renderer.
//The circle inscribed in the square is the cone's edge.
//
//THE BEAM. A spot also has a shaft of light in the air: a cone from the light, additive, as bright as the air
//scatters (the scene's fog, never less than a clear night's haze: AIR_MIN) and the light is strong (candela, so a
//tight beam shows further than a flood), falling off along its length. `beam` scales it (0: none).
//
//  var pool = DynamicLights.create(THREE, scene, { spot: 2, point: 2 });
//  var h = pool.acquire({ type: 'spot', candela: 1500, color: 0xfff1e0 | kelvin: 5600, range: 30, angle: 0.35,
//                         penumbra: 0.4, beam: 1, cookie: { size, data } | null })
//                                                     -> handle | null (none of that type left)
//  h.setPose({x,y,z}, {x,y,z} direction)   h.setOn(true|false)   h.configure({...the acquire options})   h.release()
//  pool.stats() -> { spot: { size, lent, on }, point: {...}, built }
//
//Classic ES5, dist-clean (no editor globals). Deps: THREE, optionally ALand.core.lights for kelvin.
ALand.runtime = ALand.runtime || {};

(function(){
  var DEFAULT_SIZE = { spot: 2, point: 2 };
  var MAX_CANDELA = 2e5;   //a searchlight; anything brighter is a typo
  var COOKIE_SIZE = 128;   //texels across a spot's cookie
  var AIR_MIN = 0.004;     //1/m: what a clear night's air scatters back out of a beam (haze, dust, midges)
  var BEAM_MAX_M = 60;     //the shaft is drawn this far at most (it has faded long before)

  //How much the air scatters, per metre, from the scene's fog (FogExp2's density; a linear fog's far end as ~3 / far).
  function airScatter(fog){
    var d = 0;
    if(fog && fog.density > 0){ d = fog.density; }
    else if(fog && fog.far > 0){ d = 3 / fog.far; }
    return Math.max(AIR_MIN, Math.min(1, d));
  }

  //A pattern as bytes ({ size, data }: size * size luminance or size * size * 4 RGBA; null: plain white) into a
  //COOKIE_SIZE square of RGBA, nearest texel.
  function writeCookie(out, c){
    var n = COOKIE_SIZE, i;
    var size = c && c.size > 0 ? Math.floor(c.size) : 0, data = c && c.data;
    var ch = size && data ? (data.length >= size * size * 4 ? 4 : data.length >= size * size ? 1 : 0) : 0;
    if(!ch){ for(i = 0; i < out.length; i++){ out[i] = 255; } return false; }
    for(var y = 0; y < n; y++){
      var sy = Math.min(size - 1, Math.floor((y + 0.5) / n * size));
      for(var x = 0; x < n; x++){
        var sx = Math.min(size - 1, Math.floor((x + 0.5) / n * size)), s = (sy * size + sx) * ch, o = (y * n + x) * 4;
        out[o] = data[s]; out[o + 1] = ch === 4 ? data[s + 1] : data[s]; out[o + 2] = ch === 4 ? data[s + 2] : data[s]; out[o + 3] = 255;
      }
    }
    return true;
  }

  var BEAM_VERT = [
    'varying float vAlong; varying vec3 vN; varying vec3 vV;',
    'void main(){',
    '  vAlong = position.z;',
    '  vec4 mv = modelViewMatrix * vec4(position, 1.0);',
    '  vN = normalMatrix * normal; vV = -mv.xyz;',
    '  gl_Position = projectionMatrix * mv;',
    '}'].join('\n');
  //Single scattering, seen from the side: the air along the line of sight through the cone (2 r tan(angle) of it) is
  //lit at I / r^2 and sends beta / 4pi of that toward the eye, so the shaft is about uK / r nits, uK = beta I 2 tan / 4pi.
  //Grazing the cone's side there is less air to look through: the edge fades.
  var BEAM_FRAG = [
    'uniform vec3 uColor; uniform float uK; uniform float uLen;',
    'varying float vAlong; varying vec3 vN; varying vec3 vV;',
    'void main(){',
    '  float r = max(vAlong * uLen, 0.2);',
    '  float edge = pow(abs(dot(normalize(vN), normalize(vV))), 1.5);',
    '  float fade = 1.0 - smoothstep(0.5, 1.0, vAlong);',
    '  gl_FragColor = vec4(uColor * (uK / r) * edge * fade, 1.0);',
    '  #include <tonemapping_fragment>',
    '  #include <colorspace_fragment>',
    '}'].join('\n');

  function create(THREE, scene, opts){
    opts = opts || {};
    var size = { spot: opts.spot != null ? opts.spot : DEFAULT_SIZE.spot, point: opts.point != null ? opts.point : DEFAULT_SIZE.point };
    var group = null, slots = { spot: [], point: [] };

    function build(){
      if(group) return;
      group = new THREE.Group();
      group.name = 'aland-dynamic-lights';
      ['spot', 'point'].forEach(function(type){
        for(var i = 0; i < size[type]; i++){
          var l = type === 'spot' ? new THREE.SpotLight() : new THREE.PointLight();
          l.decay = 2;
          l.intensity = 0;
          l.castShadow = false;
          l.name = 'aland-dynamic-' + type + '-' + i;
          group.add(l);
          if(l.target) group.add(l.target);
          var slot = { light: l, lent: false, on: false, candela: 0, token: 0, cookie: null, beam: null, beamK: 1 };
          if(type === 'spot'){ slot.cookie = makeCookie(l); slot.beam = makeBeam(i); }
          slots[type].push(slot);
        }
      });
      scene.add(group);
    }

    //A spot's own cookie texture, white until a visitor brings a pattern (see COOKIES above).
    function makeCookie(light){
      if(!THREE.DataTexture){ return null; }
      var data = new Uint8Array(COOKIE_SIZE * COOKIE_SIZE * 4);
      writeCookie(data, null);
      var tex = new THREE.DataTexture(data, COOKIE_SIZE, COOKIE_SIZE);
      if(THREE.LinearFilter){ tex.minFilter = tex.magFilter = THREE.LinearFilter; }
      tex.generateMipmaps = false;
      tex.needsUpdate = true;
      light.map = tex;
      return tex;
    }
    //A spot's shaft: a unit cone along +Z from its apex, scaled and turned to the light every pose.
    function makeBeam(i){
      if(!THREE.ConeGeometry || !THREE.ShaderMaterial || !THREE.Mesh){ return null; }
      var geo = new THREE.ConeGeometry(1, 1, 64, 1, true);
      geo.translate(0, -0.5, 0); geo.rotateX(-Math.PI / 2);
      var mat = new THREE.ShaderMaterial({
        uniforms: { uColor: { value: new THREE.Color(1, 1, 1) }, uK: { value: 0 }, uLen: { value: 1 } },
        vertexShader: BEAM_VERT, fragmentShader: BEAM_FRAG,
        transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, fog: false
      });
      var mesh = new THREE.Mesh(geo, mat);
      mesh.name = 'aland-dynamic-beam-' + i;
      mesh.visible = false; mesh.castShadow = false; mesh.receiveShadow = false; mesh.renderOrder = 10;
      group.add(mesh);
      return mesh;
    }
    var _z = null, _dir = null;
    //The shaft follows its light: where it is, which way it points, how wide and bright it is, how thick the air.
    function beamFrame(slot){
      var b = slot.beam, l = slot.light;
      if(!b){ return; }
      var show = slot.lent && slot.on && slot.beamK > 0 && slot.candela > 0;
      b.visible = show;
      if(!show){ return; }
      _z = _z || new THREE.Vector3(0, 0, 1); _dir = _dir || new THREE.Vector3();
      _dir.set(l.target.position.x - l.position.x, l.target.position.y - l.position.y, l.target.position.z - l.position.z);
      if(_dir.lengthSq() < 1e-12){ b.visible = false; return; }
      b.position.copy(l.position);
      b.quaternion.setFromUnitVectors(_z, _dir.normalize());
      var len = Math.min(BEAM_MAX_M, l.distance > 0 ? l.distance : BEAM_MAX_M), t = Math.tan(Math.min(l.angle, 1.4));
      b.scale.set(len * t, len * t, len);
      var u = b.material.uniforms;
      u.uColor.value.copy(l.color);
      u.uLen.value = len;
      u.uK.value = slot.beamK * airScatter(scene.fog) * slot.candela * 2 * t / (4 * Math.PI);
    }

    function colorOf(o, light){
      var lights = ALand.core && ALand.core.lights;
      if(o.kelvin != null && lights && lights.kelvinToRGB){
        var c = lights.kelvinToRGB(o.kelvin);
        light.color.setRGB(c[0], c[1], c[2]);
      } else if(o.color != null){
        light.color.set(o.color);
      }
    }

    function configure(slot, o){
      var l = slot.light;
      if(o.candela != null) slot.candela = Math.max(0, Math.min(MAX_CANDELA, Number(o.candela) || 0));
      if(o.range != null) l.distance = Math.max(0, Number(o.range) || 0);   //0 = no cut-off (physical falloff only)
      if(l.isSpotLight){
        if(o.angle != null) l.angle = Math.max(0.01, Math.min(Math.PI / 2, Number(o.angle)));
        if(o.penumbra != null) l.penumbra = Math.max(0, Math.min(1, Number(o.penumbra)));
      }
      colorOf(o, l);
      l.intensity = slot.on ? slot.candela : 0;
      if('cookie' in o && slot.cookie){ writeCookie(slot.cookie.image.data, o.cookie); slot.cookie.needsUpdate = true; }
      if(o.beam != null){ slot.beamK = Math.max(0, Math.min(10, Number(o.beam) || 0)); }
      beamFrame(slot);
    }

    function handleFor(slot){
      var token = slot.token;
      var live = function(){ return slot.lent && slot.token === token; };
      return {
        type: slot.light.isSpotLight ? 'spot' : 'point',
        setPose: function(p, dir){
          if(!live()) return false;
          var l = slot.light;
          if(p) l.position.set(p.x, p.y, p.z);
          if(dir && l.target){
            var n = Math.hypot(dir.x, dir.y, dir.z) || 1;
            l.target.position.set(l.position.x + dir.x / n, l.position.y + dir.y / n, l.position.z + dir.z / n);
            l.target.updateMatrixWorld();
          }
          beamFrame(slot);
          return true;
        },
        setOn: function(on){ if(!live()) return false; slot.on = !!on; slot.light.intensity = slot.on ? slot.candela : 0; beamFrame(slot); return true; },
        configure: function(o){ if(!live()) return false; configure(slot, o || {}); return true; },
        get on(){ return live() && slot.on; },
        get light(){ return live() ? slot.light : null; },   //read-only use (a gizmo, a test); never remove it from the scene
        release: function(){
          if(!live()) return;
          slot.lent = false; slot.on = false; slot.token++;
          slot.light.intensity = 0;
          if(slot.cookie){ writeCookie(slot.cookie.image.data, null); slot.cookie.needsUpdate = true; }   //the next borrower starts plain
          beamFrame(slot);
        }
      };
    }

    return {
      acquire: function(o){
        o = o || {};
        var type = o.type === 'point' ? 'point' : 'spot';
        build();
        var slot = null;
        for(var i = 0; i < slots[type].length && !slot; i++) if(!slots[type][i].lent) slot = slots[type][i];
        if(!slot) return null;
        slot.lent = true; slot.on = o.on !== false; slot.token++;
        slot.candela = 0;
        configure(slot, {
          candela: o.candela != null ? o.candela : (type === 'spot' ? 1500 : 60),
          range: o.range != null ? o.range : (type === 'spot' ? 40 : 15),
          angle: o.angle != null ? o.angle : 0.35, penumbra: o.penumbra != null ? o.penumbra : 0.4,
          color: o.color != null ? o.color : 0xfff4e6, kelvin: o.kelvin,
          cookie: o.cookie || null, beam: o.beam != null ? o.beam : 1
        });
        return handleFor(slot);
      },
      stats: function(){
        var s = { built: !!group };
        ['spot', 'point'].forEach(function(t){
          s[t] = { size: size[t], lent: slots[t].filter(function(x){ return x.lent; }).length, on: slots[t].filter(function(x){ return x.lent && x.on; }).length };
        });
        return s;
      },
      dispose: function(){
        if(!group) return;
        scene.remove(group);
        group.traverse(function(o){ if(o.dispose) o.dispose(); });
        slots.spot.forEach(function(sl){
          if(sl.cookie){ sl.light.map = null; sl.cookie.dispose(); }
          if(sl.beam){ sl.beam.geometry.dispose(); sl.beam.material.dispose(); }
        });
        group = null; slots = { spot: [], point: [] };
      }
    };
  }

  ALand.runtime.DynamicLights = { create: create, DEFAULT_SIZE: DEFAULT_SIZE, MAX_CANDELA: MAX_CANDELA,
    COOKIE_SIZE: COOKIE_SIZE, AIR_MIN: AIR_MIN, airScatter: airScatter, writeCookie: writeCookie };
})();
