//common.js — shared harness for the ErosionBake Node checks: engine loader, seeded
//synthetic terrain, and the channel metrics the checks assert against. The engine is
//pure compute (no DOM/Three/director), so it loads under a bare ALand namespace.
const fs = require('fs');
const path = require('path');

const ENGINE_PATH = path.resolve(__dirname, '../../src/js/runtime/terrain/ErosionBake.js');

//Load the engine into a fresh ALand namespace. Pass source text to load a historical
//version side by side (check-baseline pulls one via `git show`).
function loadEngine(srcText){
  const src = srcText || fs.readFileSync(ENGINE_PATH, 'utf8');
  const ALand = {};
  new Function('ALand', src)(ALand);
  return ALand.runtime.terrain.ErosionBake;
}

//Mulberry32 (same family the engine uses) so the synthetic terrain is reproducible.
function mulberry32(seed){
  let s = seed >>> 0;
  return function(){
    s |= 0; s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

//Seeded value noise: random lattice, bilinear interpolation, two octaves.
function valueNoise(n, seed, cells){
  const rng = mulberry32(seed);
  const g = cells + 1, lat = new Float32Array(g * g);
  for(let i = 0; i < lat.length; i++) lat[i] = rng();
  const out = new Float32Array(n * n);
  for(let y = 0; y < n; y++){
    const fy = (y / (n - 1)) * cells, y0 = Math.min(cells - 1, fy | 0), ty = fy - y0;
    for(let x = 0; x < n; x++){
      const fx = (x / (n - 1)) * cells, x0 = Math.min(cells - 1, fx | 0), tx = fx - x0;
      const a = lat[y0 * g + x0], b = lat[y0 * g + x0 + 1];
      const c = lat[(y0 + 1) * g + x0], d = lat[(y0 + 1) * g + x0 + 1];
      out[y * n + x] = a * (1 - tx) * (1 - ty) + b * tx * (1 - ty) + c * (1 - tx) * ty + d * tx * ty;
    }
  }
  return out;
}

//Synthetic test terrain: a tilted plane (water drains toward +y) with a gaussian ridge
//along the centre column (sheds flow to its flanks, where channels should incise) plus
//low-amplitude noise so droplets have something to seed dendritic patterns from.
function makeTerrain(n, seed){
  const n1 = valueNoise(n, seed, 16), n2 = valueNoise(n, seed + 7, 48);
  const g = new Float32Array(n * n);
  const sigma = n / 6;
  for(let y = 0; y < n; y++){
    for(let x = 0; x < n; x++){
      const tilt = 0.65 - 0.35 * (y / (n - 1));
      const dxr = x - n / 2;
      const ridge = 0.25 * Math.exp(-(dxr * dxr) / (2 * sigma * sigma));
      const noise = 0.05 * (n1[y * n + x] - 0.5) + 0.02 * (n2[y * n + x] - 0.5);
      let v = tilt + ridge + noise;
      g[y * n + x] = v < 0 ? 0 : (v > 1 ? 1 : v);
    }
  }
  return g;
}

//Convergent rolling-hills terrain (multi-octave noise + one broad peak): drainage
//MERGES into a dendritic tree here, unlike makeTerrain's tilted plane whose parallel
//sheet flow never converges. Use this for anything asserting drainage STRUCTURE
//(valley networks, sparsity); keep makeTerrain for the droplet/thermal checks.
function makeHills(n, seed){
  const n1 = valueNoise(n, seed, 8), n2 = valueNoise(n, seed + 7, 24), n3 = valueNoise(n, seed + 19, 64);
  const g = new Float32Array(n * n), sigma = n / 8;
  for(let y = 0; y < n; y++){
    for(let x = 0; x < n; x++){
      const dxr = x - n * 0.7, dyr = y - n * 0.3;
      const peak = 0.35 * Math.exp(-(dxr * dxr + dyr * dyr) / (2 * sigma * sigma));
      let v = 0.25 + 0.3 * n1[y * n + x] + 0.08 * (n2[y * n + x] - 0.5) + 0.03 * (n3[y * n + x] - 0.5) + peak;
      g[y * n + x] = v < 0 ? 0 : (v > 1 ? 1 : v);
    }
  }
  return g;
}

//Channel-depth metric: 99th percentile of the eroded depth max(0, src − out).
function channelDepth(src, out){
  const cuts = [];
  for(let i = 0; i < src.length; i++){ const d = src[i] - out[i]; if(d > 0) cuts.push(d); }
  if(!cuts.length) return 0;
  cuts.sort((a, b) => a - b);
  return cuts[Math.min(cuts.length - 1, Math.floor(cuts.length * 0.99))];
}

//Pearson correlation between the INPUT's slope magnitude and the eroded depth — the
//slope→incision feedback the capacity floor was flattening.
function slopeErosionCorrelation(src, out, n){
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, cnt = 0;
  for(let y = 1; y < n - 1; y++){
    for(let x = 1; x < n - 1; x++){
      const i = y * n + x;
      const gx = (src[i + 1] - src[i - 1]) * 0.5, gy = (src[i + n] - src[i - n]) * 0.5;
      const slope = Math.sqrt(gx * gx + gy * gy);
      const ero = Math.max(0, src[i] - out[i]);
      sx += slope; sy += ero; sxx += slope * slope; syy += ero * ero; sxy += slope * ero; cnt++;
    }
  }
  const cov = sxy / cnt - (sx / cnt) * (sy / cnt);
  const vx = sxx / cnt - (sx / cnt) * (sx / cnt), vy = syy / cnt - (sy / cnt) * (sy / cnt);
  return (vx > 0 && vy > 0) ? cov / Math.sqrt(vx * vy) : 0;
}

//Channel-depth in WORLD METERS — the number the editor bug actually manifests in
//(normalized p99 looked "fine" while carving centimetres on a 200 m world).
function depthMeters(src, out, vScale){
  return channelDepth(src, out) * vScale;
}

//Mask of near-flat INPUT cells: world slope (normalized gradient × vScale/spacing)
//below maxSlopeTan (default tan 3° ≈ 0.052). Speckle bounds are asserted here — a
//bake must not sprinkle bumps over ground that has no reason to erode or deposit.
function flatMask(src, n, geom, maxSlopeTan){
  const th = maxSlopeTan != null ? maxSlopeTan : 0.052;
  const k = geom.vScale / geom.spacingWorld;
  const mask = new Uint8Array(n * n);
  for(let y = 1; y < n - 1; y++){
    for(let x = 1; x < n - 1; x++){
      const i = y * n + x;
      const gx = (src[i + 1] - src[i - 1]) * 0.5, gy = (src[i + n] - src[i - n]) * 0.5;
      if(Math.sqrt(gx * gx + gy * gy) * k < th) mask[i] = 1;
    }
  }
  return mask;
}

//High-frequency energy of the bake delta over masked cells, in meters RMS: delta minus
//its own 3×3 box mean. Broad fans/channels survive the box mean; per-texel deposit
//splat speckle (the "mottled mess") does not.
function hfEnergyMeters(delta, n, mask, vScale){
  let sum2 = 0, cnt = 0;
  for(let y = 1; y < n - 1; y++){
    for(let x = 1; x < n - 1; x++){
      const i = y * n + x;
      if(mask && !mask[i]) continue;
      let m = 0;
      for(let dy = -1; dy <= 1; dy++){ for(let dx = -1; dx <= 1; dx++) m += delta[i + dy * n + dx]; }
      const hf = delta[i] - m / 9;
      sum2 += hf * hf; cnt++;
    }
  }
  return cnt ? Math.sqrt(sum2 / cnt) * vScale : 0;
}

//Largest 8-connected component of cells cut deeper than `thresh` (normalized) —
//channels must be CONNECTED runs down the drainage, not isolated deep cells (which
//the p99 depth metric alone is blind to). Returns {cells, xSpan, ySpan}.
function largestCutComponent(src, out, n, thresh){
  const deep = new Uint8Array(n * n);
  for(let i = 0; i < n * n; i++){ if(src[i] - out[i] > thresh) deep[i] = 1; }
  const seen = new Uint8Array(n * n);
  const qx = new Int32Array(n * n), qy = new Int32Array(n * n);
  let best = { cells: 0, xSpan: 0, ySpan: 0 };
  for(let y = 0; y < n; y++){
    for(let x = 0; x < n; x++){
      const s = y * n + x;
      if(!deep[s] || seen[s]) continue;
      let head = 0, tail = 0;
      qx[tail] = x; qy[tail] = y; tail++; seen[s] = 1;
      let minX = x, maxX = x, minY = y, maxY = y, cells = 0;
      while(head < tail){
        const cx = qx[head], cy = qy[head]; head++; cells++;
        if(cx < minX) minX = cx; if(cx > maxX) maxX = cx;
        if(cy < minY) minY = cy; if(cy > maxY) maxY = cy;
        for(let dy = -1; dy <= 1; dy++){
          for(let dx = -1; dx <= 1; dx++){
            const nx = cx + dx, ny = cy + dy;
            if(nx < 0 || nx >= n || ny < 0 || ny >= n) continue;
            const j = ny * n + nx;
            if(deep[j] && !seen[j]){ seen[j] = 1; qx[tail] = nx; qy[tail] = ny; tail++; }
          }
        }
      }
      if(cells > best.cells) best = { cells, xSpan: maxX - minX + 1, ySpan: maxY - minY + 1 };
    }
  }
  return best;
}

//Stability: NaN scan, range scan, and single-texel pit scan (a cell far below ALL 8
//neighbours = a droplet drilled a needle, which the brush spread should prevent).
function checkStability(out, n, pitThreshold){
  const th = pitThreshold != null ? pitThreshold : 0.005;
  let nans = 0, outOfRange = 0, pits = 0;
  for(let y = 1; y < n - 1; y++){
    for(let x = 1; x < n - 1; x++){
      const i = y * n + x, v = out[i];
      if(Number.isNaN(v)){ nans++; continue; }
      if(v < -1e-6 || v > 1 + 1e-6) outOfRange++;
      let minNb = Infinity;
      for(let dy = -1; dy <= 1; dy++){
        for(let dx = -1; dx <= 1; dx++){
          if(!dx && !dy) continue;
          const nb = out[i + dy * n + dx];
          if(nb < minNb) minNb = nb;
        }
      }
      if(v < minNb - th) pits++;
    }
  }
  return { nans, outOfRange, pits };
}

//Tiny assert that keeps going (reports every failure, exits nonzero at the end).
let failures = 0;
function check(ok, label, detail){
  const tag = ok ? ' ok ' : 'FAIL';
  console.log(`[${tag}] ${label}${detail != null ? ' — ' + detail : ''}`);
  if(!ok) failures++;
}
function finish(){
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
}

module.exports = {
  ENGINE_PATH, loadEngine, makeTerrain, makeHills, channelDepth, depthMeters,
  flatMask, hfEnergyMeters, largestCutComponent,
  slopeErosionCorrelation, checkStability, check, finish
};
