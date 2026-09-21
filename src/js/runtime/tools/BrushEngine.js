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
  var amplitude = (ALand.runtime.tools.strengthToMetres(opts.strength) / encSpan) * opacity;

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
  var snapshot = needsSnap
    ? this._buildSnapshot(field, worldX, worldZ, radius, tileSize, opts.squareness || 0)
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
    field: field.name
  };
  //Clone tool: a FROZEN, full-resolution copy of the source region (built once
  //per drag by the editor via buildCloneSource and passed in here), plus the
  //source anchor point. The kernel maps its footprint onto this snapshot, so
  //Clone copies real relief and never reads the live heightmap it's editing.
  stroke.cloneSource    = opts.cloneSource || null;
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

  //--- Authoritative LOD-0 journal pass --------------------------------------
  //Record this stroke into the director's edit journal at LOD-0 granularity,
  //BEFORE the live paint loop runs (so any cached LOD-0 tile is still pristine
  //here and the journalled value matches what the loop will paint). The journal
  //is what makes edits survive streaming: tiles that aren't cached yet still get
  //the edit re-applied the moment they decode (TerrainDirector._applyHeightJournal-
  //ToTile). Height only — splat coherence is a separate field/seam. Returns a
  //_HeightJournalPatch (or null) added to the composite command for undo/redo.
  var journalPatch = (field.name === 'height')
    ? this._recordJournalLod0(field, tool, stroke, params, worldX, worldZ, radius, radiusSq, tileSize)
    : null;

  //--- Footprint traversal -----------------------------------------------------
  //HEIGHT strokes: the kernel runs at LOD 0 ONLY (the saved source); every coarser
  //cached tile then receives this stroke's LOD-0 journal deltas through the shared
  //box-filter derivation (tileMath.boxFilterDeltasToTile) — the SAME code path the
  //journal stream-in re-apply uses, so a live-painted coarse tile and its
  //re-streamed twin are byte-identical (no seams), and coarse relief stays
  //band-limited (evaluating the kernel per coarse texel point-sampled the edit:
  //sharp strokes aliased at texel scale and shimmered under the CDLOD morph).
  //SPLAT strokes keep the all-LOD kernel loop (no journal; separate seam).
  //Each touched tile contributes one before/after patch to the composite command.
  var subPatches = [];
  var tilesTouched = 0;

  //Soft-coverage accumulation (editor compositor only). When set, record the per-texel
  //brush weight into director._coverageAccum so a per-layer replay yields a feathered
  //mask (where + how much the layer touched), used for Replace/Raise/Lower blending.
  //Null during normal live painting → zero overhead.
  var covAccum = (field.name === 'height') ? director._coverageAccum : null;

  var kernelMaxLod = (field.name === 'height') ? 0 : src.maxLod;
  for(var lod = 0; lod <= kernelMaxLod; lod++){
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

        //Editor hook: let a layer compositor snapshot this tile's PRISTINE data the
        //first time any stroke touches it, so it can later restore-to-base + replay
        //(non-destructive layers). Fires before the first write mutates the tile.
        if(field.name === 'height' && director._onTilePreEdit) director._onTilePreEdit(id, lod, tile);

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

            //Clip by the brush's own weight, not a fixed circle, so square/imported
            //tips paint their true (cornered) footprint. Round still skips exactly
            //where it used to (weight is 0 at/outside the rim).
            var falloff = ALand.runtime.tools.tipWeight(stroke, dx, dz, d2, radiusSq);
            if(falloff <= 0) continue;
            //Clip to the active selection (feathered). Outside the region the weight is
            //0, so the pixel is skipped; the edge fades over the selection's feather.
            if(stroke.selection){
              falloff *= ALand.runtime.tools.SelectionMask.weightAt(stroke.selection, pwx, pwz);
              if(falloff <= 0) continue;
            }

            var i = rowBase + px;
            if(covAccum){
              var cb = covAccum[id] || (covAccum[id] = new Float32Array(tile.data.length));
              if(falloff > cb[i]) cb[i] = falloff;   //max coverage across overlapping dabs
            }
            var newVal = tool.value({
              current: field.read(tile, i),
              worldX: pwx, worldZ: pwz,
              falloff: falloff,
              strength: stroke.strength,
              sign: stroke.sign,
              amplitude: stroke.amplitude,
              encSpan: stroke.encSpan,
              params: params,
              stroke: stroke
            });
            if(newVal < 0) newVal = 0; else if(newVal > 1) newVal = 1;
            field.write(tile, i, newVal);
            dirty = true;
          }
        }

        if(!dirty) continue;
        ALand.runtime.streaming.tileTouched(tile);
        field.markModified(id, lod);
        //Undo bookkeeping. A REPLAY caller (op-log rebuild / live preview) throws the
        //returned command away, so building it is pure allocation: `after` is a second
        //copyRegion of the bbox, and the patch RETAINS both it and `before` until
        //applyStroke returns. For a radius-32 dab across ~6 resident LODs that is
        //~200 KB per dab held live — tens of MB over a replayed stroke.
        if(!replay){
          var after = field.copyRegion(tile, bbox);
          director.worldAuthority.invalidateTile(lod, tx, ty, 'paint');
          subPatches.push(new ALand.runtime.tools._FieldTilePatch(field, director, tile, id, lod, tx, ty, bbox, before, after));
        }
        tilesTouched++;
      }
    }
  }

  //Coarse (lod >= 1) height tiles: apply this stroke's box-filtered LOD-0 deltas.
  //Works even when NO LOD-0 tile is cached (paint-from-afar) — the journal pass
  //records deltas residency-independently, so the coarse tile you're looking at
  //updates live with the very data a later stream-in would compose.
  if(field.name === 'height' && journalPatch){
    var coarse = this._applyDeltasToCoarseLods(field, journalPatch.entries,
      worldX - radius, worldZ - radius, worldX + radius, worldZ + radius, tileSize, covAccum);
    for(var cp = 0; cp < coarse.patches.length; cp++) subPatches.push(coarse.patches[cp]);
    tilesTouched += coarse.tilesTouched;
  }

  //The journal patch rides in the same composite so Ctrl-Z reverts both the
  //live tiles AND the journal (otherwise an undone hill would re-appear the next
  //time its tile streamed back in). It's pushed even if tilesTouched is 0 — the
  //journal can hold edits to LOD-0 tiles that aren't cached yet, which is exactly
  //the from-afar case this whole mechanism exists for.
  if(journalPatch) subPatches.push(journalPatch);
  if(subPatches.length === 0) return null;
  return new ALand.runtime.tools._CompositeCommand(subPatches, tilesTouched);
};

