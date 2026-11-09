//check-kit-deck — a kit road (a railway) is walked ON its deck, not inside it (2026-11-09).
//RouteMeshBuilder bends each kit piece onto the solved bed: a vertex lands at bed + (y - minY)·scale - sinkM. The
//navmesh's footing on a kit road was the bed plus the strip's few-centimetre relief lift, so a railway's ballast and
//sleepers stood over the footing and you walked inside them, as if the road had no floor. Now the footing lift
//includes the kit's DECK: the median of 5 cm strip tops across the middle 40% of its width (by area: not the rails'
//tops, however many vertices they have; not the flanks), scaled, less sinkM.
const C = require('./common.js');
const fs = require('fs');
const path = require('path');
const ALand = C.loadRuntime();
const THREE = C.THREE;
THREE.Vector3 = THREE.Vector3 || function(){};
new Function('ALand', 'THREE', fs.readFileSync(path.resolve(C.ROOT, 'src/js/runtime/objects/RouteMeshBuilder.js'), 'utf8'))(ALand, THREE);
const RMB = ALand.runtime.RouteMeshBuilder;

//a railway's cross-section, 4 m wide (x -2..2): ballast shoulders sloping 0 -> 0.4 m, a 0.4 m ballast top across the
//middle with sleepers to 0.5 m, and two rails standing to 0.65 m at x = ±0.75
const xy = [];
for(let x = -2; x <= 2.001; x += 0.05){
  const ax = Math.abs(x);
  xy.push(x, ax > 1.4 ? 0.4 * (2 - ax) / 0.6 : 0.4);            //ballast
  if(ax < 1.3) xy.push(x, 0.5);                                   //sleepers
}
for(const rx of [-0.75, 0.75]) for(let k = 0; k < 400; k++) xy.push(rx + ((k % 6) - 2.5) * 0.01, 0.55 + (k % 7) * 0.0167);   //rails: thin, vertex-dense
const h = RMB.deckHeightOf(xy, -2, 2, 0);
C.check(Math.abs(h - 0.5) < 0.02, `the deck is the sleepers' top (${h.toFixed(3)} m), not the rails' (0.65) nor the shoulders`);

//the route's lift: the highest deck of the pieces it lays, scaled, less sinkM; piers and unknown assets ignored
RMB.kitDeckFor = (a) => a.deck;
const assets = { rail: { deck: 0.5, config: { scale: 2 } }, post: { deck: 3, config: {} } };
const lift = RMB.kitLiftFor([{ assetId: 'rail', s: 0 }, { assetId: 'rail', s: 4 }, { assetId: 'post', s: 8, pier: true }, { assetId: 'gone', s: 12 }],
  (id) => assets[id], { sinkM: 0.1 });
C.check(Math.abs(lift - 0.9) < 1e-9, `lift = 0.5 x 2 - 0.1 sink = ${lift} (the pier and a missing asset ignored)`);
C.check(RMB.kitLiftFor(null, null, {}) === 0, 'a route with no kit adds no lift');
C.finish();
