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
//Physical units, as everywhere in a-land: intensity IS candela (three r155+, decay 2; see PERCEIVED for the one exception), so the exposure
//meter reads a torch beside the sun correctly. A pocket LED torch is ~1,000-5,000 cd on its beam; a candle ~1.
//No shadows from these yet (a moving shadow-casting spot re-renders its map every frame: the budget decision is
//the world's, later).
//
//THE TORCH SPOT. One spot of the pool (the first) is a torch's: it alone has a cookie and casts shadows. Both are
//compiled into every lit material as counts, like the lights themselves, and each costs every such material a
//texture unit (the terrain's shader is short of them), so there is one of each, there from the start, and no
//more. acquire() gives it to whoever asks for a `cookie` or `shadow` (while it is free) and keeps it back from
//those who do not while a plain spot is left.
//
//COOKIES (a spot's projection texture: a torch's hotspot, spill and rings). The torch spot is BORN with one, plain
//white. A visitor brings its own pattern as bytes (configure({ cookie: { size, data } }): size * size luminance, or RGBA),
//copied into the spot's own texture, so no texture object crosses from the visitor's code into the world's renderer.
//The circle inscribed in the square is the cone's edge.
//
//THE BEAM. A spot also has a shaft of light in the air: a cone from the light, additive, as bright as the air
//scatters (the scene's fog, never less than a clear night's haze: AIR_MIN) and the light is strong (candela, so a
//tight beam shows further than a flood), falling off along its length. `beam` scales it (0: none).
//
//SHADOWS. The torch spot casts them (opts.shadows !== false and a renderer to ask: land-terrain's
//dynamic-shadows): three's own shadow map, SHADOW_SIZE square, of the placed objects (the casters placed lamps
//have; the terrain cannot cast, its heights are the vertex shader's). A torch moves, so its map is redrawn EVERY
//frame it is on, which the world's placed lamps never needed: their maps are drawn on demand (land-terrain
//_enableShadowMaps). So that a torch does not drag those along every frame, while one is on the pool holds each
//other shadow light's map still (shadow.autoUpdate = false) and redraws it only when the world says its casters
//changed (othersDirty(), from the director's own signal). `shadow: false` on a light switches its shadow off
//(shadow.intensity 0: castShadow itself never changes, that is a recompile).
//
//EXPOSURE. The world meters itself from the sun and the moon, so on a moonlit night the exposure is wide open, and
//what a torch then lights is thousands of times brighter than anything the meter knows of: a white-out. An eye
//(or a camera's matrix meter) closes down to the AVERAGE of what it sees, and the lit patch is part of that average
//by its size in the view. exposureEV() is the torch's share of that average, as an EV100: land-terrain ADDS it to
//the sky's meter (in light, not in stops), so the eye closes as far as the torch's light fills the view and no
//further.
//WHY FLUX AND NOT CANDELA. The patch's luminance is I / d^2 and its size in the view is (angle-cone area d^2) / D^2,
//D the eye's distance from it: their product is the LUMENS in the beam over D^2, and the candela has gone. So a zoom
//torch focused to a spot has the same lumens (a little fewer: the head swallows some) and the eye does not close
//to it: the hotspot is a blaze and a flood is a dim wash, as on a real one. Metering on the peak candela (as this
//did at first, half way) closed the eye for the spot and opened it for the flood, and the two looked nearly the
//same (David: "if I change the focus, brightness isn't conserved"). And a small patch does not black out the
//moonlit night round it ("the flashlight on kills lighting from the moon"): only a beam that fills the view does.
//The eye sits CAM_M behind the light (a third-person camera, or the head over the hand), so a wall at arm's length
//fills the view and closes it hard, and a far patch barely moves it. ATTENTION > 1 weights the lit patch over
//the rest (the eye is on what the torch is aimed at: centre-weighted metering). All of it in EXPOSURE, live-editable.
//PERCEIVED, NOT RAW (adapt). Even metered right, one exposure cannot hold a moonlit field (0.17 lux) and a pocket
//torch's patch (1500 cd at 6 m: 42 lux, 250 times it) at once: either the night is black or the patch is white
//(David: "the only way to get a reasonable light level is 1 cd"). An eye can: it adapts locally, and it sees
//brightness as a power of luminance (Stevens), not luminance. So land-terrain hands the pool its sky's exposure
//each frame, and under a night sky each spot is DRAWN so that what it lights, at EVERY distance, is the sky's
//mid-grey times (its real luminance over that) ^ PERCEIVE. Worked through, that is a light whose fall-off is
//d^-(2 PERCEIVE) instead of d^-2 (three's own `decay`), at an intensity set by the candela ^ PERCEIVE: so it is
//per pixel, and nothing in it depends on where the torch is aimed. (The first cut took ONE factor from the aim
//point: aimed at a column 1.5 m off the whole beam was dimmed, aimed just past it at the far floor it was not, and
//the column blazed; aimed far, the near ground went white: David, "it acts like I dramatically changed the
//distance".) Candela still order everything (ten times the candela is 2.2 times as bright), the cookie's hotspot
//keeps its own contrast (a focused spot is a blaze beside the flood), and the moonlit night stays.
//Without adapt() (no photometry), by day, or for a torch dimmer than the night at a metre, drawn as it is.
//Points (glow sticks, rings) are left out: they light a hand's breadth.
//
//  var pool = DynamicLights.create(THREE, scene, { spot: 2, point: 2, shadows: true, renderer: function(){ return r; } });
//  var h = pool.acquire({ type: 'spot', candela: 1500, color: 0xfff1e0 | kelvin: 5600, range: 30, angle: 0.35,
//                         penumbra: 0.4, beam: 1, cookie: { size, data } | null, shadow: true })
//                                                     -> handle | null (none of that type left)
//  h.setPose({x,y,z}, {x,y,z} direction, reach?)   h.setOn(true|false)   h.configure({...the acquire options})   h.release()
//  pool.stats() -> { spot: { size, lent, on }, point: {...}, built }
//
//Classic ES5, dist-clean (no editor globals). Deps: THREE, optionally ALand.core.lights for kelvin.
ALand.runtime = ALand.runtime || {};

