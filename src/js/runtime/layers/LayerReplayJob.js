//LayerReplayJob — one layer's ISOLATED replay as a pure, self-contained job.
//
//This is the expensive half of TerrainCompositor._layerResult (the full replay of a
//layer's op log over base) packaged so it can run OFF the main thread: the caller ships
//base tile grids + plain ops + tip/bake assets, and gets back the layer's absolute-height
//tiles, soft coverage, and stroke journal — everything the compositor needs to build a
//cache/checkpoint entry, with zero references into the live session. No DOM, no Three,
//no director coupling: the same stub-director trick the Node test harness uses, so this
//file runs identically in a classic Web Worker (editor/src/layer-replay-worker.js), in
//Node tests, and on the main thread (the sync fallback path never uses it, but tests do).
//
//  spec = {
//    tileSize, maxLod, verticalRange:[lo,hi],
//    tiles: [{id, lod, x, y, width, height, data:Float32Array}]   BASE heights (pristine)
//    ops:   [op, ...]                                              plain Operation objects
//    tips:  {tipId → {data:Float32Array, width, height}}           imported brush tips used
//    bakes: {gid → asset}                                          bake/smooth/transform delta grids
//    boundary: bool          also snapshot the state one op short of the tail (the undo ckpt)
//    onProgress(done, total) optional, dab-weighted
//  }
//  returns { final: snapshot, boundary: snapshot|null }
//  snapshot = { tiles:{id→Float32Array}, cov:{id→Float32Array},
//               journal:[{id, x, y, w, h, nz, data:Float64Array}] }
//
//The journal crosses thread boundaries as heightJournal's wire list: one transferable dense
//Float64Array per LOD-0 tile (heightJournal.fromWire rebuilds the Map on install). final and
//boundary may SHARE a buffer for a tile no later op touched — the worker dedupes transfers.
//
//Classic ES5. Loads under a bare ALand namespace.

ALand.runtime = ALand.runtime || {};
ALand.runtime.layers = ALand.runtime.layers || {};

