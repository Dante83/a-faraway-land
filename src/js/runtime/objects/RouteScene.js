//RouteScene — the compiled-build half of the Paths chunk: turn objects.json's `routes`
//block into real road geometry through RouteMeshBuilder.
//
//THE SEAM THIS FILLS. A road is TWO things, and until now only one of them survived a
//compile. The texture ribbon is filed as a texture-layer op and the roadbed cut as a terrain
//op, so both get baked into the splat and height pyramids and ship for free — which is why a
//build showed the road's PAINT lying on correctly carved ground with no mesh on it. The mesh
//(bent kit pieces + the curve-following texture strip) was only ever live-rendered by the
//editor's layer-bridge from the live route defs, and nothing shipped it. Nothing shipped
//PathSolve or RouteMeshBuilder either, and the compiler's objects fold walked past paths
//layers entirely: four independent gaps, each fatal on its own.
//
//WHAT THE BUILD CARRIES, AND WHY IT IS THE ANSWER AND NOT THE QUESTION. Per route: the packed
//SOLVE (see PathSolve.packSolve) and the resolved kit placements. Not the control points, not
//the params, not the kit. Re-deriving any of that in the viewer would mean re-solving, and a
//build is the one place a route must never be re-solved — its terrain has already been carved
//to the roadbed, so solving against it would stack a second carve on the first and sink the
//road (the editor avoids this by subtracting the route's own carve delta, which a build has
//no way to reconstruct). Resolving placements here would additionally mean shipping the path
//KITS and re-running the seeded walk, for an answer the compiler already had.
//
//WHY IT IS NOT INSIDE ObjectScene. Routes and objects share the asset table and the GLB
//loader, so ObjectScene drives this (one fetch, one load pass, kit pieces and placed trees
//pulled from the same cache) — but what happens to a route afterwards is nothing like what
//happens to an instance: no instancer, no LOD bins, no frustum work, a merged bent mesh per
//(asset, prototype) instead. Keeping that here leaves ObjectScene about objects.
//
//NULL-SAFE BY DESIGN, like its sibling: a build with no routes, a route whose kit GLB 404s,
//a missing material — each degrades to less road, never to a throw.
//
//Classic ES5. Requires THREE + PathSolve + RouteMeshBuilder.

ALand.runtime = ALand.runtime || {};

