//LightInstancer — live THREE lights for placed 'rt' light instances (the lighting
//chunk's ObjectInstancer). LightGizmos draws the authoring handles; THIS owns the
//actual THREE.PointLight/SpotLight objects that light the scene, in the editor
//today and (eventually) the shipped runtime.
//
//Contract mirrors the other placement renderers:
//  sync(director, plan, opts)  plan = [{layerId, instances}] of NORMALIZED light
//                              records (core/lights.normalizeLight)
//  redrop(director)            re-seat heights after a terrain edit
//  dispose(director)
//opts (sticky): {
//  resolveAttach(layerId, instanceId) → {x, y, z}|null  — world position of the
//      placed object instance a light is parented to (layer-bridge resolves it
//      through the objects fold; the light rides at that position + its yOffset),
//  resolveCookie(cookieId) → THREE.Texture|null          — spot cookie lookup,
//  getCamera() → {x, y, z}|null                          — for the light budget,
//  caps: {maxPoint, maxSpot, maxShadows}                 — default lights.DEFAULT_CAPS
//}
//
//Lights are CACHED BY INSTANCE ID and updated in place — creating/destroying a
//THREE light changes the scene's light COUNT, and every count change recompiles
//every lights:true material. For the same reason the BUDGET (core/lights.
//pickActiveLights, with hysteresis) caps how many lights are .visible at once,
//re-evaluated on sync and from a coarse interval that only acts when the camera
//has moved >15 m. Physical units throughout: intensity IS candela (r155+ semantics,
//decay locked to 2); area lights preview as an equivalent PointLight
//(nitsToCdApprox) until the round-2 bake gives them a real path.
//
//`condition` is recorded but NOT evaluated here (the editor has no time-of-day/
//weather state — same status as sound emitter conditions).
//
//Classic ES5; deps: THREE + ALand.core.lights. Loaded by the editor today; written
//dist-clean (no editor globals) so it can join make-combined.py alongside
//ObjectInstancer when the objects runtime ships.

ALand.runtime = ALand.runtime || {};

