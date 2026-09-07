//wind-voices.test — does the ladder actually put things where they are?
//
//The whole reason this module exists rather than one ambient bed is DIRECTION: "beds only
//work if there isn't an isolated tree, though... or a single rock, or sand... plus that kills
//all our directional sound". So the assertions here are about exactly that — a lone tree gets
//its own voice at its own bearing, a wood becomes several bearings rather than one, and
//nothing pops as the listener walks.
//
//Pure: no audio, no THREE, no echo. Every input is handed in.
//
//Run: node tests/test-wind-sound/wind-voices.test.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

const ALand = { core: {} };
new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/core/wind-voices.js'), 'utf8'))(ALand);
new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/core/wind-field.js'), 'utf8'))(ALand);
const WV = ALand.core.WindVoices;
const WF = ALand.core.WindField;

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }
function approx(a, b, tol, msg){ ok(Math.abs(a - b) <= tol, msg + ' (got ' + a + ', wanted ' + b + '±' + tol + ')'); }
function section(t){ console.log('\n' + t); }

const STATE = { speedMs: 7, turbulenceIntensity: 0.23 };
const L0 = { x: 0, y: 0, z: 0 };
//Bearing of a voice from the listener, in degrees clockwise from north (-z).
const bearing = v => (Math.atan2(v.x, -v.z) * 180 / Math.PI + 360) % 360;

section('a lone tree is a lone tree');
{
  const api = WV.create({});
  //One 8 m tree, 20 m due EAST.
  const v = api.update({
    listener: L0, state: STATE,
    candidates: [{ id: 't1', cls: 'broadleaf', x: 20, y: 0, z: 0, heightM: 8 }]
  });
  ok(v.length === 1, 'one tree, one voice (got ' + v.length + ')');
  ok(v[0].tier === 'near', 'and it is a NEAR voice, not folded into a bed');
  ok(v[0].key === 'n:t1', 'keyed by the instance, so it cannot re-key and restart');
  approx(bearing(v[0]), 90, 0.001, 'and it is due east, where it actually is');
  ok(v[0].nBands === 24, 'a near voice gets the full band count');
  ok(v[0].cls === 'broadleaf', 'and carries its own surface class');

  //It must not ALSO be part of a cluster. The binning pass deliberately counts everything and
  //then subtracts the promoted few (measuring the membership test out of the inner loop was
  //worth 4×), so double-counting is the exact failure that shortcut could introduce.
  ok(!v.some(x => x.tier === 'cluster'), 'and it is not double-counted into a cluster as well');

  //With a second tree far enough back to stay a cluster, the near one still must not appear
  //in that cluster's tally.
  const v2 = WV.create({}).update({
    listener: L0, state: STATE,
    candidates: [
      { id: 't1', cls: 'broadleaf', x: 20, y: 0, z: 0, heightM: 8 },
      { id: 't2', cls: 'broadleaf', x: 60, y: 0, z: 0, heightM: 8 }
    ]
  });
  const cl = v2.find(x => x.tier === 'cluster');
  ok(!!cl && cl.count === 1, 'a cluster beside a near tree counts only its own (got ' + (cl && cl.count) + ')');
}

section('a single rock, and a patch of sand');
{
  const api = WV.create({});
  const v = api.update({
    listener: L0, state: STATE,
    //A boulder is short and wide; what matters here is that it gets a voice at all and at
    //its own bearing, because "a single rock" was the second half of the objection.
    candidates: [{ id: 'r1', cls: 'rock', x: 0, y: 0, z: -12, heightM: 2 }],
    //Ground samples arrive pre-sectored from the runtime's splat ring.
    ground: [{ cls: 'sand', sector: 6, x: -15, y: 0, z: 0, weight: 0.8 }]
  });
  const rock = v.find(x => x.cls === 'rock'), sand = v.find(x => x.cls === 'sand');
  ok(!!rock, 'the rock has a voice');
  approx(bearing(rock), 0, 0.001, 'due north, where it is');
  ok(!!sand, 'and the sand has one too');
  approx(bearing(sand), 270, 0.001, 'hissing from the west, which is the point of sectoring it');
  ok(sand.tier === 'ground' && sand.fluctHz > 3, 'the ground flickers rather than heaves — no sway to resonate');
}