//Apply a recorded LOD-0 delta list (journal-pass entries, {x, y, texel, delta,
//falloff}) onto every cached COARSE (lod >= 1) height tile overlapping the edit's
//world AABB, through the shared box-filter derivation — one code path with the
//journal stream-in re-apply, which is what keeps live == re-streamed at every lod.
//Coverage (when covAccum is active, i.e. during a compositor replay) box-filters
//the per-texel brush weights the same way, so the fold's feathered masks are also
//residency-reproducible. Returns { patches: [_FieldTilePatch], tilesTouched }.
ALand.runtime.tools.BrushEngine.prototype._applyDeltasToCoarseLods = function(field, entries, minX, minZ, maxX, maxZ, tileSize, covAccum){
  var director = this.director;
  var tileMath = ALand.core.tileMath;
  var maxLod = director.heightSource.maxLod;
  var patches = [], tilesTouched = 0;
  if(!entries || !entries.length || maxLod < 1) return { patches: patches, tilesTouched: 0 };

  //Global-index maps of this edit's deltas (+ weights for coverage). Shared border
  //texels collide onto one key (equal values) — exact dedupe.
  var gmap = new Map(), wmap = covAccum ? new Map() : null;
  for(var e = 0; e < entries.length; e++){
    var en = entries[e];
    tileMath.deltaMapSet(gmap, en.x, en.y, en.texel, tileSize, en.delta);
    if(wmap) tileMath.deltaMapSet(wmap, en.x, en.y, en.texel, tileSize, (en.falloff != null ? en.falloff : 1));
  }

  var wpp0 = tileSize / (tileSize - 1);
  for(var lod = 1; lod <= maxLod; lod++){
    var lodWorldSize = tileSize * (1 << lod);
    var reach = (1 << (lod - 1)) * wpp0;   //kernel half-width in world units
    var minTx = Math.floor((minX - reach) / lodWorldSize);
    var maxTx = Math.floor((maxX + reach) / lodWorldSize);
    var minTy = Math.floor((minZ - reach) / lodWorldSize);
    var maxTy = Math.floor((maxZ + reach) / lodWorldSize);
    for(var ty = minTy; ty <= maxTy; ty++){
      for(var tx = minTx; tx <= maxTx; tx++){
        var id = tileMath.tileId(lod, tx, ty);
        var tile = field.cache.get(id);
        if(!tile) continue;
        var picks = tileMath.boxFilterDeltasToTile(gmap, lod, tx, ty, tile.width);
        if(picks.size === 0) continue;
        if(director._onTilePreEdit) director._onTilePreEdit(id, lod, tile);
        //Undo bbox = the picks' pixel extents.
        var W = tile.width;
        var pxMin = W, pxMax = -1, pyMin = W, pyMax = -1;
        picks.forEach(function(_d, i){
          var px = i % W, py = (i - px) / W;
          if(px < pxMin) pxMin = px; if(px > pxMax) pxMax = px;
          if(py < pyMin) pyMin = py; if(py > pyMax) pyMax = py;
        });
        var bbox = { x: pxMin, y: pyMin, w: pxMax - pxMin + 1, h: pyMax - pyMin + 1 };
        var before = field.copyRegion(tile, bbox);
        picks.forEach(function(delta, i){
          var nv = tile.data[i] + delta;
          tile.data[i] = nv < 0 ? 0 : (nv > 1 ? 1 : nv);
        });
        if(wmap){
          var cw = tileMath.boxFilterDeltasToTile(wmap, lod, tx, ty, tile.width);
          var cb = covAccum[id] || (covAccum[id] = new Float32Array(tile.data.length));
          cw.forEach(function(wv, i){ if(wv > cb[i]) cb[i] = wv; });
        }
        var after = field.copyRegion(tile, bbox);
        ALand.runtime.streaming.tileTouched(tile);
        field.markModified(id, lod);
        director.worldAuthority.invalidateTile(lod, tx, ty, 'paint');
        patches.push(new ALand.runtime.tools._FieldTilePatch(field, director, tile, id, lod, tx, ty, bbox, before, after));
        tilesTouched++;
      }
    }
  }
  return { patches: patches, tilesTouched: tilesTouched };
};

