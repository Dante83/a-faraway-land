//check-fill-mask.js — the Paint Bucket's click-time region mask (editor/src/fill-mask.js).
//
//The mask is decided ONCE when you click, over a private whole-extent replay of the layers, so
//it must flood across ground the camera never streamed. Checked here against a stub editor:
//  Contiguous stops at a gap; Similar jumps it; Sample All compares the folded material mix.
//(Height/slope limits are the layer mask's job, not the Fill's.)

const fs = require('fs');
const path = require('path');
const C = require('./common');
const ALand = C.loadALand();

const SIZE = 96;   //3×3 LOD-0 tiles of 32
function editor(heightAt){
  const B = {
    director: {
      _ready: true,
      heightSource: { tileSize: 32, maxLod: 1 },
      mapJson: { bounds: { size: [SIZE, SIZE], verticalRange: [0, 100], heightEncoding: [0, 100] } },
      getHeightAt: heightAt || (() => 0)
    },
    getWorldSize(){ return [SIZE, SIZE]; }
  };
  const win = { ALandEditor: B };
  const src = fs.readFileSync(path.join(C.ROOT, 'editor/src/fill-mask.js'), 'utf8');
  new Function('window', 'ALand', 'performance', src)(win, ALand, { now: () => 0 });
  return B;
}
const none = ALand.runtime.layers.LayerMask ? ALand.runtime.layers.normalizeMask(null) : { type: 'none' };
//Two solid blobs, far apart: (16,16) and (80,80), radius 10, hard edge.
const blobs = [
  C.stroke('brush', [C.dab(16, 16)], { payload: { radius: 10, strength: 1, hardness: 1 } }),
  C.stroke('brush', [C.dab(80, 80)], { payload: { radius: 10, strength: 1, hardness: 1 } })
];
const grass = { layerId: 'A', materialId: 'grass', opacity: 1, mask: none, ops: blobs };
const dirt  = { layerId: 'D', materialId: 'dirt', isBase: true, opacity: 1, mask: none, ops: [] };
const ctx = C.makeCtx();
function at(res, x, z){
  const a = res.asset, fx = Math.floor((x - a.originX) / a.spanX * a.w), fz = Math.floor((z - a.originZ) / a.spanZ * a.h);
  return a.delta[fz * a.w + fx];
}

{
  const B = editor();
  C.ok(B.fillMask.build({ region: 'all' }) === null, 'Region All needs no mask');
  const contig = B.fillMask.build({ layerId: 'A', plan: [grass], ctx, seedX: 16, seedZ: 16, region: 'contig', tol: 0.05, sample: 'layer' });
  C.ok(contig && at(contig, 16, 16) === 1, 'Contiguous: the clicked blob is in');
  C.ok(at(contig, 80, 80) === 0, 'Contiguous: the other blob, across empty ground, is out');
  C.ok(at(contig, 48, 48) === 0, 'Contiguous: the empty ground between them is out');
  C.ok(contig.asset.originX === 0 && contig.asset.spanX === SIZE, 'no selection → the mask spans the whole world');
  const sim = B.fillMask.build({ layerId: 'A', plan: [grass], ctx, seedX: 16, seedZ: 16, region: 'similar', tol: 0.05, sample: 'layer' });
  C.ok(at(sim, 16, 16) === 1 && at(sim, 80, 80) === 1 && at(sim, 48, 48) === 0, 'Similar: both blobs, not the ground between');
  const ground = B.fillMask.build({ layerId: 'A', plan: [grass], ctx, seedX: 48, seedZ: 48, region: 'contig', tol: 0.05, sample: 'layer' });
  C.ok(at(ground, 48, 48) === 1 && at(ground, 2, 94) === 1 && at(ground, 16, 16) === 0, 'Contiguous from empty ground: all the empty ground, around the blobs');
  const all = B.fillMask.build({ layerId: 'A', plan: [dirt, grass], ctx, seedX: 80, seedZ: 80, region: 'similar', tol: 0.05, sample: 'all' });
  C.ok(at(all, 16, 16) === 1 && at(all, 48, 48) === 0, 'Sample All: grass-over-dirt matches grass-over-dirt, not bare dirt');
  //A selection walls a flood in, and bounds the mask's extent.
  const sel = { shapes: [{ kind: 'rect', op: 'add', feather: 0, minX: 40, minZ: 0, maxX: 96, maxZ: 96 }] };
  const walled = B.fillMask.build({ layerId: 'A', plan: [grass], ctx, seedX: 60, seedZ: 60, region: 'contig', tol: 0.05, sample: 'layer', selection: sel });
  C.ok(walled.asset.originX === 40 && walled.asset.spanX === 56, 'selection → the mask spans just its bounds');
}
C.done('check-fill-mask');
