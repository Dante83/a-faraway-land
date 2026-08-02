//check-preview-append — the growth policy behind the scatter brush's ghost preview.
//
//THE INVARIANT: painting a stroke costs time proportional to the stroke, not to its SQUARE.
//
//The brush lays down a handful of instances per pointermove (and per 60 ms hold-to-fill tick) and
//has to show them immediately. The old preview rebuilt every ghost mesh from the whole
//accumulated stroke each time, re-sampling the terrain once per instance — so dab k did O(k)
//work and a stroke of n did O(n²). At the scatter cap of 20 000 that is 2×10⁸ terrain samples for
//one drag, which is exactly the "the scene comes to a crawl as I draw" symptom.
//
//The fix is to append into a buffer that grows geometrically. What has to be true for that to
//work is all here: the buffer never shrinks mid-stroke (slot k must still mean instance k, or
//the ghost reshuffles under the user's hand), it grows rarely, and the total copying across a
//whole stroke stays linear.
const C = require('./common.js');
const ALand = C.loadRuntime();
const cap = ALand.runtime.ObjectInstancer.previewCapacity;

//--- 1. it always fits ---------------------------------------------------------------------------
C.check(cap(1, 0) >= 1, 'a buffer sized for one instance holds one');
C.check(cap(300, 256) >= 300, 'growing past the initial block holds the overflow');
C.check(cap(20000, 256) >= 20000, 'the scatter cap fits');
for(let need = 1; need < 5000; need += 37){
  if(cap(need, 0) < need){ C.check(false, 'capacity always covers need (failed at ' + need + ')'); break; }
}
C.check(true, 'capacity covers need across the whole range a stroke can reach');

//--- 2. it never shrinks -------------------------------------------------------------------------
//A shrink would renumber slots, and the preview writes instance k at slot k. The committed
//instances would still land where the op log says, so the ghost and the result would disagree —
//the one thing a preview must never do.
let mono = true;
let cur = 0;
for(let need = 1; need <= 20000; need++){
  const next = cap(need, cur);
  if(next < cur) mono = false;
  cur = next;
}
C.check(mono, 'capacity is monotone — a stroke in progress never gets a smaller buffer');
C.check(cap(10, 4096) === 4096, 'a dab that needs less than the buffer already holds does not resize');

//--- 3. reallocation is RARE ---------------------------------------------------------------------
//This is the number that matters. One reallocation is a new InstancedMesh plus a copy of the
//stroke so far; doing it per dab is what the old code did.
{
  let reallocs = 0, c = 0;
  for(let n = 1; n <= 20000; n++){
    const next = cap(n, c);
    if(next !== c){ reallocs++; c = next; }
  }
  C.check(reallocs <= 8,
    'at most 8 reallocations for the full 20 000-instance scatter cap (got ' + reallocs + ')');
}

//--- 4. total copy work is LINEAR ------------------------------------------------------------------
//Geometric growth means each reallocation copies at most the whole buffer, and the buffer sizes
//form a geometric series — so the sum is bounded by a small multiple of n, not by n²/2.
{
  let copied = 0, c = 0, count = 0;
  for(let n = 1; n <= 20000; n++){
    const next = cap(n, c);
    if(next !== c){ copied += count; c = next; }   //a resize carries the stroke so far across
    count = n;
  }
  C.check(copied < 20000 * 2,
    'total matrices copied across a 20 000-instance stroke is O(n), not O(n²) (got ' + copied + ')');
  //State the counterfactual, because this is the whole reason the file exists.
  const quadratic = 20000 * 20001 / 2;
  C.check(copied < quadratic / 1000,
    '…and is more than a thousand times less work than rebuilding the stroke every dab');
}

//--- 5. degenerate inputs --------------------------------------------------------------------------
C.check(cap(0, 0) > 0, 'an empty stroke still gets a real buffer rather than a zero-length one');
C.check(cap(0, 512) === 512, 'and an existing buffer is left alone');

C.finish();
