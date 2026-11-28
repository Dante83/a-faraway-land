//BrushEngine — the shared core every paint tool runs on.
//
//A tool kernel answers exactly one question: "given the brush weight and the
//surrounding terrain, what should this one pixel become?" The engine owns
//everything else, once, for all tools:
//
//  * footprint traversal — which cached tiles, across which LODs, and which
//    pixels within each, fall under the brush circle (reused from the proven
//    applyHeightBrush math);
//  * falloff — smoothstep brush weight, 1 at centre → 0 at the radius;
//  * snapshot — a pre-stroke, LOD-0-resolution read window over the brush bbox,
//    so neighbourhood tools (smooth) and aggregate tools (flatten) read a stable
//    source that this stroke's own writes can't bias;
//  * undo capture — before/after typed-array patches per affected tile, wrapped
//    in one composite command the editor pushes onto its history;
//  * propagation — texture.needsUpdate, save-dirty tracking (via the field), and
//    worldAuthority invalidation so subscribers see the change.
//
//Tools never touch tiles, textures, history, or the director. See the kernel
//contract in registry.js and the canonical example in raise.js.

ALand.runtime = ALand.runtime || {};
ALand.runtime.tools = ALand.runtime.tools || {};

//--- Brush amplitude: ABSOLUTE METRES on a log curve ------------------------
//
//Sculpting amplitude is denominated in METRES, never as a fraction of the world's
//vertical range. That distinction is the whole point: a fraction ties brush feel to
//world scale, so the same slider moved 4.4 m in a 220 m world and 400 m in a 20 km
//one, and no single setting could serve both. In metres, "raise 2 m" means 2 m
//everywhere — and a stroke stays valid if the storage envelope is ever re-encoded,
//because its metres do not depend on the denominator.
//
//The mapping is LOGARITHMIC because the useful range spans ~5 decades and the work
//is concentrated at the bottom: a linear slider puts every fine-detail value in its
//first pixel (the "too coarse at the low end" complaint). Log spreads 0.01 m … 500 m
//evenly, so the midpoint lands near 2 m where most sculpting happens.
ALand.runtime.tools.BRUSH_MIN_M = 0.01;
ALand.runtime.tools.BRUSH_MAX_M = 500;

//Slider position [0,1] → metres moved by one full-strength, full-falloff dab.
//Brush dab spacing (fraction of the brush DIAMETER travelled between dabs) and the sculpt
//amplitude boost spaced strokes carry so a drag builds about as fast as the old one-dab-per-
//pointermove did (that deposited ~20-60 hits per texel on a close-range drag; spacing gives
//~10). DAB_GAIN is frozen into each op at paint time, so tuning it never changes old strokes.
ALand.runtime.tools.DAB_SPACING = 0.1;
ALand.runtime.tools.DAB_GAIN = 3;

//How far one full-strength, full-falloff sculpt dab moves the ground, in metres: the strength
//slider's metres × the dab gain, CAPPED by the brush's own size so a dab can never stand steeper
//than MAX_DAB_SLOPE over its radius. Without the cap a 1 m brush at 60 % stamped ~36 m per dab —
//a forest of needles (Dante, fresh-happiness op #76). Normal brushes sit under the cap (the
//default 64 m brush caps at 16 m), so they're unchanged; tiny ones scale down with their size.
ALand.runtime.tools.MAX_DAB_SLOPE = 0.5;
ALand.runtime.tools.dabMetres = function(strength, dabGain, radius){
  var T = ALand.runtime.tools;
  var m = T.strengthToMetres(strength) * (dabGain || 1);
  if(radius > 0){ var cap = T.MAX_DAB_SLOPE * radius; if(m > cap) m = cap; }
  return m;
};

ALand.runtime.tools.strengthToMetres = function(strength){
  var T = ALand.runtime.tools;
  var s = (typeof strength === 'number' && isFinite(strength)) ? strength : 0.5;
  if(s < 0) s = 0; else if(s > 1) s = 1;
  return T.BRUSH_MIN_M * Math.pow(T.BRUSH_MAX_M / T.BRUSH_MIN_M, s);
};

//Inverse, for seeding the slider from a metres value (UI round-trip).
ALand.runtime.tools.metresToStrength = function(metres){
  var T = ALand.runtime.tools;
  var m = (typeof metres === 'number' && isFinite(metres) && metres > 0) ? metres : T.BRUSH_MIN_M;
  if(m < T.BRUSH_MIN_M) m = T.BRUSH_MIN_M; else if(m > T.BRUSH_MAX_M) m = T.BRUSH_MAX_M;
  return Math.log(m / T.BRUSH_MIN_M) / Math.log(T.BRUSH_MAX_M / T.BRUSH_MIN_M);
};

//Smoothstep brush weight for a squared distance inside a squared radius.
//Shared so tools and any external caller evaluate falloff identically.
ALand.runtime.tools.smoothstepFalloff = function(d2, radiusSq){
  if(d2 >= radiusSq) return 0;
  var t = 1 - d2 / radiusSq;
  return t * t * (3 - 2 * t);
};

//Brush-tip weight with a HARDNESS knob (0 = soft round, 1 = hard disc). The tip
//selected in the editor's Brush Tip picker resolves to a hardness here. hardness
//0 falls through to the original soft smoothstep (so every tool that doesn't pick
//a tip is byte-for-byte unchanged); above 0 it adds a flat core of normalized
//radius `hardness` and a smoothstep shoulder from there to the rim. (Imported /
//image-alpha tips are a later, separate path — see the brush-tip discussion.)
ALand.runtime.tools.brushFalloff = function(d2, radiusSq, hardness){
  if(d2 >= radiusSq) return 0;
  if(!(hardness > 0)) return ALand.runtime.tools.smoothstepFalloff(d2, radiusSq);
  var nd = Math.sqrt(d2 / radiusSq);     //normalized distance 0(centre)→1(rim)
  if(nd <= hardness) return 1;           //flat core
  var t = 1 - (nd - hardness) / (1 - hardness);
  return t * t * (3 - 2 * t);            //smoothstep shoulder → 0 at rim
};

//Procedural brush weight on NORMALIZED brush-local coords (nx,nz in [-1,1]), with a
//SQUARENESS knob (0 = round → 1 = square) on top of hardness. Squareness morphs the
//distance metric from Euclidean (a circle) toward Chebyshev (a square) by mixing the
//two, so intermediate values give a rounded square; hardness then shapes the falloff
//along that metric exactly as before. At squareness 0 this is identical to
//brushFalloff(nx²+nz², 1, hardness), so the round brush is unchanged.
//Normalized brush-local distance under the squareness metric: 0 at centre, 1 at the
//rim, in [-1,1] coords. squareness 0 = Euclidean (circle), 1 = Chebyshev (square),
//mixed in between (rounded square). The one place the brush footprint shape is
//defined — shared by the weight curve, the snapshot aggregate, and the 3D cursor.
ALand.runtime.tools.shapeNd = function(nx, nz, squareness){
  var eucl = Math.sqrt(nx * nx + nz * nz);             //round metric
  if(!(squareness > 0)) return eucl;
  var cheb = Math.abs(nx) > Math.abs(nz) ? Math.abs(nx) : Math.abs(nz);     //square metric
  return eucl + (cheb - eucl) * squareness;            //mix round → square
};

ALand.runtime.tools.proceduralWeightN = function(nx, nz, hardness, squareness){
  var nd = ALand.runtime.tools.shapeNd(nx, nz, squareness);
  if(nd >= 1) return 0;
  if(!(hardness > 0)){ var ts = 1 - nd * nd; return ts * ts * (3 - 2 * ts); }  //soft (squared, matches brushFalloff)
  if(nd <= hardness) return 1;                          //flat core
  var t = 1 - (nd - hardness) / (1 - hardness);
  return t * t * (3 - 2 * t);                           //smoothstep shoulder → 0 at rim
};

//Rasterize the brush's weight field into an RGBA byte buffer (an ImageData.data,
//or any Uint8ClampedArray/Uint8Array of length size*size*4). One truthful source
//for every brush preview, so the editor's panel swatch and the 3D on-terrain cursor
//can't drift from each other — or from what the brush actually paints.
//  opts.size     — square edge length in pixels (buffer must be size*size*4)
//  opts.hardness   — procedural hardness 0(soft)→1(hard), used when no tip
//  opts.squareness — procedural squareness 0(round)→1(square), used when no tip
//  opts.tip        — a decoded BrushTip (imported) or null/undefined (procedural)
//  opts.mode       — 'gray' (RGB=weight, A=255) or 'alpha' (RGB=255, A=weight); default 'gray'
ALand.runtime.tools.rasterizeBrushField = function(out, opts){
  var n = opts.size, tip = opts.tip || null, hardness = opts.hardness || 0;
  var squareness = opts.squareness || 0;
  var alphaMode = opts.mode === 'alpha';
  var rotation = opts.rotation || 0;
  var cosR = Math.cos(rotation), sinR = Math.sin(rotation);
  for(var y = 0; y < n; y++){
    for(var x = 0; x < n; x++){
      var nx = (x / (n - 1)) * 2 - 1, nz = (y / (n - 1)) * 2 - 1;
      var rx = nx * cosR - nz * sinR, rz = nx * sinR + nz * cosR;
      var w = tip ? tip.weight(rx, rz, 1)
                  : ALand.runtime.tools.proceduralWeightN(nx, nz, hardness, squareness);
      var v = (w < 0 ? 0 : w > 1 ? 1 : w) * 255 | 0;
      var j = (y * n + x) * 4;
      if(alphaMode){ out[j] = out[j+1] = out[j+2] = 255; out[j+3] = v; }
      else { out[j] = out[j+1] = out[j+2] = v; out[j+3] = 255; }
    }
  }
  return out;
};

//Unified per-pixel brush weight. If the stroke carries an IMPORTED tip (stroke.tip,
//a BrushTip), the weight is sampled from its image at this brush-local offset;
//otherwise it falls through to the procedural soft/hard falloff. One call site for
//both, so every tool kernel and the journal pass get imported tips for free.
ALand.runtime.tools.tipWeight = function(stroke, dx, dz, d2, radiusSq){
  if(stroke.tip){
    //Rotate the brush-local offset by this dab's tip rotation (cos/sin baked once
    //per stroke), so scatter brushes stamp at varied angles without per-pixel trig.
    var c = stroke._tipCos, s = stroke._tipSin;
    if(c === undefined){ c = 1; s = 0; }
    return stroke.tip.weight(dx * c - dz * s, dx * s + dz * c, stroke.radius);
  }
  return ALand.runtime.tools.proceduralWeightN(dx / stroke.radius, dz / stroke.radius, stroke.hardness, stroke.squareness);
};

ALand.runtime.tools.BrushEngine = function(director){
  this.director = director;
};