(function(){
  var R = ALand.runtime;

  var BUDGET_MS = 500;    //how often the camera-motion check runs
  var BUDGET_MOVE = 15;   //metres of camera travel that re-evaluates the budget

  function _L(){ return ALand.core.lights; }

  //RectAreaLight needs the LTC BRDF lookup textures published on THREE.UniformsLib.
  //The renderer reads them, but the A-Frame build doesn't bundle them — we vendor
  //them (src/js/vendor/rect-area-lights.js) and init once, lazily. If that script
  //isn't loaded, every area light would render BLACK, so we say so and fall back to
  //the PointLight stand-in instead of silently shipping a dark panel.
  var _ltc = null;   //null = untested, true = ready, false = unavailable
  function _ltcReady(){
    if(_ltc !== null) return _ltc;
    if(typeof THREE === 'undefined' || !THREE.RectAreaLight){ _ltc = false; return _ltc; }
    var lib = THREE.RectAreaLightUniformsLib;
    if(!lib || !lib.init){
      if(typeof console !== 'undefined'){
        console.warn('[LightInstancer] THREE.RectAreaLightUniformsLib missing (load src/js/vendor/rect-area-lights.js) — area lights fall back to a PointLight stand-in.');
      }
      _ltc = false; return _ltc;
    }
    try { lib.init(); _ltc = true; }
    catch(e){ if(typeof console !== 'undefined') console.warn('[LightInstancer] LTC init failed', e); _ltc = false; }
    return _ltc;
  }

  function _ensure(director){
    var st = director._lightInstancer;
    if(st) return st;
    st = { group: new THREE.Group(), byId: {}, flat: [], opts: {}, budget: null, _lastCam: null, _timer: null };
    st.group.name = 'aland-lights';
    if(director.parentObject3D) director.parentObject3D.add(st.group);
    director._lightInstancer = st;
    //Coarse budget heartbeat: cheap no-op until the camera actually travels.
    st._timer = setInterval(function(){ _budgetTick(director, st); }, BUDGET_MS);
    return st;
  }

  function _groundY(director, x, z){ return director.getHeightAt ? director.getHeightAt(x, z) : 0; }

  //World position for a light: its own transform, or its attach parent's + lift.
  function _worldPos(director, st, e){
    var inst = e.inst;
    if(inst.attach && st.opts.resolveAttach){
      var p = st.opts.resolveAttach(inst.attach.layerId, inst.attach.instanceId);
      if(p) return { x: p.x, y: (p.y || 0) + (inst.yOffset || 0), z: p.z };
      //Parent gone (deleted/undone): fall through to the light's own transform so
      //it never vanishes silently — the gizmo still shows where it is.
    }
    var y = inst.yMode === 'absolute' ? (inst.yAbs || 0) : _groundY(director, inst.x, inst.z) + (inst.yOffset || 0);
    return { x: inst.x, y: y, z: inst.z };
  }

  //Point a panel light so its emitting face matches the authored aim. lights.panelQuat is
  //THE contract (and the only place the -Z / handedness subtlety is allowed to live) — the
  //same panelBasis the gizmo outline and the bake's emitter are built from, so the quad you
  //see, the quad that bakes, and the quad that lights are one quad.
  function _orientPanel(lt, inst){
    lt.quaternion.fromArray(_L().panelQuat(inst));
  }

  //Create or update the THREE light for one instance, in place.
  function _applyLight(director, st, e){
    var L = _L(), inst = e.inst;
    var rec = st.byId[inst.id];
    var isSpot = inst.kind === 'spot';
    //A real emissive panel when the LTC textures are there; a PointLight stand-in when
    //they aren't (see _ltcReady). Recorded on the rec so the update path knows which.
    var isRect = (inst.kind === 'area') && _ltcReady();
    //Kind change (point↔spot↔area) rebuilds the object; everything else mutates.
    if(rec && (rec.kind !== inst.kind || rec.isRect !== isRect)){ _disposeRec(st, inst.id); rec = null; }
    if(!rec){
      var light;
      if(isSpot){
        light = new THREE.SpotLight();
        st.group.add(light.target);
      } else if(isRect){
        light = new THREE.RectAreaLight();
      } else {
        light = new THREE.PointLight();
      }
      if(!isRect) light.decay = 2;   //RectAreaLight has no decay/distance (LTC is exact)
      rec = st.byId[inst.id] = { light: light, kind: inst.kind, isRect: isRect };
      st.group.add(light);
    }
    var lt = rec.light;
    var pos = _worldPos(director, st, e);
    lt.position.set(pos.x, pos.y, pos.z);
    var c = L.resolveColor(inst);
    lt.color.setRGB(c[0], c[1], c[2]);
    if(isRect){
      //Physical units line up exactly: RectAreaLight.intensity IS nits (cd/m², r155+),
      //which is what the area light authors. Size is the panel itself.
      //NOTE a DISC area light still emits as a rectangle here — three.js has no disc area
      //light (LTC solves a polygon). The gizmo draws the authored disc and the round-2 bake
      //can integrate it properly; the real-time preview is the inscribing rect.
      lt.intensity = inst.intensity;
      lt.width = Math.max(0.01, inst.area.width);
      lt.height = Math.max(0.01, inst.area.height);
      _orientPanel(lt, inst);
    } else if(inst.kind === 'area'){
      //Fallback stand-in: π·nits·area lumens spread isotropically.
      lt.distance = inst.range;
      lt.intensity = L.nitsToCdApprox(inst.intensity, inst.area.width * inst.area.height);
    } else {
      lt.distance = inst.range;
      lt.intensity = inst.intensity;
    }
    if(isSpot){
      lt.angle = inst.spot.angleDeg * Math.PI / 360;
      lt.penumbra = inst.spot.penumbra;
      var dir = L.aimDir(inst);
      lt.target.position.set(pos.x + dir[0] * 10, pos.y + dir[1] * 10, pos.z + dir[2] * 10);
      lt.target.updateMatrixWorld();
      var cookie = (inst.spot.cookieId && st.opts.resolveCookie) ? st.opts.resolveCookie(inst.spot.cookieId) : null;
      if(lt.map !== (cookie || null)) lt.map = cookie || null;
    }
    //Shadow params are set unconditionally; whether the light CASTS is the budget's
    //call (_applyBudget) — castShadow ∧ picked.
    var sp = L.SHADOW_PRESETS[inst.shadowPreset] || L.SHADOW_PRESETS.med;
    if(lt.shadow){
      if(lt.shadow.mapSize.x !== sp.mapSize){
        lt.shadow.mapSize.set(sp.mapSize, sp.mapSize);
        //Live mapSize changes need the old render target dropped.
        if(lt.shadow.map){ lt.shadow.map.dispose(); lt.shadow.map = null; }
      }
      lt.shadow.bias = sp.bias;
      lt.shadow.normalBias = sp.normalBias;
      lt.shadow.camera.far = inst.range > 0 ? inst.range : 100;
    }
    rec.pos = pos;
    //A RectAreaLight has no .shadow at all (three.js can't shadow area lights), so it
    //must never claim one of the scarce shadow slots.
    rec.wantsShadow = !!inst.castShadow && !isRect;
    rec.budgetKind = isSpot ? 'spot' : 'point';
    return rec;
  }

  function _disposeRec(st, id){
    var rec = st.byId[id];
    if(!rec) return;
    st.group.remove(rec.light);
    if(rec.light.target && rec.light.target.parent) st.group.remove(rec.light.target);
    try { rec.light.dispose(); } catch(e){}
    delete st.byId[id];
  }

  //The editor renders three's shadow map ON DEMAND (renderer.shadowMap.autoUpdate is off — see
  //bridge.js _enableShadowMaps for why: with it on, every scattered object is re-rasterized into
  //every shadow face every frame). So anything that moves a light, changes what it illuminates,
  //or changes WHICH lights cast at all has to ask for a pass, or the map keeps showing the old
  //arrangement indefinitely. The object side already funnels through the director's sun
  //invalidators; lights need to say so themselves.
  function _shadowsStale(director){
    if(director && director.invalidateLightShadows) director.invalidateLightShadows();
  }

  //Re-run the pure budget picker and flip .visible/.castShadow accordingly.
  function _applyBudget(director, st, cam){
    var L = _L(), entries = [], id, rec, i;
    for(i = 0; i < st.flat.length; i++){
      rec = st.byId[st.flat[i].inst.id];
      if(!rec) continue;
      entries.push({
        id: st.flat[i].inst.id, kind: rec.budgetKind,
        x: rec.pos.x, y: rec.pos.y, z: rec.pos.z,
        range: st.flat[i].inst.range, castShadow: rec.wantsShadow
      });
    }
    st.budget = L.pickActiveLights(entries, cam || { x: 0, y: 0, z: 0 }, st.opts.caps || L.DEFAULT_CAPS, st.budget);
    var changed = false;
    for(id in st.byId){
      rec = st.byId[id];
      var vis = !!st.budget.visibleIds[id];
      var cast = !!(rec.wantsShadow && st.budget.shadowIds[id]);
      if(rec.light.visible !== vis || rec.light.castShadow !== cast) changed = true;
      rec.light.visible = vis;
      rec.light.castShadow = cast;
    }
    //Only when the arrangement actually moved. _applyBudget runs off a camera-motion timer, and
    //asking for a shadow pass on every tick would put back most of what autoUpdate cost.
    if(changed) _shadowsStale(director);
  }

  function _budgetTick(director, st){
    var getCam = st.opts.getCamera;
    var cam = getCam ? getCam() : null;
    if(!cam) return;
    var lc = st._lastCam;
    if(lc){
      var dx = cam.x - lc.x, dy = (cam.y || 0) - (lc.y || 0), dz = cam.z - lc.z;
      if(dx * dx + dy * dy + dz * dz < BUDGET_MOVE * BUDGET_MOVE) return;
    }
    st._lastCam = { x: cam.x, y: cam.y, z: cam.z };
    _applyBudget(director, st, cam);
  }

  //A light the BAKE has taken over must not also be lit in real time — the "exactly one
  //world" rule, which lives in core/lights.bakeRole(). See that function for why static
  //area panels are the ones this catches (three.js cannot shadow a RectAreaLight) and how
  //keepLive opts back out.
  function _bakedAway(st, inst){
    return ALand.core.lights.bakedAway(inst, st.opts && st.opts.bakeActive);
  }

  function _sync(director, st){
    var live = {}, i;
    for(i = 0; i < st.flat.length; i++){
      var e = st.flat[i];
      if(e.inst.lightKind !== 'rt') continue;   //gi sources never instantiate a light
      if(_bakedAway(st, e.inst)) continue;      //the bake owns this one now
      live[e.inst.id] = 1;
      _applyLight(director, st, e);
    }
    for(var id in st.byId){ if(!live[id]) _disposeRec(st, id); }
    var getCam = st.opts.getCamera;
    _applyBudget(director, st, getCam ? getCam() : st._lastCam);
    //A sync placed, moved or removed lights — always a reason to redraw the map, whether or not
    //_applyBudget happened to change anyone's visibility.
    _shadowsStale(director);
  }

  R.LightInstancer = {
    sync: function(director, plan, opts){
      if(!director) return;
      var st = _ensure(director), flat = [], i, j;
      if(opts) st.opts = opts;
      plan = plan || [];
      for(i = 0; i < plan.length; i++){
        var insts = plan[i].instances || [];
        for(j = 0; j < insts.length; j++) flat.push({ inst: insts[j], layerId: plan[i].layerId });
      }
      st.flat = flat;
      _sync(director, st);
    },
    //Terrain sculpted: ground-relative lights re-seat; everything else holds.
    redrop: function(director){
      var st = director && director._lightInstancer;
      if(!st) return;
      for(var i = 0; i < st.flat.length; i++){
        var e = st.flat[i], rec = st.byId[e.inst.id];
        if(!rec || e.inst.lightKind !== 'rt') continue;
        var pos = _worldPos(director, st, e);
        rec.light.position.set(pos.x, pos.y, pos.z);
        rec.pos = pos;
        if(rec.light.target){
          var dir = _L().aimDir(e.inst);
          rec.light.target.position.set(pos.x + dir[0] * 10, pos.y + dir[1] * 10, pos.z + dir[2] * 10);
          rec.light.target.updateMatrixWorld();
        }
      }
      _shadowsStale(director);   //the lights rode the ground up; their shadows must follow
    },
    dispose: function(director){
      var st = director && director._lightInstancer;
      if(!st) return;
      if(st._timer) clearInterval(st._timer);
      for(var id in st.byId) _disposeRec(st, id);
      if(director.parentObject3D) director.parentObject3D.remove(st.group);
      director._lightInstancer = null;
      _shadowsStale(director);   //the maps still hold shadows cast by lights that are now gone
    }
  };
})();
