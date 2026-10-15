//check-forced-states — the Stairs and Bridge tools (2026-10-14).
//
//Both draw an ordinary route whose params carry forceState: the WHOLE route becomes one
//stairs or one bridge span, whatever the ground says, landing on the ground at the two
//ends you clicked. A bridge can also stand piers under its deck (a kit's `pier` bit), which
//layoutKit places and RouteMeshBuilder stands upright — top at the deck, foot in the ground.
const { loadSolver, loadMeshBuilder, ramp, gully, flat, mulberry32, assert, approx } = require('./common');

const PS = loadSolver();

function line(z0, z1){ return [{ x: 0, y: 0, z: z0 }, { x: 0, y: 0, z: (z0 + z1) / 2 }, { x: 0, y: 0, z: z1 }]; }
//What _routeParams sends for the two tools.
const STAIRS = { forceState: 'stairs', maxGradePct: 0, autoStairs: false, autoBridge: false };
const BRIDGE = { forceState: 'bridge', maxGradePct: 0, autoStairs: false, autoBridge: false };

//--- forced stairs ---------------------------------------------------------------------
{
  //A 30% ramp: well under the auto-stairs trigger (45%), so a Road would never step here.
  const g = ramp(0.3, 5);
  const sv = PS.solve({ points: line(0, 40), curve: 'line', sampleHeight: g,
                        params: Object.assign({ stepRiseM: 0.2, stepM: 0.25 }, STAIRS) });
  assert(sv.spans.length === 1 && sv.spans[0].state === 'stairs', 'whole route is ONE stairs span');
  assert(approx(sv.spans[0].s0, 0) && approx(sv.spans[0].s1, sv.length), 'the span runs end to end');
  assert(approx(sv.y[0], g(0, 0), 1e-3) && approx(sv.y[sv.n - 1], g(0, 40), 1e-3),
         `lands on the ground at both clicked ends (${sv.y[0].toFixed(2)}, ${sv.y[sv.n - 1].toFixed(2)})`);
  const rise = g(0, 40) - g(0, 0), want = Math.ceil(rise / 0.2);
  const levels = new Set();
  for(let i = 1; i < sv.n - 1; i++) levels.add(sv.y[i].toFixed(4));
  assert(levels.size === want, `${levels.size} treads for a ${rise.toFixed(1)} m climb at 0.2 m risers (want ${want})`);
  let tooBig = 0;
  for(let i = 1; i < sv.n - 1; i++) if(Math.abs(sv.y[i] - sv.y[i - 1]) > 0.2 + 1e-3) tooBig++;
  assert(tooBig === 0, 'no riser taller than Step Rise');

  //The kit lays one stair bit per tread.
  const places = PS.layoutKit(sv, { stairs: { repeat: [{ key: 'step', lenM: 0.5, weight: 1 }] } },
                              { gapM: 0, rand: mulberry32(1) });
  assert(places.length === want && places.every(p => p.key === 'step'), `one stair bit per tread (${places.length})`);

  //Same ground as a plain Road: no stairs (30% < 45%) — forceState null changes nothing.
  const road = PS.solve({ points: line(0, 40), curve: 'line', sampleHeight: g, params: { stepM: 0.25 } });
  assert(road.spans.every(sp => sp.state === 'surface'), 'a Road on the same slope stays a road');
}

//--- a loop is never forced ------------------------------------------------------------
{
  const loop = [{ x: 0, y: 0, z: 0 }, { x: 30, y: 0, z: 0 }, { x: 15, y: 0, z: 30 }];
  const sv = PS.solve({ points: loop, closed: true, curve: 'line', sampleHeight: flat(10), params: STAIRS });
  assert(sv.spans.every(sp => sp.state !== 'stairs'), 'a closed route ignores forceState');
}