//Apply one brush stroke (one pointer-down / drag-step).
//  opts = { tool, field, worldX, worldZ, radius, strength, invert, params }
//    tool     : registered kernel object
//    field    : a Field adapter (HeightField / SplatField)
//    strength : NORMALIZED base strength [0,1] (NOT byte units)
//    invert   : truthy → sign = -1 (lower / subtract)
//    params   : tool-specific UI params, merged over tool.params defaults
//Returns a composite command { undo, redo, tilesTouched } or null if nothing
//changed / not ready / off-terrain.
ALand.runtime.tools.BrushEngine.prototype.applyStroke = function(opts){
  var director = this.director;
  if(!director._ready) return null;
  var tool = opts.tool, field = opts.field;
  if(!tool || !field) return null;
  var radius = opts.radius;
  if(!(radius > 0)) return null;

  var src = director.heightSource;
  var tileSize = src.tileSize;
  var tileMath = ALand.core.tileMath;
  var radiusSq = radius * radius;
  var worldX = opts.worldX, worldZ = opts.worldZ;

  //The stored-[0,1] decode envelope: metres per 1.0 of stored height.
  var enc = ALand.core.heightEncoding(director.mapJson);
  var encSpan = (enc[1] - enc[0]) || 1;

  //Amplitude for one full-strength, full-falloff dab, in STORED units.
  //
  //Derived live from the slider every time — deliberately NOT frozen into the op.
  //The metres are the authored truth; the stored value is just today's encoding of
  //them. So if the envelope is ever re-encoded (which rescales the base tiles to
  //preserve metres), this re-derives against the new span and the stroke still moves
  //the same real distance. That is what makes stroke ops envelope-invariant and
  //re-encode migration-free.
  //
  //Layer opacity scales the amplitude LINEARLY here, after the log map — folding it
  //into the slider position instead would move it along the curve (opacity 0.5 would
  //mean sqrt, not half).
  var opacity = (opts.opacity != null) ? opts.opacity : 1;
  //dabGain: the per-dab boost spaced strokes are painted with (see DAB_SPACING). Sculpt
  //amplitude only — mix tools (smooth/flatten) blend per hit and keep their feel.
  var amplitude = (ALand.runtime.tools.dabMetres(opts.strength, opts.dabGain, radius) / encSpan) * opacity;

  //REPLAY mode: the caller discards the returned command (op-log rebuild, live paint
  //preview). Tile data is written exactly as normal — only the undo bookkeeping is
  //skipped. Deliberately a CALLER property, not a kernel one: the same kernel is used
  //both live and in replay, and it's the caller who knows whether the command matters.
  var replay = !!opts.replay;

  //Merge tool defaults with caller-supplied params (caller wins).
  var params = {};
  if(tool.params) for(var dk in tool.params){ if(tool.params.hasOwnProperty(dk)) params[dk] = tool.params[dk]; }
  if(opts.params) for(var pk in opts.params){ if(opts.params.hasOwnProperty(pk)) params[pk] = opts.params[pk]; }

  //--- Pre-stroke LOD-0 snapshot window over the brush bbox -------------------
  //Only built when something actually reads it. Two readers:
  //  • kernels that declare needsSnapshot (smooth/erode/ridge/flatten — they sample
  //    neighbours from the frozen pre-stroke state rather than live tiles);
  //  • the height path unconditionally, because _recordJournalLod0 calls snapshot.sample
  //    for LOD-0 tiles that aren't streamed. That clause is load-bearing: it keeps the
  //    whole terrain path bit-identical regardless of which kernel is running.
  //Everything else — notably the COVER kernel every texture-coverage replay uses — never
  //touches it, and building it is not cheap: gridW² cells each walking fine→coarse through
  //worldToTile, which for a radius-32 dab is ~25k object allocations PER DAB, all discarded.
  //A coverage op-log replay is thousands of dabs, so this was pure waste on the hot path.
  var needsSnap = (field.name === 'height') || !!tool.needsSnapshot;
  //The lod the snapshot reads. Frozen per stroke (the editor picks it at the first dab and
  //files it in the op; replay passes it back), so a neighbourhood tool reads the SAME surface
  //live and on every replay whatever happens to be streamed. Absent → derived from the radius
  //alone, which is just as deterministic.
  //Height only: coverage fields (texture blur/smudge run `smooth` on a CoverageField) keep
  //the original snapshot — their stores hold no coarse lods to read.
  var snapLod = (field.name !== 'height') ? 0
              : (opts.snapLod != null) ? opts.snapLod : this.radiusSnapLod(radius);
  var snapshot = needsSnap
    ? this._buildSnapshot(field, worldX, worldZ, radius, tileSize, opts.squareness || 0, snapLod)
    : null;

  var stroke = {
    worldX: worldX, worldZ: worldZ,
    radius: radius, radiusSq: radiusSq,
    //BLEND weight for mix-style kernels (smooth/flatten/stamp), which read strength
    //as "how far toward the target" — linear [0,1], opacity folded in as before.
    strength: (opts.strength != null ? opts.strength : 0.5) * opacity,
    //AMPLITUDE for sculpt-style kernels, in stored units. Never mix the two.
    amplitude: amplitude,
    encSpan: encSpan,
    sign: opts.invert ? -1 : 1,
    verticalOffset: enc[0],
    verticalScale: encSpan,
    params: params,
    snapshot: snapshot,
    snapLod: snapLod,
    field: field.name,
    //'set' | 'pull' | null: the stroke's layer folds with an ABSOLUTE blend (replace/raise/
    //lower), so a level tool sets the level rather than lerping toward it (see flatten.js).
    absolute: opts.absolute || null
  };
  //Clone tool: the drag's fixed source offset + its FROZEN layer source (buildLayerCloneSource,
  //built once per drag live / once per op on replay). See stamp.js.
  stroke.cloneOffset    = opts.cloneOffset || null;
  stroke.sourceSnapshot = opts.cloneSourceSnapshot || null;
  //Brush-tip hardness (0 soft → 1 hard) from the selected tip; shapes the falloff.
  stroke.hardness = opts.hardness || 0;
  //Procedural squareness (0 round → 1 square); morphs the brush metric. No effect
  //when an imported tip is selected (the tip image defines the shape).
  stroke.squareness = opts.squareness || 0;
  //Imported tip (BrushTip) for this stroke, if one is selected; overrides hardness.
  stroke.tip = opts.tip || null;
  //Per-dab tip rotation (radians). The editor jitters this for scatter brushes so
  //consecutive stamps along a drag don't read as one repeated stencil. Baked to
  //cos/sin once here; tipWeight rotates each sampled offset by it.
  stroke.tipRotation = opts.tipRotation || 0;
  stroke._tipCos = Math.cos(stroke.tipRotation);
  stroke._tipSin = Math.sin(stroke.tipRotation);
  //Active pixel-region selection (marquee/lasso). When present, the per-pixel brush
  //weight is multiplied by its feathered SelectionMask weight, so the stroke only
  //touches inside the region. Null/absent → fully open (every pixel weight ×1).
  stroke.selection = (opts.selection && ALand.runtime.tools.SelectionMask
    && ALand.runtime.tools.SelectionMask.isActive(opts.selection)) ? opts.selection : null;
  if(typeof tool.prepare === 'function') tool.prepare(stroke);

  //HEIGHT strokes take their own path: ONE fused LOD-0 pass that records the journal and
  //writes any cached LOD-0 tile, then the box-filtered deltas onto cached coarse tiles.
  if(field.name === 'height') return this._applyHeightStroke(field, tool, stroke, params, replay, tileSize);

  //--- SPLAT footprint traversal ----------------------------------------------
  //The all-LOD kernel loop (no journal; separate seam). Each touched tile contributes one
  //before/after patch to the composite command.
  var subPatches = [];
  var tilesTouched = 0;
  //ONE ctx per stroke, mutated per texel: a fresh object literal per texel was a few hundred
  //thousand allocations per big dab. Kernels read it synchronously and never keep it.
  var ctx = { current: 0, worldX: 0, worldZ: 0, falloff: 0, strength: stroke.strength, sign: stroke.sign,
              amplitude: stroke.amplitude, encSpan: stroke.encSpan, params: params, stroke: stroke };

  for(var lod = 0; lod <= src.maxLod; lod++){
    var lodWorldSize = tileSize * (1 << lod);
    var worldPerPixel = lodWorldSize / (tileSize - 1);

    var minTx = Math.floor((worldX - radius) / lodWorldSize);
    var maxTx = Math.floor((worldX + radius) / lodWorldSize);
    var minTy = Math.floor((worldZ - radius) / lodWorldSize);
    var maxTy = Math.floor((worldZ + radius) / lodWorldSize);

    for(var ty = minTy; ty <= maxTy; ty++){
      for(var tx = minTx; tx <= maxTx; tx++){
        var id = tileMath.tileId(lod, tx, ty);
        var tile = field.cache.get(id);
        if(!tile) continue;

        var originX = tx * lodWorldSize;
        var originZ = ty * lodWorldSize;

        var pxMin = Math.max(0, Math.floor((worldX - radius - originX) / worldPerPixel));
        var pxMax = Math.min(tileSize - 1, Math.ceil((worldX + radius - originX) / worldPerPixel));
        var pyMin = Math.max(0, Math.floor((worldZ - radius - originZ) / worldPerPixel));
        var pyMax = Math.min(tileSize - 1, Math.ceil((worldZ + radius - originZ) / worldPerPixel));
        if(pxMax < pxMin || pyMax < pyMin) continue;

        var bbox = {x: pxMin, y: pyMin, w: pxMax - pxMin + 1, h: pyMax - pyMin + 1};
        var before = replay ? null : field.copyRegion(tile, bbox);   //undo half; see below
        var dirty = false;

        for(var py = pyMin; py <= pyMax; py++){
          var pwz = originZ + py * worldPerPixel;
          var dz = pwz - worldZ;
          var dz2 = dz * dz;
          if(dz2 > radiusSq) continue;
          var rowBase = py * tileSize;
          for(var px = pxMin; px <= pxMax; px++){
            var pwx = originX + px * worldPerPixel;
            var dx = pwx - worldX;
            var d2 = dx * dx + dz2;
            var falloff = ALand.runtime.tools.tipWeight(stroke, dx, dz, d2, radiusSq);
            if(falloff <= 0) continue;
            if(stroke.selection){
              falloff *= ALand.runtime.tools.SelectionMask.weightAt(stroke.selection, pwx, pwz);
              if(falloff <= 0) continue;
            }
            var i = rowBase + px;
            ctx.current = field.read(tile, i); ctx.worldX = pwx; ctx.worldZ = pwz; ctx.falloff = falloff;
            var newVal = tool.value(ctx);
            if(newVal < 0) newVal = 0; else if(newVal > 1) newVal = 1;
            field.write(tile, i, newVal);
            dirty = true;
          }
        }

        if(!dirty) continue;
        ALand.runtime.streaming.tileTouched(tile);
        field.markModified(id, lod);
        //Undo bookkeeping. A REPLAY caller (op-log rebuild / live preview) throws the
        //returned command away, so building it is pure allocation.
        if(!replay){
          var after = field.copyRegion(tile, bbox);
          director.worldAuthority.invalidateTile(lod, tx, ty, 'paint');
          subPatches.push(new ALand.runtime.tools._FieldTilePatch(field, director, tile, id, lod, tx, ty, bbox, before, after));
        }
        tilesTouched++;
      }
    }
  }

  if(subPatches.length === 0) return null;
  return new ALand.runtime.tools._CompositeCommand(subPatches, tilesTouched);
};

//The LOD-0 tile range [x0..x1]×[y0..y1] covering world AABB [minX,maxX]×[minZ,maxZ], CLAMPED
//to the world. Unclamped, a brush over the world's edge journalled tile x = -1, which tileId
//wraps to 4095: texels that never stream in, kept for ever, plus a duplicate of tile 0's edge
//column fighting the real one in the box filter. Worlds without a declared size (some test
//stubs) clamp only at 0.
ALand.runtime.tools.BrushEngine.prototype._lod0Range = function(minX, minZ, maxX, maxZ, tileSize){
  var size = this.director.mapJson && this.director.mapJson.bounds && this.director.mapJson.bounds.size;
  var x0 = Math.max(0, Math.floor(minX / tileSize)), x1 = Math.floor(maxX / tileSize);
  var y0 = Math.max(0, Math.floor(minZ / tileSize)), y1 = Math.floor(maxZ / tileSize);
  if(size){
    x1 = Math.min(x1, Math.ceil(size[0] / tileSize) - 1);
    y1 = Math.min(y1, Math.ceil(size[1] / tileSize) - 1);
  }
  return { x0: x0, y0: y0, x1: x1, y1: y1 };
};

