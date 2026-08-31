//ObjectScene — load a compiled build's placed objects and hand them to the ObjectInstancer.
//
//THE SEAM THIS FILLS. In the editor, placed objects reach the screen through a chain that is
//all authoring: the layer store holds op logs, ObjectCompositor.fold replays them into an
//instance list, ObjectLibrary owns the imported assets, and layer-bridge wires the three
//together on every edit. A dist build has none of that — it must not, since shipping op logs
//would mean shipping the authoring history and replaying it just to reach a state the
//compiler already knew (see compile.js's header on why layers.json is refused).
//
//So the compiler folds instead, exactly as it does for lights: `objects.json` in a build is
//the ANSWER — resolved instances, per layer, plus the asset table they name. This module is
//the reader for that file, and it is the whole objects runtime: fetch the manifest, load each
//referenced GLB, hand ObjectInstancer a plan. Everything after that is machinery the editor
//already exercises — the instancer, its LOD binning, ObjectMaterial adoption, the conform
//attributes — which is the point of doing it this way rather than writing a second renderer.
//
//WHY IT LIVES IN THE RUNTIME AND NOT IN dist/index.html. A hand-written page (the
//green-field-test harness, an example, anything a user writes) gets objects for free by
//loading the same <a-land-terrain>. Putting the fetch in the generated index.html would mean
//only the generated page ever had them.
//
//NULL-SAFE BY DESIGN: a build with no objects.json, an unreadable one, or a GLB that 404s
//each degrade to "fewer objects", never to a throw. A world whose trees fail to load is still
//a world; one that throws during setup is a black screen.
//
//Classic ES5, THREE from the A-Frame global (which is also where GLTFLoader comes from).

ALand.runtime = ALand.runtime || {};

(function(){

  //Resolve `rel` against the directory holding `mapUrl`. The build is relocatable — it may be
  //served from any subdirectory of any host — so every path in it is relative to the map, and
  //nothing may assume the page's own directory (the green-field-test page keeps the build in
  //assets/dist/ and itself at the root).
  function _siblingOf(mapUrl, rel){
    var base = String(mapUrl || '').replace(/[?#].*$/, '');
    var cut = base.lastIndexOf('/');
    return (cut === -1 ? '' : base.slice(0, cut + 1)) + rel;
  }

  function _loadGltf(url){
    return new Promise(function(resolve){
      var L = (typeof THREE !== 'undefined') && THREE.GLTFLoader;
      if(!L){
        console.warn('[a-land objects] THREE.GLTFLoader is not present — no objects will render');
        return resolve(null);
      }
      new L().load(url, function(gltf){ resolve(gltf && gltf.scene ? gltf : null); },
        undefined,
        function(err){
          console.warn('[a-land objects] failed to load ' + url, err);
          resolve(null);      //one dead asset must not take the other 41 with it
        });
    });
  }

  ALand.runtime.ObjectScene = {

    MANIFEST: 'objects.json',

    //Load and render. Resolves to a small report ({assets, instances, layers, missing}) so a
    //caller can log a census; never rejects.
    load: function(director, mapUrl){
      var self = this;
      if(!director || !ALand.runtime.ObjectInstancer){
        return Promise.resolve({assets: 0, instances: 0, layers: 0, missing: []});
      }
      var url = _siblingOf(mapUrl, self.MANIFEST);
      return fetch(url).then(function(r){
        //404 is the ordinary case for a world with no objects, or a build made before this
        //slice shipped. Not a warning.
        if(!r.ok) return null;
        return r.json();
      }, function(){ return null; }).then(function(doc){
        //`layers` OR `routes`: a world can be nothing but roads, and requiring placed
        //instances here would have skipped the render for it entirely.
        if(!doc || (!(doc.layers && doc.layers.length) && !(doc.routes && doc.routes.length))) {
          return {assets: 0, instances: 0, layers: 0, missing: []};
        }
        return self._render(director, mapUrl, doc);
      }).catch(function(err){
        console.warn('[a-land objects] scene load failed; continuing without objects', err);
        return {assets: 0, instances: 0, layers: 0, missing: []};
      });
    },

    _render: function(director, mapUrl, doc){
      //Only fetch assets something actually places. A project accumulates imports; a build
      //ships all of them (they are the asset library), but a 40 MB GLB nothing references is
      //40 MB of download for nothing.
      var used = {};
      var plan = [], total = 0;
      (doc.layers || []).forEach(function(l){
        if(l.visible === false) return;
        var insts = l.instances || [];
        if(!insts.length) return;
        for(var i = 0; i < insts.length; i++) if(insts[i] && insts[i].assetId) used[insts[i].assetId] = 1;
        plan.push({layerId: l.id, instances: insts});
        total += insts.length;
      });

      //Routes reference kit pieces out of the SAME asset table — a fence run and a
      //hand-placed fence post are the same GLB — so they join the download set here rather
      //than fetching a second time. RouteScene is optional: a build made before the paths
      //slice has no `routes` block, and an embedder loading a partial runtime still gets
      //its objects.
      var RS = ALand.runtime.RouteScene;
      var routes = (RS && doc.routes && doc.routes.length) ? doc.routes : null;
      if(routes) RS.assetIds(routes).forEach(function(id){ used[id] = 1; });

      var table = {};
      (doc.assets || []).forEach(function(a){ if(a && a.id) table[a.id] = a; });

      var ids = Object.keys(used), missing = [];
      var byId = {};
      var chain = Promise.resolve();
      ids.forEach(function(id){
        chain = chain.then(function(){
          var a = table[id];
          if(!a || !a.url){ missing.push(id); return; }
          return _loadGltf(_siblingOf(mapUrl, a.url)).then(function(gltf){
            if(!gltf){ missing.push(id); return; }
            //The shape ObjectInstancer._entryFor expects from a library asset: a parsed
            //`.scene` plus the `.config` that decides up-axis, ground conform, wind, cutout
            //and LOD. Carried through the build verbatim so a placed object looks the same
            //in a dist page as it did in the editor.
            byId[id] = {id: id, name: a.name || id, scene: gltf.scene,
                        config: a.config || {}, size: a.size || null};
          });
        });
      });

      return chain.then(function(){
        var inst = director._objectInstancer;
        if(!inst){
          inst = new ALand.runtime.ObjectInstancer(director);
          //The director's tick already drives tickLod off this property (TerrainDirector.js),
          //so assigning it is what starts the LOD/frustum work — there is nothing else to call.
          director._objectInstancer = inst;
        }
        inst.sync(plan, function(id){ return byId[id] || null; });
        var report = {assets: Object.keys(byId).length, instances: total,
                      layers: plan.length, missing: missing};
        console.info('[a-land] objects: ' + report.instances + ' instances across ' +
                     report.layers + ' layer(s), ' + report.assets + ' asset(s)' +
                     (missing.length ? ' — ' + missing.length + ' UNRESOLVED: ' +
                                       missing.join(', ') : ''));
        //After the assets, because a route's kit pieces are among them. Routes are pure
        //geometry — no per-frame work — so this is the last thing the objects load does. It
        //waits on the material library internally, hence the extra hop.
        if(!routes) return report;
        return RS.render(director, routes, function(id){ return byId[id] || null; }, doc.junctions || null)
          .then(function(rr){
            report.routes = rr;
            console.info('[a-land] routes: ' + rr.routes + ' route(s), ' +
                         rr.strips + ' textured strip(s), ' + rr.kitPieces + ' kit piece(s)');
            return report;
          });
      });
    }
  };
})();