(function(){
  var L = ALand.runtime.layers;

  //Dab-weighted cost of one op — the unit the async threshold and progress bar share.
  //A dab costs its AREA: one unit per radius-32 dab, so a 256 m-radius dab is 64 units. It
  //used to be one unit per dab whatever the size, which kept a few huge from-afar strokes
  //under the async threshold — replayed on the main thread, no overlay, frozen tab.
  //Grid ops (bake/smooth/transform) re-sample every resident tile once: a flat mid-size
  //charge. Clear is a memset. Shared with TerrainCompositor's async classifier.
  function opCost(op){
    if(!op) return 0;
    if(op.kind === 'stroke'){
      var p = op.payload || {}, r = p.radius || 0;
      return ((p.dabs || []).length) * Math.max(1, (r / 32) * (r / 32));
    }
    if(op.kind === 'clear') return 1;
    return 24;
  }

  //Only the fields applyBakeAssetToTile reads — never the whole asset (erosion analysis
  //maps and friends would structured-clone hundreds of MB for nothing, and the in-process
  //repair path has no business holding references to them either).
  function gridShipment(a){
    return { delta: a.delta, w: a.w, h: a.h, worldX: a.worldX, worldZ: a.worldZ,
             originX: a.originX, originZ: a.originZ, spanX: a.spanX, spanZ: a.spanZ, sharp: a.sharp };
  }

  L.LayerReplayJob = {
    opCost: opCost,

    //Build the `tips` + `bakes` halves of a run() spec by resolving each op's assets
    //through a replay ctx (resolveTip/resolveBake/resolveNoise — see the editor's
    //_replayCtx). Shared by the editor's worker shipment (layer-bridge._replayAsync) and
    //by TerrainCompositor's in-process scoped repair, so the two can never drift on which
    //ops carry an asset id or how noise grids are keyed ('noise:' + op.action, since a
    //worker has no GPU and the main thread pre-resolves them).
    collectAssets: function(plainOps, ctx){
      var tips = {}, bakes = {};
      if(!ctx) return { tips: tips, bakes: bakes };
      for(var i = 0; i < (plainOps || []).length; i++){
        var op = plainOps[i]; if(!op) continue;
        var p = op.payload || {};
        if(p.tipId && !tips[p.tipId]){
          var tip = ctx.resolveTip ? ctx.resolveTip(p.tipId) : null;
          if(tip && tip.data) tips[p.tipId] = { data: tip.data, width: tip.width, height: tip.height };
        }
        var gid = (op.kind === 'bake' || op.kind === 'smooth') ? p.bakeId
                : (op.kind === 'transform' && (!p.field || p.field === 'height')) ? p.deltaId : null;
        if(gid && !bakes[gid]){
          var a = ctx.resolveBake ? ctx.resolveBake(gid) : null;
          if(a && a.delta) bakes[gid] = gridShipment(a);
        }
        if(op.kind === 'noise'){
          var na = ctx.resolveNoise ? ctx.resolveNoise(op) : null;
          if(na && na.delta) bakes['noise:' + op.action] = gridShipment(na);
        }
      }
      return { tips: tips, bakes: bakes };
    },

    run: function(spec){
      var tileSize = spec.tileSize, ops = spec.ops || [];

      //--- stub director: the same shape the Node harness + BrushEngine agree on ------
      var map = new Map();
      var cache = { map: map, get: function(id){ var e = map.get(id); return e ? e.tile : null; } };
      var director = {
        _ready: true,
        heightSource: { tileSize: tileSize, maxLod: spec.maxLod },
        heightCache: cache,
        mapJson: { bounds: { verticalRange: spec.verticalRange || [0, 1] } },
        worldAuthority: { invalidateTile: function(){} },
        _modifiedHeightTiles: new Set(),
        _heightJournal: new Map(),
        _compBase: {},
        _coverageAccum: {},
        _onTilePreEdit: function(id, lod, tile){
          if(director._compBase[id] === undefined && tile && tile.data) director._compBase[id] = tile.data.slice();
        },
        //Same journal as TerrainDirector.addHeightJournalDelta (ALand.core.heightJournal).
        addHeightJournalDelta: function(lod0TileId, x, y, texel, w, h, delta){
          ALand.core.heightJournal.add(this._heightJournal, lod0TileId, x, y, texel, w, h, delta);
        }
      };
      var tiles = spec.tiles || [];
      for(var t = 0; t < tiles.length; t++){
        var s = tiles[t];
        map.set(s.id, { tile: { data: s.data, width: s.width, height: s.height,
                                x: s.x, y: s.y, lod: s.lod, texture: {} }, lastUsed: 0 });
      }
      var engine = new ALand.runtime.tools.BrushEngine(director);
      director.getBrushEngine = function(){ return engine; };
      director.paintStroke = function(opts){ return engine.applyStroke(opts); };

      //--- replay ctx: reconstruct tips locally, resolve bake grids from the shipment --
      var tipCache = {};
      var ctx = {
        field: function(){ return new ALand.runtime.tools.HeightField(director); },
        resolveTip: function(tipId){
          if(!tipId || !spec.tips || !spec.tips[tipId]) return null;
          return tipCache[tipId] || (tipCache[tipId] = ALand.runtime.tools.BrushTip(spec.tips[tipId]));
        },
        resolveBake: function(gid){ return (spec.bakes && gid) ? (spec.bakes[gid] || null) : null; },
        //Noise ops resolve to grids the MAIN thread already generated (a worker has no
        //GPU; regenerating on CPU here would also race the main thread's cache). The
        //shipment keys them by the op's action number — stable within one job, and it
        //spares the worker any NoiseField/fieldId dependency. Missing = no-op, matching
        //an unresolvable bake.
        resolveNoise: function(op){ return (spec.bakes && op) ? (spec.bakes['noise:' + op.action] || null) : null; },
        absolute: !!spec.absolute            //the layer folds with an absolute blend (flatten.js)
      };

      //--- replay with dab-weighted progress -------------------------------------------
      var total = 0, done = 0, i;
      for(i = 0; i < ops.length; i++) total += opCost(ops[i]);
      function replayRange(from, to){
        for(var k = from; k < to; k++){
          L.LayerReplay.replay(director, [{ op: ops[k] }], ctx);   //sequential == batch replay
          done += opCost(ops[k]);
          if(spec.onProgress) spec.onProgress(done, total);
        }
      }

      //Snapshot the current isolated state: touched tiles (coverage keys), coverage,
      //and the flattened journal — the compositor entry's payload.
      function snapshot(){
        var cov = director._coverageAccum, tilesOut = {}, covOut = {};
        for(var id in cov){
          if(!cov.hasOwnProperty(id)) continue;
          var tile = cache.get(Number(id));
          if(tile && tile.data) tilesOut[id] = tile.data.slice();
          covOut[id] = cov[id].slice();
        }
        //A copy-on-write snapshot: the replay that continues after a boundary snapshot clones
        //any entry it writes, so this one stays frozen without copying a single texel. Deltas
        //stay f64 on the wire (an f32 round would break live == re-streamed coherence).
        var journal = [];
        ALand.core.heightJournal.snapshot(director._heightJournal).forEach(function(e, tid){
          journal.push({ id: tid, x: e.x, y: e.y, w: e.w, h: e.h, nz: e.nz, data: e.data });
        });
        return { tiles: tilesOut, cov: covOut, journal: journal };
      }

      L.LayerReplay.beginReplayScope();
      var boundary = null;
      if(spec.boundary && ops.length > 1){
        replayRange(0, ops.length - 1);
        boundary = snapshot();                    //the state one undo press away
        replayRange(ops.length - 1, ops.length);
      } else {
        replayRange(0, ops.length);
      }
      //`unresolved` travels back with the result so the compositor refuses to CACHE a
      //replay that silently dropped a grid op. The shipment (spec.bakes) is assembled on
      //the main thread from B._bakeAssets, which at boot may not have loaded yet — the
      //replay then produces base + nothing, which is not this layer and must not be
      //installed as if it were. See LayerReplay.unresolvedGrid.
      return { final: snapshot(), boundary: boundary, unresolved: !!L.LayerReplay.unresolvedGrid };
    }
  };
})();