(function(){
  var DEFAULT_SIZE = { spot: 2, point: 2 };
  var MAX_CANDELA = 2e5;   //a searchlight; anything brighter is a typo
  var COOKIE_SIZE = 128;   //texels across a spot's cookie
  var SHADOW_SIZE = 1024;  //texels across the torch spot's shadow map
  var RESCAN_FRAMES = 120; //how often the scene is looked through for other shadow lights while a torch is on
  var AIR_MIN = 0.0006;    //1/m: what a clear night's air scatters back out of a beam (a light haze: ~6 km visibility)
  var REACH_M = 6;         //how far off a spot is taken to land when its borrower does not say (setPose's third argument)
  //See EXPOSURE above. Exported and read every call, so a live edit lands.
  var EXPOSURE = {
    CAM_M: 2.5,            //the eye's distance behind the light
    VIEW_SR: 0.9,          //the solid angle the view takes in (a 50 degree, 16:9 camera)
    ALBEDO: 0.2,           //what the lit ground sends back (mid-grey)
    ATTENTION: 1.5,        //the lit patch's weight in the meter over the rest of the view
    K_METER: 12.5,         //a reflected-light meter's calibration (ISO 100), as SkyPhotometry
    PERCEIVE: 0.35,        //adapt(): the eye's brightness exponent. 1 draws a torch's light as it is (a pocket torch
                           //is then hundreds of times the moonlit ground: a white-out); Stevens' law is about 0.33
    LOCAL: 1               //land-terrain: the share of the torch's closing it keeps. Under 1 is an eye's local
                           //adaptation: the moonlit night round the beam stays brighter, the beam itself gets hotter
  };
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
    if(!ch){ for(i = 0; i < out.length; i++){ out[i] = 255; } return 1; }
    var sum = 0, w = 0;
    for(var y = 0; y < n; y++){
      var sy = Math.min(size - 1, Math.floor((y + 0.5) / n * size));
      for(var x = 0; x < n; x++){
        var sx = Math.min(size - 1, Math.floor((x + 0.5) / n * size)), s = (sy * size + sx) * ch, o = (y * n + x) * 4;
        out[o] = data[s]; out[o + 1] = ch === 4 ? data[s + 1] : data[s]; out[o + 2] = ch === 4 ? data[s + 2] : data[s]; out[o + 3] = 255;
        var u = (x + 0.5) / n * 2 - 1, v = (y + 0.5) / n * 2 - 1;
        if(u * u + v * v < 1){ sum += (0.2126 * out[o] + 0.7152 * out[o + 1] + 0.0722 * out[o + 2]) / 255; w++; }
      }
    }
    return w ? sum / w : 1;   //the share of a plain cone's light the pattern lets through (the cone: the inscribed circle)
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
  //lit at I / r^2 and sends beta / 4pi of that toward the eye, so the shaft is about uK / r nits (uK r^(1 - decay) when PERCEIVED), uK = beta I 2 tan / 4pi.
  //Grazing the cone's side there is less air to look through: the edge fades.
  var BEAM_FRAG = [
    'uniform vec3 uColor; uniform float uK; uniform float uLen; uniform float uDecay;',
    'varying float vAlong; varying vec3 vN; varying vec3 vV;',
    'void main(){',
    '  float r = max(vAlong * uLen, 0.2);',
    '  float edge = pow(abs(dot(normalize(vN), normalize(vV))), 1.5);',
    '  float fade = 1.0 - smoothstep(0.5, 1.0, vAlong);',
    '  gl_FragColor = vec4(uColor * uK * pow(r, 1.0 - uDecay) * edge * fade, 1.0);',   //(lit at I / r^decay: PERCEIVED)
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
          var slot = { light: l, lent: false, on: false, candela: 0, k: 1, decay: 2, token: 0, cookie: null, beam: null, beamK: 1, torch: false, shadow: false, shadowOn: true };
          if(type === 'spot'){
            slot.beam = makeBeam(i);
            if(i === 0){ slot.torch = true; slot.cookie = makeCookie(l); slot.shadow = makeShadow(l); }
          }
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
    //The torch spot's shadow (see SHADOWS above). False when this pool, or this three, has none.
    function makeShadow(light){
      if(opts.shadows === false || typeof opts.renderer !== 'function' || !light.shadow) return false;
      var sh = light.shadow;
      light.castShadow = true;
      if(sh.mapSize && sh.mapSize.set) sh.mapSize.set(SHADOW_SIZE, SHADOW_SIZE);
      if(sh.camera) sh.camera.near = 0.12;          //from just past the hand (the cookie is projected by this camera too)
      sh.bias = -0.0008; sh.normalBias = 0.02;
      sh.autoUpdate = false; sh.needsUpdate = true; //drawn once now, then only while it is lit
      sh.intensity = 0;
      return true;
    }
    //Other lights' shadow maps, held still while a torch asks for a pass every frame.
    var others = [], rescanIn = 0, mine = null;
    function gateOthers(){
      if(--rescanIn > 0) return;
      rescanIn = RESCAN_FRAMES;
      if(!mine){ mine = []; slots.spot.concat(slots.point).forEach(function(sl){ mine.push(sl.light); }); }
      others.length = 0;
      scene.traverse(function(o){
        if(!o.isLight || !o.castShadow || !o.shadow || mine.indexOf(o) !== -1) return;
        if(o.shadow.autoUpdate !== false){ o.shadow.autoUpdate = false; o.shadow.needsUpdate = true; }
        others.push(o);
      });
    }
    function shadowFrame(slot){
      if(!slot.shadow) return;
      var sh = slot.light.shadow, live = slot.lent && slot.on && slot.shadowOn && slot.candela > 0;
      sh.intensity = live ? 1 : 0;
      if(!live) return;
      var r = opts.renderer(), sm = r && r.shadowMap;
      if(!sm || !sm.enabled) return;
      gateOthers();
      sh.needsUpdate = true;
      sm.needsUpdate = true;
    }

    //A spot's shaft: a unit cone along +Z from its apex, scaled and turned to the light every pose.
    function makeBeam(i){
      if(!THREE.ConeGeometry || !THREE.ShaderMaterial || !THREE.Mesh){ return null; }
      var geo = new THREE.ConeGeometry(1, 1, 64, 1, true);
      geo.translate(0, -0.5, 0); geo.rotateX(-Math.PI / 2);
      var mat = new THREE.ShaderMaterial({
        uniforms: { uColor: { value: new THREE.Color(1, 1, 1) }, uK: { value: 0 }, uLen: { value: 1 }, uDecay: { value: 2 } },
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
      u.uDecay.value = slot.decay || 2;
      u.uK.value = slot.beamK * airScatter(scene.fog) * slot.candela * slot.k * 2 * t / (4 * Math.PI);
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
      l.intensity = slot.on ? slot.candela * slot.k : 0;
      if('cookie' in o && slot.cookie){ slot.cookieMean = writeCookie(slot.cookie.image.data, o.cookie); slot.cookie.needsUpdate = true; }
      if(o.beam != null){ slot.beamK = Math.max(0, Math.min(10, Number(o.beam) || 0)); }
      if(o.shadow != null){ slot.shadowOn = !!o.shadow; }
      beamFrame(slot); shadowFrame(slot);
    }

    function handleFor(slot){
      var token = slot.token;
      var live = function(){ return slot.lent && slot.token === token; };
      return {
        type: slot.light.isSpotLight ? 'spot' : 'point',
        setPose: function(p, dir, reach){
          if(!live()) return false;
          slot.reach = reach > 0 ? Math.max(1.5, Math.min(60, reach)) : REACH_M;
          var l = slot.light;
          if(p) l.position.set(p.x, p.y, p.z);
          if(dir && l.target){
            var n = Math.hypot(dir.x, dir.y, dir.z) || 1;
            l.target.position.set(l.position.x + dir.x / n, l.position.y + dir.y / n, l.position.z + dir.z / n);
            l.target.updateMatrixWorld();
          }
          beamFrame(slot); shadowFrame(slot);
          return true;
        },
        setOn: function(on){ if(!live()) return false; slot.on = !!on; slot.light.intensity = slot.on ? slot.candela * slot.k : 0; beamFrame(slot); shadowFrame(slot); return true; },
        get torch(){ return live() && slot.torch; },          //the spot with the cookie and the shadow
        get shadows(){ return live() && !!slot.shadow; },
        configure: function(o){ if(!live()) return false; configure(slot, o || {}); return true; },
        get on(){ return live() && slot.on; },
        get light(){ return live() ? slot.light : null; },   //read-only use (a gizmo, a test); never remove it from the scene
        release: function(){
          if(!live()) return;
          slot.lent = false; slot.on = false; slot.token++;
          slot.light.intensity = 0;
          if(slot.cookie){ writeCookie(slot.cookie.image.data, null); slot.cookie.needsUpdate = true; }   //the next borrower starts plain
          slot.shadowOn = true;
          beamFrame(slot); shadowFrame(slot);
        }
      };
    }

    return {
      acquire: function(o){
        o = o || {};
        var type = o.type === 'point' ? 'point' : 'spot';
        build();
        //the torch spot goes to who asks for what only it has; the others take a plain one while there is one
        var slot = null, wantsTorch = !!(o.cookie || o.shadow), list = slots[type], pass, i;
        for(pass = 0; pass < 2 && !slot; pass++){
          for(i = 0; i < list.length && !slot; i++){
            if(!list[i].lent && (pass === 1 || list[i].torch === wantsTorch)) slot = list[i];
          }
        }
        if(!slot) return null;
        slot.lent = true; slot.on = o.on !== false; slot.token++;
        slot.candela = 0; slot.k = 1; slot.decay = 2; slot.light.decay = 2;
        configure(slot, {
          candela: o.candela != null ? o.candela : (type === 'spot' ? 1500 : 60),
          range: o.range != null ? o.range : (type === 'spot' ? 40 : 15),
          angle: o.angle != null ? o.angle : 0.35, penumbra: o.penumbra != null ? o.penumbra : 0.4,
          color: o.color != null ? o.color : 0xfff4e6, kelvin: o.kelvin,
          cookie: o.cookie || null, beam: o.beam != null ? o.beam : 1, shadow: o.shadow !== false
        });
        return handleFor(slot);
      },
      //The world's casters changed (the director's invalidateLightShadows): the other shadow lights' maps,
      //which a torch holds still, are due one redraw.
      othersDirty: function(){
        for(var i = 0; i < others.length; i++) if(others[i].shadow) others[i].shadow.needsUpdate = true;
        rescanIn = 0;
      },
      //The lights in the scene now, none lent: so the world's shaders are compiled with them from the start
      //(land-terrain's dynamicLights). acquire() builds them anyway, but on that frame every lit material recompiles.
      prepare: function(){ build(); },
      //See PERCEIVED above. ev: the sky's exposure (EV100) this frame; null draws every light as it is.
      adapt: function(ev){
        var E = EXPOSURE, La = ev != null && isFinite(ev) ? Math.pow(2, ev) * E.K_METER / 100 : 0, g = E.PERCEIVE;
        for(var i = 0; i < slots.spot.length; i++){
          var sl = slots.spot[i], k = 1, decay = 2;
          if(La > 0 && sl.lent && sl.candela > 0 && g > 0 && g < 1){
            var mean = sl.cookie && sl.cookieMean > 0 ? sl.cookieMean : 1, A = E.ALBEDO / Math.PI * mean;
            if(A * sl.candela > La){
              //drawn: A I' / d^(2g) = La (A I / d^2 / La)^g, for every d
              k = Math.pow(La, 1 - g) * Math.pow(A * sl.candela, g) / (A * sl.candela);
              decay = 2 * g;
            }
          }
          if(k !== sl.k || decay !== sl.decay){
            sl.k = k; sl.decay = decay; sl.light.decay = decay;
            sl.light.intensity = sl.lent && sl.on ? sl.candela * k : 0; beamFrame(sl);
          }
        }
      },
      //See EXPOSURE above: the torches' share of the eye's meter, an EV100 to be added in light. null when no spot is on.
      exposureEV: function(){
        var E = EXPOSURE, lum = 0, any = false;
        for(var i = 0; i < slots.spot.length; i++){
          var sl = slots.spot[i];
          if(!sl.lent || !sl.on || !(sl.candela > 0)) continue;
          any = true;
          var d = sl.reach || REACH_M, D = d + E.CAM_M, a = sl.light.angle;
          var cone = 2 * Math.PI * (1 - Math.cos(a)), mean = sl.cookie && sl.cookieMean > 0 ? sl.cookieMean : 1;
          var patch = E.ALBEDO / Math.PI * sl.candela * sl.k * mean / Math.pow(d, sl.decay || 2);   //the lit patch's mean luminance, as drawn
          var share = Math.min(1, cone * d * d / (D * D) / E.VIEW_SR) * E.ATTENTION;    //its weight in the view
          lum += patch * Math.min(1, share);
        }
        return any ? Math.log(Math.max(lum, 1e-9) * 100 / E.K_METER) / Math.LN2 : null;
      },
      stats: function(){
        var s = { built: !!group, shadows: !!(slots.spot[0] && slots.spot[0].shadow) };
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
    REACH_M: REACH_M, EXPOSURE: EXPOSURE, COOKIE_SIZE: COOKIE_SIZE, SHADOW_SIZE: SHADOW_SIZE, AIR_MIN: AIR_MIN, airScatter: airScatter, writeCookie: writeCookie };
})();