//Record the stroke into the director's LOD-0 edit journal. Mirrors the lod===0
//iteration of the footprint loop, but reads `current` from the pristine cached
//tile when present (this runs before the live loop writes) and falls back to the
//pre-stroke snapshot when the LOD-0 tile isn't streamed yet — so the journalled
//value is correct regardless of what's cached. Returns a _HeightJournalPatch
//capturing before/after for every touched LOD-0 texel, or null if none.
ALand.runtime.tools.BrushEngine.prototype._recordJournalLod0 = function(field, tool, stroke, params, worldX, worldZ, radius, radiusSq, tileSize){
  var director = this.director;
  var tileMath = ALand.core.tileMath;
  var snapshot = stroke.snapshot;
  var lodWorldSize = tileSize;                       //LOD 0
  var worldPerPixel = lodWorldSize / (tileSize - 1);

  var minTx = Math.floor((worldX - radius) / lodWorldSize);
  var maxTx = Math.floor((worldX + radius) / lodWorldSize);
  var minTy = Math.floor((worldZ - radius) / lodWorldSize);
  var maxTy = Math.floor((worldZ + radius) / lodWorldSize);

  var entries = [];
  for(var ty = minTy; ty <= maxTy; ty++){
    for(var tx = minTx; tx <= maxTx; tx++){
      var id = tileMath.tileId(0, tx, ty);
      var tile = field.cache.get(id);
      var originX = tx * lodWorldSize, originZ = ty * lodWorldSize;

      var pxMin = Math.max(0, Math.floor((worldX - radius - originX) / worldPerPixel));
      var pxMax = Math.min(tileSize - 1, Math.ceil((worldX + radius - originX) / worldPerPixel));
      var pyMin = Math.max(0, Math.floor((worldZ - radius - originZ) / worldPerPixel));
      var pyMax = Math.min(tileSize - 1, Math.ceil((worldZ + radius - originZ) / worldPerPixel));
      if(pxMax < pxMin || pyMax < pyMin) continue;

      for(var py = pyMin; py <= pyMax; py++){
        var pwz = originZ + py * worldPerPixel;
        var dz = pwz - worldZ, dz2 = dz * dz;
        if(dz2 > radiusSq) continue;
        for(var px = pxMin; px <= pxMax; px++){
          var pwx = originX + px * worldPerPixel;
          var dx = pwx - worldX, d2 = dx * dx + dz2;

          //Weight-based clip (matches the live loop), so the journal records the same
          //square/imported footprint the paint pass drew — corners can't drift on stream-in.
          var falloff = ALand.runtime.tools.tipWeight(stroke, dx, dz, d2, radiusSq);
          if(falloff <= 0) continue;
          //Same selection clip as the live loop, so streamed-in tiles stay inside the region.
          if(stroke.selection){
            falloff *= ALand.runtime.tools.SelectionMask.weightAt(stroke.selection, pwx, pwz);
            if(falloff <= 0) continue;
          }

          var i = py * tileSize + px;
          var current = tile ? field.read(tile, i) : snapshot.sample(pwx, pwz);
          var newVal = tool.value({
            current: current, worldX: pwx, worldZ: pwz,
            falloff: falloff, strength: stroke.strength, sign: stroke.sign,
            amplitude: stroke.amplitude, encSpan: stroke.encSpan,
            params: params, stroke: stroke
          });
          if(newVal < 0) newVal = 0; else if(newVal > 1) newVal = 1;

          //Store the DELTA this stroke applied. Additive sculpts (raise/lower/
          //noise/stamp/ridge) yield a base-independent delta, so it lands
          //correctly on the real LOD-0 tile whenever it streams in — even though
          //`current` here is only a coarse estimate when LOD 0 isn't cached yet.
          var delta = newVal - current;
          if(delta > -1e-7 && delta < 1e-7) continue;
          //falloff rides along for the coarse-LOD coverage box-filter
          //(_applyDeltasToCoarseLods) — the fold's feathered masks then derive
          //from the same recorded data as the heights.
          entries.push({id: id, x: tx, y: ty, texel: i, delta: delta, falloff: falloff});
          director.addHeightJournalDelta(id, tx, ty, i, tileSize, tileSize, delta);
          field.markModified(id, 0);
        }
      }
    }
  }

  if(entries.length === 0) return null;
  return new ALand.runtime.tools._HeightJournalPatch(director, tileSize, entries);
};

