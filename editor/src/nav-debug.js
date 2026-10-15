//nav-debug — the in-editor test capsule: a body with mass and feet but NO animation,
//driven exclusively through the PUBLIC avatar contract (B.api: getGroundAt, getWaterAt,
//nearestSafePoint, spawn points, the contacts bus). If the capsule can walk, slide,
//swim and sit correctly, any avatar system reading the same api can — that is the whole
//point of this file. Nothing here reaches into bake internals.
//
//Locomotion model (deliberately minimal):
//  walk   WASD relative to the editor camera; speed × traction-derated drag law;
//         y from getGroundAt (multi-level once surfaces land — stairs/decks for free).
//  slide  where the ground slides (slideMag > 0): velocity += slide·g·dt, control
//         authority scales with traction; ends where the field says rest. This IS the
//         out-of-bounds recovery demo — no teleports.
//  swim   zone SWIM: float at the water level, slow move, no slide.
//  sit    T toggles. Sitting halves the effective friction → a grassy hill becomes a
//         sled run (emergent, nothing special-cased).
//  fall   walking off an edge: gravity until the ground query catches the body; a hard
//         landing emits a 'land' contact scaled by impact speed.
//Contacts (step / land / slide / sit / rise) go out on B.api.contacts — the impression
//system and echo foley listen there.
//
//Panel API (rightpanel NavmeshRow): B.navDebug.{start,stop,running,setProfile,setBody,
//profile,profiles,state}. nearestSafe/respawn stay as API (they demonstrate the
//recovery QUERIES an avatar chooses) but have no panel buttons — recovery in the demo
//is the emergent slide.

