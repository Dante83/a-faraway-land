//check-contact-water — the water a footfall carries is the water UNDER THE FOOT.
//
//THE BUG THIS PINS (David, 2026-11-27): the contact bus filled every step's `water` from the 2-D
//water tiles at (x, z). Running a bridge over a river, every step reported the river 1.5 m deep
//and played as wading — a hiss under the planks that outlived both deck-tag fixes, because it
//never came from the deck's tag at all. The ground decides now (land-terrain._waterForFoot).
//Loaded the way check-wind-clock loads it: the real component source, a stub AFRAME.
const fs = require('fs');
const path = require('path');
const { assert, finish } = require('./common');
const ROOT = path.resolve(__dirname, '../..');

let COMPONENT = null;
const AFRAME = {
  registerComponent: function(name, def){ if(name === 'land-terrain') COMPONENT = def; },
  registerPrimitive: function(){}, registerSystem: function(){}, registerShader: function(){},
  utils: { device: {} }, components: {}, THREE: null
};
const src = fs.readFileSync(path.join(ROOT, 'src/js/runtime/components/land-terrain.js'), 'utf8');
new Function('ALand', 'THREE', 'AFRAME', 'window', 'document', src)(
  { core: {}, runtime: {} }, {}, AFRAME, { AFRAME: AFRAME }, { querySelector: function(){ return null; } });
assert(!!COMPONENT, 'land-terrain registered');

const wf = (w, g) => COMPONENT._waterForFoot.call(COMPONENT, w, g);
const river = { depth: 1.5, level: 10, body: 'river' };

console.log('--- a bridge over a river is dry underfoot ---');
assert(wf(river, { surfaceId: 'route:r1:2:4', y: 13 }) === null, 'on a deck 3 m over the river: no water');
assert(wf(river, { surfaceId: 'object:bridge', y: 11 }) === null, 'on a placed bridge 1 m over it: no water');
assert(wf(river, { surfaceId: 'object:stone', y: 10.05 }) === river,
  'a stepping stone barely proud of the surface still has the river at its feet');

console.log('--- and wading, swimming or walking under a bridge keep it ---');
assert(wf(river, { surfaceId: 'terrain', y: 8.5 }) === river, 'on the riverbed: in the river');
assert(wf(river, { surfaceId: 'terrain', y: 10 }) === river, 'swimming (the water plane is terrain footing): in it');
assert(wf(river, null) === river, 'no ground answer (not streamed): leave the tiles\' answer alone');
assert(wf(null, { surfaceId: 'route:r', y: 13 }) === null, 'dry stays dry');
assert(wf({ depth: 0.3 }, { surfaceId: 'object:x', y: 99 }).depth === 0.3,
  'water with no known level is not second-guessed');

finish('check-contact-water');