//One height dab. A SINGLE pass per LOD-0 tile in the footprint, loaded or not:
//  falloff → current → kernel → newVal → delta (journal) → write the tile if it's cached.
//It used to be two passes (an authoritative journal pass over every LOD-0 texel, then the
//live loop over cached LOD-0 tiles re-running the kernel on the same texels with the same
//`current`) — the second was pure duplicate kernel work.
//
//The journal records DELTAS (newVal − current) in one dense region per tile, so edits made
//over tiles that aren't streamed land the moment those tiles decode
//(TerrainDirector._applyHeightJournalToTile). Coarse (lod >= 1) cached tiles then receive the
//same deltas through heightJournal.filterToTile — the one derivation stream-in uses too, so a
//live-painted coarse tile and its re-streamed twin are byte-identical, and coarse relief stays
//band-limited.
//
//Returns a composite { undo, redo } of per-tile before/after patches + the journal patch, or
//null when nothing changed. A REPLAY caller discards the command, so none of it is built.
ALand.runtime.tools.BrushEngine.prototype._applyHeightStroke = function(field, tool, stroke, params, replay, tileSize){
  var director = this.director, tileMath = ALand.core.tileMath, HJ = ALand.core.heightJournal;
  var S = tileSize, wpp = S / (S - 1);
  var worldX = stroke.worldX, worldZ = stroke.worldZ, radius = stroke.radius, radiusSq = stroke.radiusSq;
  //snapLod 0 keeps the original rule (`current` = the real tile where cached) — see
  //_buildSnapshotLegacy; such strokes are residency-dependent and the repair ladder covers them.
  var snapshot = stroke.snapshot, snapCur = !!tool.needsSnapshot && stroke.snapLod > 0;
  //Soft-coverage accumulation (editor compositor only): the per-texel brush weight, so a
  //per-layer replay yields a feathered mask. Null during normal live painting.
  var covAccum = director._coverageAccum;
  var ctx = { current: 0, worldX: 0, worldZ: 0, falloff: 0, strength: stroke.strength, sign: stroke.sign,
              amplitude: stroke.amplitude, encSpan: stroke.encSpan, params: params, stroke: stroke };
  var rg = this._lod0Range(worldX - radius, worldZ - radius, worldX + radius, worldZ + radius, S);
  var regions = [], subPatches = [], tilesTouched = 0;

  for(var ty = rg.y0; ty <= rg.y1; ty++){
    for(var tx = rg.x0; tx <= rg.x1; tx++){
      var originX = tx * S, originZ = ty * S;
      var pxMin = Math.max(0, Math.floor((worldX - radius - originX) / wpp));
      var pxMax = Math.min(S - 1, Math.ceil((worldX + radius - originX) / wpp));
      var pyMin = Math.max(0, Math.floor((worldZ - radius - originZ) / wpp));
      var pyMax = Math.min(S - 1, Math.ceil((worldZ + radius - originZ) / wpp));
      if(pxMax < pxMin || pyMax < pyMin) continue;
      var rw = pxMax - pxMin + 1, rh = pyMax - pyMin + 1;

      var id = tileMath.tileId(0, tx, ty);
      var tile = field.cache.get(id);
      //An off-screen fold (the editor's ground composer, layer-bridge/ground.js) wants the
      //folded TILES it holds and nothing else: journaling a big brush's whole LOD-0 footprint
      //there is a full-world replay's worth of work per composed tile, thrown away.
      if(!tile && director._residentOnly) continue;
      var data = tile ? tile.data : null;
      var bbox = null, before = null, cb = null;
      if(tile){
        //Editor hook: the compositor snapshots this tile's PRISTINE data the first time any
        //stroke touches it (restore-to-base + replay). Fires before the first write.
        if(director._onTilePreEdit) director._onTilePreEdit(id, 0, tile);
        bbox = { x: pxMin, y: pyMin, w: rw, h: rh };
        if(!replay) before = field.copyRegion(tile, bbox);
      }
      var deltas = null, falls = null, dirty = false;

      for(var py = pyMin; py <= pyMax; py++){
        var pwz = originZ + py * wpp;
        var dz = pwz - worldZ, dz2 = dz * dz;
        if(dz2 > radiusSq) continue;
        var rowBase = py * S;
        for(var px = pxMin; px <= pxMax; px++){
          var pwx = originX + px * wpp;
          var dx = pwx - worldX, d2 = dx * dx + dz2;
          //Clip by the brush's own weight, not a fixed circle, so square/imported tips paint
          //their true (cornered) footprint.
          var falloff = ALand.runtime.tools.tipWeight(stroke, dx, dz, d2, radiusSq);
          if(falloff <= 0) continue;
          //Clip to the active selection (feathered).
          if(stroke.selection){
            falloff *= ALand.runtime.tools.SelectionMask.weightAt(stroke.selection, pwx, pwz);
            if(falloff <= 0) continue;
          }
          var i = rowBase + px;
          if(data && covAccum){
            if(!cb) cb = covAccum[id] || (covAccum[id] = new Float32Array(data.length));
            if(falloff > cb[i]) cb[i] = falloff;   //max coverage across overlapping dabs
          }
          //`current`. Additive tools: the real tile when it's cached, else the snapshot (their
          //delta doesn't depend on it except at the clamp). NEIGHBOURHOOD tools (smooth/
          //flatten/erode/ridge): ALWAYS the snapshot, loaded or not. Their delta is
          //new − current, and taking `current` from the real tile where LOD 0 happened to be
          //cached but from a coarse estimate where it wasn't gave two different deltas across
          //the loaded/unloaded boundary — the tear — and made every later arrival invalidate
          //the stroke. Reading one fixed-lod surface makes the journal residency-independent;
          //at snapLod 0 over a cached tile the snapshot IS the tile, so small brushes are
          //unchanged. The live write then adds the same delta to the real tile.
          var current = snapCur ? snapshot.sample(pwx, pwz)
                      : data ? data[i]
                      : (snapshot.fallback ? snapshot.fallback(pwx, pwz) : snapshot.sample(pwx, pwz));
          ctx.current = current; ctx.worldX = pwx; ctx.worldZ = pwz; ctx.falloff = falloff;
          var newVal = tool.value(ctx);
          //Clamp to the encoding — but never PAST where the ground already is. A layer's isolated
          //replay can hold ground below 0 (an unclamped grid op, see applyBakeAssetToTile); pulling
          //that up to 0 would record the jump as this stroke's delta, so a Lower there would raise.
          //Inside [0,1] this is the plain clamp, byte for byte.
          //REPLAY doesn't clamp at all: every replay is a layer's ISOLATED surface (base + its own
          //ops), never shown — the fold clamps the composite. Clamping there lost every Lower dug
          //into OTHER layers' land over floor-level pristine ground (sunken-shores: −50 m seabed):
          //live the dab cut the canyon, the isolated replay pinned it to 0 and the refold erased it.
          if(!replay){
            var cLo = current < 0 ? current : 0, cHi = current > 1 ? current : 1;
            if(newVal < cLo) newVal = cLo; else if(newVal > cHi) newVal = cHi;
          }
          if(data){
            if(snapCur){
              var wv = data[i] + (newVal - current);
              if(!replay){ var wLo = data[i] < 0 ? data[i] : 0, wHi = data[i] > 1 ? data[i] : 1; wv = wv < wLo ? wLo : (wv > wHi ? wHi : wv); }
              data[i] = wv;
            }
            else data[i] = newVal;
            dirty = true;
          }
          //Store the DELTA this stroke applied. Additive sculpts yield a base-independent
          //delta, so it lands correctly on the real tile whenever it streams in.
          var delta = newVal - current;
          if(delta > -1e-7 && delta < 1e-7) continue;
          if(!deltas){ deltas = new Float64Array(rw * rh); if(covAccum) falls = new Float32Array(rw * rh); }
          var k = (py - pyMin) * rw + (px - pxMin);
          deltas[k] = delta;
          //falloff rides along for the coarse-LOD coverage box-filter, so the fold's
          //feathered masks derive from the same recorded data as the heights.
          if(falls) falls[k] = falloff;
        }
      }

      if(deltas){
        var reg = { id: id, x: tx, y: ty, S: S, px0: pxMin, py0: pyMin, w: rw, h: rh, deltas: deltas, falloffs: falls };
        regions.push(reg);
        HJ.addRegion(director._heightJournal, reg, 1);
        field.markModified(id, 0);
      }
      if(dirty){
        ALand.runtime.streaming.tileTouched(tile);
        field.markModified(id, 0);
        if(!replay){
          director.worldAuthority.invalidateTile(0, tx, ty, 'paint');
          subPatches.push(new ALand.runtime.tools._FieldTilePatch(field, director, tile, id, 0, tx, ty, bbox, before, field.copyRegion(tile, bbox)));
        }
        tilesTouched++;
      }
    }
  }

  //Coarse (lod >= 1) height tiles: apply this stroke's box-filtered LOD-0 deltas. Works even
  //when NO LOD-0 tile is cached (paint-from-afar) — the coarse tile you're looking at updates
  //live with the very data a later stream-in would compose.
  if(regions.length){
    var coarse = this._applyDeltasToCoarseLods(field, regions, worldX - radius, worldZ - radius,
      worldX + radius, worldZ + radius, S, covAccum, replay);
    for(var cp = 0; cp < coarse.patches.length; cp++) subPatches.push(coarse.patches[cp]);
    tilesTouched += coarse.tilesTouched;
    //The journal patch rides in the same composite so Ctrl-Z reverts both the live tiles AND
    //the journal (else an undone hill re-appears when its tile re-streams). Pushed even if no
    //tile was touched — the from-afar case this whole mechanism exists for.
    if(!replay) subPatches.push(new ALand.runtime.tools._HeightJournalPatch(director, regions));
  }
  if(replay) return tilesTouched || regions.length ? { patches: [], tilesTouched: tilesTouched, undo: function(){}, redo: function(){} } : null;
  if(subPatches.length === 0) return null;
  return new ALand.runtime.tools._CompositeCommand(subPatches, tilesTouched);
};

//Apply this dab's LOD-0 delta regions onto every cached COARSE (lod >= 1) height tile
//overlapping the edit's world AABB, through heightJournal.filterToTile — one code path with
//the journal stream-in re-apply, which is what keeps live == re-streamed at every lod.
//Coverage (when covAccum is active, i.e. during a compositor replay) box-filters the
//per-texel brush weights the same way. Returns { patches: [_FieldTilePatch], tilesTouched }.
ALand.runtime.tools.BrushEngine.prototype._applyDeltasToCoarseLods = function(field, regions, minX, minZ, maxX, maxZ, tileSize, covAccum, replay){
  var director = this.director, tileMath = ALand.core.tileMath, HJ = ALand.core.heightJournal;
  var maxLod = director.heightSource.maxLod;
  var patches = [], tilesTouched = 0;
  if(!regions || !regions.length || maxLod < 1) return { patches: patches, tilesTouched: 0 };

  var dIdx = HJ.index(regions.map(function(r){ return { x: r.x, y: r.y, px0: r.px0, py0: r.py0, w: r.w, h: r.h, data: r.deltas }; }));
  var wIdx = covAccum ? HJ.index(regions.map(function(r){ return { x: r.x, y: r.y, px0: r.px0, py0: r.py0, w: r.w, h: r.h, data: r.falloffs || r.deltas }; })) : null;

  var wpp0 = tileSize / (tileSize - 1);
  for(var lod = 1; lod <= maxLod; lod++){
    var lodWorldSize = tileSize * (1 << lod);
    var reach = (1 << (lod - 1)) * wpp0;   //kernel half-width in world units
    var minTx = Math.max(0, Math.floor((minX - reach) / lodWorldSize));
    var maxTx = Math.floor((maxX + reach) / lodWorldSize);
    var minTy = Math.max(0, Math.floor((minZ - reach) / lodWorldSize));
    var maxTy = Math.floor((maxZ + reach) / lodWorldSize);
    for(var ty = minTy; ty <= maxTy; ty++){
      for(var tx = minTx; tx <= maxTx; tx++){
        var id = tileMath.tileId(lod, tx, ty);
        var tile = field.cache.get(id);
        if(!tile) continue;
        var W = tile.width;
        var res = HJ.filterToTile(dIdx, lod, tx, ty, W);
        if(!res) continue;
        if(director._onTilePreEdit) director._onTilePreEdit(id, lod, tile);
        var bbox = { x: res.x0, y: res.y0, w: res.x1 - res.x0 + 1, h: res.y1 - res.y0 + 1 };
        var before = replay ? null : field.copyRegion(tile, bbox);
        var data = tile.data, sums = res.sums, denom = res.denom;
        for(var py = res.y0; py <= res.y1; py++){
          for(var px = res.x0, i = py * W + res.x0; px <= res.x1; px++, i++){
            var sm = sums[i];
            if(sm === 0) continue;
            var nv = data[i] + sm / denom;
            if(!replay){ var nLo = data[i] < 0 ? data[i] : 0, nHi = data[i] > 1 ? data[i] : 1; nv = nv < nLo ? nLo : (nv > nHi ? nHi : nv); }
            data[i] = nv;   //as at LOD 0: live never past where it already is, replay unclamped
          }
        }
        HJ.release(res);
        if(wIdx){
          var cw = HJ.filterToTile(wIdx, lod, tx, ty, W);
          if(cw){
            var cb = covAccum[id] || (covAccum[id] = new Float32Array(data.length));
            for(var wy = cw.y0; wy <= cw.y1; wy++){
              for(var wx = cw.x0, j = wy * W + cw.x0; wx <= cw.x1; wx++, j++){
                var wv = cw.sums[j] / cw.denom;
                if(wv > cb[j]) cb[j] = wv;
              }
            }
            HJ.release(cw);
          }
        }
        ALand.runtime.streaming.tileTouched(tile);
        field.markModified(id, lod);
        director.worldAuthority.invalidateTile(lod, tx, ty, 'paint');
        if(!replay) patches.push(new ALand.runtime.tools._FieldTilePatch(field, director, tile, id, lod, tx, ty, bbox, before, field.copyRegion(tile, bbox)));
        tilesTouched++;
      }
    }
  }
  return { patches: patches, tilesTouched: tilesTouched };
};