(function(){
  var B = window.ALandEditor = window.ALandEditor || {};

  var PROFILES = {
    reference: { label: 'Reference (75 kg · 1.75 m)', massKg: 75, heightM: 1.75, footAreaM2: 0.021,
                 footLenM: 0.26, footWidthM: 0.10, stepUpM: 0.45, capsuleRadiusM: 0.30, speedMS: 4.2 },
    kid:       { label: 'Kid (32 kg · 1.30 m)', massKg: 32, heightM: 1.30, footAreaM2: 0.013,
                 footLenM: 0.20, footWidthM: 0.08, stepUpM: 0.32, capsuleRadiusM: 0.22, speedMS: 3.4 },
    man:       { label: 'Big man (136 kg · 1.90 m)', massKg: 136, heightM: 1.90, footAreaM2: 0.026,
                 footLenM: 0.29, footWidthM: 0.11, stepUpM: 0.50, capsuleRadiusM: 0.34, speedMS: 4.0 }
  };

  var D = {
    running: false,
    profileName: 'reference',
    profiles: PROFILES,
    state: null,             //{x,y,z, vx,vy,vz, mode, sitting} — panel reads for the HUD
    _mesh: null, _keys: {}, _raf: 0, _last: 0, _strideAcc: 0, _foot: 'left'
  };
  B.navDebug = D;

  function api(){ return B.api; }
  function profile(){ return PROFILES[D.profileName]; }
  D.setProfile = function(name){ if(PROFILES[name]) D.profileName = name; _resize(); };

  //Editable body: the panel sets mass/height directly; the rest of the shape derives
  //from reference proportions (feet scale with height², step and reach with the legs).
  //Lands in a 'custom' profile so the presets stay untouched.
  D.setBody = function(massKg, heightM){
    massKg = Math.max(5, Math.min(400, +massKg || 75));
    heightM = Math.max(0.6, Math.min(2.6, +heightM || 1.75));
    var k = heightM / 1.75;
    PROFILES.custom = {
      label: 'Custom (' + Math.round(massKg) + ' kg · ' + heightM.toFixed(2) + ' m)',
      massKg: massKg, heightM: heightM,
      footAreaM2: 0.021 * k * k, footLenM: 0.26 * k, footWidthM: 0.10 * k,
      stepUpM: 0.45 * k, capsuleRadiusM: 0.30 * Math.sqrt(k), speedMS: 4.2 * Math.sqrt(k)
    };
    D.profileName = 'custom';
    _resize();
  };

  function _emit(kind, extra){
    var a = api(); if(!a || !a.contacts || !D.state) return;
    var s = D.state;
    var g = a.getGroundAt ? a.getGroundAt(s.x, s.z, { profile: profile(), fromY: s.y }) : null;
    var evt = {
      kind: kind, t: performance.now() / 1000,
      x: s.x, y: s.y, z: s.z,
      normal: g ? g.normal : { x: 0, y: 1, z: 0 },
      surfaceId: g ? g.surfaceId : 'terrain',
      materialMask: g ? g.materialMask : null,
      movement: g ? g.movement : null,           //resolved surface movement (impressions
      sinkM: g ? g.sinkM : 0,                    //stamp from it — a-land-avatar-contract §5)
      animTag: g ? g.animTag : 'default',
      forceN: profile().massKg * 9.81,
      velocity: { x: s.vx, y: s.vy, z: s.vz },
      profile: profile(),
      foot: (kind === 'step') ? D._foot : null,
      yawRad: Math.atan2(s.vx, s.vz)
    };
    if(extra) for(var k in extra){ if(extra.hasOwnProperty(k)) evt[k] = extra[k]; }
    a.contacts.emit(evt);
  }

  function _ensureMesh(){
    if(D._mesh || !B.director || !B.director.parentObject3D || typeof THREE === 'undefined') return;
    var p = profile();
    var r = p.capsuleRadiusM, h = Math.max(0.2, p.heightM - 2 * r);
    var geo = THREE.CapsuleGeometry ? new THREE.CapsuleGeometry(r, h, 4, 12)
                                    : new THREE.CylinderGeometry(r, r, h + 2 * r, 12);
    var mat = new THREE.MeshBasicMaterial({ color: 0xffaa33, wireframe: true, transparent: true, opacity: 0.9, depthTest: true });
    D._mesh = new THREE.Mesh(geo, mat);
    D._mesh.renderOrder = 950;
    D._mesh.frustumCulled = false;
    B.director.parentObject3D.add(D._mesh);
  }
  function _resize(){
    if(!D._mesh) return;
    var parent = D._mesh.parent;
    parent.remove(D._mesh); D._mesh.geometry.dispose(); D._mesh.material.dispose(); D._mesh = null;
    _ensureMesh();
  }

  function _spawnPoint(){
    var a = api();
    var sp = (a && a.getSpawnPoint) ? a.getSpawnPoint() : null;
    if(sp) return { x: sp.x, y: sp.y != null ? sp.y : B.director.getHeightAt(sp.x, sp.z), z: sp.z };
    //No spawn markers: drop at the camera's ground point.
    var cam = B.cameraEl && B.cameraEl.object3D;
    var cx = cam ? cam.position.x : 100, cz = cam ? cam.position.z : 100;
    return { x: cx, y: B.director.getHeightAt(cx, cz), z: cz };
  }

  D.start = function(){
    if(D.running || !B.director || !api()) return;
    var p0 = _spawnPoint();
    D.state = { x: p0.x, y: p0.y, z: p0.z, vx: 0, vy: 0, vz: 0, mode: 'walk', sitting: false };
    D.running = true;
    //Over-the-shoulder follow camera: on by default, breaks the moment a tool is
    //picked (the "I'm editing again" signal); the panel checkbox re-arms it.
    D.followCam = true;
    D._headX = null; D._headZ = null;
    if(!D._setToolHooked && B.afterSetTool){
      B.afterSetTool(function(){ D.followCam = false; });
      D._setToolHooked = true;
    }
    _ensureMesh();
    //Footprints: an ImpressionField window follows the capsule; every contact the
    //capsule emits stamps it — the same wiring a real avatar system gets for free by
    //emitting on the contract bus. (The dents render only after the next shader regen;
    //the field itself runs and can be inspected either way.)
    if(ALand.runtime.terrain.ImpressionField && !D._impressions){
      D._impressions = new ALand.runtime.terrain.ImpressionField({});
      D._onContact = function(evt){ if(D._impressions) D._impressions.stamp(evt); };
    }
    if(D._impressions){
      D._impressions.center(p0.x, p0.z);
      api().contacts.on(D._onContact);
      if(B.director.setImpressionField) B.director.setImpressionField(D._impressions);
    }
    window.addEventListener('keydown', _onKey, true);
    window.addEventListener('keyup', _onKey, true);
    D._last = performance.now();
    D._raf = requestAnimationFrame(_tick);
    if(B.onChange) B.onChange();
  };
  D.stop = function(){
    D.running = false;
    D.followCam = false;
    cancelAnimationFrame(D._raf);
    window.removeEventListener('keydown', _onKey, true);
    window.removeEventListener('keyup', _onKey, true);
    if(D._impressions){
      if(api() && D._onContact) api().contacts.off(D._onContact);
      if(B.director && B.director.setImpressionField) B.director.setImpressionField(null);
    }
    if(D._mesh){ D._mesh.parent.remove(D._mesh); D._mesh.geometry.dispose(); D._mesh.material.dispose(); D._mesh = null; }
    D._keys = {};
    if(B.onChange) B.onChange();
  };
  D.respawn = function(){
    if(!D.state) return;
    var p0 = _spawnPoint();
    D.state.x = p0.x; D.state.y = p0.y; D.state.z = p0.z;
    D.state.vx = D.state.vy = D.state.vz = 0;
  };
  D.nearestSafe = function(){
    var a = api(); if(!a || !a.nearestSafePoint || !D.state) return null;
    var safe = a.nearestSafePoint(D.state.x, D.state.z, { profile: profile() });
    if(safe){ D.state.x = safe.x; D.state.y = safe.y; D.state.z = safe.z; D.state.vx = D.state.vy = D.state.vz = 0; }
    return safe;
  };

  function _onKey(e){
    //Don't steal typing from inputs; keys only matter while running.
    var t = e.target && e.target.tagName;
    if(t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT') return;
    var k = e.key.toLowerCase();
    if(['w', 'a', 's', 'd', 'shift', 't', ' '].indexOf(k) === -1) return;
    e.preventDefault(); e.stopPropagation();
    if(e.type === 'keydown'){
      if(k === 't' && !e.repeat){
        D.state.sitting = !D.state.sitting;
        _emit(D.state.sitting ? 'sit' : 'rise');
      }
      D._keys[k] = true;
    } else D._keys[k] = false;
  }

  var G = 9.81;
  function _tick(now){
    if(!D.running){ return; }
    D._raf = requestAnimationFrame(_tick);
    var dt = Math.min(0.05, (now - D._last) / 1000);
    D._last = now;
    if(!dt || !B.director || !B.director._ready) return;
    var a = api(), s = D.state, p = profile();
    var MV = ALand.core.movement;

    var g = a.getGroundAt(s.x, s.z, { profile: p, fromY: s.y });
    if(!g){ return; }
    var ZONE = ALand.runtime.terrain.NavmeshQueryCore.ZONE;

    //── input direction (camera-relative) ──
    var ix = 0, iz = 0;
    var cam = B.cameraEl && B.cameraEl.object3D;
    var yaw = 0;
    if(cam){
      var e = new THREE.Euler().setFromQuaternion(cam.getWorldQuaternion(new THREE.Quaternion()), 'YXZ');
      yaw = e.y;
    }
    if(D._keys.w){ ix -= Math.sin(yaw); iz -= Math.cos(yaw); }
    if(D._keys.s){ ix += Math.sin(yaw); iz += Math.cos(yaw); }
    if(D._keys.a){ ix -= Math.cos(yaw); iz += Math.sin(yaw); }
    if(D._keys.d){ ix += Math.cos(yaw); iz -= Math.sin(yaw); }
    var il = Math.hypot(ix, iz);
    if(il > 0){ ix /= il; iz /= il; }
    var wantSpeed = p.speedMS * (D._keys.shift ? 1.8 : 1) * (D.state.sitting ? 0 : 1);

    var swim = g.zone === ZONE.SWIM;
    var falling = !swim && (s.y - g.y > 0.25);
    //Placed objects are solid (rocks, walls, trunks): after every horizontal move, push the
    //capsule out of them and keep only the velocity ALONG the contact, so you slide round a
    //boulder instead of sticking to it. resolveBody is null-safe (no objects → no change).
    function collide(){
      var rb = a.resolveBody && a.resolveBody(s.x, s.z,
        { radius: p.capsuleRadiusM || 0.3, fromY: s.y, height: p.heightM, stepUpM: p.stepUpM });
      if(!rb || !rb.hit) return;
      s.x = rb.x; s.z = rb.z;
      var vn = s.vx * rb.nx + s.vz * rb.nz;
      if(vn < 0){ s.vx -= vn * rb.nx; s.vz -= vn * rb.nz; }
    }

    if(swim){
      //── swim: float at the water surface, slow strokes, no slide ──
      s.mode = 'swim';
      var swimSpeed = p.speedMS * 0.35;
      s.vx = ix * swimSpeed; s.vz = iz * swimSpeed;
      s.vy = 0;
      s.y += (g.y - s.y) * Math.min(1, dt * 4);     //bob to the surface
      s.x += s.vx * dt; s.z += s.vz * dt;
      collide();
      if(il > 0){ D._strideAcc += Math.hypot(s.vx, s.vz) * dt;
        if(D._strideAcc > 1.6){ D._strideAcc = 0; _emit('wade'); } }
    } else if(falling){
      //── fall: gravity until the ground catches the body ──
      s.mode = 'fall';
      s.vy -= G * dt;
      s.x += s.vx * dt; s.y += s.vy * dt; s.z += s.vz * dt;
      collide();
      if(s.y <= g.y){
        var impact = -s.vy;
        s.y = g.y; s.vy = 0;
        _emit('land', { impactMS: impact });
        if(impact > 8) D.state.sitting = false;
      }
    } else {
      //── ground: traction blends control with slide ──
      var tr = g.traction, mov = g.movement;
      var slide = g.slide, sMag = slide ? slide.mag : 0;
      //Live-slope guard: baked cells are metres wide and bilinear-soft, so a sheer
      //face can read as merely "steep-ish" — and a body that trusts it can stair-step
      //up a cliff one stepUp per frame. A real body feels the REAL slope: re-derive
      //traction and slide from the live normal and keep the WORSE of the two.
      //Engineered footing (painted rescue, path roadbeds, stairs, object surfaces)
      //is exempt — it is built to be walked.
      var NB = ALand.runtime.terrain.NavmeshBake;
      var engineered = g.surfaceId !== 'terrain' ||
          !!(NB && (g.flags & (NB.FLAG.PAINTED | NB.FLAG.PATH | NB.FLAG.STAIRS)));
      var nmL = g.normal;
      var tanL = (nmL && nmL.y > 1e-6) ? Math.hypot(nmL.x, nmL.z) / nmL.y : 1e9;
      if(!engineered && mov && MV){
        tr = Math.min(tr, MV.traction(tanL, mov.staticFriction));
        var slL = MV.slideAccelG(tanL, mov.kineticFriction);
        if(slL > sMag){
          var hlL = Math.hypot(nmL.x, nmL.z) || 1;
          slide = { x: nmL.x / hlL * slL, z: nmL.z / hlL * slL, mag: slL };
          sMag = slL;
        }
      }
      //Slide REGIME (§4): slide = steerable slip, tumble = past standing-up steepness
      //(no steering at all), fall handled by the airborne branch as the ground drops away.
      var regime = engineered ? (sMag > 0.01 ? 'slide' : 'none')
                 : (MV && MV.slideKindFor) ? MV.slideKindFor(tanL, sMag)
                 : (sMag > 0.01 ? 'slide' : 'none');
      var effTr = D.state.sitting ? tr * 0.5 : tr;   //sitting halves grip → sled
      if(regime === 'tumble' || regime === 'fall'){ effTr = 0; ix = 0; iz = 0; il = 0; }
      if(D.state.sitting && mov && MV){
        //Recompute the slide for the halved friction: sitting can start a slide the
        //boots would have held (the sit-on-a-hill-and-slide toy).
        var nm2 = g.normal, tan2 = (nm2.y > 1e-6) ? Math.hypot(nm2.x, nm2.z) / nm2.y : 0;
        var sl2 = MV.slideAccelG(tan2, mov.kineticFriction * 0.5);
        if(sl2 > sMag){
          sMag = sl2;
          var hl2 = Math.hypot(nm2.x, nm2.z) || 1;
          slide = { x: nm2.x / hl2 * sl2, z: nm2.z / hl2 * sl2, mag: sl2 };
        }
      }
      //Wanted velocity from input, derated by drag/sink; control authority = traction.
      var speedK = (mov && MV) ? MV.speedFactor(mov, g.sinkM) : 1;
      var wantVx = ix * wantSpeed * speedK, wantVz = iz * wantSpeed * speedK;
      var blend = Math.min(1, dt * 8 * Math.max(0.05, effTr));
      s.vx += (wantVx - s.vx) * blend;
      s.vz += (wantVz - s.vz) * blend;
      //Slide acceleration (g-units → m/s²), braked only by what the field says.
      if(sMag > 0.01 && slide){
        s.vx += slide.x * G * dt;
        s.vz += slide.z * G * dt;
        s.mode = regime === 'tumble' ? 'tumble' : 'slide';
        D._slideAcc = (D._slideAcc || 0) + dt;
        if(D._slideAcc > 0.4){ D._slideAcc = 0; _emit(regime === 'tumble' ? 'tumble' : 'slide'); }
      } else {
        s.mode = D.state.sitting ? 'sit' : 'walk';
        //No slide: passive velocity decays hard (feet grip).
        if(il === 0){ s.vx *= Math.max(0, 1 - dt * 6 * effTr); s.vz *= Math.max(0, 1 - dt * 6 * effTr); }
      }
      s.x += s.vx * dt; s.z += s.vz * dt;
      collide();
      //Re-ground at the new spot (multi-level: step-up from current feet).
      var g2 = a.getGroundAt(s.x, s.z, { profile: p, fromY: s.y });
      if(g2){
        //BLOCKED is a wall too: painted no-go areas and baked object blockers. Only the
        //headless reference controller used to honour it.
        if(g2.y > s.y + p.stepUpM || g2.zone === ZONE.BLOCKED){
          //A wall (or unreachable ledge): slide along it by cancelling the advance.
          s.x -= s.vx * dt; s.z -= s.vz * dt; s.vx *= 0.2; s.vz *= 0.2;
        } else if(s.y - g2.y > 0.25){
          //Walked off an edge — start falling (handled next tick).
          s.vy = 0;
        } else {
          s.y = g2.y;
        }
      }
      //Footsteps by stride length (scaled by body height).
      var sp = Math.hypot(s.vx, s.vz);
      if(sp > 0.3 && s.mode === 'walk'){
        D._strideAcc += sp * dt;
        var strideLen = 0.75 * (p.heightM / 1.75) * (D._keys.shift ? 1.4 : 1);
        if(D._strideAcc >= strideLen){
          D._strideAcc = 0;
          D._foot = D._foot === 'left' ? 'right' : 'left';
          _emit('step');
        }
      }
    }

    //── keep the body inside the world (the void beyond has no ground to answer for) ──
    var WS = B.getWorldSize && B.getWorldSize();
    if(WS){
      if(s.x < 1){ s.x = 1; if(s.vx < 0) s.vx = 0; }
      else if(s.x > WS[0] - 1){ s.x = WS[0] - 1; if(s.vx > 0) s.vx = 0; }
      if(s.z < 1){ s.z = 1; if(s.vz < 0) s.vz = 0; }
      else if(s.z > WS[1] - 1){ s.z = WS[1] - 1; if(s.vz > 0) s.vz = 0; }
    }

    //── impressions: follow + relax ──
    if(D._impressions){
      D._impressions.follow(s.x, s.z);
      D._impressions.tick(dt);
    }

    //── mesh + HUD ──
    if(D._mesh){
      var half = (D.state.sitting ? p.heightM * 0.55 : p.heightM) / 2;
      D._mesh.position.set(s.x, s.y + half + (swim ? -p.heightM * 0.3 : 0), s.z);
      D._mesh.scale.y = D.state.sitting ? 0.55 : 1;
    }

    //── follow camera: trail the heading over the shoulder, ease in, aim at the body ──
    if(D.followCam && cam){
      var spF = Math.hypot(s.vx, s.vz);
      if(spF > 0.5){ D._headX = s.vx / spF; D._headZ = s.vz / spF; }
      if(D._headX == null){ D._headX = -Math.sin(yaw); D._headZ = -Math.cos(yaw); }
      var back = 5 + p.heightM * 1.5;
      var tx = s.x - D._headX * back, tz = s.z - D._headZ * back;
      var ty = s.y + p.heightM + 2.2;
      var gy2 = B.director.getHeightAt(tx, tz) + 1.2;
      if(ty < gy2) ty = gy2;                     //never buried in the hill behind
      var cp = cam.position, ease = Math.min(1, dt * 3.5);
      cp.x += (tx - cp.x) * ease; cp.y += (ty - cp.y) * ease; cp.z += (tz - cp.z) * ease;
      if(B.aimCameraAt) B.aimCameraAt(new THREE.Vector3(s.x, s.y + p.heightM * 0.7, s.z));
    }
    if(B.onNavDebugTick) B.onNavDebugTick(s, g);
  }
})();
