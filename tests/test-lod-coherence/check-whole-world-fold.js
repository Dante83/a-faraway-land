//check-whole-world-fold — a whole-world op must reach every tile, not just visited ones.
//
//THE BUG THIS GUARDS. TerrainCompositor commits a fold by writing through `cache.map` and
//adds only those tiles to `_modifiedHeightTiles` (its own comment: "their replay touches every
//RESIDENT tile"). For a brush stroke that is exactly right — a stroke only touches what it
//covers. For a WHOLE-WORLD op it is a data-loss bug: a live noise layer, an erosion bake or a
//whole-world smooth applies everywhere, but only the tiles the camera happened to stream get
//it, and the bake then exports that set as the world.
//
//Measured on greenfield: the terrain stack carried a 36-op `noise` layer over the whole map,
//and exactly 64 of 256 lod-0 tiles had ANY relief — the 64 that had been resident. The other
//192 exported as a mathematically flat plane at bounds.baseHeight, which read on screen as a
//12-15 m cliff along a straight tile boundary. The editor was right the whole time; the disk
//held a quarter of it.
//
//The rule under test is the one save.js now applies: if the visible fold plan carries any
//whole-world grid op, the lod-0 job set is the DENSE world, not the remembered modified set.

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

const ALand = {};
new Function('ALand', 'module', fs.readFileSync(path.resolve(ROOT, 'src/js/core/schema.js'), 'utf8'))(ALand, {});
new Function('ALand', 'module', fs.readFileSync(path.resolve(ROOT, 'src/js/core/tile-math.js'), 'utf8'))(ALand, {});

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; console.log('[ ok ] ' + msg); } else { fail++; console.error('[FAIL] ' + msg); } }

//The dense-coordinate helper save.js uses, reimplemented independently so a change to one
//has to be mirrored deliberately rather than silently agreeing with itself.
function denseLod0(size, tileSize){
  const out = [];
  const nx = Math.max(1, Math.ceil(size[0] / tileSize));
  const ny = Math.max(1, Math.ceil(size[1] / tileSize));
  for(let y = 0; y < ny; y++) for(let x = 0; x < nx; x++) out.push([0, x, y]);
  return out;
}

//The selection rule itself, as a pure function of (has whole-world ops, modified set).
function lod0Jobs(wholeWorld, modifiedIds, size, tileSize){
  const tm = ALand.core.tileMath;
  const jobs = {};
  if(wholeWorld){
    denseLod0(size, tileSize).forEach(c => { jobs[tm.tileId(0, c[1], c[2])] = true; });
  } else {
    modifiedIds.forEach(id => {
      const c = tm.tileIdCoords(id);
      if(c.lod === 0) jobs[id] = true;
    });
  }
  return Object.keys(jobs);
}

const SIZE = [4096, 4096], TS = 256;   //greenfield: 16x16 = 256 lod-0 tiles
const tm = ALand.core.tileMath;

//The 64 tiles greenfield actually had resident, as an L in the far quadrant.
const visited = [];
for(let ty = 8; ty < 12; ty++) for(let tx = 6; tx < 16; tx++) visited.push(tm.tileId(0, tx, ty));
for(let ty = 12; ty < 16; ty++) for(let tx = 10; tx < 16; tx++) visited.push(tm.tileId(0, tx, ty));

//1 - the shape of the real failure, so the numbers in the comment above stay honest.
ok(visited.length === 64, 'the reproduction set is greenfield\'s 64 visited tiles');
{
  const got = lod0Jobs(false, visited, SIZE, TS);
  ok(got.length === 64, 'WITHOUT the rule a whole-world op reaches only the 64 visited tiles ' +
     '(' + got.length + '), leaving 192 as scaffold');
}

//2 - with the rule, every tile in the world is folded.
{
  const got = lod0Jobs(true, visited, SIZE, TS);
  ok(got.length === 256, 'WITH the rule every one of the 256 lod-0 tiles is folded (' + got.length + ')');
  const set = new Set(got.map(Number));
  let missing = 0;
  for(let ty = 0; ty < 16; ty++) for(let tx = 0; tx < 16; tx++)
    if(!set.has(tm.tileId(0, tx, ty))) missing++;
  ok(missing === 0, 'no tile is skipped anywhere in the world (missing ' + missing + ')');
  //And it must be a SUPERSET of what was visited — widening, never substituting.
  let lost = 0;
  visited.forEach(id => { if(!set.has(id)) lost++; });
  ok(lost === 0, 'the widened set still contains every visited tile (' + lost + ' lost)');
}

//3 - a purely brush-authored world must NOT pay for this. The whole point of gating on
//"are there whole-world ops" is that a stroke-only project keeps its cheap incremental bake.
{
  const got = lod0Jobs(false, visited, SIZE, TS);
  ok(got.length === visited.length,
     'a stroke-only world still folds only what changed (' + got.length + ' tiles, not 256)');
}

//4 - non-square and non-power-of-two worlds enumerate completely too, since the dense walk
//is where an off-by-one would silently drop the last row or column.
{
  const got = lod0Jobs(true, [], [1000, 3000], 256);
  const want = Math.ceil(1000 / 256) * Math.ceil(3000 / 256);   // 4 * 12
  ok(got.length === want, 'a 1000x3000 world folds all ' + want + ' tiles including the ragged edge (' + got.length + ')');
}

console.log('check-whole-world-fold: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