//The ORIGINAL snapshot (finest cached lod per cell, nearest-sampled, on a grid anchored at the
//brush corner), kept verbatim for snapLod 0 so close-range painting is byte-identical to what
//it always was. From afar (snapLod >= 1) _buildSnapshot's single-lod lattice takes over.
ALand.runtime.tools.BrushEngine.prototype._buildSnapshotLegacy = function(field, worldX, worldZ, radius, tileSize, squareness){
  var tileMath = ALand.core.tileMath;
  var maxLod = this.director.heightSource.maxLod;
  var step = tileSize / (tileSize - 1);           //LOD-0 world units per texel
  //Cap the grid so a huge brush doesn't explode the per-cell LOD walk; the step grows
  //to compensate (a big brush smooths big features, and Smooth re-bakes into a ≤96 grid
  //anyway). Matches buildCloneSource's MAX_DIM.
  var MAX_DIM = 128;
  var span = 2 * radius;
  var gridW = Math.max(2, Math.ceil(span / step) + 1);
  if(gridW > MAX_DIM){ gridW = MAX_DIM; step = span / (gridW - 1); }
  var originX = worldX - radius;
  var originZ = worldZ - radius;
  var grid = new Float32Array(gridW * gridW);
  var valid = new Uint8Array(gridW * gridW);

  var sum = 0, count = 0, mn = Infinity, mx = -Infinity;
  squareness = squareness || 0;
  for(var gz = 0; gz < gridW; gz++){
    var wz = originZ + gz * step;
    for(var gx = 0; gx < gridW; gx++){
      var wx = originX + gx * step;
      var gi = gz * gridW + gx;
      //Walk fine→coarse, take the first cached tile (same selection getHeightAt uses).
      var val = -1;
      for(var lod = 0; lod <= maxLod; lod++){
        var tp = tileMath.worldToTile(wx, wz, lod, tileSize);
        var tile = field.cache.get(tileMath.tileId(lod, tp.x, tp.y));
        if(!tile) continue;
        var b = tileMath.tileBounds(tp.x, tp.y, lod, tileSize);
        var u = (wx - b.minX) / (b.maxX - b.minX);
        var v = (wz - b.minZ) / (b.maxZ - b.minZ);
        var px = Math.min(tile.width - 1, Math.max(0, Math.round(u * (tile.width - 1))));
        var py = Math.min(tile.height - 1, Math.max(0, Math.round(v * (tile.height - 1))));
        val = field.read(tile, py * tile.width + px);
        break;
      }
      if(val < 0){ continue; }   //no LOD cached here → leave invalid (mean fallback)
      grid[gi] = val; valid[gi] = 1;
      var ddx = wx - worldX, ddz = wz - worldZ;
      if(ALand.runtime.tools.shapeNd(ddx / radius, ddz / radius, squareness) <= 1){
        sum += val; count++;
        if(val < mn) mn = val;
        if(val > mx) mx = val;
      }
    }
  }

  var mean = count > 0 ? sum / count : 0;
  if(count === 0){ mn = 0; mx = 0; }

  return {
    worldPerPixel: step,
    mean: mean, min: mn, max: mx,
    //Nearest valid sample, edge-clamped. Falls back to mean for cells that had
    //no cached tile so neighbourhood maths never reads a spurious 0.
    sample: function(wx, wz){
      var gx = Math.round((wx - originX) / step);
      var gz = Math.round((wz - originZ) / step);
      if(gx < 0) gx = 0; else if(gx >= gridW) gx = gridW - 1;
      if(gz < 0) gz = 0; else if(gz >= gridW) gz = gridW - 1;
      var gi = gz * gridW + gx;
      return valid[gi] ? grid[gi] : mean;
    },
    //`current` for a texel whose LOD-0 tile ISN'T resident (see _applyHeightStroke): the finest
    //cached lod at this exact point, Catmull-Rom — NOT sample(), whose nearest-of-a-nearest grid
    //is a staircase. A close-range stroke (snapLod 0) REPLAYED where LOD 0 wasn't streamed —
    //every area away from the camera on a reload, a move, or a fold — journalled
    //`f(...) − staircase`, and the staircase came back as dense striations when those tiles
    //streamed in (Dante, fresh-happiness 2026-10-06). The repair still makes it exact on
    //arrival; this keeps what you see meanwhile smooth. Resident texels never call it, so
    //close-range painting is unchanged.
    fallback: function(wx, wz){
      for(var lod = 1; lod <= maxLod; lod++){
        var v = ALand.runtime.tools.BrushEngine.readTileCR(field, wx, wz, lod, tileSize);
        if(v >= 0) return v;
      }
      return mean;
    }
  };
};

//Catmull-Rom read of the cached lod-`lod` surface at world point (wx, wz), on that lod's GLOBAL
//texel lattice: the 4×4 stencil reaches into neighbouring tiles (clamping at a tile's own edge
//kinked the slope along every coarse seam — a visible line at x = 2048). −1 when the tile under
//the point isn't cached; a missing NEIGHBOUR texel falls back to the nearest one we have.
ALand.runtime.tools.BrushEngine.readTileCR = function(field, wx, wz, lod, tileSize){
  var tileMath = ALand.core.tileMath, S1 = tileSize - 1;
  var step = (tileSize * (1 << lod)) / S1;                       //world units per lod texel
  var fx = wx / step, fz = wz / step;
  var gx1 = Math.floor(fx), gz1 = Math.floor(fz), t = fx - gx1, u = fz - gz1;
  var cTx = -1, cTy = -1, cTile = null;
  function texel(gx, gz){
    if(gx < 0) gx = 0; if(gz < 0) gz = 0;
    var tx = Math.floor(gx / S1), ty = Math.floor(gz / S1);
    //a lattice point on a shared border belongs to both tiles; prefer the lower one (already
    //looked up for the point itself) when it exists
    if(tx !== cTx || ty !== cTy){ cTx = tx; cTy = ty; cTile = field.cache.get(tileMath.tileId(lod, tx, ty)); }
    var tile = cTile, lx = gx - tx * S1, lz = gz - ty * S1;
    if(!tile){
      if(lx === 0 && tx > 0){ tile = field.cache.get(tileMath.tileId(lod, tx - 1, ty)); lx = S1; }
      if(!tile && lz === 0 && ty > 0){ tile = field.cache.get(tileMath.tileId(lod, tx, ty - 1)); lx = gx - tx * S1; lz = S1; }
      if(!tile) return null;
    }
    return tile.data[lz * tile.width + lx];
  }
  var centre = texel(gx1, gz1);
  if(centre == null) return -1;
  function cr(p0, p1, p2, p3, k){
    return p1 + 0.5 * k * (p2 - p0 + k * (2 * p0 - 5 * p1 + 4 * p2 - p3 + k * (3 * (p1 - p2) + p3 - p0)));
  }
  var rows = [];
  for(var j = -1; j <= 2; j++){
    var v = [];
    for(var i = -1; i <= 2; i++){
      var tv = texel(gx1 + i, gz1 + j);
      v.push(tv == null ? centre : tv);
    }
    rows.push(cr(v[0], v[1], v[2], v[3], t));
  }
  return cr(rows[0], rows[1], rows[2], rows[3], u);
};

//--- the snapshot lod ------------------------------------------------------------------
//A neighbourhood tool reads its surroundings from a snapshot no finer than SNAP_MAX_DIM cells
//across the brush: a big brush smooths big features. radiusSnapLod is the lod whose texel
//matches that resolution — pure arithmetic, so the same on every replay.
ALand.runtime.tools.SNAP_MAX_DIM = 128;
ALand.runtime.tools.BrushEngine.prototype.radiusSnapLod = function(radius){
  var src = this.director.heightSource, S = src.tileSize, wpp0 = S / (S - 1);
  var step = (2 * radius) / (ALand.runtime.tools.SNAP_MAX_DIM - 1);
  if(!(step > wpp0)) return 0;
  var L = Math.floor(Math.log(step / wpp0) / Math.LN2 + 1e-9);
  return Math.max(0, Math.min(src.maxLod, L));
};
//The lod a NEW stroke should freeze. The editor calls this ONCE, at the stroke's first dab,
//and files it in the op, so every replay reads the same surface. Two outcomes only:
//  • 0 — LOD 0 is resident under the WHOLE footprint (painting up close, ANY brush size): the
//    original full-detail behaviour. ⚠ Not "small brushes only": a big Smooth up close has to
//    see LOD-0 detail to remove it. Sending every brush over ~128 m to the coarse path made a
//    big Smooth skip straight over speckle (measured: 95-98 % removed at r=20/60, −1 % at
//    r=150/250 — "small brushes are powerful, big ones do nothing").
//  • otherwise (painting from afar) the coarser of radiusSnapLod and the PINNED lod
//    (director.heightPinLod, see TerrainDirector.pinCoarseHeight). That surface is always
//    resident, so the stroke's journal can't depend on what happened to be streamed, and tiles
//    arriving later never invalidate it (TerrainCompositor.opResidencyIndependent). The price:
//    from afar a filter only reaches detail that lod can see.
ALand.runtime.tools.BrushEngine.prototype.chooseSnapLod = function(radius, worldX, worldZ){
  var src = this.director.heightSource, S = src.tileSize, cache = this.director.heightCache;
  var tm = ALand.core.tileMath;
  var L = this.radiusSnapLod(radius), pin = this.director.heightPinLod;
  var far = Math.min(src.maxLod, Math.max(L, (pin != null) ? pin : 1));
  var x0 = Math.max(0, Math.floor((worldX - radius) / S)), x1 = Math.floor((worldX + radius) / S);
  var y0 = Math.max(0, Math.floor((worldZ - radius) / S)), y1 = Math.floor((worldZ + radius) / S);
  var size = this.director.mapJson && this.director.mapJson.bounds && this.director.mapJson.bounds.size;
  if(size){ x1 = Math.min(x1, Math.ceil(size[0] / S) - 1); y1 = Math.min(y1, Math.ceil(size[1] / S) - 1); }
  for(var ty = y0; ty <= y1; ty++){
    for(var tx = x0; tx <= x1; tx++){ if(!cache.get(tm.tileId(0, tx, ty))) return far; }
  }
  return 0;
};

//Build a pre-stroke read window over the brush bbox from ONE lod (`snapLod`), on that lod's
//own texel lattice, bilinearly sampled. Exposes sample(wx,wz) plus mean/min/max over the
//cells inside the brush footprint (round or square, per squareness — so Flatten/Smooth read
//the same region they paint). worldPerPixel is the lattice spacing (the natural neighbour
//step for smooth/erode/ridge).
//
//It used to take the finest CACHED lod per cell, nearest-sampled. From afar that meant a
//staircase of coarse texels inside one brush, and a different surface wherever residency
//changed — and neighbourhood tools journal `new − current`, so both became terraces and
//tears in the LOD-0 terrain once it streamed in. One lod, bilinear, frozen per stroke: the
//same surface live and on every replay.
//
//A cell whose snapLod tile isn't cached falls back to the next coarser cached lod (bilinear
//at that world point); none at all → the mean of the valid cells.
ALand.runtime.tools.BrushEngine.prototype._buildSnapshot = function(field, worldX, worldZ, radius, tileSize, squareness, snapLod){
  var tileMath = ALand.core.tileMath;
  var maxLod = this.director.heightSource.maxLod;
  var S = tileSize;
  var L = Math.max(0, Math.min(maxLod, snapLod | 0));
  //snapLod 0 = painting up close: the original snapshot, untouched, so close-range brushes
  //behave exactly as they always did.
  if(L === 0) return this._buildSnapshotLegacy(field, worldX, worldZ, radius, tileSize, squareness);
  var step = (S * (1 << L)) / (S - 1);               //lod-L world units per texel
  //Lattice window: global lod-L texel indices covering the brush bbox (+2 texels so edge
  //neighbour reads still interpolate).
  var gx0 = Math.max(0, Math.floor((worldX - radius) / step) - 2);
  var gz0 = Math.max(0, Math.floor((worldZ - radius) / step) - 2);
  var gx1 = Math.ceil((worldX + radius) / step) + 2;
  var gz1 = Math.ceil((worldZ + radius) / step) + 2;
  var gw = gx1 - gx0 + 1, gh = gz1 - gz0 + 1;
  var grid = new Float32Array(gw * gh);
  var valid = new Uint8Array(gw * gh);
  var cache = field.cache;

  //Bilinear read of a cached tile at a world point (fallback path).
  function readAt(lod, wx, wz){
    var tp = tileMath.worldToTile(wx, wz, lod, S);
    var tile = cache.get(tileMath.tileId(lod, tp.x, tp.y));
    if(!tile) return -1;
    var b = tileMath.tileBounds(tp.x, tp.y, lod, S);
    var fx = (wx - b.minX) / (b.maxX - b.minX) * (tile.width - 1);
    var fz = (wz - b.minZ) / (b.maxZ - b.minZ) * (tile.height - 1);
    if(fx < 0) fx = 0; else if(fx > tile.width - 1) fx = tile.width - 1;
    if(fz < 0) fz = 0; else if(fz > tile.height - 1) fz = tile.height - 1;
    var x0 = fx | 0, z0 = fz | 0, x1 = Math.min(tile.width - 1, x0 + 1), z1 = Math.min(tile.height - 1, z0 + 1);
    var tx = fx - x0, tz = fz - z0, W = tile.width, d = tile.data;
    return (d[z0 * W + x0] * (1 - tx) + d[z0 * W + x1] * tx) * (1 - tz) +
           (d[z1 * W + x0] * (1 - tx) + d[z1 * W + x1] * tx) * tz;
  }

  var sum = 0, count = 0, mn = Infinity, mx = -Infinity;
  squareness = squareness || 0;
  var lastTx = -1, lastTy = -1, lastTile = null;
  for(var r = 0; r < gh; r++){
    var gz = gz0 + r, wz = gz * step;
    var ty = Math.floor(gz / (S - 1)), lpy = gz - ty * (S - 1);
    for(var c = 0; c < gw; c++){
      var gx = gx0 + c, wx = gx * step;
      var tx = Math.floor(gx / (S - 1)), lpx = gx - tx * (S - 1);
      var tile;
      if(tx === lastTx && ty === lastTy) tile = lastTile;
      else { tile = cache.get(tileMath.tileId(L, tx, ty)); lastTx = tx; lastTy = ty; lastTile = tile; }
      var val = -1;
      if(tile) val = field.read(tile, lpy * tile.width + lpx);
      else for(var l2 = L + 1; l2 <= maxLod && val < 0; l2++) val = readAt(l2, wx, wz);
      if(val < 0) continue;
      var gi = r * gw + c;
      grid[gi] = val; valid[gi] = 1;
      var ddx = wx - worldX, ddz = wz - worldZ;
      if(ALand.runtime.tools.shapeNd(ddx / radius, ddz / radius, squareness) <= 1){
        sum += val; count++;
        if(val < mn) mn = val;
        if(val > mx) mx = val;
      }
    }
  }
  var mean = count > 0 ? sum / count : 0;
  if(count === 0){
    //A brush smaller than one lod-L texel holds no lattice point: use the nearest one.
    var nc = Math.round(worldX / step) - gx0, nr = Math.round(worldZ / step) - gz0;
    if(nc >= 0 && nr >= 0 && nc < gw && nr < gh && valid[nr * gw + nc]) mean = mn = mx = grid[nr * gw + nc];
    else { mn = 0; mx = 0; }
  }
  function cell(cx, cz){
    if(cx < 0) cx = 0; else if(cx >= gw) cx = gw - 1;
    if(cz < 0) cz = 0; else if(cz >= gh) cz = gh - 1;
    var gi = cz * gw + cx;
    return valid[gi] ? grid[gi] : mean;
  }
  //Catmull-Rom 1-D: C1, and passes through the samples.
  function cr(p0, p1, p2, p3, t){
    return p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
  }
  return {
    worldPerPixel: step,
    lod: L,
    mean: mean, min: mn, max: mx,
    //The lattice itself, for kernels that want to work ON it (smooth.js): node (i, j) sits at
    //world ((x0 + i)·step, (z0 + j)·step); node(i, j) reads it (edge-clamped, invalid → mean).
    lattice: { x0: gx0, z0: gz0, w: gw, h: gh, step: step, node: cell },
    //CATMULL-ROM (C1), edge-clamped; invalid cells read as the mean. NOT bilinear: bilinear's
    //slope jumps at every lattice line, and kernels journal `f(snapshot) − snapshot` — those
    //kinks went into the LOD-0 deltas as a ripple at the lattice pitch, and through the coarse
    //tiles back into the next dab's snapshot, growing every dab (Dante's ripple field after
    //ridge + smooth from afar). A point ON the lattice reads its texel exactly (float error of
    //world→lattice snapped away).
    sample: function(wx, wz){
      var fx = wx / step - gx0, fz = wz / step - gz0;
      var rx = Math.round(fx), rz = Math.round(fz);
      if(Math.abs(fx - rx) < 1e-6) fx = rx;
      if(Math.abs(fz - rz) < 1e-6) fz = rz;
      var x1 = Math.floor(fx), z1 = Math.floor(fz), tx = fx - x1, tz = fz - z1;
      if(tx === 0 && tz === 0) return cell(x1, z1);
      var r0 = cr(cell(x1 - 1, z1 - 1), cell(x1, z1 - 1), cell(x1 + 1, z1 - 1), cell(x1 + 2, z1 - 1), tx);
      var r1 = cr(cell(x1 - 1, z1),     cell(x1, z1),     cell(x1 + 1, z1),     cell(x1 + 2, z1),     tx);
      var r2 = cr(cell(x1 - 1, z1 + 1), cell(x1, z1 + 1), cell(x1 + 1, z1 + 1), cell(x1 + 2, z1 + 1), tx);
      var r3 = cr(cell(x1 - 1, z1 + 2), cell(x1, z1 + 2), cell(x1 + 1, z1 + 2), cell(x1 + 2, z1 + 2), tx);
      return cr(r0, r1, r2, r3, tz);
    }
  };
};

