//terrain/NavmeshBake — bake the avatar-facing TRACTION FIELD: where a body can walk,
//where it wades or must swim, where it slides and which way, how deep it sinks, and
//what the painted overrides say. NOT a go/no-go mask: steep ground is low-traction
//ground, and a body that strays onto it slides downhill until the slide law says it
//rests — that emergent physics IS the out-of-bounds recovery (no teleports). BLOCKED
//is reserved for painted no-go and solid walls.
//
//All laws live in core/movement.js (traction/slideAccelG/sinkFor) — ONE implementation
//shared with the runtime queries, which derive the identical values live wherever a
//baked tile is missing. The derivation recipe here is quoted verbatim by navmesh.json
//(`law`) and the a-land-avatar-contract doc; change it there when you change it here.
//
//Zone enum + flag bits (packed into one byte at tile export: zone | flags):
//  zone   0 WALK  1 WADE  2 SWIM  3 BLOCKED  4 DEEPSINK      (bits 0-2)
//  flags  8 PAINTED  16 PATH  32 STAIRS  64 DECK_ABOVE        (bits 3-6)
//
//Everything is expressed against params.refProfile (movement.REFERENCE by default);
//runtime queries rescale per-avatar (sink by ground pressure, wade/swim by height,
//step-up by profile) using the raw movement params they resolve themselves.
//
//PURE COMPUTE, worker-safe, Node-testable: typed arrays in/out, no DOM. Requires
//core/movement.js loaded into the same namespace.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){

  var ZONE = { WALK: 0, WADE: 1, SWIM: 2, BLOCKED: 3, DEEPSINK: 4 };
  //OBJECT: a solid placed object stands through this cell (step 7). A FLAG, not the BLOCKED zone: see there.
  var FLAG = { PAINTED: 8, PATH: 16, STAIRS: 32, DECK_ABOVE: 64, OBJECT: 128 };
  //Painted-walkable surrogate friction: a carved stair/via ferrata face rests to ~75°.
  var WALK_PAINT_MU = Math.tan(75 * Math.PI / 180);
  //Path roadbeds read as engineered surface regardless of the material under them.
  var PATH_MU = 0.9;
  //Wading counts from ankle depth; shallower is just wet ground.
  var MIN_WADE_DEPTH = 0.02;

  //Bilinear over a cell-centred n×m field (the BakeInputAssembler convention:
  //cell (i,j) centre at ((i+0.5)/w·worldX, (j+0.5)/h·worldZ)).
  function bilin(field, w, h, wx, wz, worldX, worldZ){
    var fx = wx / worldX * w - 0.5, fz = wz / worldZ * h - 0.5;
    if(fx < 0) fx = 0; else if(fx > w - 1) fx = w - 1;
    if(fz < 0) fz = 0; else if(fz > h - 1) fz = h - 1;
    var x0 = fx | 0, z0 = fz | 0;
    var x1 = x0 < w - 1 ? x0 + 1 : x0, z1 = z0 < h - 1 ? z0 + 1 : z0;
    var tx = fx - x0, tz = fz - z0;
    return field[z0 * w + x0] * (1 - tx) * (1 - tz) + field[z0 * w + x1] * tx * (1 - tz)
         + field[z1 * w + x0] * (1 - tx) * tz       + field[z1 * w + x1] * tx * tz;
  }

  ALand.runtime.terrain.NavmeshBake = {

    VERSION: 1,
    ZONE: ZONE,
    FLAG: FLAG,

    //opts:
    //  grid,w,h              Float32Array n×n normalized heights (BakeInputAssembler) — w===h
    //  worldX, worldZ        world size (m)
    //  verticalRange         [lo, hi] world-Y metres
    //  movementGrid          sampleMovementGrid output (movement params pre-flattened)
    //  paint                 { walk, block, sinkM } Float32Array w×h each (folded strokes,
    //                        sinkM in metres) | null — MUST be at bake resolution
    //  water                 { w, h, level, depth } WaterSolve-shaped fields (depth m) | null
    //  pathGrids             { cover, y, state } w×h (cover [0,1]; y roadbed worldY where
    //                        cover>0; state 1 surface 2 stairs 3 bridge) | null
    //  objects               [{ x,z,y,yaw,sx,sy,sz }] solid blockers, WORLD units, y = bottom
    //                        (caller filters to occlusion 'solid'; foliage never blocks)
    //  spawns                [{ id, x, z, kind, label }] markers (validated here)
    //  params                { refProfile } (movement.REFERENCE default)
    //  onProgress            fn(frac, phase) | null
    run: function(opts){
      var MV = ALand.core && ALand.core.movement;
      if(!MV) throw new Error('NavmeshBake requires core/movement.js');
      var n = opts.w | 0;
      if(!opts.grid || !n || opts.h !== n) throw new Error('NavmeshBake: grid must be square');
      var grid = opts.grid, worldX = +opts.worldX, worldZ = +opts.worldZ;
      var vr = opts.verticalRange || [0, 1], vScale = (vr[1] - vr[0]) || 1;
      var mg = opts.movementGrid, paint = opts.paint || null, water = opts.water || null;
      var pg = opts.pathGrids || null;
      var params = opts.params || {};
      var ref = params.refProfile || MV.REFERENCE;
      var progress = opts.onProgress || function(){};

      var cellMX = worldX / n, cellMZ = worldZ / n;
      var N = n * n;
      var traction = new Float32Array(N), slideMag = new Float32Array(N);
      var slideX = new Float32Array(N), slideZ = new Float32Array(N);
      var sinkM = new Float32Array(N);
      var zone = new Uint8Array(N), flags = new Uint8Array(N);

      var swimDepth = MV.swimDepthFor(ref);
      var bogDepth = 0.12 * ref.heightM;          //sink past mid-shin (~21 cm on the
                                                  //reference body) = a bog: the gait is
                                                  //gone even though the ground holds you
      var sinkStruct = { sinkDepthM: 0, maxSinkM: 0 };   //reused per cell (no allocs)
      var mn = mg ? mg.n : 0;

      for(var cz = 0; cz < n; cz++){
        if((cz & 63) === 0) progress(cz / n * 0.85, 'field');
        var wz = (cz + 0.5) / n * worldZ;
        for(var cx = 0; cx < n; cx++){
          var i = cz * n + cx;
          var wx = (cx + 0.5) / n * worldX;

          //── 1: slope from central differences on the height grid (metres/metre) ──
          var xm = cx > 0 ? i - 1 : i, xp = cx < n - 1 ? i + 1 : i;
          var zm = cz > 0 ? i - n : i, zp = cz < n - 1 ? i + n : i;
          var dhdx = (grid[xp] - grid[xm]) * vScale / ((xp - xm) * cellMX);
          var dhdz = (grid[zp] - grid[zm]) * vScale / (((zp - zm) / n) * cellMZ);

          //── path roadbed: where a route covers this cell, ITS profile is the walk
          //surface (stairs terraced near-flat, carved grades capped) ──
          var onPath = false, pathState = 0;
          if(pg && pg.cover[i] > 0.5){
            onPath = pg.state[i] !== 3;            //a bridge DECK is elevated, not ground
            pathState = pg.state[i];
            if(onPath){
              var pxm = (cx > 0 && pg.cover[i - 1] > 0.5) ? pg.y[i - 1] : pg.y[i];
              var pxp = (cx < n - 1 && pg.cover[i + 1] > 0.5) ? pg.y[i + 1] : pg.y[i];
              var pzm = (cz > 0 && pg.cover[i - n] > 0.5) ? pg.y[i - n] : pg.y[i];
              var pzp = (cz < n - 1 && pg.cover[i + n] > 0.5) ? pg.y[i + n] : pg.y[i];
              dhdx = (pxp - pxm) / (2 * cellMX);
              dhdz = (pzp - pzm) / (2 * cellMZ);
              flags[i] |= FLAG.PATH;
              if(pathState === 2) flags[i] |= FLAG.STAIRS;
            } else {
              flags[i] |= FLAG.DECK_ABOVE;
            }
          }

          //⚠ STAIRS ARE THEIR TREADS (David, 2026-11-29: "I still go sliding off the painted steps").
          //The solver terraces a stairs span into Step Rise treads, but its profile is stored at
          //~2 m samples and a tread on stairs-steep ground is a few decimetres long — so every
          //reader in between (this grid, frameAt, the carve) sees a straight line at the AVERAGE
          //slope: 50°+ on exactly the ground stairs exist to climb, and the body slid down it.
          //A stair is climbed tread by tread, each one flat: no slope for traction or slide.
          var tanT = (onPath && pathState === 2) ? 0 : Math.sqrt(dhdx * dhdx + dhdz * dhdz);

          //── 2: material movement under the cell ──
          var muS, muK, mSink, mMaxSink;
          if(mg){
            muS = bilin(mg.muS, mn, mn, wx, wz, worldX, worldZ);
            muK = bilin(mg.muK, mn, mn, wx, wz, worldX, worldZ);
            mSink = bilin(mg.sink, mn, mn, wx, wz, worldX, worldZ);
            mMaxSink = bilin(mg.maxSink, mn, mn, wx, wz, worldX, worldZ);
          } else {
            var dflt = MV.TABLE['default'];
            muS = dflt.staticFriction; muK = dflt.kineticFriction;
            mSink = dflt.sinkDepthM; mMaxSink = dflt.maxSinkM;
          }
          if(muK > muS) muK = muS;
          //A ROAD IS ITS OWN GROUND (David, 2026-11-26): a cobbled street over a bog sank like the
          //bog and took its prints. Where the route that owns this cell names a footing (its strip
          //material's movement — PathNav.rasterizeGrids `sink`/`maxSink`, NaN where it names
          //none), the foot meets the road. Friction stays the terrain's floored at PATH_MU below,
          //exactly as before; only how far you sink changes. Paint below still wins.
          if(onPath && pg.sink && pg.sink[i] === pg.sink[i]){
            mSink = pg.sink[i];
            mMaxSink = (pg.maxSink && pg.maxSink[i] === pg.maxSink[i]) ? pg.maxSink[i] : mSink;
          }

          //── painted overrides ──
          var blockW = 0, paintSink = 0;
          if(paint){
            var walkW = paint.walk[i];
            blockW = paint.block[i];
            paintSink = paint.sinkM[i];
            if(walkW > 0){
              muS = muS * (1 - walkW) + WALK_PAINT_MU * walkW;
              muK = muK * (1 - walkW) + WALK_PAINT_MU * 0.8 * walkW;
              flags[i] |= FLAG.PAINTED;
            }
            if(blockW > 0 || paintSink > 0) flags[i] |= FLAG.PAINTED;
          }
          if(onPath){ if(muS < PATH_MU) muS = PATH_MU; if(muK < PATH_MU * 0.8) muK = PATH_MU * 0.8; }

          //── 3: water zones (reference profile; runtime rescales per avatar) ──
          var depth = 0;
          if(water) depth = bilin(water.depth, water.w, water.h, wx, wz, worldX, worldZ);
          if(depth >= swimDepth){
            zone[i] = ZONE.SWIM;
            //Feet don't reach bottom: no traction, no slide (buoyant), sink moot.
            traction[i] = 0;
            continue;
          }
          if(depth > MIN_WADE_DEPTH){
            zone[i] = ZONE.WADE;
            var unload = 1 - 0.5 * (depth / swimDepth);   //buoyancy unloads the feet
            muS *= unload; muK *= unload;
          }

          //── 4: sink at the reference body ──
          sinkStruct.sinkDepthM = mSink; sinkStruct.maxSinkM = mMaxSink;
          var sk = MV.sinkFor(sinkStruct, ref);
          if(paintSink > sk) sk = paintSink;
          sinkM[i] = sk;

          //── 5: traction + slide (THE laws — movement.js is the one implementation) ──
          var tr = MV.traction(tanT, muS);
          var sl = MV.slideAccelG(tanT, muK);

          //── 6: painted block wins over everything ──
          if(blockW >= 0.5){
            zone[i] = ZONE.BLOCKED;
            traction[i] = 0;
            continue;
          }
          traction[i] = tr * (1 - blockW);

          if(sl > 0 && tanT > 1e-9){
            slideMag[i] = sl;
            slideX[i] = -dhdx / tanT * sl;
            slideZ[i] = -dhdz / tanT * sl;
          }

          if(zone[i] === ZONE.WALK && sk > bogDepth && tr > 0) zone[i] = ZONE.DEEPSINK;
        }
      }

      //── 7: solid objects mark the cells they stand through ──
      //A box obstructs a body on the ground when its slab overlaps the body's torso:
      //bottom below head height AND top above what the reference body can step over.
      //(Roof/deck WALKING is the surface-extraction pass — a later phase; here a house
      //is simply a wall.) Cells are tested against the yaw-rotated XZ footprint.
      //
      //THE CELL IS FLAGGED OBJECT, NOT ZONED BLOCKED (2026-11-09). A cell is metres wide (the
      //bake is ~1024 cells across the world) and a body reads it whole, so a BLOCKED cell walled
      //off everything up to half a cell past the object's real edge: a trunk or a rock that
      //happened to cover a cell's centre stood inside an invisible square wall, "a few feet
      //away" from it, different for every object. The placed objects' own shapes already stop a
      //body exactly (ObjectPhysics / ObjectColliders through resolveBody), which is why those
      //exist. So the zone stays what the ground makes it, and FLAG.OBJECT records the coarse
      //occupancy for whatever wants it (a spawn is not valid inside an object; a planner can
      //treat the cell as taken). opts.objectsBlock: true restores the old zoning.
      progress(0.85, 'objects');
      var objects = opts.objects || [];
      for(var o = 0; o < objects.length; o++){
        var box = objects[o];
        if(!(box.sx > 0 && box.sz > 0 && box.sy > 0)) continue;
        var hx = box.sx / 2, hz = box.sz / 2;
        var c = Math.cos(box.yaw || 0), s = Math.sin(box.yaw || 0);   //world->local: the inverse of the instancer's Ry(yaw)
        var r = Math.sqrt(hx * hx + hz * hz);
        var cx0 = Math.max(0, Math.floor((box.x - r) / cellMX - 0.5));
        var cx1 = Math.min(n - 1, Math.ceil((box.x + r) / cellMX - 0.5));
        var cz0 = Math.max(0, Math.floor((box.z - r) / cellMZ - 0.5));
        var cz1 = Math.min(n - 1, Math.ceil((box.z + r) / cellMZ - 0.5));
        for(var bz = cz0; bz <= cz1; bz++){
          for(var bx = cx0; bx <= cx1; bx++){
            var px = (bx + 0.5) * cellMX - box.x, pz = (bz + 0.5) * cellMZ - box.z;
            var lx = px * c - pz * s, lz = px * s + pz * c;
            if(lx < -hx || lx > hx || lz < -hz || lz > hz) continue;
            var bi = bz * n + bx;
            var ground = vr[0] + grid[bi] * vScale;
            var bottom = (box.y != null) ? box.y : ground;
            if(bottom < ground + ref.heightM && bottom + box.sy > ground + ref.stepUpM){
              flags[bi] |= FLAG.OBJECT;
              if(opts.objectsBlock){
                zone[bi] = ZONE.BLOCKED;
                traction[bi] = 0; slideMag[bi] = 0; slideX[bi] = 0; slideZ[bi] = 0;
              }
            }
          }
        }
      }

      //── 7b: walkable surfaces ABOVE the ground (multi-level: roofs, decks) ──
      progress(0.9, 'surfaces');
      var surfaces = _extractSurfaces(opts, grid, n, worldX, worldZ, vr, vScale, ref, flags);

      //── 8: spawn markers, validated against the finished field ──
      var spawns = [];
      var spawnsIn = opts.spawns || [];
      for(var sp = 0; sp < spawnsIn.length; sp++){
        var m = spawnsIn[sp];
        var scx = Math.max(0, Math.min(n - 1, Math.floor(m.x / cellMX)));
        var scz = Math.max(0, Math.min(n - 1, Math.floor(m.z / cellMZ)));
        var si = scz * n + scx;
        spawns.push({
          id: m.id, x: m.x, z: m.z,
          y: vr[0] + grid[si] * vScale,
          kind: m.kind || 'spawn', label: m.label || '',
          valid: zone[si] === ZONE.WALK && traction[si] >= 0.3 && !(flags[si] & FLAG.OBJECT)
        });
      }

      //── stats ──
      var counts = [0, 0, 0, 0, 0], noGrip = 0;
      for(var q = 0; q < N; q++){
        counts[zone[q]]++;
        //"Walkable" is the zone; whether feet HOLD there is traction. Report the
        //no-grip fraction separately so "100% walkable" can't hide a mountain range.
        if(zone[q] === ZONE.WALK && traction[q] <= 0.01) noGrip++;
      }
      progress(1, 'done');

      return {
        version: this.VERSION,
        n: n, worldX: worldX, worldZ: worldZ, verticalRange: [vr[0], vr[1]],
        refProfile: { massKg: ref.massKg, heightM: ref.heightM, footAreaM2: ref.footAreaM2,
                      footLenM: ref.footLenM, footWidthM: ref.footWidthM,
                      stepUpM: ref.stepUpM, capsuleRadiusM: ref.capsuleRadiusM },
        traction: traction, slideMag: slideMag, slideX: slideX, slideZ: slideZ,
        sinkM: sinkM, zone: zone, flags: flags,
        surfaces: surfaces,
        spawns: spawns,
        stats: {
          walkableFrac: counts[ZONE.WALK] / N, wadeFrac: counts[ZONE.WADE] / N,
          swimFrac: counts[ZONE.SWIM] / N, blockedFrac: counts[ZONE.BLOCKED] / N,
          deepsinkFrac: counts[ZONE.DEEPSINK] / N, noGripFrac: noGrip / N,
          surfaceCount: surfaces.length,
          edgeCount: surfaces.reduce(function(a, s){ return a + s.edges.length; }, 0)
        }
      };
    },

    //Pre-sample the painted-surface movement into transferable grids (Worker runs read
    //no live tile caches — the SoundProbeBake.sampleAcousticGrid pattern). movementAt =
    //fn(wx,wz) → resolved movement struct (director.getMovementAt) | null → defaults.
    sampleMovementGrid: function(movementAt, n, worldX, worldZ){
      var MV = ALand.core && ALand.core.movement;
      if(!MV) throw new Error('NavmeshBake requires core/movement.js');
      n = n | 0; if(n < 2) n = 2;
      var N = n * n;
      var g = {
        n: n,
        muS: new Float32Array(N), muK: new Float32Array(N),
        sink: new Float32Array(N), maxSink: new Float32Array(N),
        drag: new Float32Array(N), suction: new Float32Array(N),
        rest: new Float32Array(N), squish: new Float32Array(N),
        rebound: new Float32Array(N), wet: new Float32Array(N), soil: new Float32Array(N),
        tag: new Uint8Array(N), tagNames: []
      };
      var tagIdx = {};
      var fn = typeof movementAt === 'function' ? movementAt : null;
      var dflt = MV.TABLE['default'];
      for(var cz = 0; cz < n; cz++){
        for(var cx = 0; cx < n; cx++){
          var m = fn ? fn((cx + 0.5) / n * worldX, (cz + 0.5) / n * worldZ) : null;
          if(!m) m = dflt;
          var i = cz * n + cx;
          g.muS[i] = m.staticFriction; g.muK[i] = m.kineticFriction;
          g.sink[i] = m.sinkDepthM; g.maxSink[i] = m.maxSinkM;
          g.drag[i] = m.drag; g.suction[i] = m.suction;
          g.rest[i] = m.restitution; g.squish[i] = m.squish;
          g.rebound[i] = m.reboundTimeS; g.wet[i] = m.wetnessRate; g.soil[i] = m.soilingRate;
          var tag = m.animTag || 'default';
          if(tagIdx[tag] == null){ tagIdx[tag] = g.tagNames.length; g.tagNames.push(tag); }
          g.tag[i] = tagIdx[tag];
        }
      }
      return g;
    }
  };

  //── walkable-surface extraction (the multi-level pass) ─────────────────────────────
  //Three producers, one patch shape: an axis-aligned local height grid with NaN holes.
  //  objectTop      walkable:'top' boxes — the box's flat top inside its yaw-rotated
  //                 footprint (platforms, flat roofs)
  //  colliderPatch  pre-filtered upward-face triangle soups (pitched roofs) — top-most
  //                 y per cell (opts.surfaceSoups, extracted in-editor where collider
  //                 scenes live)
  //  bridgeDeck     route bridge chords (opts.decks) — a widthM ribbon lerping y0→y1
  //Stair treads are deliberately NOT patches: stairs terrace the roadbed PROFILE, so
  //they are ground and the pathGrids pass already owns them (STAIRS flag).
  //
  //After rasterizing: cells hovering < 0.3 m over the terrain are trimmed (the terrain
  //owns them — avoids duplicate levels at ramps/abutments), DECK_ABOVE flags the ground
  //beneath real elevation, and border cells emit EDGE runs {x0,z0,x1,z1, dropM,
  //landingY, climbable} — the future-parkour annotations, no behavior attached.
  var SURF_CELL_BOX = 0.5, SURF_CELL_SOUP = 0.25, SURF_MAX_DIM = 256;
  var SURF_TRIM_M = 0.3, EDGE_MIN_DROP_M = 0.4, EDGE_MERGE_TOL_M = 0.25;

  function _patchAlloc(minX, minZ, maxX, maxZ, cellS){
    var spanX = maxX - minX, spanZ = maxZ - minZ;
    if(!(spanX > 0 && spanZ > 0)) return null;
    var w = Math.ceil(spanX / cellS) + 1, h = Math.ceil(spanZ / cellS) + 1;
    if(w > SURF_MAX_DIM || h > SURF_MAX_DIM){
      var k = Math.max(w, h) / SURF_MAX_DIM;
      cellS *= k;
      w = Math.ceil(spanX / cellS) + 1; h = Math.ceil(spanZ / cellS) + 1;
    }
    var y = new Float32Array(w * h);
    for(var i = 0; i < y.length; i++) y[i] = NaN;
    return { originX: minX, originZ: minZ, spanX: (w - 1) * cellS, spanZ: (h - 1) * cellS,
             w: w, h: h, cellS: cellS, y: y };
  }

  function _terrainYAt(grid, n, worldX, worldZ, vr, vScale, wx, wz){
    var fx = wx / worldX * n - 0.5, fz = wz / worldZ * n - 0.5;
    if(fx < 0) fx = 0; else if(fx > n - 1) fx = n - 1;
    if(fz < 0) fz = 0; else if(fz > n - 1) fz = n - 1;
    var x0 = fx | 0, z0 = fz | 0;
    var x1 = x0 < n - 1 ? x0 + 1 : x0, z1 = z0 < n - 1 ? z0 + 1 : z0;
    var tx = fx - x0, tz = fz - z0;
    var raw = grid[z0 * n + x0] * (1 - tx) * (1 - tz) + grid[z0 * n + x1] * tx * (1 - tz)
            + grid[z1 * n + x0] * (1 - tx) * tz       + grid[z1 * n + x1] * tx * tz;
    return vr[0] + raw * vScale;
  }

  function _extractSurfaces(opts, grid, n, worldX, worldZ, vr, vScale, ref, flags){
    var out = [];
    var o, p, i;

    //── objectTop patches ──
    var objects = opts.objects || [];
    for(o = 0; o < objects.length; o++){
      var box = objects[o];
      if(box.walkable !== 'top' || !(box.sy > 0)) continue;
      var hx = box.sx / 2, hz = box.sz / 2;
      var r = Math.sqrt(hx * hx + hz * hz);
      p = _patchAlloc(box.x - r, box.z - r, box.x + r, box.z + r, SURF_CELL_BOX);
      if(!p) continue;
      var c = Math.cos(box.yaw || 0), s = Math.sin(box.yaw || 0);   //world->local: the inverse of the instancer's Ry(yaw)
      var topY = (box.y != null ? box.y : _terrainYAt(grid, n, worldX, worldZ, vr, vScale, box.x, box.z)) + box.sy;
      for(var pz = 0; pz < p.h; pz++){
        for(var px = 0; px < p.w; px++){
          var wx = p.originX + px * p.cellS, wz = p.originZ + pz * p.cellS;
          var dx = wx - box.x, dz = wz - box.z;
          var lx = dx * c - dz * s, lz = dx * s + dz * c;
          if(lx >= -hx && lx <= hx && lz >= -hz && lz <= hz) p.y[pz * p.w + px] = topY;
        }
      }
      p.id = 'top:' + (box.id != null ? box.id : o);
      p.kind = 'objectTop';
      p.tag = box.tag || 'default';
      out.push(p);
    }

    //── colliderPatch soups ── tris = Float32Array 9·k world-space (already filtered to
    //upward faces main-side); top-most y wins per cell.
    var soups = opts.surfaceSoups || [];
    for(o = 0; o < soups.length; o++){
      var soup = soups[o], tris = soup.tris;
      if(!tris || tris.length < 9) continue;
      var minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
      for(i = 0; i < tris.length; i += 3){
        if(tris[i] < minX) minX = tris[i]; if(tris[i] > maxX) maxX = tris[i];
        if(tris[i + 2] < minZ) minZ = tris[i + 2]; if(tris[i + 2] > maxZ) maxZ = tris[i + 2];
      }
      p = _patchAlloc(minX, minZ, maxX, maxZ, SURF_CELL_SOUP);
      if(!p) continue;
      for(i = 0; i + 8 < tris.length; i += 9){
        var ax = tris[i], ay = tris[i + 1], az = tris[i + 2];
        var bx = tris[i + 3], by = tris[i + 4], bz = tris[i + 5];
        var cx2 = tris[i + 6], cy2 = tris[i + 7], cz2 = tris[i + 8];
        var tminX = Math.min(ax, bx, cx2), tmaxX = Math.max(ax, bx, cx2);
        var tminZ = Math.min(az, bz, cz2), tmaxZ = Math.max(az, bz, cz2);
        var gx0 = Math.max(0, Math.floor((tminX - p.originX) / p.cellS));
        var gx1 = Math.min(p.w - 1, Math.ceil((tmaxX - p.originX) / p.cellS));
        var gz0 = Math.max(0, Math.floor((tminZ - p.originZ) / p.cellS));
        var gz1 = Math.min(p.h - 1, Math.ceil((tmaxZ - p.originZ) / p.cellS));
        //2D barycentric over the covered cells.
        var d = (bz - cz2) * (ax - cx2) + (cx2 - bx) * (az - cz2);
        if(Math.abs(d) < 1e-12) continue;
        for(var gz = gz0; gz <= gz1; gz++){
          for(var gx = gx0; gx <= gx1; gx++){
            var qx = p.originX + gx * p.cellS, qz = p.originZ + gz * p.cellS;
            var w0 = ((bz - cz2) * (qx - cx2) + (cx2 - bx) * (qz - cz2)) / d;
            var w1 = ((cz2 - az) * (qx - cx2) + (ax - cx2) * (qz - cz2)) / d;
            var w2 = 1 - w0 - w1;
            if(w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) continue;
            var y = w0 * ay + w1 * by + w2 * cy2;
            var gi = gz * p.w + gx;
            if(!(p.y[gi] >= y)) p.y[gi] = y;    //NaN-safe max (top-most face wins)
          }
        }
      }
      p.id = 'hull:' + (soup.id != null ? soup.id : o);
      p.kind = 'colliderPatch';
      p.tag = soup.tag || 'default';
      out.push(p);
    }

    //── bridgeDeck ribbons ──
    var decks = opts.decks || [];
    for(o = 0; o < decks.length; o++){
      var dk = decks[o];
      var ddx = dk.x1 - dk.x0, ddz = dk.z1 - dk.z0;
      var len = Math.sqrt(ddx * ddx + ddz * ddz);
      if(!(len > 0.01)) continue;
      var ux = ddx / len, uz = ddz / len;
      var halfW = (dk.widthM || 3) / 2;
      p = _patchAlloc(Math.min(dk.x0, dk.x1) - halfW, Math.min(dk.z0, dk.z1) - halfW,
                      Math.max(dk.x0, dk.x1) + halfW, Math.max(dk.z0, dk.z1) + halfW, SURF_CELL_BOX);
      if(!p) continue;
      for(var dz2 = 0; dz2 < p.h; dz2++){
        for(var dx2 = 0; dx2 < p.w; dx2++){
          var wx2 = p.originX + dx2 * p.cellS, wz2 = p.originZ + dz2 * p.cellS;
          var t = ((wx2 - dk.x0) * ux + (wz2 - dk.z0) * uz);
          if(t < 0 || t > len) continue;
          var lat = Math.abs((wx2 - dk.x0) * -uz + (wz2 - dk.z0) * ux);
          if(lat > halfW) continue;
          p.y[dz2 * p.w + dx2] = dk.y0 + (dk.y1 - dk.y0) * (t / len);
        }
      }
      p.id = 'deck:' + (dk.id != null ? dk.id : o);
      p.kind = 'bridgeDeck';
      p.tag = dk.tag || 'wood';
      //Carry the route's footing bits onto the patch. Without these a raised road reads as
      //a bare object surface and loses the engineered-footing exemption every path cell on
      //the GROUND already gets — the capsule would tumble off a sidewalk it walks calmly
      //along the moment the sidewalk stands on an embankment. Chords with no state at all
      //(an object deck, not a route) keep flags 0, as before.
      p.flags = dk.state ? (FLAG.PATH | (dk.state === 'stairs' ? FLAG.STAIRS : 0)) : 0;
      out.push(p);
    }

    //── trim near-ground cells, flag the ground below, emit edges ──
    var cellMX = worldX / n, cellMZ = worldZ / n;
    for(o = 0; o < out.length; o++){
      p = out[o];
      var groundY = new Float32Array(p.w * p.h);
      for(var ez = 0; ez < p.h; ez++){
        for(var ex = 0; ex < p.w; ex++){
          var ei = ez * p.w + ex;
          if(p.y[ei] !== p.y[ei]) continue;
          var ewx = p.originX + ex * (p.spanX / (p.w - 1)), ewz = p.originZ + ez * (p.spanZ / (p.h - 1));
          var gY = _terrainYAt(grid, n, worldX, worldZ, vr, vScale, ewx, ewz);
          groundY[ei] = gY;
          if(p.y[ei] - gY < SURF_TRIM_M){ p.y[ei] = NaN; continue; }   //terrain owns it
          if(flags && p.y[ei] - gY > ref.stepUpM){
            var fcx = Math.max(0, Math.min(n - 1, Math.floor(ewx / cellMX)));
            var fcz = Math.max(0, Math.min(n - 1, Math.floor(ewz / cellMZ)));
            flags[fcz * n + fcx] |= FLAG.DECK_ABOVE;
          }
        }
      }
      p.edges = _patchEdges(p, groundY, ref);
      p.traction = 1;                            //engineered footing; tag carries feel
      if(p.flags == null) p.flags = 0;
      delete p.cellS;                            //spanX/spanZ + w/h encode it
    }

    //── drop internal seams ── segmented decks (and any two abutting patches) put a
    //patch border where the walkable level CONTINUES on the neighbouring patch. An
    //"edge" whose run is covered by another patch at the lip height is a seam, not a
    //drop — no annotation, no overlay line.
    function _patchYNear(q, wx, wz){
      var csx = q.spanX / (q.w - 1), csz = q.spanZ / (q.h - 1);
      var gx = Math.round((wx - q.originX) / csx), gz = Math.round((wz - q.originZ) / csz);
      if(gx < 0 || gz < 0 || gx >= q.w || gz >= q.h) return NaN;
      return q.y[gz * q.w + gx];
    }
    for(o = 0; o < out.length; o++){
      p = out[o];
      if(!p.edges || !p.edges.length) continue;
      var self = o;
      p.edges = p.edges.filter(function(ed){
        var lipY = ed.landingY + ed.dropM;
        var mx = (ed.x0 + ed.x1) / 2, mz = (ed.z0 + ed.z1) / 2;
        for(var q2 = 0; q2 < out.length; q2++){
          if(q2 === self) continue;
          var qy = _patchYNear(out[q2], mx, mz);
          if(qy === qy && Math.abs(qy - lipY) < 0.35) return false;
        }
        return true;
      });
    }
    return out;
  }

  //Border-cell edge runs: a valid cell with a missing 4-neighbour is edge; consecutive
  //edge cells along a row (then the leftovers along columns) with similar drop merge
  //into one straight annotated run.
  function _patchEdges(p, groundY, ref){
    var edges = [], w = p.w, h = p.h;
    var cellS = p.spanX / (w - 1);
    var isEdge = new Uint8Array(w * h), drop = new Float32Array(w * h);
    var x, z, i;
    for(z = 0; z < h; z++){
      for(x = 0; x < w; x++){
        i = z * w + x;
        if(p.y[i] !== p.y[i]) continue;
        var open = x === 0 || x === w - 1 || z === 0 || z === h - 1
          || p.y[i - 1] !== p.y[i - 1] || p.y[i + 1] !== p.y[i + 1]
          || p.y[i - w] !== p.y[i - w] || p.y[i + w] !== p.y[i + w];
        if(!open) continue;
        var d = p.y[i] - groundY[i];
        if(d < EDGE_MIN_DROP_M) continue;       //a step, not an edge
        isEdge[i] = 1; drop[i] = d;
      }
    }
    var used = new Uint8Array(w * h);
    function emit(x0, z0, x1, z1, dSum, count){
      var dropM = dSum / count;
      edges.push({
        x0: p.originX + x0 * cellS, z0: p.originZ + z0 * cellS,
        x1: p.originX + x1 * cellS, z1: p.originZ + z1 * cellS,
        dropM: Math.round(dropM * 100) / 100,
        landingY: Math.round((p.y[z0 * w + x0] - dropM) * 100) / 100,
        climbable: dropM <= 1.2 * ref.heightM
      });
    }
    //Row runs.
    for(z = 0; z < h; z++){
      var runS = -1, dSum = 0, cnt = 0, runDrop = 0;
      for(x = 0; x <= w; x++){
        i = z * w + x;
        var ok = x < w && isEdge[i] && (runS < 0 || Math.abs(drop[i] - runDrop) <= EDGE_MERGE_TOL_M);
        if(ok){
          if(runS < 0){ runS = x; runDrop = drop[i]; }
          dSum += drop[i]; cnt++; used[i] = 1;
        } else if(runS >= 0){
          if(cnt >= 2) emit(runS, z, x - 1, z, dSum, cnt);
          else used[z * w + runS] = 0;          //singleton: give the column pass a shot
          runS = -1; dSum = 0; cnt = 0;
          if(x < w && isEdge[i]){ runS = x; runDrop = drop[i]; dSum = drop[i]; cnt = 1; used[i] = 1; }
        }
      }
    }
    //Column runs over what rows didn't claim (singletons included).
    for(x = 0; x < w; x++){
      var cS = -1, cSum = 0, cCnt = 0, cDrop = 0;
      for(z = 0; z <= h; z++){
        i = z * w + x;
        var ok2 = z < h && isEdge[i] && !used[i] && (cS < 0 || Math.abs(drop[i] - cDrop) <= EDGE_MERGE_TOL_M);
        if(ok2){
          if(cS < 0){ cS = z; cDrop = drop[i]; }
          cSum += drop[i]; cCnt++;
        } else if(cS >= 0){
          emit(x, cS, x, z - 1, cSum, cCnt);
          cS = -1; cSum = 0; cCnt = 0;
          if(z < h && isEdge[i] && !used[i]){ cS = z; cDrop = drop[i]; cSum = drop[i]; cCnt = 1; }
        }
      }
    }
    return edges;
  }

  if(typeof module !== 'undefined' && module.exports) module.exports = ALand.runtime.terrain.NavmeshBake;
})();
