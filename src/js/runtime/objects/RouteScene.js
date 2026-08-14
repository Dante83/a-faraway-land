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
    render: function(director, routes, resolve){
      var self = this;
      return Promise.resolve(director && director.materialsReady).then(function(){
        return self._build(director, routes, resolve);
      }, function(){ return self._build(director, routes, resolve); });
    },

    _build: function(director, routes, resolve){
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
          //`materialId` names a map.json material; the builder pulls its source images out of
          //the MaterialLibrary the terrain already loaded, so a road's texture costs no extra
          //download — it is the same material the ribbon under it was painted with.
          surface: RMB.surfaceMaterialFor(director, (r.params && r.params.materialId) || null)
        });
        out.routes++;
        if(list[list.length - 1].surface) out.strips++;
        out.kitPieces += (r.placements || []).length;
      }
      if(!list.length) return out;

      //NO `groundAt`. The builder then reconstructs the carved bed from the solve itself,
      //which in a build is both exact and immediate — see _baseSampler. Sampling the live
      //heightfield instead would read whatever lod had streamed in by load time, and routes
      //are built once.
      RMB.sync(director, list, {resolveAsset: resolve || function(){ return null; }});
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