//--- forced bridge ---------------------------------------------------------------------
{
  //A 40 m-wide, 10 m-deep gully between banks at 20 m.
  const g = gully(30, 40, 10, 20);
  const sv = PS.solve({ points: line(10, 50), curve: 'line', sampleHeight: g,
                        params: Object.assign({ pierSpacingM: 10 }, BRIDGE) });
  assert(sv.spans.length === 1 && sv.spans[0].state === 'bridge', 'whole route is ONE bridge span');
  assert(approx(sv.y[0], g(0, 10), 1e-3) && approx(sv.y[sv.n - 1], g(0, 50), 1e-3), 'deck meets the banks where you clicked');
  let straight = true;
  for(let i = 0; i < sv.n; i++) if(!approx(sv.y[i], 20, 1e-3)) straight = false;
  assert(straight, 'the deck chords straight across (does not dip into the gully)');
  const deckW = PS.bridgeWeight(sv);
  assert(deckW(sv.length / 2) === 0, 'nothing is carved under the deck');

  //Piers: round(40/10) − 1 = 3, evenly spaced, top at the deck, foot on the ground.
  const kit = { bridge: { repeat: [{ key: 'deck', lenM: 4, weight: 1 }], pier: { key: 'pier', lenM: 1 } } };
  const places = PS.layoutKit(sv, kit, { gapM: 0, rand: mulberry32(2) });
  const piers = places.filter(p => p.pier);
  assert(piers.length === 3, `${piers.length} piers at 10 m spacing over a 40 m deck`);
  assert(piers.every(p => p.key === 'pier' && approx(p.topY, 20, 1e-3)), 'each pier tops out at the deck');
  assert(piers.every(p => approx(p.baseY, g(p.x, p.z), 0.05)), 'each pier stands on the ground under it');
  assert(places.filter(p => p.key === 'deck').length > 0, 'the deck is still laid');

  //A kit without a pier bit stands no piers; neither does a pier spot that is barely off the ground.
  assert(!PS.layoutKit(sv, { bridge: kit.bridge.repeat && { repeat: kit.bridge.repeat } }, { rand: mulberry32(2) })
           .some(p => p.pier), 'no Pier bit → no piers');
  const shallow = PS.solve({ points: line(10, 50), curve: 'line', sampleHeight: gully(30, 40, 0.3, 20),
                             params: Object.assign({ pierSpacingM: 10 }, BRIDGE) });
  assert(!PS.layoutKit(shallow, kit, { rand: mulberry32(2) }).some(p => p.pier), 'no stub piers over a shallow dip');

  //Stand one up in the builder: a 1 m box becomes deck-to-ground (plus the 0.3 m bury).
  const RMB = loadMeshBuilder();
  function V(){ this.x = 0; this.y = 0; this.z = 0; }
  V.prototype.fromBufferAttribute = function(a, i){ this.x = a.array[i * 3]; this.y = a.array[i * 3 + 1]; this.z = a.array[i * 3 + 2]; return this; };
  V.prototype.applyMatrix4 = function(){ return this; };
  V.prototype.multiplyScalar = function(k){ this.x *= k; this.y *= k; this.z *= k; return this; };
  global.THREE.Vector3 = V;
  const box = [];
  for(const x of [-0.5, 0.5]) for(const y of [0, 1]) for(const z of [-0.5, 0.5]) box.push(x, y, z);
  const geometry = {
    getAttribute: (n) => n === 'position' ? { count: 8, array: box, itemSize: 3 } : null,
    getIndex: () => null, groups: [], attributes: { position: 1 }
  };
  const proto = { geometry, cl: null };
  const pier = piers[1], sink = 0.04;
  const geo = RMB.bendProtoForTest(sv, proto, [pier], 1, 0, sink, () => 20, 1);
  const ys = [], xs = [], zs = [], pos = geo.attributes.position.array;
  for(let i = 0; i < pos.length; i += 3){ xs.push(pos[i]); ys.push(pos[i + 1]); zs.push(pos[i + 2]); }
  assert(approx(Math.max(...ys), pier.topY - sink, 1e-4), `pier top meets the deck underside (${Math.max(...ys).toFixed(3)})`);
  assert(approx(Math.min(...ys), pier.baseY - 0.3, 1e-4), `pier foot is buried 0.3 m (${Math.min(...ys).toFixed(3)})`);
  assert(approx(Math.max(...zs) - Math.min(...zs), 1, 1e-4) && approx(Math.max(...xs) - Math.min(...xs), 1, 1e-4),
         'the pier keeps its footprint (rigid, not bent or stretched along the route)');
}
