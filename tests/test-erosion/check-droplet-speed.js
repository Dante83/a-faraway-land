//check-droplet-speed.js — water must SPEED UP going downhill (2026-10-06).
//
//The bake inherited Lague's sign slip `speed² + dH·g` (dH < 0 downhill), which slows every
//descent: 45 % of downhill steps ran at speed < 0.05 and, capacity ∝ speed, the water dumped
//its load halfway down each slope instead of cutting channels. This instruments the engine's
//speed update (by source text, so it fails loudly if that line moves) and asserts droplets
//don't stall on descents.
const C = require('./common');
const fs = require('fs');
const src = fs.readFileSync(C.ENGINE_PATH, 'utf8');
const LINE = 'speed = Math.sqrt(Math.max(0, speed * speed - dHref * P.gravity));';
C.check(src.includes(LINE), 'speed update gains speed on descents (speed² − dH·g)', src.includes(LINE) ? null : 'line not found — sign reverted or moved');
if(src.includes(LINE)){
  globalThis.__SP = { sum: 0, n: 0, slow: 0 };
  const E = C.loadEngine(src.replace(LINE, LINE + ' if(dH < 0){ globalThis.__SP.sum += speed; globalThis.__SP.n++; if(speed < 0.05) globalThis.__SP.slow++; }'));
  const n = 256, g = C.makeTerrain(n, 42);
  E.run({ grid: g, w: n, h: n, geom: { spacingWorld: 4, vScale: 200 }, params: { strength: 1, seed: 1337 } });
  const S = globalThis.__SP, mean = S.sum / S.n, slow = S.slow / S.n;
  console.log(`downhill steps: ${S.n}, mean speed ${mean.toFixed(3)}, stalled ${(slow * 100).toFixed(1)} %`);
  C.check(slow < 0.05, 'droplets do not stall on descents', `${(slow * 100).toFixed(1)} % of downhill steps at speed < 0.05 (was 44.6 %)`);
  C.check(mean > 1, 'water speeds up downhill', `mean ${mean.toFixed(3)} (was 0.39)`);
}
C.finish();
