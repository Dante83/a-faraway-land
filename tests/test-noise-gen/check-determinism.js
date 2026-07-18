//check-determinism — the payload IS the grid.
//
//1. Two generate() calls with identical payloads are byte-equal (replay,
//   undo-restore, and project reload all regenerate from params alone).
//2. CHUNK INVARIANCE: assembling the grid from region-scoped calls (the GPU
//   chunk layout) is byte-equal to one full pass — for every archetype, for
//   an even 2×2 split AND a deliberately ragged off-lattice region. This is
//   the whole seam story: texels are functions of their GLOBAL index, so no
//   chunk layout can disagree with any other.
//3. Seeds matter: a different seed moves a supermajority of texels.
//4. fieldId: stable under param key order + junk, sensitive to every input
//   that changes texel values (seed, params, resolution, extent, vScale).
const { loadNoiseField, WORLD, genFull, byteEqual, check, finish } = require('./common.js');

const NF = loadNoiseField();

for(const type of NF.TYPES){
  const a = genFull(NF, type);
  const b = genFull(NF, type);
  check(byteEqual(a, b), `${type}: repeat generate is byte-equal`);

  //2×2 chunk assembly (n=256 → four 128² regions).
  const n = WORLD.n, hn = n / 2;
  const asm = new Float32Array(n * n);
  for(const [x0, y0] of [[0, 0], [hn, 0], [0, hn], [hn, hn]]){
    const c = genFull(NF, type, { x0, y0, w: hn, h: hn });
    for(let j = 0; j < hn; j++){
      asm.set(c.subarray(j * hn, j * hn + hn), (y0 + j) * n + x0);
    }
  }
  check(byteEqual(a, asm), `${type}: 2x2 chunk assembly is byte-equal`);

  //Ragged off-lattice region equals the same subrect of the full grid.
  const rx = 37, ry = 91, rw = 53, rh = 41;
  const r = genFull(NF, type, { x0: rx, y0: ry, w: rw, h: rh });
  let raggedOk = true;
  for(let j = 0; j < rh && raggedOk; j++){
    for(let i = 0; i < rw; i++){
      if(r[j * rw + i] !== a[(ry + j) * n + rx + i]){ raggedOk = false; break; }
    }
  }
  check(raggedOk, `${type}: ragged region matches full-grid subrect`);

  //Seed sensitivity — measured against the AFFECTED footprint, not the whole
  //grid: sparse types (canyons carve thin channel networks) legitimately leave
  //most of the field at exactly 0 under any seed.
  const s2 = genFull(NF, type, { seed: 777 });
  let moved = 0, nzA = 0, nzB = 0;
  for(let i = 0; i < a.length; i++){
    if(a[i] !== s2[i]) moved++;
    if(a[i] !== 0) nzA++;
    if(s2[i] !== 0) nzB++;
  }
  const footprint = Math.max(nzA, nzB, 1);
  check(moved > footprint * 0.5, `${type}: new seed moves most affected texels`,
    `${moved} moved / ${footprint} affected`);
}

//fieldId stability + sensitivity.
const base = { type: 'mountains', seed: 42, params: { scale: 900, amplitude: 120, sharpness: 2, warp: 0.5 }, resolution: 1024, worldX: 4096, worldZ: 4096 };
const idA = NF.fieldId(base, 220);
const shuffled = Object.assign({}, base, { params: { warp: 0.5, sharpness: 2, amplitude: 120, scale: 900, junk: 99 } });
check(NF.fieldId(shuffled, 220) === idA, 'fieldId: stable under param order + unknown keys');
check(NF.fieldId(Object.assign({}, base, { seed: 43 }), 220) !== idA, 'fieldId: seed changes id');
check(NF.fieldId(Object.assign({}, base, { params: Object.assign({}, base.params, { warp: 0.6 }) }), 220) !== idA, 'fieldId: param changes id');
check(NF.fieldId(Object.assign({}, base, { resolution: 2048 }), 220) !== idA, 'fieldId: resolution changes id');
check(NF.fieldId(base, 100) !== idA, 'fieldId: vScale changes id');

finish();