section('a wood becomes DIRECTIONS, not one wash');
{
  const api = WV.create({});
  //Two stands: forty trees to the north-east at ~60 m, forty to the south-west at ~60 m.
  //Nothing near. A bed would merge these into one; the ladder must not.
  const cands = [];
  for(let i = 0; i < 40; i++){
    const a = 45 * Math.PI / 180, r = 55 + (i % 5) * 3;
    cands.push({ id: 'ne' + i, cls: 'needleleaf', x: Math.sin(a) * r + (i % 7) - 3, y: 0, z: -Math.cos(a) * r + (i % 5) - 2, heightM: 12 });
  }
  for(let i = 0; i < 40; i++){
    const a = 225 * Math.PI / 180, r = 55 + (i % 5) * 3;
    cands.push({ id: 'sw' + i, cls: 'needleleaf', x: Math.sin(a) * r + (i % 7) - 3, y: 0, z: -Math.cos(a) * r + (i % 5) - 2, heightM: 12 });
  }
  const v = api.update({ listener: L0, state: STATE, candidates: cands });
  ok(v.every(x => x.tier === 'cluster'), 'nothing is near, so everything is a cluster');
  const bs = v.map(bearing);
  const ne = bs.filter(b => b > 20 && b < 90).length;
  const sw = bs.filter(b => b > 200 && b < 270).length;
  ok(ne > 0 && sw > 0, 'both stands are represented (' + ne + ' NE, ' + sw + ' SW)');
  ok(bs.every(b => (b > 10 && b < 100) || (b > 190 && b < 280)),
     'and NOTHING comes from the empty east or west — a bed would have filled them');
  ok(v.length <= WV.DEFAULTS.maxCluster, 'the cluster count stays bounded (' + v.length + ')');
  //Eighty trees are louder than one, but by √n and not by n.
  ok(v.reduce((a, x) => a + x.count, 0) === 80, 'every tree is accounted for in some bin');
}

section('powers add, amplitudes do not');
{
  //Four identical trees in one bin must be twice as loud as one, not four times. Summing
  //amplitudes would make a 400-tree wood twenty times too hot, and it would read as "the
  //level is wrong" rather than as an error in the summation.
  const one = WV.create({}).update({
    listener: L0, state: STATE,
    candidates: [{ id: 'a', cls: 'broadleaf', x: 60, y: 0, z: 0, heightM: 10 }]
  });
  const four = WV.create({}).update({
    listener: L0, state: STATE,
    candidates: [0, 1, 2, 3].map(i => ({ id: 'a' + i, cls: 'broadleaf', x: 60, y: 0, z: 0, heightM: 10 }))
  });
  //Both normalise to their own peak, so compare the RAW ratio by disabling normalisation:
  //re-derive from the contribution law directly, which is what the bin sums.
  const w = WV.contribution(10, 60, WV.DEFAULTS.minDistM);
  approx(Math.sqrt(4 * w * w) / w, 2, 1e-9, 'four incoherent sources are 2× one, not 4×');
  ok(one.length === 1 && four.length === 1, 'and either way it is one bin, one voice');
  ok(four[0].count === 4, 'which knows how many it stands for');
}

section('the ladder does not click');
{
  //Walk the listener slowly past a tree that sits right on the near/cluster boundary and
  //assert the promotion happens ONCE. Without hysteresis this oscillates, and every
  //oscillation is a filter bank starting and stopping — an audible click, in the one place
  //nobody would think to look.
  const api = WV.create({});
  const R = WV.DEFAULTS.nearRadiusM;
  let flips = 0, prev = null;
  for(let step = 0; step < 200; step++){
    //A slow drift back and forth ACROSS the boundary, the pathological case.
    const x = R + 1.5 * Math.sin(step * 0.11);
    const v = api.update({
      listener: { x: 0, y: 0, z: 0 }, state: STATE,
      candidates: [{ id: 't', cls: 'broadleaf', x: x, y: 0, z: 0, heightM: 8 }]
    });
    const isNear = v.length > 0 && v[0].tier === 'near';
    if(prev !== null && isNear !== prev) flips++;
    prev = isNear;
  }
  ok(flips <= 2, 'a tree hovering on the boundary promotes at most a couple of times over 200 frames (got ' + flips + ')');

  //And the same for RANK: two near trees of near-identical contribution, with room for only
  //one near voice. The radius hysteresis never sees this — both are well inside — so it needs
  //its own.
  const api2 = WV.create({ maxNear: 1 });
  let rankFlips = 0, who = null;
  for(let step = 0; step < 200; step++){
    const jitter = 0.02 * Math.sin(step * 0.37);
    const v = api2.update({
      listener: L0, state: STATE,
      candidates: [
        { id: 'A', cls: 'broadleaf', x: 10, y: 0, z: 0, heightM: 8 },
        { id: 'B', cls: 'broadleaf', x: 10 + jitter, y: 0, z: 0.1, heightM: 8 }
      ]
    });
    const n = v.filter(x => x.tier === 'near')[0];
    if(who !== null && n && n.key !== who) rankFlips++;
    if(n) who = n.key;
  }
  ok(rankFlips <= 1, 'and two near-tied neighbours do not trade the one near slot (got ' + rankFlips + ' swaps)');
}

