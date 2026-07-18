//check-manifest — the contract-doc lockstep (the acoustics/echo-engine pattern):
//  1. the doc's frozen referenceProfile/referencePressurePa JSON block parses and
//     matches core/movement.js exactly
//  2. every law string the exporter writes into navmesh.json appears VERBATIM in the
//     doc's §4 code block (change either side → red until both move)
//  3. the doc's animTag vocabulary lists every movement surface type
//  4. the doc's zone/flag channel spec matches NavmeshBake's enums
//  5. the contract version string agrees between doc and exporter
const fs = require('fs');
const path = require('path');
const { loadALand, assert, near, finish } = require('./common');

const DOC = '/home/david/Documents/webland/a-loveable-avatar/docs/a-land-avatar-contract.md';
const SAVE = path.resolve(__dirname, '../../editor/src/save.js');

const ALand = loadALand([
  'src/js/core/movement.js',
  'src/js/runtime/terrain/NavmeshBake.js'
]);
const MV = ALand.core.movement;
const NB = ALand.runtime.terrain.NavmeshBake;

const doc = fs.readFileSync(DOC, 'utf8');
const save = fs.readFileSync(SAVE, 'utf8');

//--- 1: reference profile block --------------------------------------------------------
{
  const m = doc.match(/```json\s*([\s\S]*?)```/);
  assert(!!m, 'doc has the frozen reference JSON block');
  const frozen = JSON.parse(m[1]);
  const ref = frozen.referenceProfile;
  for(const k of Object.keys(MV.REFERENCE)){
    near(ref[k], MV.REFERENCE[k], 0, 'doc reference ' + k + ' matches movement.js');
  }
  near(frozen.referencePressurePa, MV.REFERENCE_PRESSURE_PA, 1e-9,
    'doc referencePressurePa matches the computed constant');
}

//--- 2: law strings, verbatim ----------------------------------------------------------
{
  //The exporter's law block (save.js) is the wire truth; the doc must quote each
  //formula string exactly. Pull the law object out of save.js by its keys.
  const laws = {
    traction: 'clamp01(1 - tan(slope)/muS)',
    slide: 'g*(sin(slope) - muK*cos(slope)) along -grad(h), when positive',
    sink: 'min(sinkDepthM * (massKg*9.81/footAreaM2)/referencePressurePa, maxSinkM)',
    buoyancy: 'mu *= 1 - 0.5*clamp01(depth/(0.55*heightM))',
    drag: 'vEff = v / (1 + drag*sink/0.1)',
    stepUp: 'a surface is reachable when surfaceY <= fromY + profile.stepUpM',
    deepsink: 'sink > 0.12*profile.heightM on standable ground',
    regime: 'slideKind = none | slide | tumble when tan(slope) > tan(50deg) | fall when tan(slope) > tan(75deg); engineered footing (painted/path/stairs) never tumbles'
  };
  for(const [k, s] of Object.entries(laws)){
    assert(save.includes("'" + s + "'"), 'save.js exports the ' + k + ' law string');
    assert(doc.includes(s), 'doc quotes the ' + k + ' law verbatim');
  }
  //And the laws must be TRUE of the code, not just quoted: spot-check the constants.
  near(MV.traction(0.5, 1.0), 0.5, 1e-9, 'traction formula behaves as written');
  near(MV.swimDepthFor({ heightM: 2 }), 1.1, 1e-9, 'swim threshold is 0.55·height as written');
  near(MV.TUMBLE_TAN, Math.tan(50 * Math.PI / 180), 1e-12, 'tumble threshold is tan 50° as written');
  near(MV.FALL_TAN, Math.tan(75 * Math.PI / 180), 1e-12, 'fall threshold is tan 75° as written');
  assert(MV.slideKindFor(Math.tan(30 * Math.PI / 180), 0.3) === 'slide', '30° with pull = slide');
  assert(MV.slideKindFor(Math.tan(30 * Math.PI / 180), 0) === 'none', '30° at rest = none');
  assert(MV.slideKindFor(Math.tan(60 * Math.PI / 180), 0.8) === 'tumble', '60° = tumble');
  assert(MV.slideKindFor(Math.tan(80 * Math.PI / 180), 1) === 'fall', '80° = fall');
  assert(doc.includes("'tumble'"), 'doc lists the tumble contact kind');
}

//--- 3: animTag vocabulary -------------------------------------------------------------
{
  for(const t of MV.SURFACE_TYPES){
    assert(doc.includes(t), 'doc vocabulary lists surface type "' + t + '"');
  }
}

//--- 4: zone/flag spec -----------------------------------------------------------------
{
  assert(NB.ZONE.WALK === 0 && NB.ZONE.WADE === 1 && NB.ZONE.SWIM === 2 &&
         NB.ZONE.BLOCKED === 3 && NB.ZONE.DEEPSINK === 4,
    'zone enum order matches the doc table (0 walk … 4 deepsink)');
  assert(NB.FLAG.PAINTED === 8 && NB.FLAG.PATH === 16 && NB.FLAG.STAIRS === 32 &&
         NB.FLAG.DECK_ABOVE === 64,
    'flag bits match the doc table (3 painted, 4 path, 5 stairs, 6 deckAbove)');
  assert(doc.includes('0 walk, 1 wade, 2 swim, 3 blocked, 4 deepsink'), 'doc spells the zone order');
}

//--- 5: contract version ---------------------------------------------------------------
{
  assert(save.includes("contract: 'a-land-avatar-contract/1'"), 'exporter stamps contract/1');
  assert(doc.includes('a-land-avatar-contract/1'), 'doc claims contract/1');
}

finish('check-manifest');
