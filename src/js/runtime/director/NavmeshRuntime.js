//director/NavmeshRuntime — the runtime consumer of the navmesh bake (echo-engine
//style: every hook optional, null-safe degrade, bake-offline/answer-at-runtime).
//
//Data sources, in priority order:
//  1. a LIVE NavmeshBake result (the editor parks one after Bake Navmesh — freshest,
//     and the oracle the tile path must agree with),
//  2. exported navmesh tiles (map.json sources.navmesh + the navmesh.json sidecar
//     map.json's `physics` block points at), decoded on demand into a small LRU —
//     premultiply-safe (WaterReader's raw PNG decoder; A carries zone|flags),
//  3. LIVE DERIVATION through NavmeshQueryCore/movement.js — the missing-tile
//     contract: a missing tile is "derive it", never "unknown".
//
//All public queries ride NavmeshQueryCore with a ctx built over the director's own
//samplers, so editor and shipped runtime answer through the same code.

ALand.runtime = ALand.runtime || {};
ALand.runtime.director = ALand.runtime.director || {};

(function(){

  function NavmeshRuntime(director){
    this.director = director;
    this.manifest = null;
    this.available = false;                     //true once navmesh.json validated
    this.surfaces = [];                         //object walkable patches (multi-level pass)
    this._routeSurfaces = [];                   //path patches built from the shipped routes
    this._routeCover = null;                    //(x,z) → { y, state } on a route, else null
    this._roadFooting = null;                   //the editor's tag-only road sampler (setRoadFooting)
    this._liveField = null;
    this._liveSampler = null;
    //Routes that rendered before this runtime existed (see RouteScene): take them now.
    if(director && director._pendingRoutes){
      var pr = director._pendingRoutes;
      var self0 = this;
      setTimeout(function(){ self0.setRoutes(pr.list, pr.junctions); }, 0);
    }
    this._tiles = new Map();                    //tileKey → {t, data} | 'missing' | 'loading'
    this._max = 32;
    var mj = director && director.mapJson;
    if(mj && mj.physics && mj.physics.url && typeof fetch !== 'undefined') this._boot(mj.physics.url);
  }

  NavmeshRuntime.prototype._boot = function(url){
    var self = this, d = this.director;
    var base = (d.mapUrl || '').replace(/[^/]*$/, '');
    fetch(base + url).then(function(r){ return r.ok ? r.json() : null; }).then(function(m){
      if(!m) return;
      if(m.version !== 1){
        console.warn('[a-land] navmesh.json version ' + m.version + ' unsupported (want 1) — deriving live only');
        return;
      }
      self.manifest = m;
      self.available = true;
      //wrote-tile index (lod0) — dry-run 404s cost nothing.
      self._wrote = null;
      if(m.tiles && m.tiles.wrote && m.tiles.wrote[0]){
        self._wrote = {};
        var list = m.tiles.wrote[0];
        for(var i = 0; i < list.length; i++) self._wrote[list[i][0] + '_' + list[i][1]] = true;
      }
      //Walkable surfaces (roofs, decks): metadata in the manifest, height grids in the
      //sidecar bin (concatenated little-endian Float32; byteOffset/Length per entry).
      if(m.surfaces && m.surfaces.length && m.surfacesBin){
        fetch(base + m.surfacesBin).then(function(r){ return r.ok ? r.arrayBuffer() : null; })
          .then(function(buf){
            if(!buf || self._liveField) return;   //a live field outranks the export
            var built = [];
            for(var i = 0; i < m.surfaces.length; i++){
              var meta = m.surfaces[i];
              var y = new Float32Array(buf, meta.byteOffset, meta.byteLength / 4);
              built.push(_mkSurface(meta, y));
            }
            self._bakedSurfaces = built;
            self._syncSurfaces();
          })['catch'](function(){ /* surfaces stay empty */ });
      }
    })['catch'](function(){ /* stay live-derive */ });
  };

  //One walkable patch → a QueryCore surface: {id, kind, tag, traction, sampleY, edges}.
  //sampleY bilerps the local height grid; NaN holes degrade to the nearest valid corner
  //(a half-cell nibble at borders beats answering "no surface" a step early).
  function _mkSurface(meta, y){
    var w = meta.w, h = meta.h;
    var sampleY = function(x, z){
      var fx = (x - meta.originX) / meta.spanX * (w - 1);
      var fz = (z - meta.originZ) / meta.spanZ * (h - 1);
      if(fx < 0 || fz < 0 || fx > w - 1 || fz > h - 1) return null;
      var x0 = fx | 0, z0 = fz | 0;
      var x1 = x0 < w - 1 ? x0 + 1 : x0, z1 = z0 < h - 1 ? z0 + 1 : z0;
      var tx = fx - x0, tz = fz - z0;
      var v00 = y[z0 * w + x0], v10 = y[z0 * w + x1], v01 = y[z1 * w + x0], v11 = y[z1 * w + x1];
      if(v00 === v00 && v10 === v10 && v01 === v01 && v11 === v11){
        return v00 * (1 - tx) * (1 - tz) + v10 * tx * (1 - tz) + v01 * (1 - tx) * tz + v11 * tx * tz;
      }
      var nv = y[Math.round(fz) * w + Math.round(fx)];
      return nv === nv ? nv : null;
    };
    return { id: meta.id, kind: meta.kind, tag: meta.tag,
             flags: meta.flags || 0,     //PATH/STAIRS on a route's raised stretches
             traction: meta.traction != null ? meta.traction : 1,
             edges: meta.edges || [], sampleY: sampleY,
             originX: meta.originX, originZ: meta.originZ, spanX: meta.spanX, spanZ: meta.spanZ,
             w: w, h: h, y: y };
  }

  //THE BUILD'S PATHS. Without this a shipped world knew nothing about its own roads: the
  //editor gathered roadbed grids and deck chords from its live solve cache, a build has no
  //such cache, and NavmeshQueryCore.deriveLive is explicitly terrain-only ("paint/paths/
  //objects only exist baked"). So unless someone had exported a navmesh bake, every path in
  //every shipped world was a ghost — you fell through the road you could see, which is
  //exactly what it looked like.
  //
  //A build already ships everything needed to fix that: objects.json carries each route's
  //PACKED SOLVE, and RouteScene unpacks it to draw the road. Handing that same list here
  //costs one extra pass over data already in memory and gives the avatar the same two
  //answers the editor has — elevated stretches as real multi-level patches, and a roadbed
  //sampler so a road standing proud of a coarse heightfield is still solid underfoot.
  //
  //  routes = [{ pathId, solve, params }]   (solve already unpacked)
  NavmeshRuntime.prototype.setRoutes = function(routes, junctions){
    var PN = ALand.runtime.terrain && ALand.runtime.terrain.PathNav;
    var d = this.director;
    this._routeSurfaces = [];
    this._routeCover = null;
    if(!PN || !routes || !routes.length){ this._syncSurfaces(); return; }
    this._routes = routes;

    //Elevated stretches → surface patches, measured against the real terrain so a road whose
    //carve landed contributes nothing (the terrain height is already right) and only the
    //stretches that genuinely stand clear cost a patch.
    var terrainAt = (d && d.getHeightAt) ? function(x, z){ return d.getHeightAt(x, z); } : null;
    var chords = PN.surfaceChords(routes, { terrainAt: terrainAt });
    var built = [];
    for(var i = 0; i < chords.length; i++){
      var sf = _surfaceFromChord(chords[i]);
      if(sf) built.push(sf);
    }
    this._routeSurfaces = built;

    //The roadbed answer, for the case with no bake at all: the routes' own surface, so live
    //derivation can read a road's grade instead of the hillside's — and its HEIGHT, so the
    //avatar stands on the road rather than on the ground it was cut into.
    //
    //⚠ ASKED OF THE ROUTES, NOT OF A GRID. This used to rasterize into a field sized to the
    //WORLD (max(size)/4, capped at 1024), which on a 4 km world is 4 m cells — and a 3 m path
    //is narrower than one cell. A road stamped a sparse dotted line and whether you were on it
    //depended on where you happened to stand. PathNav.pointSampler has no resolution, costs
    //memory proportional to the roads rather than to the world, and reports the road's true
    //grade off its own profile instead of a finite difference across cells.
    this._routeCover = PN.pointSampler ? PN.pointSampler(routes, { junctions: junctions || null })
                                       : null;
    this._syncSurfaces();
  };

  //WHAT THE ROADS ARE MADE OF, for an app that does not hand its routes over through setRoutes —
  //the editor, whose roads walk through its bake and live field instead. Mostly tag and footing:
  //it touches no surface patch. It IS the roadbed for the live derivation wherever the bake has no
  //answer (getPathAt in the query ctx), which is what keeps a road from deriving the cliff it was
  //cut into before the editor's first bake lands. routes as PathNav takes them, carrying `tag` and `footing`
  //(RouteMeshBuilder.footTagsFor).
  NavmeshRuntime.prototype.setRoadFooting = function(routes, junctions){
    var PN = ALand.runtime.terrain && ALand.runtime.terrain.PathNav;
    this._roadFooting = (PN && PN.pointSampler && routes && routes.length)
      ? PN.pointSampler(routes, { junctions: junctions || null }) : null;
  };

  //Baked patches and route patches are two sources of the same thing, arriving at different
  //times (the surfaces bin over fetch, the routes after objects.json), so the one list the
  //query ctx reads is rebuilt from both rather than being whatever loaded last.
  //
  //A BAKE OUTRANKS THE ROUTES. When a bake is present it already extracted this world's
  //deck ribbons from the same solves — the editor's live field always does, and an exported
  //navmesh.json does too — so adding route patches on top would just stack a second copy of
  //every deck at the same height. The route pass exists for the case that had NO answer at
  //all: a build shipped without a navmesh bake, where the surfaces list would otherwise be
  //empty and every road a ghost. Same precedent as the surfaces bin, which already stands
  //down for a live field.
  NavmeshRuntime.prototype._syncSurfaces = function(){
    var baked = this._bakedSurfaces || [];
    this.surfaces = baked.length ? baked : (this._routeSurfaces || []);
  };

  //One elevated chord → a QueryCore surface, without going through the bake's patch
  //rasterizer (which is editor-side and wants a whole grid). The ribbon is a straight
  //widthM-wide segment lerping y0→y1, so sampleY can be computed analytically: project onto
  //the segment, reject beyond the ends or outside the half-width, lerp the height.
  function _surfaceFromChord(dk){
    var ddx = dk.x1 - dk.x0, ddz = dk.z1 - dk.z0;
    var len = Math.sqrt(ddx * ddx + ddz * ddz);
    if(!(len > 0.01)) return null;
    var ux = ddx / len, uz = ddz / len;
    var halfW = (dk.widthM || 3) / 2;
    var y0 = dk.y0, dy = dk.y1 - dk.y0;
    var FL = { PATH: 16, STAIRS: 32 };
    return {
      id: 'route:' + dk.id,
      kind: dk.state === 'bridge' ? 'bridgeDeck' : 'routeBed',
      tag: dk.tag || 'default',
      flags: FL.PATH | (dk.state === 'stairs' ? FL.STAIRS : 0),
      traction: 1,
      edges: [],
      originX: Math.min(dk.x0, dk.x1) - halfW, originZ: Math.min(dk.z0, dk.z1) - halfW,
      spanX: Math.abs(ddx) + 2 * halfW, spanZ: Math.abs(ddz) + 2 * halfW,
      sampleY: function(x, z){
        var rx = x - dk.x0, rz = z - dk.z0;
        var t = rx * ux + rz * uz;
        if(t < 0 || t > len) return null;
        var lat = rx * -uz + rz * ux;
        if(lat < -halfW || lat > halfW) return null;
        return y0 + dy * (t / len);
      }
    };
  }

  //The editor parks its fresh bake here (and the debug capsule reads through it).
  NavmeshRuntime.prototype.setLiveField = function(result){
    var QC = ALand.runtime.terrain.NavmeshQueryCore;
    this._liveField = result || null;
    this._liveSampler = (result && QC) ? QC.fieldSampler(result) : null;
    var built = [];
    if(result && result.surfaces){
      for(var i = 0; i < result.surfaces.length; i++){
        var p = result.surfaces[i];
        built.push(_mkSurface(p, p.y));
      }
    }
    this._bakedSurfaces = built;
    this._syncSurfaces();
  };

  //Baked navmesh texel at a world point, or null (missing/loading → derive live).
  NavmeshRuntime.prototype.navAt = function(x, z){
    if(this._liveSampler) return this._liveSampler(x, z);
    if(!this.available) return null;
    var d = this.director, mj = d.mapJson;
    var src = mj && mj.sources && mj.sources.navmesh;
    if(!src) return null;
    var span = src.tileSize;
    var tx = Math.floor(x / span), ty = Math.floor(z / span);
    if(tx < 0 || ty < 0) return null;
    var key = tx + '_' + ty;
    if(this._wrote && !this._wrote[key]) return null;     //indexed-unwritten: derive live
    var entry = this._tiles.get(key);
    if(entry === 'missing' || entry === 'loading') return null;
    if(!entry){ this._load(tx, ty, key); return null; }
    var X = ALand.runtime.terrain.NavmeshTileExport;
    var maxSink = (this.manifest.tiles && this.manifest.tiles.maxSinkM) || X.DEFAULT_MAX_SINK_M;
    var t = entry.t, data = entry.data;
    var fx = (x - tx * span) / span * (t - 1);
    var fy = (z - ty * span) / span * (t - 1);
    if(fx < 0) fx = 0; else if(fx > t - 1) fx = t - 1;
    if(fy < 0) fy = 0; else if(fy > t - 1) fy = t - 1;
    var x0 = fx | 0, y0 = fy | 0;
    var x1 = x0 < t - 1 ? x0 + 1 : x0, y1 = y0 < t - 1 ? y0 + 1 : y0;
    var sx = fx - x0, sy = fy - y0;
    var i00 = (y0 * t + x0) * 4, i10 = (y0 * t + x1) * 4, i01 = (y1 * t + x0) * 4, i11 = (y1 * t + x1) * 4;
    var w00 = (1 - sx) * (1 - sy), w10 = sx * (1 - sy), w01 = (1 - sx) * sy, w11 = sx * sy;
    var tr = (data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11) / 255;
    var sm = (data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11) / 255;
    var skB = data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11;
    var ni = (Math.round(fy) * t + Math.round(fx)) * 4;
    return {
      traction: tr, slideMag: sm,
      sinkM: X.encode.sinkFromByte(skB, maxSink),
      zone: X.encode.zoneFromByte(data[ni + 3]),
      flags: X.encode.flagsFromByte(data[ni + 3])
      //slideX/slideZ absent: tiles store magnitude only; direction reconstructs from
      //the live normal in NavmeshQueryCore (the contract's slide-direction clause).
    };
  };

  NavmeshRuntime.prototype._load = function(tx, ty, key){
    var self = this, d = this.director;
    this._tiles.set(key, 'loading');
    var url = d._urlForTile('navmesh', 0, tx, ty);
    var WR = ALand.runtime.streaming && ALand.runtime.streaming.WaterReader;
    fetch(url).then(function(r){
      if(!r.ok) return null;
      return r.arrayBuffer().then(function(buf){ return WR.decodePngRGBA(new Uint8Array(buf)); });
    }).then(function(tile){
      if(!tile){ self._tiles.set(key, 'missing'); return; }
      self._tiles.set(key, { t: tile.w, data: tile.data });
      if(self._tiles.size > self._max){
        for(var k of self._tiles.keys()){
          if(self._tiles.get(k) !== 'loading'){ self._tiles['delete'](k); break; }
        }
      }
    })['catch'](function(){ self._tiles.set(key, 'missing'); });
  };

  //The QueryCore ctx over this director. Rebuilt per call (cheap: bound closures).
  NavmeshRuntime.prototype.ctx = function(){
    var d = this.director, self = this;
    var MV = ALand.core && ALand.core.movement;
    var ref = (this._liveField && this._liveField.refProfile)
           || (this.manifest && this.manifest.law && this.manifest.law.referenceProfile)
           || (MV && MV.REFERENCE);
    return {
      getHeightAt: function(x, z){ return d.getHeightAt(x, z); },
      getNormalAt: function(x, z){ return d.getNormalAt(x, z); },
      getMovementAt: function(x, z){ return d.getMovementAt(x, z); },
      getMaterialMaskAt: function(x, z){ return d.getMaterialMaskAt(x, z); },
      getWaterAt: function(x, z){ return d.getWaterAt(x, z); },
      navAt: function(x, z){ return self.navAt(x, z); },
      //THE ROADS, FOR WHEREVER THE BAKE HAS NO ANSWER. deriveLive only runs when navAt returned
      //nothing — so this can never second-guess a baked cell. It used to be withheld whenever a
      //bake EXISTED, which left every point the bake could not answer (a tile still loading, one
      //that failed to load, the seconds before the editor's first bake lands) deriving the
      //TERRAIN's grip with the road ignored: a flat trail benched into a cliff slid you off it
      //like the cliff (David, 2026-11-29). And the editor hands its roads over as _roadFooting,
      //never _routeCover, so there it was withheld always.
      getPathAt: self._routeCover || self._roadFooting,
      //WHICH ROAD IS UNDERFOOT, for its sound — offered whether or not a bake exists, because a
      //bake writes a road's slope and friction into its cells but never which road it was, and a
      //cobbled street over a muddy field must still click like cobbles — and not sink like mud.
      //navmeshAt reads its `mov`, groundAt its `tag`.
      getRoadAt: self._roadFooting || self._routeCover,
      surfaces: this.surfaces,
      //Walkable object shapes as footing (ObjectPhysics). Null until its engine is up — the
      //resolveBody fallback still keeps bodies out of objects meanwhile.
      objectGroundAt: function(x, z, limit, supportM){
        var OP = ALand.runtime.ObjectPhysics;
        if(!OP || !OP.enabled || !OP.isReady()) return null;   //(route kits answer even with no placed objects)
        return OP.groundAt(d._objectInstancer || null, x, z, limit, supportM > 0 ? { supportM: supportM } : null);
      },
      refProfile: ref
    };
  };

  NavmeshRuntime.prototype.getNavmeshAt = function(x, z, profile){
    var QC = ALand.runtime.terrain.NavmeshQueryCore;
    return QC ? QC.navmeshAt(this.ctx(), x, z, profile) : null;
  };
  NavmeshRuntime.prototype.getGroundAt = function(x, z, opts){
    var QC = ALand.runtime.terrain.NavmeshQueryCore;
    return QC ? QC.groundAt(this.ctx(), x, z, opts) : null;
  };
  NavmeshRuntime.prototype.nearestSafePoint = function(x, z, opts){
    var QC = ALand.runtime.terrain.NavmeshQueryCore;
    return QC ? QC.nearestSafePoint(this.ctx(), x, z, opts) : null;
  };
  NavmeshRuntime.prototype.getSpawnPoints = function(){
    if(this._liveField && this._liveField.spawns) return this._liveField.spawns.slice();
    if(this.manifest && this.manifest.spawns) return this.manifest.spawns.slice();
    return [];
  };
  NavmeshRuntime.prototype.getSpawnPoint = function(id){
    var all = this.getSpawnPoints();
    if(id != null){
      for(var i = 0; i < all.length; i++) if(all[i].id === id) return all[i];
      return null;
    }
    for(var j = 0; j < all.length; j++) if(all[j].valid !== false && all[j].kind !== 'trigger') return all[j];
    return all[0] || null;
  };

  //--- shared debug plumbing ----------------------------------------------------------
  //WHERE THE ROUTES LIVE DEPENDS ON WHICH APP THIS IS, and reading only one of the two is why
  //these readouts once said "no routes in this world" in an editor with four junctions on
  //screen. A compiled build hands its routes to the navmesh runtime (RouteScene.setRoutes) and
  //that is the only copy; the EDITOR keeps the live solve cache itself and only hands the
  //navmesh a flattened form once it exists. Ask the navmesh first, then the debug HOST.
  //⚠ ONE definition, because two readouts that disagree about which roads exist cannot be
  //compared with each other — and comparing them is the entire point of having both.
  //
  //The host is whatever app embeds the runtime and wants richer readouts — the editor
  //registers one (editor/src/layer-bridge/routes.js). The runtime never reaches for the
  //editor itself: it only knows this slot.
  //  host.routes()           → [{ pathId, solve, params }]  (the live route solves)
  //  host.ground0At(x, z, fb) → the LOD-0 authoring ground height, or fb where not warmed
  var _debugHost = null;
  NavmeshRuntime.setDebugHost = function(host){ _debugHost = host || null; };
  function _debugRoutes(director){
    var nr = director && director.getNavmesh && director.getNavmesh();
    var routes = (nr && nr._routes) || [];
    if(routes.length) return routes;
    return (_debugHost && _debugHost.routes) ? (_debugHost.routes() || []) : [];
  }

  //Which route is under this point, and how far off its centreline. Nearest by LATERAL
  //distance, so a crossing answers for the road you are actually on. Coarse walk down the arc
  //(400 steps) — enough for a readout, and it is one console call, not a hot path.
  function _nearestRoute(routes, x, z){
    var PS = ALand.runtime.terrain && ALand.runtime.terrain.PathSolve;
    if(!PS) return null;
    var best = null;
    for(var i = 0; i < routes.length; i++){
      var rt = routes[i];
      if(!rt || !rt.solve || !rt.solve.length) continue;
      var sv = rt.solve, bestD = Infinity, bestAt = 0;
      var step = Math.max(0.5, sv.length / 400);
      for(var at = 0; at <= sv.length; at += step){
        var f = PS.frameAt(sv, at);
        var dx = x - f.x, dz = z - f.z, d = Math.sqrt(dx * dx + dz * dz);
        if(d < bestD){ bestD = d; bestAt = at; }
      }
      if(!best || bestD < best.d) best = { rt: rt, d: bestD, at: bestAt };
    }
    return best;
  }

  //--- the drawn surface -------------------------------------------------------------
  //THE HEIGHT OF THE ROAD YOU CAN SEE, by firing a ray straight down through the meshes
  //RouteMeshBuilder actually put in the scene.
  //
  //⚠⚠ THIS IS THE ONLY LINE IN EITHER READOUT BELOW THAT IS NOT A RECOMPUTATION. Everything
  //else asks a formula a second time, and two formulas can agree with each other and both be
  //wrong about the road on screen — which is the exact shape of "I am floating over it": the
  //navmesh rides the SOLVED bed (`solve.y + lift`, what a compiled build reconstructs and what
  //the carve wrote), while in the editor the ribbon is laid on the LIVE ground it samples. They
  //are the same number only where the carve landed AND the corridor is resident at lod 0. A ray
  //hits the triangles the GPU rasterized, so it cannot be talked out of its answer.
  //
  //Returns { y, kind, of } or null. The ray starts well above the terrain and takes the FIRST
  //hit, which is the surface — a strip's outer columns dive into the dirt and a cap's skirt
  //ring hangs below it, and neither is what you stand on.
  function _drawnRoadAt(director, x, z){
    var THREE = (typeof window !== 'undefined') && window.THREE;
    var grp = director && director._routeMeshGroup;
    if(!THREE || !grp || !grp.children.length) return null;
    //A-Frame parents a-land's world under an entity that may carry a transform of its own, so
    //the ray is built in world space and the hit is brought back — never assume identity.
    var root = director.parentObject3D || grp.parent || grp;
    root.updateMatrixWorld(true);
    var top = director.getHeightAt(x, z) + 200;
    var o = new THREE.Vector3(x, top, z), b = new THREE.Vector3(x, top - 1, z);
    root.localToWorld(o); root.localToWorld(b);
    var rc = new THREE.Raycaster(o, b.sub(o).normalize(), 0, 1000);
    //⚠ CAST AGAINST BOTH SIDES. three skips back faces, and a readout that answers "no road
    //here" because of a winding convention would be indistinguishable from the road genuinely
    //not being drawn — which is one of the things this is here to tell apart. Restored on the
    //way out, in a finally, because leaving a strip double-sided would change the render.
    var saved = [], k;
    for(k = 0; k < grp.children.length; k++){
      var m = grp.children[k].material;
      if(m && m.side !== undefined){ saved.push([m, m.side]); m.side = THREE.DoubleSide; }
    }
    var hits;
    try { hits = rc.intersectObjects(grp.children, false); }
    finally { for(k = 0; k < saved.length; k++) saved[k][0].side = saved[k][1]; }
    if(!hits || !hits.length) return null;
    var pt = hits[0].point.clone();
    root.worldToLocal(pt);
    var ud = hits[0].object.userData || {};
    return { y: pt.y, kind: ud.routeSurface || 'route mesh',
             of: ud.pathId || ud.junctionId || '?' };
  }

  //--- the footing readout ------------------------------------------------------------
  //ALand.debug.roadFooting()  — why am I standing where I am standing?
  //
  //Three rounds of "still clipping through the road" turned on quantities nobody could see, and
  //twice the answer was that the code under test was not the code running. So this reports the
  //whole chain at one point: what the terrain says, what the ROAD says, what is actually DRAWN
  //there, whether the routes were ever handed to the navmesh at all, and which of those
  //getGroundAt returned.
  //
  //⚠ ITS ABSENCE IS ITSELF THE ANSWER. If `ALand.debug.roadFooting` is undefined, the page is
  //running an older copy of a-land's sources and nothing below it can be trusted.
  ALand.debug = ALand.debug || {};
  ALand.debug.roadFooting = function(x, z, director){
    if(!director && typeof document !== 'undefined'){
      var el = document.querySelector('a-land-terrain') || document.querySelector('[land-terrain]');
      var c = el && el.components && el.components['land-terrain'];
      director = (c && c.director) || null;
    }
    if(!director){ console.warn('[a-land] roadFooting: no director'); return null; }
    //Default to wherever the avatar is, since that is always the question being asked.
    if(x == null || z == null){
      var liam = (typeof window !== 'undefined') && window.liam;
      var comp = liam && liam.components && liam.components['liam-character'];
      if(comp && comp.state){ x = comp.state.x; z = comp.state.z; }
    }
    if(x == null || z == null){ console.warn('[a-land] roadFooting: give it (x, z)'); return null; }

    var nr = director.getNavmesh && director.getNavmesh();
    var out = {
      at: x.toFixed(1) + ', ' + z.toFixed(1),
      terrain: +director.getHeightAt(x, z).toFixed(3),
      navmesh: nr ? 'live' : 'NONE — getGroundAt cannot answer at all',
      //Were the roads ever handed over? This is the ordering failure that looks exactly like
      //stale code: the road draws, and the avatar walks the terrain under it.
      routesHandedOver: nr ? (nr._routes ? nr._routes.length + ' routes' : 'NO — setRoutes never ran')
                           : 'n/a',
      roadbedField: nr ? (nr._routeCover ? 'live point sampler'
                          : (nr._liveSampler ? 'suppressed (a live navmesh field outranks it)'
                             : (nr._wrote ? 'suppressed (a navmesh BAKE outranks it)' : 'NONE'))) : 'n/a',
      surfacePatches: nr ? (nr.surfaces || []).length : 0
    };
    //The editor hands its roads over as a TAG sampler (_roadFooting) rather than setRoutes, so ask
    //whichever exists — asking only _routeCover reported "not on a road" on every editor road.
    var roadSmp = nr ? (nr._routeCover || nr._roadFooting) : null;
    var pc = roadSmp ? roadSmp(x, z) : null;
    out.road = pc ? ('surface ' + pc.y.toFixed(3) + ' m, ' + Math.round(pc.w * 100) + '% road, ' +
                     ['?', 'surface', 'STAIRS', 'deck'][pc.state] + ', its slope ' +
                     (Math.atan(pc.tanT || 0) * 180 / Math.PI).toFixed(1) + '°') : 'not on a road here';
    var g = director.getGroundAt(x, z, { fromY: director.getHeightAt(x, z) });
    out.standsAt = g ? +g.y.toFixed(3) : null;
    out.via = g ? g.surfaceId : 'null';
    //GRIP: what decides whether you slide (2026-11-29: "I still go sliding off" a flat painted
    //trail on a cliff). Traction / slide / flags come from ONE of three places, named here, and
    //the slope the body is handed is the normal below — a road's own, or the terrain's.
    if(g){
      var fl = g.flags || 0, names = [];
      if(fl & 16) names.push('PATH'); if(fl & 32) names.push('STAIRS'); if(fl & 8) names.push('PAINTED');
      var nY = g.normal && g.normal.y;
      out.grip = {
        traction: g.traction != null ? +g.traction.toFixed(3) : null,
        slideG: g.slide ? +(g.slide.mag || 0).toFixed(3) : 0,
        slideKind: g.slideKind || null, zone: g.zone, flags: names.join('|') || 'none',
        slopeHanded: (nY > 0) ? (Math.acos(Math.min(1, nY)) * 180 / Math.PI).toFixed(1) + '°' : '?',
        terrainSlope: (function(){ var n2 = director.getNormalAt(x, z); return n2 && n2.y > 0 ? (Math.acos(Math.min(1, n2.y)) * 180 / Math.PI).toFixed(1) + '°' : '?'; })(),
        from: !nr ? 'n/a' : nr._liveSampler ? 'the editor\'s live navmesh field (a bake)'
              : (nr._wrote ? (nr.navAt(x, z)
                                ? ((pc && pc.state !== 3 && !(nr.navAt(x, z).flags & 24))
                                    ? 'derived live from the terrain + roads — the baked tile here predates this road'
                                    : 'a baked navmesh tile')
                                : 'derived live from the terrain + roads — this tile is unwritten or still loading')
                           : 'derived live from the terrain + roads (no bake)')
      };
      //The two ways a flat road still slides: the navmesh never heard of the road here (no PATH
      //flag), or it heard of a steep one (the road's own slope above).
      out.gripVerdict = (fl & 16)
        ? ((g.slide && g.slide.mag > 0.01) ? 'the navmesh knows this is road, and its slope here slides you'
                                            : 'the navmesh knows this is road and it holds you')
        : (pc && pc.state !== 3 ? 'ON A ROAD, BUT THE NAVMESH DOES NOT KNOW IT — traction is the terrain\'s here'
                                : 'open ground');
    }
    //THE ROAD ON SCREEN. Everything above is arithmetic; this is the mesh.
    var dr = _drawnRoadAt(director, x, z);
    out.drawn = dr ? (dr.y.toFixed(3) + ' m (' + dr.kind + ' of ' + dr.of + ')')
                   : 'no route mesh over this point';
    //And the two inputs that make them differ, named so the answer is not a guess:
    //  bed      what the SOLVE says the roadbed is here (what the navmesh rides)
    //  terrain  what the heightfield says (what the editor's ribbon is laid on)
    //Their gap is a float you can walk on. It has two causes and they are told apart by the
    //ground0 row: a carve that has not landed (the two disagree at lod 0 too), or a corridor
    //that was resident at a COARSE lod when the mesh was last built — route meshes rebuild on
    //route/fold/asset changes and never on tile stream-in.
    var PS0 = ALand.runtime.terrain && ALand.runtime.terrain.PathSolve;
    var nearR = PS0 ? _nearestRoute(_debugRoutes(director), x, z) : null;
    if(nearR){
      var fr = PS0.frameAt(nearR.rt.solve, nearR.at);
      var offR = (nearR.rt.solve.params && nearR.rt.solve.params.surfaceOffsetM) || 0;
      out.bed = +(fr.y + offR).toFixed(3);
      out.bedMinusTerrain = +(fr.y + offR - out.terrain).toFixed(3);
    }
    if(director.residentLodAt) out.residentLod = director.residentLodAt(x, z);
    if(_debugHost && _debugHost.ground0At){
      var h0 = _debugHost.ground0At(x, z, NaN);
      out.ground0 = (h0 === h0) ? +h0.toFixed(3) : 'not warmed here';
      if(h0 === h0) out.ground0MinusTerrain = +(h0 - out.terrain).toFixed(3);
    }
    //THE VERDICT IS AGAINST THE MESH, because that is what the complaint is about: the boots
    //are over the stones or in them. The field verdict below is the older question — whether
    //the navmesh agrees with the road sampler — and the two now have separate lines because
    //they had separate causes and conflating them cost a round.
    if(g && dr){
      var over = g.y - dr.y;
      out.verdict = Math.abs(over) < 0.02
        ? 'ON the drawn road'
        : (over > 0 ? 'FLOATING ' + over.toFixed(3) + ' m over the road that is drawn here'
                    : 'SUNK ' + (-over).toFixed(3) + ' m into it');
    } else out.verdict = g ? 'no drawn road here to stand on — this is open ground' : 'no answer';
    if(g && pc){
      var miss = pc.y - g.y;
      out.fieldVerdict = Math.abs(miss) < 0.02
        ? 'the navmesh and the road sampler agree'
        : (miss > 0 ? 'the navmesh is ' + miss.toFixed(3) + ' m BELOW the road field'
                    : 'the navmesh is ' + (-miss).toFixed(3) + ' m ABOVE the road field');
    }
    console.log('[a-land] road footing:', out);
    return out;
  };

  //--- the clearance readout ----------------------------------------------------------
  //ALand.debug.roadClearance()  — is the ground about to come up through this road?
  //
  //roadFooting answers "why am I standing where I am standing". This answers the other half:
  //why is there DIRT ON THE ROAD. They are different questions with different causes — the
  //footing is about the navmesh agreeing with the mesh, this is about the mesh clearing the
  //terrain's GPU relief — and conflating them cost a round.
  //
  //terrain.vert displaces the ground by Σ wᵢ·(hᵢ−0.5)·reliefᵢ over whatever the splat says is
  //painted there: zero-mean, so its worst upward excursion is HALF the blended relief, and
  //getHeightAt cannot see any of it. The road surface clears that with a fixed lift. Down the
  //middle of a ribbon the splat is pure road and the two match exactly; at its EDGE the paint
  //feathers and a neighbouring material's relief blends in, and if that neighbour is deeper the
  //terrain comes up through the road.
  //
  //`margin` is the line that matters: lift minus the worst excursion. Negative is the bug, and
  //it should go negative as you sweep laterally toward the edge, which is the shape of it.
  ALand.debug.roadClearance = function(x, z, director){
    if(!director && typeof document !== 'undefined'){
      var el = document.querySelector('a-land-terrain') || document.querySelector('[land-terrain]');
      var c = el && el.components && el.components['land-terrain'];
      director = (c && c.director) || null;
    }
    if(!director){ console.warn('[a-land] roadClearance: no director'); return null; }
    if(x == null || z == null){
      var liam = (typeof window !== 'undefined') && window.liam;
      var comp = liam && liam.components && liam.components['liam-character'];
      if(comp && comp.state){ x = comp.state.x; z = comp.state.z; }
    }
    if(x == null || z == null){ console.warn('[a-land] roadClearance: give it (x, z)'); return null; }
    var PS = ALand.runtime.terrain && ALand.runtime.terrain.PathSolve;
    var RMB = ALand.runtime.RouteMeshBuilder;
    if(!PS || !RMB){ console.warn('[a-land] roadClearance: paths runtime not loaded'); return null; }
    var routes = _debugRoutes(director);
    if(!routes.length){
      console.warn('[a-land] roadClearance: no routes reachable — neither the navmesh runtime ' +
        'nor the editor bridge has any. In a build that means setRoutes never ran.');
      return null;
    }
    var best = _nearestRoute(routes, x, z);
    if(!best){ console.warn('[a-land] roadClearance: no route near this point'); return null; }

    //The route's own surface material, from the mesh that was actually built (not re-derived).
    var mat = null, grp = director._routeMeshGroup;
    for(var g = 0; grp && g < grp.children.length; g++){
      var ch = grp.children[g];
      if(ch.userData && ch.userData.pathId === best.rt.pathId &&
         ch.userData.routeSurface === 'strip'){ mat = ch.material; break; }
    }
    var params = best.rt.params || {};
    var halfW = (params.widthM || 3) / 2;
    var worst = RMB.worstReliefFor(director);
    var reliefRoad = (mat && mat._dispM != null) ? mat._dispM : 0.15;
    var lift = RMB.surfaceLiftFor(mat, worst, params);
    //How much of this texel the road actually paints — the same sampler the texture fold uses,
    //so this is the blend the shader will really see rather than a guess at it.
    var cover = PS.ribbonSampler(best.rt.solve, params.widthM, params.featherM)(x, z);
    var poke = 0.5 * (cover * reliefRoad + (1 - cover) * worst);
    var bed = RMB.baseSamplerForTest(best.rt.solve, function(px, pz){
      return director.getHeightAt(px, pz);
    })(best.at);

    var out = {
      at: x.toFixed(1) + ', ' + z.toFixed(1),
      route: best.rt.pathId,
      latM: +best.d.toFixed(2) + ' of ' + halfW.toFixed(2) + ' half-width' +
            (best.d > halfW ? ' (OFF the road top)' : ''),
      macro: +director.getHeightAt(x, z).toFixed(3),
      bed: +bed.toFixed(3),
      stripY: +(bed + lift).toFixed(3),
      //Split, because "0.245" is a convention and its two halves are two different decisions.
      lift: lift.toFixed(3) + ' m (0.020 float + ' + (lift - 0.02).toFixed(3) + ' relief allowance)',
      roadCover: Math.round(cover * 100) + '% road paint here',
      reliefRoad: +reliefRoad.toFixed(3),
      reliefWorst: +worst.toFixed(3),
      pokeWorst: +poke.toFixed(3),
      margin: +(lift - poke).toFixed(3)
    };
    out.verdict = (lift - poke) >= 0
      ? 'CLEAR — the road stands over the deepest relief that can be painted here'
      : 'DIRT ON THE ROAD by ' + (poke - lift).toFixed(3) + ' m — the lift is sized for a ' +
        'shallower material than the splat is blending in';
    console.log('[a-land] road clearance:', out);
    return out;
  };

  //A lateral sweep across the road at one arc position, which is the shape the failure has:
  //fine in the middle, negative at the edges. Prints a table.
  ALand.debug.roadClearanceSweep = function(x, z, director){
    var mid = ALand.debug.roadClearance(x, z, director);
    if(!mid) return null;
    var PS = ALand.runtime.terrain.PathSolve;
    if(!director && typeof document !== 'undefined'){
      var el = document.querySelector('a-land-terrain') || document.querySelector('[land-terrain]');
      var c = el && el.components && el.components['land-terrain'];
      director = (c && c.director) || null;
    }
    var rt = null, routes = _debugRoutes(director);
    for(var i = 0; i < routes.length; i++) if(routes[i].pathId === mid.route) rt = routes[i];
    if(!rt) return null;
    var halfW = ((rt.params && rt.params.widthM) || 3) / 2;
    //Find the arc position again, then step across the frame's right vector.
    var bestD = Infinity, at = 0, f;
    for(var s = 0; s <= rt.solve.length; s += Math.max(0.5, rt.solve.length / 400)){
      f = PS.frameAt(rt.solve, s);
      var d = Math.hypot(x - f.x, z - f.z);
      if(d < bestD){ bestD = d; at = s; }
    }
    f = PS.frameAt(rt.solve, at);
    var rows = [];
    for(var lat = -halfW - 0.5; lat <= halfW + 0.5 + 1e-9; lat += halfW / 4){
      var r = ALand.debug.roadClearance(f.x + f.rightX * lat, f.z + f.rightZ * lat, director);
      if(r) rows.push({ lat: +lat.toFixed(2), roadCover: r.roadCover, pokeWorst: r.pokeWorst,
                        margin: r.margin, verdict: r.margin >= 0 ? 'clear' : 'DIRT' });
    }
    if(console.table) console.table(rows); else console.log(rows);
    console.log('[a-land] lateral sweep across ' + mid.route + ' at s=' + at.toFixed(1) +
      '. `margin` going negative toward |lat| = half-width is the paint feathering a deeper ' +
      'material in under the road\'s edge.');
    return rows;
  };

  ALand.runtime.director.NavmeshRuntime = NavmeshRuntime;
  if(typeof module !== 'undefined' && module.exports) module.exports = NavmeshRuntime;
})();