//CLONE source over ONE LAYER's relief (the Clone tool, stamp.js). Reads frozen rows, never
//the tiles the stroke is writing:
//  field             — locates tiles (field.cache) and their texel layout.
//  layerRow(id,tile) — Float32Array: the layer's ABSOLUTE heights before the stroke (its
//                      isolated surface = base + this layer's ops), or null.
//  liveRow(id,tile)  — Float32Array: the live COMPOSITE before the stroke, or null. Live
//                      painting passes it (offset = live − layer, what the OTHER layers add);
//                      a per-layer replay passes null (its tiles hold only this layer ⇒ 0).
//Base = the pre-layer surface (director._compBase), or the layer row where no snapshot exists
//(a tile no layer ever edited IS its base). Bilinear over the finest cached lod.
//Returns { relief(wx,wz) → layer − base | null where no tile is cached (off-world /
//          unstreamed ⇒ the kernel leaves that pixel alone), base(wx,wz), offset(wx,wz) }.
ALand.runtime.tools.BrushEngine.prototype.buildLayerCloneSource = function(field, layerRow, liveRow){
  var self = this, tileMath = ALand.core.tileMath, director = this.director;
  var maxLod = director.heightSource.maxLod, tileSize = director.heightSource.tileSize;
  function rowOk(r, tile){ return (r && r.length === tile.data.length) ? r : null; }
  //Bilinear of valAt(i) over the finest cached tile at (wx,wz); NaN when none is cached.
  function tap(wx, wz, valAt){
    for(var lod = 0; lod <= maxLod; lod++){
      var hit = self._tileAtWorld(field, wx, wz, lod, tileSize);
      if(!hit) continue;
      var tile = hit.tile, id = tileMath.tileId(lod, hit.x, hit.y);
      var L = rowOk(layerRow(id, tile), tile) || tile.data;
      var Bs = rowOk(director._compBase && director._compBase[id], tile) || L;
      var V = liveRow ? (rowOk(liveRow(id, tile), tile) || tile.data) : null;
      var b = tileMath.tileBounds(hit.x, hit.y, lod, tileSize), W = tile.width;
      var u = (wx - b.minX) / (b.maxX - b.minX) * (W - 1);
      var v = (wz - b.minZ) / (b.maxZ - b.minZ) * (tile.height - 1);
      if(u < 0) u = 0; else if(u > W - 1) u = W - 1;
      if(v < 0) v = 0; else if(v > tile.height - 1) v = tile.height - 1;
      var x0 = Math.floor(u), y0 = Math.floor(v);
      var x1 = x0 < W - 1 ? x0 + 1 : x0, y1 = y0 < tile.height - 1 ? y0 + 1 : y0;
      var fu = u - x0, fv = v - y0;
      var i00 = y0 * W + x0, i10 = y0 * W + x1, i01 = y1 * W + x0, i11 = y1 * W + x1;
      return (valAt(L, Bs, V, i00) * (1 - fu) + valAt(L, Bs, V, i10) * fu) * (1 - fv) +
             (valAt(L, Bs, V, i01) * (1 - fu) + valAt(L, Bs, V, i11) * fu) * fv;
    }
    return NaN;
  }
  function reliefAt(L, Bs, V, i){ return L[i] - Bs[i]; }
  function baseAt(L, Bs, V, i){ return Bs[i]; }
  function offAt(L, Bs, V, i){ return V ? V[i] - L[i] : 0; }
  return {
    relief: function(wx, wz){ var r = tap(wx, wz, reliefAt); return (r === r) ? r : null; },
    base:   function(wx, wz){ var r = tap(wx, wz, baseAt); return (r === r) ? r : 0; },
    offset: function(wx, wz){ var r = tap(wx, wz, offAt); return (r === r) ? r : 0; }
  };
};

//Copy every cached tile row (all lods) overlapping a world AABB — the frozen pre-op source a
//Clone REPLAY reads (see LayerReplay): the op's own dabs rewrite these tiles as it runs.
ALand.runtime.tools.BrushEngine.prototype.copyRowsInBox = function(field, minX, minZ, maxX, maxZ){
  var tileMath = ALand.core.tileMath, hs = this.director.heightSource, out = {};
  for(var lod = 0; lod <= hs.maxLod; lod++){
    var lws = hs.tileSize * (1 << lod);
    var x0 = Math.floor(minX / lws) - 1, x1 = Math.floor(maxX / lws) + 1;
    var y0 = Math.floor(minZ / lws) - 1, y1 = Math.floor(maxZ / lws) + 1;
    for(var ty = y0; ty <= y1; ty++) for(var tx = x0; tx <= x1; tx++){
      if(tx < 0 || ty < 0) continue;
      var id = tileMath.tileId(lod, tx, ty), t = field.cache.get(id);
      if(t && t.data) out[id] = t.data.slice();
    }
  }
  return out;
};

//Build a FROZEN, bilinear sampler of a FIELD's current values over a world AABB
//(padded), the region-shaped analogue of buildCloneSource. Generic over the field
//adapter (read returns normalized [0,1] for height OR coverage), so the selection
//transform copies either. Also returns:
//  • outsideMean — the mean field value in the pad ring AROUND the region (a scalar
//    fallback level), and
//  • base(wx,wz) — the LAYER'S BASE/EMPTY value at a world point: the surface BELOW
//    this layer for height (director._compBase, captured pre-edit), or 0 for coverage.
//    A 'move' cuts the vacated interior down to base(), so the lifted chunk leaves the
//    layer EMPTY underneath (not a platform at the surrounding average) — for terrain it
//    reveals the base height, for textures it clears coverage. This is what stops the
//    "leaves a chunk behind" grooves/platform on both height and texture moves.
//  • validAt(wx,wz) — 0..1 opacity of the source there (0 where nothing was cached, e.g.
//    beyond the world edge) — the stamp is transparent wherever the source has no data.
//Returns { sample(wx,wz)->[0,1], outsideMean, base(wx,wz)->[0,1], validAt(wx,wz)->[0,1] }.
//Hard cap on the frozen source grid (cells per axis): 1024² Float32 = 4 MB. A var so
//tests can shrink it to exercise the degraded-resolution path.
ALand.runtime.tools.BrushEngine.REGION_SRC_MAX_DIM = 1024;
//Hard cap on a captured transform-delta grid (cells per axis): 2048² Float32 = 16 MB.
ALand.runtime.tools.BrushEngine.DELTA_MAX_DIM = 2048;

//Off-world source (metres): a selection dragged so its source hangs past the world edge
//EXTENDS the edge row outward — fully opaque for the first OFFWORLD_HOLD_M, then fading to
//transparent over OFFWORLD_FADE_M more. A nudge then carries an edge-touching hill cleanly (no
//cliff strip where nothing "came in"), while a long drag tapers off instead of extruding the
//edge profile for hundreds of metres.
ALand.runtime.tools.BrushEngine.OFFWORLD_HOLD_M = 8;
ALand.runtime.tools.BrushEngine.OFFWORLD_FADE_M = 16;

//World extent [w, h] from map.json, or null (tests/old maps: no clamping, no fade).
ALand.runtime.tools.BrushEngine.prototype._worldSize = function(){
  var b = this.director.mapJson && this.director.mapJson.bounds, s = b && b.size;
  return (s && s.length === 2 && s[0] > 0 && s[1] > 0) ? s : null;
};

//The cached tile holding world point (wx,wz) at `lod`, or null. ⚠ The world's LAST texel
//row/column sits exactly on x = worldW (z = worldH): worldToTile maps that to a tile one past
//the end, which never exists — so every lookup there used to miss, the transform skipped those
//texels, and each move left the outermost row at its old height (walls/trenches along the far
//edges). A miss on a tile's MIN edge retries the neighbour that shares that border texel.
ALand.runtime.tools.BrushEngine.prototype._tileAtWorld = function(field, wx, wz, lod, tileSize){
  var tileMath = ALand.core.tileMath;
  var tp = tileMath.worldToTile(wx, wz, lod, tileSize);
  var t = field.cache.get(tileMath.tileId(lod, tp.x, tp.y));
  if(t) return { tile: t, x: tp.x, y: tp.y };
  var lws = tileSize * (1 << lod), eps = 1e-6 * lws;
  var onX = (wx - tp.x * lws) < eps, onZ = (wz - tp.y * lws) < eps;
  if(!onX && !onZ) return null;
  var cands = [];
  if(onX) cands.push([tp.x - 1, tp.y]);
  if(onZ) cands.push([tp.x, tp.y - 1]);
  if(onX && onZ) cands.push([tp.x - 1, tp.y - 1]);
  for(var i = 0; i < cands.length; i++){
    t = field.cache.get(tileMath.tileId(lod, cands[i][0], cands[i][1]));
    if(t) return { tile: t, x: cands[i][0], y: cands[i][1] };
  }
  return null;
};