(function(){

  ALand.runtime.RouteScene = {

    //Build every route in a loaded objects.json.
    //  routes:  doc.routes — [{pathId, layerId, visible, params, solve (packed), placements}]
    //  resolve: (assetId) → the same library-shaped asset ObjectScene hands the instancer
    //           ({scene, config, …}), or null
    //Returns a Promise of a small census ({routes, kitPieces, strips}) for the console.
    //
    //ASYNC BECAUSE THE STRIP NEEDS THE MATERIAL LIBRARY. The strip's texture comes out of the
    //terrain's own MaterialLibrary, whose images are still downloading while this runs — and
    //asking for a material too early does not queue, it returns null, so the road would render
    //permanently untextured (grey placeholder ribbon) with nothing to retry it. Wait for
    //director.materialsReady; the kit pieces would not have cared, but they are cheap to wait
    //with. `|| null` covers a world with no materials, where the promise was never created.
    //`junctions` is objects.json's resolved junction list — the ANSWER, shipped, exactly as
    //each route's solve is. It could be re-derived here (where roads meet is a pure function
    //of their solves plus their joins), but that would mean shipping every route's control
    //points and join records purely to recompute something the compiler already knew, and
    //giving the build a second chance to disagree with the editor. Same reasoning as
    //packSolve: ship the answer.
    render: function(director, routes, resolve, junctions){
      var self = this;
      return Promise.resolve(director && director.materialsReady).then(function(){
        return self._build(director, routes, resolve, junctions);
      }, function(){ return self._build(director, routes, resolve, junctions); });
    },

    _build: function(director, routes, resolve, junctions){
      var out = {routes: 0, kitPieces: 0, strips: 0};
      var PS = ALand.runtime.terrain && ALand.runtime.terrain.PathSolve;
      var RMB = ALand.runtime.RouteMeshBuilder;
      if(!director || !PS || !RMB || !routes || !routes.length) return out;

      var list = [];
      for(var i = 0; i < routes.length; i++){
        var r = routes[i];
        //A hidden paths layer ships flagged rather than stripped, exactly as a hidden objects
        //layer does — hiding is an authoring state, and revealing it should not need a recompile.
        if(!r || r.visible === false) continue;
        var solve = PS.unpackSolve(r.solve);
        if(!solve) continue;
        list.push({
          pathId: r.pathId, solve: solve, params: r.params || solve.params,
          placements: r.placements || null,
          //Edge blend's ground strip (compile's RouteMeshBuilder.edgeProfile) — a build has no
          //live ground at load, so the flanks blend toward what was shipped.
          edgeGround: r.edgeGround || null,
          //`materialId` names a map.json material; the builder pulls its source images out of
          //the MaterialLibrary the terrain already loaded, so a road's texture costs no extra
          //download — it is the same material the ribbon under it was painted with.
          //…unless the route paints its texture only (RMB.stripFor): then the paint is all there is.
          surface: (!RMB.stripFor || RMB.stripFor(r.params || solve.params))
            ? RMB.surfaceMaterialFor(director, (r.params && r.params.materialId) || null) : null
        });
        //How far this road's surface is drawn above its bed, and how far it DIVES at an open
        //route's ends — the navmesh needs both to put the avatar on the road rather than in it,
        //and over grass rather than over a ribbon that has ducked under the terrain. Same two
        //functions the mesh lays its vertices with, so they cannot drift apart.
        list[list.length - 1].liftM = RMB.surfaceLiftFor(list[list.length - 1].surface,
                                                        RMB.worstReliefFor(director),
                                                        list[list.length - 1].params);
        list[list.length - 1].diveM = RMB.endDiveFor(r.params || {});
        //...and what it is made of, so a bridge deck's footsteps are the deck's (footTagsFor).
        if(RMB.footTagsFor){
          var ft = RMB.footTagsFor(director, list[list.length - 1], resolve || null);
          list[list.length - 1].tag = ft.tag;
          list[list.length - 1].deckTag = ft.deckTag;
          list[list.length - 1].footing = ft.movement;
        }
        //Stone or gap underfoot on a kit road (PathNav.pointSampler reads it). Masks are measured
        //lazily, so pieces whose models are still loading start answering once they arrive.
        if(RMB.footPiecesFor) list[list.length - 1].pieces = RMB.footPiecesFor(list[list.length - 1], resolve || null);
        out.routes++;
        if(list[list.length - 1].surface) out.strips++;
        out.kitPieces += (r.placements || []).length;
      }
      if(!list.length) return out;

      //NO `groundAt`. The builder then reconstructs the carved bed from the solve itself,
      //which in a build is both exact and immediate — see _baseSampler. Sampling the live
      //heightfield instead would read whatever lod had streamed in by load time, and routes
      //are built once.
      //
      //⚠ ONE KNOWN COST, recorded rather than papered over: without a sampler the BURIED LIPS
      //(the ribbon's outer columns and the cap's skirt ring) fall back to their fixed drop
      //instead of reaching for the ground — see _skirtY. On level ground that is identical; on
      //an embankment or a crest, where the ground falls away faster than the lip does, a build
      //keeps the mid-air edge the editor no longer has. Fixing it needs ground OUTBOARD of the
      //road, which the packed solve deliberately does not carry (it holds the centreline
      //profile, not a cross-section of the hillside). Handing this one call `director.getHeightAt`
      //would work and is tempting, and it is exactly the hole that lets a coarse lod decide a
      //road's geometry — which is the rule this comment exists to keep.
      RMB.sync(director, list, {resolveAsset: resolve || function(){ return null; },
                                junctions: junctions || null});

      //And tell the navmesh the roads exist. A build has no live solve cache, so without
      //this the avatar falls through every road it can see unless someone happened to export
      //a navmesh bake — the geometry above is drawn and the ground under it is not. `list`
      //is already exactly the shape PathNav wants (pathId + unpacked solve + params), so
      //this is a handoff, not a second unpack. Null-safe like everything else here: a world
      //with no navmesh runtime just keeps the roads it drew.
      //⚠ STASH FIRST, THEN OFFER. getNavmesh() returns null until the director is ready, and
      //routes render off materialsReady — two clocks that are not the same one. If the navmesh
      //runtime does not exist at this instant the roads are simply never handed over, and the
      //symptom is indistinguishable from stale code: the road draws, the avatar walks the
      //terrain under it. Leaving them on the director means whoever builds the runtime picks
      //them up, whichever order the two happen in.
      director._pendingRoutes = { list: list, junctions: junctions || null };
      var nav = director.getNavmesh && director.getNavmesh();
      if(nav && nav.setRoutes) nav.setRoutes(list, junctions || null);
      return out;
    },

    //Every assetId the routes reference, so ObjectScene downloads kit pieces alongside the
    //placed models. Without this a build carries the GLBs (the copy phase ships the whole
    //library) but names none of them in the manifest, and every kit piece silently resolves
    //to null — a bridge with no deck on it.
    assetIds: function(routes){
      var used = {};
      for(var i = 0; i < (routes || []).length; i++){
        var pl = (routes[i] && routes[i].placements) || [];
        for(var j = 0; j < pl.length; j++) if(pl[j] && pl[j].assetId) used[pl[j].assetId] = 1;
      }
      return Object.keys(used);
    }
  };
})();
