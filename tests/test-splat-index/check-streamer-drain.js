//check-streamer-drain — every tile streamer the director FILLS must also be DRAINED.
//
//WHY THIS EXISTS. TerrainDirector._enqueueTile pushes work into five streamers (height,
//splat, splat2, splatIdx, splatIdx2) but tick() only called three of them. The two INDEX
//streamers were filled and never drained, so their caches stayed empty for the life of the
//session — and the patch-visibility gate in tick() requires index residency before a node may
//render. The result was a dist build with ZERO terrain patches, forever:
//
//    patches visible : 0        height cache : 73   pending : 0   FAILED : 0
//    draw calls      : 1        (the sky)
//
//No error, no failed fetch, every height and weight tile present and cached. Just black.
//
//It could not be caught in the editor: TextureCompositor writes the index halves straight
//into their caches when it folds, so residency was satisfied without any streaming at all.
//The runtime has no compositor, so streaming is the only path — which is exactly why the
//index halves were added (2026-07-24) with their enqueue wired and their tick forgotten, and
//why nothing noticed for six weeks.
//
//The check is structural, over the director's source: the set of streamers that appear in an
//`X.enqueue(` must be a subset of those that appear in an `X.tick()`. That is the invariant
//that was violated, stated directly, and it generalises to any streamer added later.
//
//Run: node tests/test-splat-index/check-streamer-drain.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const SRC = path.resolve(ROOT, 'src/js/runtime/director/TerrainDirector.js');

let pass = 0, fail = 0;
function assert(cond, msg){
  console.log((cond ? '[ ok ] ' : '[FAIL] ') + msg);
  if(cond) pass++; else fail++;
}

//Comments carry prose about streamers (including the one explaining this very bug), so they
//have to go before matching or the check reads its own documentation as code.
const src = fs.readFileSync(SRC, 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\/\/[^\n]*/g, '');

const names = (re) => {
  const out = new Set();
  let m;
  while((m = re.exec(src))) out.add(m[1]);
  return out;
};

const enqueued = names(/this\.([A-Za-z0-9_$]*[Ss]treamer)\.enqueue\s*\(/g);
const ticked   = names(/this\.([A-Za-z0-9_$]*[Ss]treamer)\.tick\s*\(/g);

console.log('  enqueued: ' + [...enqueued].sort().join(', '));
console.log('  ticked  : ' + [...ticked].sort().join(', '));
console.log('');

assert(enqueued.size > 0, 'the scan finds streamers at all (guards against a silent regex rot)');

const undrained = [...enqueued].filter(n => !ticked.has(n));
assert(undrained.length === 0,
  'every enqueued streamer is also ticked' +
  (undrained.length ? ' — NEVER DRAINED: ' + undrained.join(', ') +
   '. Their caches stay empty for the whole session, and the patch gate waits on them forever.'
   : ''));

//The two that were actually missing, named — so the reason survives any rewrite of the scan.
for(const n of ['splatIdxStreamer', 'splatIdx2Streamer']){
  assert(ticked.has(n),
    n + ' is drained (the index halves gate patch visibility; without this a dist build ' +
    'renders no terrain at all)');
}

//Ticking something never filled is harmless but points at a rename that half-landed.
const unfilled = [...ticked].filter(n => !enqueued.has(n));
assert(unfilled.length === 0,
  'no streamer is ticked without ever being enqueued' +
  (unfilled.length ? ' — ' + unfilled.join(', ') + ' (a half-finished rename?)' : ''));

console.log('');
console.log(fail ? fail + ' check(s) FAILED' : 'all checks passed');
process.exit(fail ? 1 : 0);
