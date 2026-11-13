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
//  var pool = DynamicLights.create(THREE, scene, { spot: 2, point: 2 });   (land-terrain: dynamic-spots / dynamic-points)
//  var h = pool.acquire({ type: 'spot', candela: 1500, color: 0xfff1e0 | kelvin: 5600, range: 30, angle: 0.35,
//                         penumbra: 0.4 })            -> handle | null (none of that type left)
//  h.setPose({x,y,z}, {x,y,z} direction)   h.setOn(true|false)   h.configure({...the acquire options})   h.release()
//  pool.stats() -> { spot: { size, lent, on }, point: {...}, built }
//
//Classic ES5, dist-clean (no editor globals). Deps: THREE, optionally ALand.core.lights for kelvin.
ALand.runtime = ALand.runtime || {};

(function(){
  var DEFAULT_SIZE = { spot: 2, point: 2 };
  var MAX_CANDELA = 2e5;   //a searchlight; anything brighter is a typo
  var MAX_SIZE = 16;       //lights of one type a world may pool (each costs every lit pixel, every frame)

  function create(THREE, scene, opts){
    opts = opts || {};
    //(whole, 0..MAX_SIZE: a typo of 200 must not compile 200 lights into every material of the world)
    var sizeOf = function(v, d){ v = Math.floor(Number(v)); return isFinite(v) ? Math.max(0, Math.min(MAX_SIZE, v)) : d; };
    var size = { spot: opts.spot != null ? sizeOf(opts.spot, DEFAULT_SIZE.spot) : DEFAULT_SIZE.spot,
                 point: opts.point != null ? sizeOf(opts.point, DEFAULT_SIZE.point) : DEFAULT_SIZE.point };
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
          slots[type].push({ light: l, lent: false, on: false, candela: 0, token: 0 });
        }
      });
      scene.add(group);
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
          return true;
        },
        setOn: function(on){ if(!live()) return false; slot.on = !!on; slot.light.intensity = slot.on ? slot.candela : 0; return true; },
        configure: function(o){ if(!live()) return false; configure(slot, o || {}); return true; },
        get on(){ return live() && slot.on; },
        get light(){ return live() ? slot.light : null; },   //read-only use (a gizmo, a test); never remove it from the scene
        release: function(){
          if(!live()) return;
          slot.lent = false; slot.on = false; slot.token++;
          slot.light.intensity = 0;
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
          color: o.color != null ? o.color : 0xfff4e6, kelvin: o.kelvin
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
        group = null; slots = { spot: [], point: [] };
      }
    };
  }

  ALand.runtime.DynamicLights = { create: create, DEFAULT_SIZE: DEFAULT_SIZE, MAX_CANDELA: MAX_CANDELA, MAX_SIZE: MAX_SIZE };
})();