//Build a pre-stroke read window covering the brush bbox, sampled from the BEST
//AVAILABLE LOD per cell (finest cached tile that covers it). Exposes sample(wx,wz)
//(nearest, edge-clamped) plus mean/min/max over the cells actually inside the brush
//footprint (round or square, per squareness — so Flatten/Smooth read the same region
//they paint). Reading the best cached LOD — not LOD 0 only — is what lets neighbourhood
//and aggregate tools (smooth/flatten/erode) work when painting from afar: at that zoom
//no LOD-0 tile is cached, so a LOD-0-only snapshot would read blank and the recorded
//journal deltas would collapse to ~0, leaving finer tiles to revert to pristine heights
//on stream-in. Cells with NO LOD cached at all stay invalid and read back the nearest
//valid value (mean fallback) via sample().
ALand.runtime.tools.BrushEngine.prototype._buildSnapshot = function(field, worldX, worldZ, radius, tileSize, squareness){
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
    }
  };
};

//Build a FROZEN, bilinear, best-resolution sampler over a square region centred
//on (cx,cz) spanning ±(radius+pad). Reads the director's decoded heightfield ONCE
//(now, at call time) into a private grid, so the Clone tool copies a stable source
//even as the stroke edits live tiles — and bilinear interpolation gives smooth
//relief instead of the blocky near-constant that nearest-at-coarse-LOD produced.
//Grid dimension is capped (MAX_DIM) so a huge brush doesn't explode the sample
//count: the step grows instead, which is fine because a big brush copies big
//features. Returns { sample(wx,wz) → normalized [0,1] }. Editor calls this once
//per clone drag and hands the result back through opts.cloneSourceSnapshot.
ALand.runtime.tools.BrushEngine.prototype.buildCloneSource = function(cx, cz, radius){
  var director = this.director;
  //Inverts getHeightAt (metres) back to stored [0,1], so it must use the same
  //denominator getHeightAt does: the encoding.
  var vRange = ALand.core.heightEncoding(director.mapJson);
  var span = (vRange[1] - vRange[0]) || 1;
  var pad = radius + 2;
  var MAX_DIM = 128;
  var step = Math.max(1, (2 * pad) / MAX_DIM);
  var n = Math.max(2, Math.ceil((2 * pad) / step) + 1);
  var originX = cx - pad, originZ = cz - pad;
  var grid = new Float32Array(n * n);
  for(var gz = 0; gz < n; gz++){
    var wz = originZ + gz * step;
    for(var gx = 0; gx < n; gx++){
      var wx = originX + gx * step;
      grid[gz * n + gx] = (director.getHeightAt(wx, wz) - vRange[0]) / span;
    }
  }
  return {
    sample: function(wx, wz){
      var fx = (wx - originX) / step, fz = (wz - originZ) / step;
      if(fx < 0) fx = 0; else if(fx > n - 1) fx = n - 1;
      if(fz < 0) fz = 0; else if(fz > n - 1) fz = n - 1;
      var x0 = Math.floor(fx), z0 = Math.floor(fz);
      var x1 = x0 < n - 1 ? x0 + 1 : x0, z1 = z0 < n - 1 ? z0 + 1 : z0;
      var tx = fx - x0, tz = fz - z0;
      var a = grid[z0 * n + x0], b = grid[z0 * n + x1];
      var c = grid[z1 * n + x0], d = grid[z1 * n + x1];
      return a * (1 - tx) * (1 - tz) + b * tx * (1 - tz) +
             c * (1 - tx) * tz       + d * tx * tz;
    }
  };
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
//Returns { sample(wx,wz)->[0,1], outsideMean, base(wx,wz)->[0,1] }.
//Hard cap on the frozen source grid (cells per axis): 1024² Float32 = 4 MB. A var so
//tests can shrink it to exercise the degraded-resolution path.
ALand.runtime.tools.BrushEngine.REGION_SRC_MAX_DIM = 1024;
//Hard cap on a captured transform-delta grid (cells per axis): 2048² Float32 = 16 MB.
ALand.runtime.tools.BrushEngine.DELTA_MAX_DIM = 2048;

ALand.runtime.tools.BrushEngine.prototype._buildRegionSource = function(field, minX, minZ, maxX, maxZ){
  var tileMath = ALand.core.tileMath;
  var maxLod = this.director.heightSource.maxLod;
  var tileSize = this.director.heightSource.tileSize;
  var compBase = this.director._compBase || {};
  var isHeight = (field.name === 'height');
  var spanX = Math.max(1, maxX - minX), spanZ = Math.max(1, maxZ - minZ);
  var pad = 0.15 * Math.max(spanX, spanZ) + 4;       //ring used for the fill level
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
  function fieldAt(wx, wz){
    for(var lod = 0; lod <= maxLod; lod++){
      var tp = tileMath.worldToTile(wx, wz, lod, tileSize);
      var tile = field.cache.get(tileMath.tileId(lod, tp.x, tp.y));
      if(!tile) continue;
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
  var valid = new Uint8Array(nx * nz);
  var ringSum = 0, ringCnt = 0, allSum = 0, allCnt = 0;
  for(var gz = 0; gz < nz; gz++){
    var wz = oz + gz * step;
    for(var gx = 0; gx < nx; gx++){
      var wx = ox + gx * step, gi = gz * nx + gx;
      var val = fieldAt(wx, wz);
      if(val < 0){ grid[gi] = 0; valid[gi] = 0; continue; }
      grid[gi] = val; valid[gi] = 1;
      allSum += val; allCnt++;
      //Ring sample (outside the core region) → the surrounding fill level.
      if(wx < minX || wx > maxX || wz < minZ || wz > maxZ){ ringSum += val; ringCnt++; }
    }
  }
  //Fallback level for invalid cells: prefer the valid ring mean, else the valid
  //overall mean, else 0. Filling holes with a real level (not 0) keeps the resample
  //smooth and stops the boundary artifact.
  var fallback = ringCnt > 0 ? ringSum / ringCnt : (allCnt > 0 ? allSum / allCnt : 0);
  for(var fi = 0; fi < grid.length; fi++){ if(!valid[fi]) grid[fi] = fallback; }
  //Per-point LAYER BASE. Coverage's base is always 0 (empty = no texture). Height's base
  //is the pre-edit surface snapshot (director._compBase, the height under this layer); a
  //tile with no snapshot yet was never sculpted, so its current value already IS its base.
  //Returns -1 only if no cached tile covers the point (caller falls back to outsideMean).
  function baseAt(wx, wz){
    if(!isHeight) return 0;
    for(var lod = 0; lod <= maxLod; lod++){
      var tp = tileMath.worldToTile(wx, wz, lod, tileSize);
      var id = tileMath.tileId(lod, tp.x, tp.y);
      var tile = field.cache.get(id);
      if(!tile) continue;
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
    sample: sampleGrid,
    //Box-average over ±rWorld metres — the minification filter for scale-down stamps.
    //When several source texels land on one destination texel, a single bilinear tap
    //picks an arbitrary one of them (shimmer/aliasing); averaging the footprint is
    //the correct downsample. Falls back to the plain tap for a sub-cell radius.
    sampleArea: function(wx, wz, rWorld){
      var r = rWorld / step;
      if(r < 0.5) return sampleGrid(wx, wz);
      var cx = (wx - ox) / step, cz = (wz - oz) / step;
      var x0 = Math.round(cx - r), x1 = Math.round(cx + r);
      var z0 = Math.round(cz - r), z1 = Math.round(cz + r);
      if(x0 < 0) x0 = 0; if(z0 < 0) z0 = 0;
      if(x1 > nx - 1) x1 = nx - 1; if(z1 > nz - 1) z1 = nz - 1;
      if(x1 < x0 || z1 < z0) return sampleGrid(wx, wz);
      var sum = 0, cnt = 0;
      for(var gz = z0; gz <= z1; gz++){
        var row = gz * nx;
        for(var gx = x0; gx <= x1; gx++){ sum += grid[row + gx]; cnt++; }
      }
      return sum / cnt;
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
  var cutOnly = !!opts.cutOnly;   //clear the selection to base with NO stamp (the Cut half of cut/paste)

  var px = opts.pivotX, pz = opts.pivotZ;
  var dx = opts.dx || 0, dz = opts.dz || 0;
  var ang = opts.angle || 0, scl = (opts.scale != null ? opts.scale : 1);
  if(scl < 1e-3) scl = 1e-3;
  var ca = Math.cos(ang), sa = Math.sin(ang), iscl = 1 / scl;
  //Inverse map: destination (x,z) → its source point (undo translate, then 1/scale·R(-ang)).
  function invX(x, z){ var ox = x - dx - px, oz = z - dz - pz; return px + iscl * (ca * ox + sa * oz); }
  function invZ(x, z){ var ox = x - dx - px, oz = z - dz - pz; return pz + iscl * (-sa * ox + ca * oz); }

  //Stamp-side selection: the mask is evaluated in SOURCE space (inverse-mapped), so the
  //scale would also scale the on-screen feather band — compressed to a hard edge at
  //scale<1, mushy at scale>1. Scaling the shapes' feather by 1/scl keeps the DESTINATION
  //band ≈ the authored width (clamped so extreme scales stay sane). The cut keeps the
  //original selection: the vacated hole is in destination space already.
  var stampSel = selection;
  if(Math.abs(scl - 1) > 1e-3 && selection.shapes){
    var fMul = Math.min(4, Math.max(0.25, iscl)), shs = [];
    for(var si = 0; si < selection.shapes.length; si++){
      var s0 = selection.shapes[si], sc = {};
      for(var sk in s0){ if(s0.hasOwnProperty(sk)) sc[sk] = s0[sk]; }
      sc.feather = (s0.feather || 0) * fMul;
      shs.push(sc);
    }
    stampSel = { shapes: shs };
  }
  //Minification filter: at scale < ~2/3 several source texels collapse onto one
  //destination texel, so the stamp box-averages the source footprint (half a
  //destination texel, mapped to source space) instead of single-tapping it.
  var minRad = (iscl > 1.5 && source.sampleArea) ? iscl * 0.5 : 0;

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
    var sx = invX(wx, wz), sz = invZ(wx, wz), ws = SM.weightAt(stampSel, sx, sz);
    if(ws > 0){
      //Stamp the layer's CONTRIBUTION, not its absolute value: lift the source's delta over
      //its OWN base (sample − base at the source point) and re-seat it on the DESTINATION's
      //base. Otherwise the source's ground elevation rides along and the chunk "jumps up" when
      //dropped onto terrain of a different height. Both base()s are frozen world samplers, so
      //the stamped interior stays LOD-consistent. Coverage bases are 0 ⇒ this reduces to the
      //raw sample, so textures are unaffected.
      var srcVal = minRad > 0 ? source.sampleArea(sx, sz, minRad) : source.sample(sx, sz);
      var sB = source.base(sx, sz), dB = source.base(wx, wz);
      var stamped = (sB >= 0 && dB >= 0) ? (dB + (srcVal - sB)) : srcVal;
      v += (stamped - v) * ws;
    }
    return v;
  }

  //Union AABB of the source region and the forward-transformed source region, padded.
  function fwdX(x, z){ var ox = x - px, oz = z - pz; return px + scl * (ca * ox - sa * oz) + dx; }
  function fwdZ(x, z){ var ox = x - px, oz = z - pz; return pz + scl * (sa * ox + ca * oz) + dz; }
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
  //journal via _recordJournalLod0 before their paint loop).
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
      var coarseT = this._applyDeltasToCoarseLods(field, journalPatch.entries, uMinX, uMinZ, uMaxX, uMaxZ, tileSize, covAccum);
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
        var tp = tileMath.worldToTile(wx, wz, lod, tileSize);
        var tile = field.cache.get(tileMath.tileId(lod, tp.x, tp.y));
        if(!tile) continue;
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
  var snap = this._buildSnapshot(field, (minX + maxX) / 2, (minZ + maxZ) / 2,
    Math.max(maxX - minX, maxZ - minZ) / 2 + 2, tileSize, 0);
  var lodWorldSize = tileSize, worldPerPixel = lodWorldSize / (tileSize - 1);
  var minTx = Math.floor(minX / lodWorldSize), maxTx = Math.floor(maxX / lodWorldSize);
  var minTy = Math.floor(minZ / lodWorldSize), maxTy = Math.floor(maxZ / lodWorldSize);
  var entries = [];
  for(var ty = minTy; ty <= maxTy; ty++){
    for(var tx = minTx; tx <= maxTx; tx++){
      var id = tileMath.tileId(0, tx, ty), tile = field.cache.get(id);
      var originX = tx * lodWorldSize, originZ = ty * lodWorldSize;
      var pxMin = Math.max(0, Math.floor((minX - originX) / worldPerPixel));
      var pxMax = Math.min(tileSize - 1, Math.ceil((maxX - originX) / worldPerPixel));
      var pyMin = Math.max(0, Math.floor((minZ - originZ) / worldPerPixel));
      var pyMax = Math.min(tileSize - 1, Math.ceil((maxZ - originZ) / worldPerPixel));
      if(pxMax < pxMin || pyMax < pyMin) continue;
      for(var py = pyMin; py <= pyMax; py++){
        var pwz = originZ + py * worldPerPixel;
        for(var pxi = pxMin; pxi <= pxMax; pxi++){
          var pwx = originX + pxi * worldPerPixel, i = py * tileSize + pxi;
          var cur = tile ? field.read(tile, i) : snap.sample(pwx, pwz);
          var nv = finalVal(pwx, pwz, cur);
          if(nv < 0) nv = 0; else if(nv > 1) nv = 1;
          var delta = nv - cur;
          if(delta > -1e-7 && delta < 1e-7) continue;
          entries.push({ id: id, x: tx, y: ty, texel: i, delta: delta });
          director.addHeightJournalDelta(id, tx, ty, i, tileSize, tileSize, delta);
          field.markModified(id, 0);
        }
      }
    }
  }
  if(entries.length === 0) return null;
  return new ALand.runtime.tools._HeightJournalPatch(director, tileSize, entries);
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

//One stroke's contribution to the LOD-0 edit journal. Undo/redo only mutate the
//journal Map (the source of truth for tiles that stream in LATER); the live,
//currently-cached tiles are reverted exactly by the sibling _FieldTilePatches in
//the same composite. So after Ctrl-Z a hill vanishes from the visible mesh (tile
//patches) AND won't resurrect when its tile re-streams (this patch).
ALand.runtime.tools._HeightJournalPatch = function(director, tileSize, entries){
  this.director = director; this.tileSize = tileSize; this.entries = entries;
};
ALand.runtime.tools._HeightJournalPatch.prototype._apply = function(sign){
  var d = this.director, ts = this.tileSize, e = this.entries;
  for(var k = 0; k < e.length; k++){
    var en = e[k];
    d.addHeightJournalDelta(en.id, en.x, en.y, en.texel, ts, ts, en.delta * sign);
  }
};
//Undo subtracts this stroke's deltas back out of the journal; redo adds them in.
ALand.runtime.tools._HeightJournalPatch.prototype.undo = function(){ this._apply(-1); };
ALand.runtime.tools._HeightJournalPatch.prototype.redo = function(){ this._apply(1); };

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
