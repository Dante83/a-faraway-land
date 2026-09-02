//check-load-order — which object asset downloads first, and how many at a time.
//
//THE THING THIS EXISTS TO CATCH: the loader used to run one serial chain in manifest order and
//call sync() once at the end, so a world showed nothing until every GLB had arrived and then did
//all the work in one frame. Order is now scored, and the score is not "how close is it" — it is
//SCREEN COVERAGE, the same function the LOD binner uses. A pure distance sort fetches the grass
//at your feet before the ridge of oaks filling a third of the screen, because it has no idea how
//big anything is.
//
//These are the real exported functions the loader calls.
const C = require('./common.js');
const ALand = C.loadRuntime();
const OS = ALand.runtime.ObjectScene;

function asset(h, scale){ return { size: { x: 1, y: h, z: 1 }, config: { scale: scale || 1 } }; }
function at(x, z, s){ return { x: x, z: z, scale: s == null ? 1 : s }; }

//--- 1. nearer wins, all else equal ------------------------------------------------------------
const tree = asset(12);
C.check(OS.assetPriority(tree, [at(50, 0)], 0, 0) > OS.assetPriority(tree, [at(500, 0)], 0, 0),
        'the same asset scores higher when it is nearer');

//--- 2. BIGGER WINS, and that is the point ------------------------------------------------------
//A 20 m oak at 300 m against a 30 cm tuft at 40 m. Distance alone would fetch the tuft first;
//the oak is the one that fills the screen.
const oak = asset(20), tuft = asset(0.3);
C.check(OS.assetPriority(oak, [at(300, 0)], 0, 0) > OS.assetPriority(tuft, [at(40, 0)], 0, 0),
        'a big far asset outranks a small near one — the whole reason this is not a distance sort');

//--- 3. the NEAREST instance is what counts, not the first or the average -------------------------
//A scatter layer spans the world. If the score read instances[0] it would rank a layer by an
//accident of fold order, and a forest with one tree behind the camera would sink to the bottom.
const spread = [at(9000, 9000), at(5, 0), at(4000, 4000)];
C.check(C.near(OS.assetPriority(tree, spread, 0, 0), OS.assetPriority(tree, [at(5, 0)], 0, 0)),
        'a layer is ranked by its CLOSEST instance, wherever that sits in the list');

//--- 4. the manifest's own numbers are respected -------------------------------------------------
//`size` is the raw import bbox; the world size is that times the import scale times the biggest
//per-instance scale. Miss either factor and a scaled-up asset ranks as its unscaled self.
C.check(OS.assetPriority(asset(2, 10), [at(100, 0)], 0, 0) >
        OS.assetPriority(asset(2, 1), [at(100, 0)], 0, 0),
        'the asset import scale counts toward apparent size');
C.check(OS.assetPriority(tree, [at(100, 0, 8)], 0, 0) > OS.assetPriority(tree, [at(100, 0, 1)], 0, 0),
        'and so does a per-instance scale');

//--- 5. degenerate inputs do not throw or sort to NaN --------------------------------------------
//An asset whose bounds never resolved has no size in the manifest. It must still get a number, or
//Array.sort sees NaN and the order becomes implementation-defined.
const nosize = { config: {} };
C.check(Number.isFinite(OS.assetPriority(nosize, [at(10, 0)], 0, 0)),
        'an asset with no measured size still scores a finite number');
C.check(OS.assetPriority(null, [], 0, 0) === 0, 'no asset and no instances scores zero, not NaN');

//--- 6. the queue runs bounded and in order -------------------------------------------------------
(async function(){
  const started = [];
  let live = 0, peak = 0;
  const jobs = [];
  for(let i = 0; i < 12; i++){
    jobs.push(function(){
      started.push(i);
      live++; if(live > peak) peak = live;
      return new Promise(function(res){ setTimeout(function(){ live--; res(); }, 5); });
    });
  }
  await OS.pool(jobs, 4);
  C.check(peak === 4, 'the pool keeps exactly `limit` downloads in flight (peaked at ' + peak + ')');
  C.check(started.length === 12, 'every job runs');
  C.check(started.slice(0, 4).join(',') === '0,1,2,3',
          'the first `limit` jobs started are the first in the queue — priority is not shuffled');

  //A failing job must not stall the pool. One dead GLB used to be survivable only because the
  //chain caught it; the pool has to be just as forgiving or a 404 hangs the whole world.
  let ran = 0;
  await OS.pool([
    function(){ ran++; return Promise.reject(new Error('404')); },
    function(){ ran++; return Promise.resolve(); },
    function(){ ran++; return Promise.reject(new Error('404')); }
  ], 2);
  C.check(ran === 3, 'a rejected job does not stall the queue behind it');

  C.finish();
})();