ALand.runtime.tools.BrushEngine.prototype._buildRegionSource = function(field, minX, minZ, maxX, maxZ){
  var tileMath = ALand.core.tileMath;
  var maxLod = this.director.heightSource.maxLod;
  var tileSize = this.director.heightSource.tileSize;
  var compBase = this.director._compBase || {};
  var isHeight = (field.name === 'height');
  var world = this._worldSize();
  var spanX = Math.max(1, maxX - minX), spanZ = Math.max(1, maxZ - minZ);
  var pad = 0.15 * Math.max(spanX, spanZ) + 4;       //ring used for the fill level
  //…and wide enough to hold the whole off-world fade band past an edge-touching selection.
  var offM = ALand.runtime.tools.BrushEngine.OFFWORLD_HOLD_M + ALand.runtime.tools.BrushEngine.OFFWORLD_FADE_M;
  if(world && pad < offM + 2) pad = offM + 2;
  var ox = minX - pad, oz = minZ - pad, w = spanX + 2 * pad, h = spanZ + 2 * pad;
  //Grid pitch: one cell per LOD-0 texel, so the frozen source keeps full field detail —
  //the old fixed 160-cell cap pre-blurred every rotate/scale stamp of a selection wider
  //than ~160 m. Still capped (proportionally coarser past REGION_SRC_MAX_DIM) so a huge
  //selection can't ask for an unbounded allocation.
  var maxGrid = ALand.runtime.tools.BrushEngine.REGION_SRC_MAX_DIM;
  var lod0Pitch = tileSize / (tileSize - 1);         //LOD-0 world units per texel (edge-aligned)
  var step = Math.max(lod0Pitch, Math.max(w, h) / maxGrid);
  var nx = Math.max(2, Math.ceil(w / step) + 1), nz = Math.max(2, Math.ceil(h / step) + 1);
  var grid = new Float32Array(nx * nz);
  //Clamped bilinear read of the best cached LOD at a world point. Tiles are edge-aligned
  //(border texel shared with the neighbour), so clamping all 4 taps inside one tile stays
  //continuous across seams; nearest sampling here was the other half of the stamp aliasing.
  var self = this;
  function fieldAt(wx, wz){
    for(var lod = 0; lod <= maxLod; lod++){
      var hit = self._tileAtWorld(field, wx, wz, lod, tileSize);
      if(!hit) continue;
      var tile = hit.tile, tp = hit;
      var b = tileMath.tileBounds(tp.x, tp.y, lod, tileSize);
      var u = (wx - b.minX) / (b.maxX - b.minX) * (tile.width - 1);
      var v = (wz - b.minZ) / (b.maxZ - b.minZ) * (tile.height - 1);
      if(u < 0) u = 0; else if(u > tile.width - 1) u = tile.width - 1;
      if(v < 0) v = 0; else if(v > tile.height - 1) v = tile.height - 1;
      var x0 = Math.floor(u), y0 = Math.floor(v), W = tile.width;
      var x1 = x0 < W - 1 ? x0 + 1 : x0, y1 = y0 < tile.height - 1 ? y0 + 1 : y0;
      var fu = u - x0, fv = v - y0;
      var r0 = field.read(tile, y0 * W + x0) * (1 - fu) + field.read(tile, y0 * W + x1) * fu;
      var r1 = field.read(tile, y1 * W + x0) * (1 - fu) + field.read(tile, y1 * W + x1) * fu;
      return r0 * (1 - fv) + r1 * fv;
    }
    return -1;
  }
  //First pass: read the field, marking cells with no cached tile as INVALID
  //(fieldAt returns -1). Clamping those to 0 was the "phantom data" bug — it read
  //the sea-floor for un-streamed tiles and carved trenches/walls at the edges.
  //Off-world cells (world size known) read the CLAMPED edge value with a validity that fades
  //to 0 over OFFWORLD_FADE_M — see that constant. Filling them with the layer's mean instead
  //bled a foreign level into the edge through the bilinear taps.
  var valid = new Float32Array(nx * nz);
  var holdM = ALand.runtime.tools.BrushEngine.OFFWORLD_HOLD_M, fadeM = ALand.runtime.tools.BrushEngine.OFFWORLD_FADE_M;
  var ringSum = 0, ringCnt = 0, allSum = 0, allCnt = 0;
  for(var gz = 0; gz < nz; gz++){
    var wz = oz + gz * step;
    for(var gx = 0; gx < nx; gx++){
      var wx = ox + gx * step, gi = gz * nx + gx, vw = 1, sx = wx, sz = wz;
      if(world){
        var ex = wx < 0 ? -wx : (wx > world[0] ? wx - world[0] : 0);
        var ez = wz < 0 ? -wz : (wz > world[1] ? wz - world[1] : 0);
        if(ex > 0 || ez > 0){
          var od = Math.sqrt(ex * ex + ez * ez);
          if(od >= holdM + fadeM){ grid[gi] = 0; valid[gi] = 0; continue; }
          var ft = od <= holdM ? 0 : (od - holdM) / fadeM; vw = 1 - ft * ft * (3 - 2 * ft);
          sx = wx < 0 ? 0 : (wx > world[0] ? world[0] : wx);
          sz = wz < 0 ? 0 : (wz > world[1] ? world[1] : wz);
        }
      }
      var val = fieldAt(sx, sz);
      if(val < 0){ grid[gi] = 0; valid[gi] = 0; continue; }
      grid[gi] = val; valid[gi] = vw;
      if(vw < 1) continue;   //extended edge: not real ring/mean data
      allSum += val; allCnt++;
      //Ring sample (outside the core region) → the surrounding fill level.
      if(wx < minX || wx > maxX || wz < minZ || wz > maxZ){ ringSum += val; ringCnt++; }
    }
  }
  //Fallback level for invalid cells: prefer the valid ring mean, else the valid
  //overall mean, else 0. Filling holes with a real level (not 0) keeps the resample
  //smooth and stops the boundary artifact.
  var fallback = ringCnt > 0 ? ringSum / ringCnt : (allCnt > 0 ? allSum / allCnt : 0);
  for(var fi = 0; fi < grid.length; fi++){ if(!(valid[fi] > 0)) grid[fi] = fallback; }
  //Per-point LAYER BASE. Coverage's base is always 0 (empty = no texture). Height's base
  //is the pre-edit surface snapshot (director._compBase, the height under this layer); a
  //tile with no snapshot yet was never sculpted, so its current value already IS its base.
  //Returns -1 only if no cached tile covers the point (caller falls back to outsideMean).
  function baseAt(wx, wz){
    if(!isHeight) return 0;
    if(world){ wx = wx < 0 ? 0 : (wx > world[0] ? world[0] : wx); wz = wz < 0 ? 0 : (wz > world[1] ? world[1] : wz); }
    for(var lod = 0; lod <= maxLod; lod++){
      var hit = self._tileAtWorld(field, wx, wz, lod, tileSize);
      if(!hit) continue;
      var tp = hit, tile = hit.tile, id = tileMath.tileId(lod, tp.x, tp.y);
      var b = tileMath.tileBounds(tp.x, tp.y, lod, tileSize);
      var u = (wx - b.minX) / (b.maxX - b.minX) * (tile.width - 1);
      var v = (wz - b.minZ) / (b.maxZ - b.minZ) * (tile.height - 1);
      if(u < 0) u = 0; else if(u > tile.width - 1) u = tile.width - 1;
      if(v < 0) v = 0; else if(v > tile.height - 1) v = tile.height - 1;
      var x0 = Math.floor(u), y0 = Math.floor(v), W = tile.width;
      var x1 = x0 < W - 1 ? x0 + 1 : x0, y1 = y0 < tile.height - 1 ? y0 + 1 : y0;
      var fu = u - x0, fv = v - y0;
      //Bilinear like fieldAt — a nearest base makes the cut floor and the stamp's
      //re-seating (dB − sB) visibly blocky at rotated/scaled edges.
      var snap = compBase[id], a, bq, c, d;
      if(snap){
        a = snap[y0 * W + x0]; bq = snap[y0 * W + x1];
        c = snap[y1 * W + x0]; d = snap[y1 * W + x1];
      } else {
        a = field.read(tile, y0 * W + x0); bq = field.read(tile, y0 * W + x1);
        c = field.read(tile, y1 * W + x0); d = field.read(tile, y1 * W + x1);
      }
      var r0 = a * (1 - fu) + bq * fu, r1 = c * (1 - fu) + d * fu;
      return r0 * (1 - fv) + r1 * fv;
    }
    return -1;
  }
  //Bilinear VALIDITY (0..1) at a world point: 1 where the source read real data, 0 off the
  //world edge / where no tile at any LOD was cached. The stamp multiplies its opacity by
  //this, so a selection dragged past the map edge (or partly over un-streamed ground)
  //treats the missing part as TRANSPARENT instead of stamping the ring-mean fill level —
  //that fill was the "giant flat crease" dragged back into the world. Outside the grid ⇒ 0.
  function validAt(wx, wz){
    var fx = (wx - ox) / step, fz = (wz - oz) / step;
    if(fx < 0 || fz < 0 || fx > nx - 1 || fz > nz - 1) return 0;
    var x0 = Math.floor(fx), z0 = Math.floor(fz);
    var x1 = x0 < nx - 1 ? x0 + 1 : x0, z1 = z0 < nz - 1 ? z0 + 1 : z0;
    var tx = fx - x0, tz = fz - z0;
    return valid[z0 * nx + x0] * (1 - tx) * (1 - tz) + valid[z0 * nx + x1] * tx * (1 - tz) +
           valid[z1 * nx + x0] * (1 - tx) * tz       + valid[z1 * nx + x1] * tx * tz;
  }
  function sampleGrid(wx, wz){
    var fx = (wx - ox) / step, fz = (wz - oz) / step;
    if(fx < 0) fx = 0; else if(fx > nx - 1) fx = nx - 1;
    if(fz < 0) fz = 0; else if(fz > nz - 1) fz = nz - 1;
    var x0 = Math.floor(fx), z0 = Math.floor(fz);
    var x1 = x0 < nx - 1 ? x0 + 1 : x0, z1 = z0 < nz - 1 ? z0 + 1 : z0;
    var tx = fx - x0, tz = fz - z0;
    var a = grid[z0 * nx + x0], b = grid[z0 * nx + x1], c = grid[z1 * nx + x0], dd = grid[z1 * nx + x1];
    return a * (1 - tx) * (1 - tz) + b * tx * (1 - tz) + c * (1 - tx) * tz + dd * tx * tz;
  }
  return {
    outsideMean: fallback,
    base: baseAt,
    validAt: validAt,
    sample: sampleGrid,
    //TENT filter of radius rWorld metres — the minification filter for scale-down stamps.
    //When several source texels land on one destination texel, a single bilinear tap
    //picks an arbitrary one of them (shimmer/aliasing); averaging the footprint is the
    //correct downsample. The weights must vary CONTINUOUSLY with the sample point: the old
    //box snapped its edges to whole cells (Math.round), so at ×0.55 it flipped between 2×2
    //and 3×3 cells from one destination texel to the next — a regular cross-hatch.
    //A tent never drops below one cell (radius 1 cell == the plain bilinear tap).
    sampleArea: function(wx, wz, rWorld){
      var r = rWorld / step;
      if(r <= 1) return sampleGrid(wx, wz);
      var cx = (wx - ox) / step, cz = (wz - oz) / step;
      if(cx < 0) cx = 0; else if(cx > nx - 1) cx = nx - 1;
      if(cz < 0) cz = 0; else if(cz > nz - 1) cz = nz - 1;
      var x0 = Math.max(0, Math.ceil(cx - r)), x1 = Math.min(nx - 1, Math.floor(cx + r));
      var z0 = Math.max(0, Math.ceil(cz - r)), z1 = Math.min(nz - 1, Math.floor(cz + r));
      var sum = 0, wsum = 0, inv = 1 / r;
      for(var gz = z0; gz <= z1; gz++){
        var wzt = 1 - Math.abs(gz - cz) * inv;
        if(wzt <= 0) continue;
        var row = gz * nx;
        for(var gx = x0; gx <= x1; gx++){
          var wt = wzt * (1 - Math.abs(gx - cx) * inv);
          if(wt <= 0) continue;
          sum += grid[row + gx] * wt; wsum += wt;
        }
      }
      return wsum > 0 ? sum / wsum : sampleGrid(wx, wz);
    }
  };
};