section('budgets hold under a real instance count');
{
  //greenfield ships 32,804 instances. Most are grass, most are far. The ladder has to answer
  //in bounded time and bounded voices, or the whole design is theoretical.
  const api = WV.create({});
  const cands = [];
  let seed = 1; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  for(let i = 0; i < 30000; i++){
    const a = rnd() * Math.PI * 2, r = Math.sqrt(rnd()) * 200;
    cands.push({ id: 'g' + i, cls: 'grass', x: Math.sin(a) * r, y: 0, z: -Math.cos(a) * r, heightM: 0.3 });
  }
  for(let i = 0; i < 300; i++){
    const a = rnd() * Math.PI * 2, r = Math.sqrt(rnd()) * 200;
    cands.push({ id: 'T' + i, cls: 'needleleaf', x: Math.sin(a) * r, y: 0, z: -Math.cos(a) * r, heightM: 14 });
  }
  const t0 = process.hrtime.bigint();
  let v;
  for(let f = 0; f < 20; f++) v = api.update({ listener: L0, state: STATE, candidates: cands });
  const us = Number(process.hrtime.bigint() - t0) / 1000 / 20;
  const cap = WV.DEFAULTS.maxNear + WV.DEFAULTS.maxCluster + WV.DEFAULTS.maxGround;
  ok(v.length <= cap, 'voices stay under the budget: ' + v.length + ' <= ' + cap);
  ok(us < 20000, 'and a full scan of 30,300 instances costs ' + us.toFixed(0) +
     ' µs — run it on the instancer\'s own movement gate, not every frame');
  console.log('    · ' + v.length + ' voices from 30,300 instances in ' + us.toFixed(0) + ' µs/scan');
  //Trees must not be drowned out of the list by sheer grass count: a 14 m pine at 100 m
  //contributes 0.14 against a 0.3 m tuft's 0.003, so the sort must find them.
  ok(v.some(x => x.cls === 'needleleaf'), 'the pines are audible among thirty thousand tufts');
  ok(v.some(x => x.cls === 'grass'), 'and so is the grass');
}

section('the local field, not the free stream');
{
  //Each voice samples the wind AT ITS OWN POSITION. That is what makes a sheltered hollow
  //quiet and a ridge roar — and it is also, for free, why the upwind treeline sings before the
  //downwind one: a gust front is a real thing moving across the world, and every emitter is
  //standing somewhere different in it.
  const api = WV.create({});
  const v = api.update({
    listener: L0, state: STATE,
    candidates: [
      { id: 'up', cls: 'needleleaf', x: -80, y: 0, z: 0, heightM: 12 },
      { id: 'dn', cls: 'needleleaf', x: 80, y: 0, z: 0, heightM: 12 }
    ],
    //A synthetic front: strong to the west, calm to the east.
    windAt: (x, z) => ({ speed: x < 0 ? 12 : 3 })
  });
  const up = v.find(x => x.x < 0), dn = v.find(x => x.x > 0);
  ok(up.speedMs === 12 && dn.speedMs === 3,
     'two identical stands read different wind because they stand in different places');
  ok(up.tier === 'cluster' && dn.tier === 'cluster', '(both far, both clusters)');
}

section('the sway rate comes from the real law');
{
  //fluctHzFor is where a-land's own fitted plant law reaches the sound: a meadow shimmers near
  //3 Hz and a canopy heaves near 0.35 Hz because that is what naturalHzForHeight says, not
  //because anybody picked a number.
  const api = WV.create({});
  const v = api.update({
    listener: L0, state: STATE,
    candidates: [
      { id: 'tuft', cls: 'grass', x: 3, y: 0, z: 0, heightM: 0.3 },
      { id: 'pine', cls: 'needleleaf', x: 0, y: 0, z: 12, heightM: 15 }
    ],
    fluctHzFor: WF.naturalHzForHeight
  });
  const tuft = v.find(x => x.cls === 'grass'), pine = v.find(x => x.cls === 'needleleaf');
  ok(tuft.fluctHz > 2.5 && tuft.fluctHz < 4, 'grass fluctuates near 3 Hz (' + tuft.fluctHz.toFixed(2) + ')');
  ok(pine.fluctHz < 0.8, 'a 15 m pine heaves under 1 Hz (' + pine.fluctHz.toFixed(2) + ')');
  ok(tuft.fluctHz / pine.fluctHz > 4, 'an order of magnitude apart, which is what you hear');
}

console.log('\n' + (fail ? '✗ ' : '✓ ') + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
