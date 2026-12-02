//check-junction-recut — which roads get their ground RE-CUT when junction heights move
//(2026-12-01), through the REAL editor/src/layer-bridge/routes.js in a vm.
//
//The bug: the first junction build of a session compared its anchors against NOTHING, so every
//road with a junction was marked "anchors moved → re-carve", and the user's first road edit
//anywhere re-cut all of them to their current solves. On sunken-shores, editing a road at
//(525, 668) raised a paint-only loop 150 m away by up to 10.1 m ("whilst I'm away on some other
//part of the map, these other roads jump up to their blue line"). And an exact-JSON compare
//re-dirtied roads on bit-level wobble at their junction on every later edit.
//
//What must hold:
//  · the session's first publish, and any anchor drift OUTSIDE a road change (ground warming,
//    a sculpt), re-cuts nothing — it is absorbed into what each road is cut to;
//  · inside a road change, a road whose anchors moved more than 1 cm IS re-cut (that is the
//    reason the machinery exists: a new road meeting an old one re-digs the old one);
//  · sub-centimetre wobble is not a move;
//  · the change window closes at the drain.
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm');
const ROOT = path.resolve(__dirname, '../..');

let pass = 0, fail = 0;
const ok = (c, m) => { if(c){ pass++; console.log('  ok — ' + m); } else { fail++; console.log('  FAIL — ' + m); } };

function world(){
  const table = {};                                  //pathId -> anchors PathJunction would publish
  const PJ = {
    build(routes){ return [{ id: 'j', x: 0, z: 0, y: 0, arms: [] }]; },
    anchorsFor(pid){ return (table[pid] || []).map(a => ({ s: a.s, y: a.y })); },
    mask(){ return null; }
  };
  const ALand = { runtime: { layers: {}, terrain: { PathJunction: PJ } }, core: {} };
  const defs = ['near1', 'near2', 'far'].map(id => ({ layerId: 'P', def: { pathId: id, points: [{ x: 0, z: 0 }], params: {} } }));
  const B = { layers: { _stack: { layers: [] } }, director: {}, getWorldSize: () => [1024, 1024] };
  const ctx = { window: null, ALand, console: { log(){}, warn(){} }, JSON, Math, Object, Array, Infinity, isFinite, String, Number };
  ctx.window = ctx; ctx.ALandEditor = B;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'editor/src/layer-bridge/routes.js'), 'utf8'), ctx,
                  { filename: 'routes.js' });
  const LBP = B._layerBridge;
  //Solves and defs are stubs: this checks the BOOKKEEPING, not the solver.
  B._allRouteDefs = () => defs;
  B.allRouteDefsById = () => { const m = {}; defs.forEach(d => { m[d.def.pathId] = d.def; }); return m; };
  B._ensureRouteSolve = (def) => (B._routeSolves[def.pathId] = B._routeSolves[def.pathId] || { solve: { n: 1, x: [0], z: [0] } });
  const recut = [];
  LBP._commitRouteCarve = (def) => { recut.push(def.pathId); B._routeCutToNow(def.pathId); };
  LBP._pending = true;                               //discs wait for a fold; not under test here
  const publish = () => { B._junctionCache = null; B._routeJunctions(); };
  //A road change files a new def, which moves the junction cache's signature: the settle rebuilds.
  const change = (group) => { LBP._routeChange = true; B._junctionCache = null; LBP._syncJunctionCarves(group); };
  return { B, LBP, table, recut, publish, change };
}

//--- 1. load: the first publish re-cuts nothing -----------------------------------------------
{
  const W = world();
  W.table.near1 = [{ s: 0, y: 5 }]; W.table.near2 = [{ s: 3, y: 5 }]; W.table.far = [{ s: 0, y: 10 }];
  W.publish();
  ok(!W.B._anchorDirty || !Object.keys(W.B._anchorDirty).length, 'first publish of a session marks no road for re-cutting');

  //--- 2. the ground warms / the user sculpts: anchors drift, still no re-cut ------------------
  W.table.far = [{ s: 0, y: 12 }];
  W.publish();
  ok(!W.B._anchorDirty || !Object.keys(W.B._anchorDirty).length, 'anchor drift outside a road change is absorbed, not queued');

  //--- 3. a road change: the two roads meeting it move 30 cm, the far one wobbles ------------
  W.table.near1 = [{ s: 0, y: 5.3 }]; W.table.near2 = [{ s: 3, y: 5.3 }]; W.table.far = [{ s: 0, y: 12 + 1e-9 }];
  W.change(1);
  ok(W.recut.includes('near1') && W.recut.includes('near2'), 'roads whose junction moved 30 cm in a road change are re-cut');
  ok(!W.recut.includes('far'), 'the far road (drifted 2 m BEFORE the change, wobbled 1e-9 during it) is NOT re-cut');
  ok(W.LBP._routeChange === false, 'the change window closes at the drain');

  //--- 4. after the drain: drift is absorbed again ---------------------------------------------
  W.recut.length = 0;
  W.table.near2 = [{ s: 3, y: 6 }];
  W.publish();
  W.change(2);                                       //next edit, somewhere that moves nothing
  ok(!W.recut.includes('near2'), 'a move after the drain is not re-cut by the NEXT, unrelated edit');

  //--- 5. sub-centimetre wobble in a change is not a move; a new junction is ----------------
  W.recut.length = 0;
  W.table.near1 = [{ s: 0, y: 5.3 + 0.004 }];
  W.table.far = [{ s: 0, y: 12 }, { s: 40, y: 9 }];
  W.change(3);
  ok(!W.recut.includes('near1'), '4 mm of wobble does not re-cut');
  ok(W.recut.includes('far'), 'a road that GAINED a junction in a road change is re-cut');
}

console.log('check-junction-recut: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
