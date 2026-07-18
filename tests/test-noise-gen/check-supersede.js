//check-supersede — L.effectiveOps, the ONE superseding filter every fold consumer
//shares. Noise spec edits file a new op with the same payload.noiseUid and Flatten
//files a 'bake' op carrying that uid: only the LAST op per uid folds. Popping the
//newest op (undo) must un-supersede the previous one. Route carves (last 'bake'
//per payload.routeId) must keep working, and baked ops never fold.
const fs = require('fs');
const path = require('path');
const { ROOT, check, finish } = require('./common.js');

const ALand = {};
new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/layers/Operation.js'), 'utf8'))(ALand);
const L = ALand.runtime.layers;

const mk = (kind, payload, extra) => L.Operation(Object.assign({ layerId: 'l', kind, payload }, extra || {}));
const ids = ops => ops.map(o => o.action);

//Noise edits supersede within the uid; strokes are untouched.
const s1 = mk('stroke', { dabs: [] });
const n1 = mk('noise', { noiseUid: 'X', type: 'hills' });
const n2 = mk('noise', { noiseUid: 'X', type: 'hills' });
const s2 = mk('stroke', { dabs: [] });
{
  const eff = L.effectiveOps([s1, n1, n2, s2]);
  check(eff.length === 3 && eff[0] === s1 && eff[1] === n2 && eff[2] === s2,
    'last noise op per uid wins; strokes untouched', ids(eff).join(','));
}

//Flatten: a bake op with the same uid supersedes the live noise ops...
const b1 = mk('bake', { bakeId: 'g1', noiseUid: 'X' });
{
  const eff = L.effectiveOps([s1, n1, n2, b1, s2]);
  check(eff.length === 3 && eff[0] === s1 && eff[1] === b1 && eff[2] === s2,
    'flatten bake supersedes live noise ops', ids(eff).join(','));
}
//...and popping it (undo) un-supersedes the previous spec.
{
  const eff = L.effectiveOps([s1, n1, n2, s2]);
  check(eff[1] === n2, 'popping the flatten restores the live spec');
}

//Independent uids coexist.
const nY = mk('noise', { noiseUid: 'Y', type: 'dunes' });
{
  const eff = L.effectiveOps([n2, nY]);
  check(eff.length === 2, 'different noiseUids both fold');
}

//Route carves: last bake per routeId only (the pre-existing idiom, now shared).
const r1 = mk('bake', { bakeId: 'c1', routeId: 'R' });
const r2 = mk('bake', { bakeId: 'c2', routeId: 'R' });
{
  const eff = L.effectiveOps([s1, r1, r2]);
  check(eff.length === 2 && eff[1] === r2, 'last route carve per routeId wins', ids(eff).join(','));
}

//Baked ops (already folded into disk tiles) never re-fold — and a baked newest op
//must not shadow a live older one out of the fold.
const nOld = mk('noise', { noiseUid: 'Z', type: 'karst' });
const nBaked = mk('noise', { noiseUid: 'Z', type: 'karst' }, { baked: true });
{
  const eff = L.effectiveOps([nOld, nBaked]);
  check(eff.length === 1 && eff[0] === nOld, 'baked ops are excluded and do not supersede');
}

finish();