//Apply a SELECTION TRANSFORM (move/rotate/scale, and duplicate = no source cut) to a
//field. The selection region is resampled by an inverse affine about a pivot and
//stamped at the transformed location, blended by the (source-space) SelectionMask;
//for 'move' the vacated interior is first eased toward the surrounding level. The
//whole effect composes into ONE per-pixel function over the union of the source and
//destination footprints — one live pass (all cached LODs, full-tile undo patches) plus
//a LOD-0 journal pass so it survives streaming, exactly like a brush stroke.
//  opts = { field, selection, pivotX, pivotZ, dx, dz, angle, scale, mode:'move'|'duplicate',
//           source? (prebuilt _buildRegionSource; rebuilt from the field if absent),
//           captureDelta? (height commits: freeze the effect as a LOD-0 delta grid on
//           cmd.deltaAsset INSTEAD of journaling — see _captureRegionDelta) }
//Returns a composite command (patches + journal/deltaAsset) or null if nothing changed.
ALand.runtime.tools.BrushEngine.prototype.applySelectionTransform = function(opts){
  var director = this.director;
  if(!director._ready) return null;
  var field = opts.field, selection = opts.selection;
  var SM = ALand.runtime.tools.SelectionMask;
  if(!field || !SM.isActive(selection)) return null;

  var srcCache = director.heightSource, tileSize = srcCache.tileSize, tileMath = ALand.core.tileMath;
  var sb = SM.bounds(selection);
  var source = opts.source || this._buildRegionSource(field, sb.minX, sb.minZ, sb.maxX, sb.maxZ);
  var isMove = opts.mode !== 'duplicate';
  var world = this._worldSize();
  var cutOnly = !!opts.cutOnly;   //clear the selection to base with NO stamp (the Cut half of cut/paste)

  var px = opts.pivotX, pz = opts.pivotZ;
  var dx = opts.dx || 0, dz = opts.dz || 0;
  //Scale per axis: scaleX/scaleZ stretch the footprint (applied BEFORE the rotation, in the
  //selection's own frame), scaleY multiplies the layer's RELIEF (its height over base). A bare
  //`scale` is the legacy uniform-footprint form: X = Z = scale, Y = 1, so old ops replay as filed.
  var scl = (opts.scale != null ? opts.scale : 1);
  var sclX = (opts.scaleX != null ? opts.scaleX : scl), sclZ = (opts.scaleZ != null ? opts.scaleZ : scl);
  var sclY = (opts.scaleY != null ? opts.scaleY : 1);
  if(sclX < 1e-3) sclX = 1e-3; if(sclZ < 1e-3) sclZ = 1e-3;
  var ang = opts.angle || 0;
  var ca = Math.cos(ang), sa = Math.sin(ang), isX = 1 / sclX, isZ = 1 / sclZ;
  var iscl = 1 / Math.sqrt(sclX * sclZ);   //mean footprint factor (feather / filter sizing)
  //Inverse map: destination (x,z) → its source point (undo translate, R(-ang), then 1/scale per axis).
  function invX(x, z){ var ox = x - dx - px, oz = z - dz - pz; return px + isX * (ca * ox + sa * oz); }
  function invZ(x, z){ var ox = x - dx - px, oz = z - dz - pz; return pz + isZ * (-sa * ox + ca * oz); }

  //Stamp-side selection: the mask is evaluated in SOURCE space (inverse-mapped), so the
  //scale would also scale the on-screen feather band — compressed to a hard edge at
  //scale<1, mushy at scale>1. Scaling the shapes' feather by 1/scl keeps the DESTINATION
  //band ≈ the authored width (clamped so extreme scales stay sane). The cut keeps the
  //original selection: the vacated hole is in destination space already.
  var stampSel = selection;
  if(Math.abs(iscl - 1) > 1e-3 && selection.shapes){
    var fMul = Math.min(4, Math.max(0.25, iscl)), shs = [];
    for(var si = 0; si < selection.shapes.length; si++){
      var s0 = selection.shapes[si], sc = {};
      for(var sk in s0){ if(s0.hasOwnProperty(sk)) sc[sk] = s0[sk]; }
      sc.feather = (s0.feather || 0) * fMul;
      shs.push(sc);
    }
    stampSel = { shapes: shs };
  }
  //Minification filter: at scale < 1 several source texels collapse onto one
  //destination texel, so the stamp tent-filters the source over one destination texel
  //(mapped to source space) instead of single-tapping it. sampleArea falls back to the
  //bilinear tap itself once that radius drops to a single source cell.
  var maxIs = isX > isZ ? isX : isZ;
  var lod0Pitch = tileSize / (tileSize - 1);
  var minRad = (maxIs > 1 && source.sampleArea) ? maxIs * lod0Pitch : 0;

  //Composed final value at a world point given its current field value (cut then stamp).
  function finalVal(wx, wz, cur){
    var v = cur;
    //Cut: ease the vacated interior down to the LAYER'S BASE (empty) — base height for
    //terrain, 0 coverage for textures — so a move/rotate leaves nothing behind. Per-point
    //base() keeps the cut LOD-consistent (every LOD evaluates the same frozen world sampler)
    //and follows the underlying surface instead of stamping one flat ring-mean platform.
    if(isMove){
      var wc = SM.weightAt(selection, wx, wz);
      if(wc > 0){ var bv = source.base(wx, wz); if(bv < 0) bv = source.outsideMean; v += (bv - v) * wc; }
    }
    if(cutOnly) return v;   //Cut: clear-to-base only, no stamp
    var sx = invX(wx, wz), sz = invZ(wx, wz);
    //A selection that reaches the world edge continues past it: an off-world source point
    //takes the selection weight at its clamped in-world twin (the fade lives in validAt).
    //Without this, select-all — a rect ending exactly at the edge — dropped every off-world
    //source to weight 0 and a small nudge left a cliff strip along the edge.
    var mx = sx, mz = sz;
    if(world){ mx = mx < 0 ? 0 : (mx > world[0] ? world[0] : mx); mz = mz < 0 ? 0 : (mz > world[1] ? world[1] : mz); }
    var ws = SM.weightAt(stampSel, mx, mz);
    //Source with no data here (off the world edge / never streamed) = opacity ZERO: the
    //stamp leaves the destination alone rather than inventing a fill level.
    if(ws > 0 && source.validAt) ws *= source.validAt(sx, sz);
    if(ws > 0){
      //Stamp the layer's CONTRIBUTION, not its absolute value: lift the source's delta over
      //its OWN base (sample − base at the source point) and re-seat it on the DESTINATION's
      //base. Otherwise the source's ground elevation rides along and the chunk "jumps up" when
      //dropped onto terrain of a different height. Both base()s are frozen world samplers, so
      //the stamped interior stays LOD-consistent. Coverage bases are 0 ⇒ this reduces to the
      //raw sample, so textures are unaffected.
      var srcVal = minRad > 0 ? source.sampleArea(sx, sz, minRad) : source.sample(sx, sz);
      var sB = source.base(sx, sz), dB = source.base(wx, wz);
      if(sB < 0 && source.validAt) return v;   //no base under the source point ⇒ transparent
      var stamped = (sB >= 0 && dB >= 0) ? (dB + sclY * (srcVal - sB)) : srcVal;
      v += (stamped - v) * ws;
    }
    return v;
  }

  //Union AABB of the source region and the forward-transformed source region, padded.
  function fwdX(x, z){ var ox = sclX * (x - px), oz = sclZ * (z - pz); return px + (ca * ox - sa * oz) + dx; }
  function fwdZ(x, z){ var ox = sclX * (x - px), oz = sclZ * (z - pz); return pz + (sa * ox + ca * oz) + dz; }
  var cs = [[sb.minX, sb.minZ], [sb.maxX, sb.minZ], [sb.maxX, sb.maxZ], [sb.minX, sb.maxZ]];
  var uMinX = sb.minX, uMaxX = sb.maxX, uMinZ = sb.minZ, uMaxZ = sb.maxZ;
  for(var ci = 0; ci < 4; ci++){
    var fx = fwdX(cs[ci][0], cs[ci][1]), fz = fwdZ(cs[ci][0], cs[ci][1]);
    if(fx < uMinX) uMinX = fx; if(fx > uMaxX) uMaxX = fx;
    if(fz < uMinZ) uMinZ = fz; if(fz > uMaxZ) uMaxZ = fz;
  }
  var mPad = 2;
  uMinX -= mPad; uMinZ -= mPad; uMaxX += mPad; uMaxZ += mPad;

  //--- record pass (height commits) — BEFORE the live pass mutates the tiles --------
  //finalVal is only correct against the PRE-transform surface: run it over already-cut
  //tiles and the cut's (bv − v)·wc re-derives ≈ 0, so a post-live capture/journal would
  //record nothing and the edit would vanish on replay/stream-in (same reason strokes
  //read `current` before they write it).
  var deltaAsset = null, journalPatch = null;
  if(field.name === 'height' && !opts.preview){
    if(opts.captureDelta){
      //Committed editor transform: freeze the whole effect as a LOD-0 delta grid instead
      //of journaling. The caller stores it as a grid asset and files the op with its id,
      //so replay/stream-in re-apply the asset (applyBakeAssetToTile) — journaling too
      //would apply the edit twice.
      deltaAsset = this._captureRegionDelta(field, finalVal, uMinX, uMinZ, uMaxX, uMaxZ, tileSize);
    } else {
      journalPatch = this._journalRegion(field, finalVal, uMinX, uMinZ, uMaxX, uMaxZ, tileSize);
    }
  }

  //--- live pass ------------------------------------------------------------------
  //COMMITTED height transforms evaluate finalVal at LOD 0 only; coarse tiles then
  //take the band-limited derived form — the captured delta grid (the exact data
  //replay/stream-in re-apply) or the box-filtered journal deltas — so live, replay,
  //and stream-in land identical coarse values through one derivation, and sharp
  //stamp edges don't alias/flicker at distance. PREVIEWS (per-drag transient, no
  //journal/capture) and splat fields keep the all-LOD finalVal loop.
  var subPatches = [], tilesTouched = 0;
  var EPS = 1e-6;
  if(journalPatch) subPatches.push(journalPatch);
  //Soft-coverage accumulation (editor compositor only): during an isolated layer replay
  //the fold's "touched tiles" set is the coverage keys, so a transform must mark the
  //texels it wrote or its destination tiles get reset to base and never folded back in.
  //Written texels count as weight 1, matching applyBakeAssetToTile.
  var covAccum = (field.name === 'height') ? director._coverageAccum : null;
  var derivedCoarse = (field.name === 'height') && !opts.preview && (deltaAsset || journalPatch);
  var liveMaxLod = derivedCoarse ? 0 : srcCache.maxLod;
  for(var lod = 0; lod <= liveMaxLod; lod++){
    var lodWorldSize = tileSize * (1 << lod);
    var worldPerPixel = lodWorldSize / (tileSize - 1);
    var minTx = Math.floor(uMinX / lodWorldSize), maxTx = Math.floor(uMaxX / lodWorldSize);
    var minTy = Math.floor(uMinZ / lodWorldSize), maxTy = Math.floor(uMaxZ / lodWorldSize);
    for(var ty = minTy; ty <= maxTy; ty++){
      for(var tx = minTx; tx <= maxTx; tx++){
        var id = tileMath.tileId(lod, tx, ty);
        var tile = field.cache.get(id); if(!tile) continue;
        if(field.name === 'height' && director._onTilePreEdit) director._onTilePreEdit(id, lod, tile);
        var originX = tx * lodWorldSize, originZ = ty * lodWorldSize;
        var pxMin = Math.max(0, Math.floor((uMinX - originX) / worldPerPixel));
        var pxMax = Math.min(tileSize - 1, Math.ceil((uMaxX - originX) / worldPerPixel));
        var pyMin = Math.max(0, Math.floor((uMinZ - originZ) / worldPerPixel));
        var pyMax = Math.min(tileSize - 1, Math.ceil((uMaxZ - originZ) / worldPerPixel));
        if(pxMax < pxMin || pyMax < pyMin) continue;
        var bbox = { x: pxMin, y: pyMin, w: pxMax - pxMin + 1, h: pyMax - pyMin + 1 };
        var before = field.copyRegion(tile, bbox);
        var dirty = false, cb = null;
        for(var py = pyMin; py <= pyMax; py++){
          var pwz = originZ + py * worldPerPixel, rowBase = py * tileSize;
          for(var pxi = pxMin; pxi <= pxMax; pxi++){
            var pwx = originX + pxi * worldPerPixel, i = rowBase + pxi;
            var cur = field.read(tile, i), nv = finalVal(pwx, pwz, cur);
            if(nv < 0) nv = 0; else if(nv > 1) nv = 1;
            if(nv > cur + EPS || nv < cur - EPS){
              field.write(tile, i, nv); dirty = true;
              if(covAccum){
                if(!cb) cb = covAccum[id] || (covAccum[id] = new Float32Array(tile.data.length));
                if(cb[i] < 1) cb[i] = 1;
              }
            }
          }
        }
        if(!dirty) continue;
        var after = field.copyRegion(tile, bbox);
        ALand.runtime.streaming.tileTouched(tile);
        field.markModified(id, lod);
        director.worldAuthority.invalidateTile(lod, tx, ty, 'transform');
        subPatches.push(new ALand.runtime.tools._FieldTilePatch(field, director, tile, id, lod, tx, ty, bbox, before, after));
        tilesTouched++;
      }
    }
  }

  //Coarse tiles for committed height transforms (see the live-pass comment).
  if(derivedCoarse){
    if(deltaAsset){
      //Captured commit: the frozen delta grid IS what replay/stream-in apply —
      //apply it live too, wrapped in before/after patches for undo.
      var LR = ALand.runtime.layers && ALand.runtime.layers.LayerReplay;
      for(var clod = 1; LR && clod <= srcCache.maxLod; clod++){
        var clws = tileSize * (1 << clod);
        var cMinTx = Math.floor(uMinX / clws), cMaxTx = Math.floor(uMaxX / clws);
        var cMinTy = Math.floor(uMinZ / clws), cMaxTy = Math.floor(uMaxZ / clws);
        for(var cty = cMinTy; cty <= cMaxTy; cty++){
          for(var ctx = cMinTx; ctx <= cMaxTx; ctx++){
            var cid = tileMath.tileId(clod, ctx, cty);
            var ctile = field.cache.get(cid); if(!ctile) continue;
            var cwpp = clws / (tileSize - 1);
            var cOriginX = ctx * clws, cOriginZ = cty * clws;
            var cbx0 = Math.max(0, Math.floor((uMinX - cOriginX) / cwpp));
            var cbx1 = Math.min(tileSize - 1, Math.ceil((uMaxX - cOriginX) / cwpp));
            var cby0 = Math.max(0, Math.floor((uMinZ - cOriginZ) / cwpp));
            var cby1 = Math.min(tileSize - 1, Math.ceil((uMaxZ - cOriginZ) / cwpp));
            if(cbx1 < cbx0 || cby1 < cby0) continue;
            var cbbox = { x: cbx0, y: cby0, w: cbx1 - cbx0 + 1, h: cby1 - cby0 + 1 };
            var cBefore = field.copyRegion(ctile, cbbox);
            //Fires _onTilePreEdit, writes covAccum, marks + invalidates itself.
            LR.applyBakeAssetToTile(director, ctile, cid, deltaAsset, 1);
            var cAfter = field.copyRegion(ctile, cbbox);
            var changed = false;
            for(var cc = 0; cc < cAfter.length; cc++){ if(cAfter[cc] !== cBefore[cc]){ changed = true; break; } }
            if(!changed) continue;
            subPatches.push(new ALand.runtime.tools._FieldTilePatch(field, director, ctile, cid, clod, ctx, cty, cbbox, cBefore, cAfter));
            tilesTouched++;
          }
        }
      }
    } else if(journalPatch){
      //Journaled (legacy/non-captured) transform: box-filtered LOD-0 deltas,
      //identical to the stream-in derivation.
      var coarseT = this._applyDeltasToCoarseLods(field, journalPatch.regions, uMinX, uMinZ, uMaxX, uMaxZ, tileSize, covAccum);
      for(var cq = 0; cq < coarseT.patches.length; cq++) subPatches.push(coarseT.patches[cq]);
      tilesTouched += coarseT.tilesTouched;
    }
  }

  if(subPatches.length === 0) return null;
  var cmd = new ALand.runtime.tools._CompositeCommand(subPatches, tilesTouched);
  cmd.deltaAsset = deltaAsset;
  return cmd;
};

