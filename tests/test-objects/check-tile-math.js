//check-tile-math — the allocation-free tile lookups used by the object hot path.
//
//THE INVARIANT: worldToTileInto/tileBoundsInto are the SAME arithmetic as the allocating forms,
//for every input, including the awkward ones. They exist only because getHeightAt is called five
//to ten times per placed instance whenever the ground moves — re-seating a scattered hillside
//used to mint a few hundred thousand short-lived objects — and a fast path that disagrees with
//the slow one by a texel would show up as objects sunk into the terrain, which is a long way from
//"someone optimised an allocation".
//
//The negative-coordinate and exact-boundary cases are not padding. `Math.floor` on a negative
//quotient is the classic place a "simplification" to `| 0` or `Math.trunc` diverges, and world
//origins are not always positive.
const C = require('./common.js');
const ALand = C.loadRuntime();
const TM = ALand.core.tileMath;

//--- 1. the two forms agree, everywhere -----------------------------------------------------
{
  const outT = { x: 0, y: 0 };
  const outB = { minX: 0, minZ: 0, maxX: 0, maxZ: 0 };
  let tileOk = true, boundsOk = true, firstBad = null;
  for(const tileSize of [64, 128, 257]){
    for(let lod = 0; lod <= 3; lod++){
      //Negatives, zero, exact tile boundaries, and points just either side of them.
      const coords = [-1000.5, -256, -128, -0.001, 0, 0.001, 63.9, 64, 127.999, 128, 128.001, 999.75];
      for(const wx of coords){
        for(const wz of coords){
          const a = TM.worldToTile(wx, wz, lod, tileSize);
          const b = TM.worldToTileInto(wx, wz, lod, tileSize, outT);
          if(a.x !== b.x || a.y !== b.y){
            tileOk = false;
            if(!firstBad) firstBad = `worldToTile(${wx},${wz},lod${lod},ts${tileSize})`;
          }
          const c = TM.tileBounds(a.x, a.y, lod, tileSize);
          const d = TM.tileBoundsInto(a.x, a.y, lod, tileSize, outB);
          if(c.minX !== d.minX || c.minZ !== d.minZ || c.maxX !== d.maxX || c.maxZ !== d.maxZ){
            boundsOk = false;
            if(!firstBad) firstBad = `tileBounds(${a.x},${a.y},lod${lod},ts${tileSize})`;
          }
        }
      }
    }
  }
  C.check(tileOk, 'worldToTileInto agrees with worldToTile over negatives, zero and exact boundaries'
                  + (firstBad ? ' — first divergence at ' + firstBad : ''));
  C.check(boundsOk, 'tileBoundsInto agrees with tileBounds over the same grid');
}

//--- 2. the out object is genuinely reused ----------------------------------------------------
//This is the entire point: a caller in a hot loop keeps one object forever. If the *Into forms
//ever went back to returning a fresh object the allocation would come back silently, with every
//test still green — so pin identity, not just the values.
{
  const outT = { x: 0, y: 0 };
  const r1 = TM.worldToTileInto(10, 10, 0, 128, outT);
  const r2 = TM.worldToTileInto(900, 900, 0, 128, outT);
  C.check(r1 === outT && r2 === outT, 'worldToTileInto writes into the caller\'s object and returns it');
  C.check(outT.x === 7 && outT.y === 7, '…and the second call really overwrote the first');

  const outB = { minX: 0, minZ: 0, maxX: 0, maxZ: 0 };
  C.check(TM.tileBoundsInto(3, 4, 1, 128, outB) === outB, 'tileBoundsInto does the same');
}

//--- 3. the allocating forms still allocate ------------------------------------------------------
//Everything in the streaming and replay paths passes these objects around and holds on to them.
//Rewriting them as wrappers must not have turned them into aliases of a shared scratch.
{
  const a = TM.worldToTile(10, 10, 0, 128);
  const b = TM.worldToTile(900, 900, 0, 128);
  C.check(a !== b, 'worldToTile still returns a fresh object per call');
  C.check(a.x === 0 && a.y === 0 && b.x === 7 && b.y === 7,
    '…so an earlier result is not clobbered by a later call');

  const p = TM.tileBounds(0, 0, 0, 128);
  const q = TM.tileBounds(5, 5, 0, 128);
  C.check(p !== q && p.minX === 0 && q.minX === 640, 'tileBounds likewise');
}

//--- 4. bounds tile the plane without gap or overlap ------------------------------------------
//A tile's max edge IS its neighbour's min edge, at every lod. Off by one lodScale here and
//getHeightAt's bilinear lands in the wrong texel at every seam.
{
  let contiguous = true;
  for(let lod = 0; lod <= 3; lod++){
    for(let t = -3; t < 3; t++){
      const a = TM.tileBounds(t, 0, lod, 128);
      const b = TM.tileBounds(t + 1, 0, lod, 128);
      if(a.maxX !== b.minX) contiguous = false;
    }
  }
  C.check(contiguous, 'neighbouring tiles share an edge exactly, at every lod');
}

//--- 5. round trip ---------------------------------------------------------------------------
//Any point inside a tile's bounds must map back to that tile.
{
  const out = { x: 0, y: 0 };
  let roundTrip = true;
  for(let lod = 0; lod <= 2; lod++){
    for(const [tx, ty] of [[0, 0], [3, 5], [-2, -7]]){
      const b = TM.tileBounds(tx, ty, lod, 128);
      for(const f of [0.0, 0.25, 0.5, 0.999]){
        const wx = b.minX + (b.maxX - b.minX) * f;
        const wz = b.minZ + (b.maxZ - b.minZ) * f;
        TM.worldToTileInto(wx, wz, lod, 128, out);
        if(out.x !== tx || out.y !== ty) roundTrip = false;
      }
    }
  }
  C.check(roundTrip, 'every point inside a tile\'s bounds maps back to that tile');
}

C.finish();