//Capture a committed transform as a FROZEN LOD-0 height-delta grid over the union AABB —
//the replayable form of "cut what you see". finalVal is evaluated against the current
//COMPOSITED surface (best cached LOD per cell), so the recorded delta removes/adds exactly
//what was on screen regardless of which layer (or the streamed base) contributed the
//geometry; the parametric replay could only ever cut the active layer's own contribution,
//which was the "cut leaves the terrain behind after a re-fold/reload" residue bug. Replay
//and stream-in re-apply the grid via LayerReplay.applyBakeAssetToTile (bake convention).
//Grid cell CENTRES sit exactly on LOD-0 texel positions (asset origin/span are chosen so
//applyBakeAssetToTile's (i+0.5)/n mapping lands on texels → ~1:1 bilinear at LOD-0);
//grids wider than DELTA_MAX_DIM cells degrade proportionally (with a console warning).
//Returns { delta, w, h, originX, originZ, spanX, spanZ } or null when nothing changed.
ALand.runtime.tools.BrushEngine.prototype._captureRegionDelta = function(field, finalVal, minX, minZ, maxX, maxZ, tileSize){
  var tileMath = ALand.core.tileMath;
  var maxLod = this.director.heightSource.maxLod;
  var wpp0 = tileSize / (tileSize - 1);              //LOD-0 world units per texel
  //Texel index range covering the AABB (world texel x = i·wpp0; the world starts at 0).
  var i0 = Math.max(0, Math.floor(minX / wpp0)), i1 = Math.max(i0, Math.ceil(maxX / wpp0));
  var j0 = Math.max(0, Math.floor(minZ / wpp0)), j1 = Math.max(j0, Math.ceil(maxZ / wpp0));
  var cap = ALand.runtime.tools.BrushEngine.DELTA_MAX_DIM;
  var k = Math.ceil(Math.max(i1 - i0 + 1, j1 - j0 + 1) / cap);   //coarsen factor (1 = texel-exact)
  if(k > 1) console.warn('[a-land] transform delta capped at ' + cap + ' cells/axis — recording at 1/' + k + ' resolution');
  var cell = k * wpp0;
  var gw = Math.ceil((i1 - i0 + 1) / k), gh = Math.ceil((j1 - j0 + 1) / k);
  var rox = (i0 - 0.5) * wpp0, roz = (j0 - 0.5) * wpp0;   //cell 0 centre = texel i0/j0
  var delta = new Float32Array(gw * gh), any = false;
  for(var gz = 0; gz < gh; gz++){
    var wz = roz + (gz + 0.5) * cell;
    for(var gx = 0; gx < gw; gx++){
      var wx = rox + (gx + 0.5) * cell;
      //Current surface from the best cached LOD (fine→coarse walk). A cell with nothing
      //cached at any LOD stays delta 0 — its `cur` is unknowable and the live pass could
      //not have edited it either.
      var cur = -1;
      for(var lod = 0; lod <= maxLod; lod++){
        var hit = this._tileAtWorld(field, wx, wz, lod, tileSize);
        if(!hit) continue;
        var tp = hit, tile = hit.tile;
        var b = tileMath.tileBounds(tp.x, tp.y, lod, tileSize);
        var u = (wx - b.minX) / (b.maxX - b.minX), v = (wz - b.minZ) / (b.maxZ - b.minZ);
        var pxi = Math.min(tile.width - 1, Math.max(0, Math.round(u * (tile.width - 1))));
        var pyi = Math.min(tile.height - 1, Math.max(0, Math.round(v * (tile.height - 1))));
        cur = field.read(tile, pyi * tile.width + pxi);
        break;
      }
      if(cur < 0) continue;
      var nv = finalVal(wx, wz, cur);
      if(nv < 0) nv = 0; else if(nv > 1) nv = 1;
      var dv = nv - cur;
      if(dv > -1e-7 && dv < 1e-7) continue;
      delta[gz * gw + gx] = dv; any = true;
    }
  }
  if(!any) return null;
  return { delta: delta, w: gw, h: gh, originX: rox, originZ: roz, spanX: gw * cell, spanZ: gh * cell };
};

//Record a region's composed edit into the LOD-0 height journal (mirrors
//_recordJournalLod0, but driven by an arbitrary finalVal(wx,wz,cur) over a world
//AABB rather than a brush kernel). Estimates `cur` from the best cached LOD so even
//not-yet-decoded LOD-0 tiles get the right delta on stream-in.
ALand.runtime.tools.BrushEngine.prototype._journalRegion = function(field, finalVal, minX, minZ, maxX, maxZ, tileSize){
  var director = this.director, tileMath = ALand.core.tileMath;
  var hr = Math.max(maxX - minX, maxZ - minZ) / 2 + 2;
  var snap = this._buildSnapshot(field, (minX + maxX) / 2, (minZ + maxZ) / 2, hr, tileSize, 0, this.radiusSnapLod(hr));
  var S = tileSize, worldPerPixel = S / (S - 1);
  var rg = this._lod0Range(minX, minZ, maxX, maxZ, S);
  var regions = [];
  for(var ty = rg.y0; ty <= rg.y1; ty++){
    for(var tx = rg.x0; tx <= rg.x1; tx++){
      var id = tileMath.tileId(0, tx, ty), tile = field.cache.get(id);
      if(!tile && director._residentOnly) continue;      //see _applyHeightStroke
      var originX = tx * S, originZ = ty * S;
      var pxMin = Math.max(0, Math.floor((minX - originX) / worldPerPixel));
      var pxMax = Math.min(S - 1, Math.ceil((maxX - originX) / worldPerPixel));
      var pyMin = Math.max(0, Math.floor((minZ - originZ) / worldPerPixel));
      var pyMax = Math.min(S - 1, Math.ceil((maxZ - originZ) / worldPerPixel));
      if(pxMax < pxMin || pyMax < pyMin) continue;
      var rw = pxMax - pxMin + 1, rh = pyMax - pyMin + 1, deltas = null, falls = null;
      for(var py = pyMin; py <= pyMax; py++){
        var pwz = originZ + py * worldPerPixel;
        for(var pxi = pxMin; pxi <= pxMax; pxi++){
          var pwx = originX + pxi * worldPerPixel, i = py * S + pxi;
          var cur = tile ? field.read(tile, i) : (snap.fallback ? snap.fallback(pwx, pwz) : snap.sample(pwx, pwz));
          var nv = finalVal(pwx, pwz, cur);
          if(nv < 0) nv = 0; else if(nv > 1) nv = 1;
          var delta = nv - cur;
          if(delta > -1e-7 && delta < 1e-7) continue;
          if(!deltas){ deltas = new Float64Array(rw * rh); falls = new Float32Array(rw * rh); }
          var k = (py - pyMin) * rw + (pxi - pxMin);
          deltas[k] = delta; falls[k] = 1;
        }
      }
      if(!deltas) continue;
      var reg = { id: id, x: tx, y: ty, S: S, px0: pxMin, py0: pyMin, w: rw, h: rh, deltas: deltas, falloffs: falls };
      regions.push(reg);
      ALand.core.heightJournal.addRegion(director._heightJournal, reg, 1);
      field.markModified(id, 0);
    }
  }
  if(regions.length === 0) return null;
  return new ALand.runtime.tools._HeightJournalPatch(director, regions);
};

//--- internal command types ---------------------------------------------------

//One tile's before/after patch. Acts as the PaintCommand "image" (writeRegion)
//and re-fires the live-update side effects on undo/redo so save state and
//subscribers stay consistent with what's on screen.
ALand.runtime.tools._FieldTilePatch = function(field, director, tile, id, lod, x, y, bbox, before, after){
  this.field = field; this.director = director; this.tile = tile;
  this.id = id; this.lod = lod; this.x = x; this.y = y;
  this.bbox = bbox; this.before = before; this.after = after;
};
ALand.runtime.tools._FieldTilePatch.prototype._apply = function(pixels){
  this.field.writeRegion(this.tile, this.bbox, pixels);   //sets needsUpdate
  this.field.markModified(this.id, this.lod);
  this.director.worldAuthority.invalidateTile(this.lod, this.x, this.y, 'paint');
};
ALand.runtime.tools._FieldTilePatch.prototype.undo = function(){ this._apply(this.before); };
ALand.runtime.tools._FieldTilePatch.prototype.redo = function(){ this._apply(this.after); };
ALand.runtime.tools._FieldTilePatch.prototype.bytes = function(){
  return (this.before ? this.before.byteLength : 0) + (this.after ? this.after.byteLength : 0);
};

//One stroke's contribution to the LOD-0 edit journal: per-tile dense delta regions
//({ id, x, y, S, px0, py0, w, h, deltas }). Undo/redo only mutate the journal (the source of
//truth for tiles that stream in LATER); the live, currently-cached tiles are reverted exactly
//by the sibling _FieldTilePatches in the same composite. So after Ctrl-Z a hill vanishes from
//the visible mesh (tile patches) AND won't resurrect when its tile re-streams (this patch).
ALand.runtime.tools._HeightJournalPatch = function(director, regions){
  this.director = director; this.regions = regions;
};
ALand.runtime.tools._HeightJournalPatch.prototype._apply = function(sign){
  var J = this.director._heightJournal, r = this.regions;
  for(var k = 0; k < r.length; k++) ALand.core.heightJournal.addRegion(J, r[k], sign);
};
//Undo subtracts this stroke's deltas back out of the journal; redo adds them in.
ALand.runtime.tools._HeightJournalPatch.prototype.undo = function(){ this._apply(-1); };
ALand.runtime.tools._HeightJournalPatch.prototype.redo = function(){ this._apply(1); };
//Bytes held (the undo-budget accounting in layer-bridge).
ALand.runtime.tools._HeightJournalPatch.prototype.bytes = function(){
  var n = 0; for(var k = 0; k < this.regions.length; k++) n += this.regions[k].deltas.byteLength;
  return n;
};

//A stroke can touch several tiles across LODs; the editor's history sees them as
//one undoable unit.
ALand.runtime.tools._CompositeCommand = function(patches, tilesTouched){
  this.patches = patches;
  this.tilesTouched = tilesTouched;
};
ALand.runtime.tools._CompositeCommand.prototype.undo = function(){
  for(var i = 0; i < this.patches.length; i++) this.patches[i].undo();
};
ALand.runtime.tools._CompositeCommand.prototype.redo = function(){
  for(var i = 0; i < this.patches.length; i++) this.patches[i].redo();
};
