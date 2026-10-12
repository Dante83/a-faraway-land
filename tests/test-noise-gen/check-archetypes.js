//check-archetypes — per-type shape sanity at default params.
//
//Every archetype: finite everywhere, relief bounded by a generous multiple of
//its amplitude param (a runaway shaper would blow past it), and non-degenerate
//(a broken shaper collapsing to a constant has ~zero variance). Then signature
//features per type: canyons never build, karst both builds and digs, terraces
//quantize onto step levels, dunes are anisotropic along vs across the travel
//direction, mesas are bimodal (plain + caprock).
const { loadNoiseField, WORLD, genFull: genAt, stats, check, finish } = require('./common.js');

const NF = loadNoiseField();
//Shape sanity is about what NEW layers get, so it runs at the current version by
//default; VERSION=1 node check-archetypes.js re-checks the frozen v1 shapes.
const VER = +process.env.VERSION || NF.VERSION;
const genFull = (NF, type, o) => genAt(NF, type, Object.assign({ version: VER }, o || {}));
console.log('generator v' + VER);

for(const type of NF.TYPES){
  const P = NF.defaults(type);
  const g = genFull(NF, type);
  const s = stats(g, WORLD.vScale);
  check(s.finite, `${type}: all texels finite`);
  //Generous global bound: amplitude, plus a step for the quantized types
  //(riser jitter can poke past one band), doubled for headroom.
  const bound = (P.amplitude + (P.step || 0)) * 2;
  check(Math.abs(s.min) <= bound && Math.abs(s.max) <= bound,
    `${type}: relief within bounds`, `min ${s.min.toFixed(1)}m max ${s.max.toFixed(1)}m bound ±${bound}m`);
  check(s.sd > 0.02 * P.amplitude, `${type}: non-degenerate variance`, `sd ${s.sd.toFixed(2)}m`);
}

//Canyons: pure carve — never above the base surface.
{
  const g = genFull(NF, 'canyons');
  let maxV = -Infinity;
  for(let i = 0; i < g.length; i++) if(g[i] > maxV) maxV = g[i];
  check(maxV <= 1e-9, 'canyons: strictly non-positive', `max ${(maxV * WORLD.vScale).toExponential(2)}m`);
}

//Karst: towers AND sinkholes — meaningful mass on both signs.
{
  const g = genFull(NF, 'karst');
  let pos = 0, neg = 0;
  const eps = 0.5 / WORLD.vScale; //0.5 m
  for(let i = 0; i < g.length; i++){ if(g[i] > eps) pos++; else if(g[i] < -eps) neg++; }
  check(pos > g.length * 0.02 && neg > g.length * 0.02, 'karst: both towers and sinkholes',
    `+${(100 * pos / g.length).toFixed(1)}% / -${(100 * neg / g.length).toFixed(1)}%`);
}

//Terraces: most texels sit exactly on a step level (risers occupy only the
//edge fraction of each band).
{
  const P = NF.defaults('terraces');
  const g = genFull(NF, 'terraces');
  let onLevel = 0;
  for(let i = 0; i < g.length; i++){
    const meters = g[i] * WORLD.vScale + P.amplitude * 0.5; //undo the re-centre
    const u = meters / P.step;
    if(Math.abs(u - Math.round(u)) < 1e-3) onLevel++;
  }
  check(onLevel > g.length * 0.5, 'terraces: majority of texels on quantized levels',
    `${(100 * onLevel / g.length).toFixed(1)}%`);
}

//Dunes (orientation 0 → crests run along Z): height changes fast along X,
//slowly along Z. Compare mean |finite difference| in each direction.
{
  const n = WORLD.n;
  const g = genFull(NF, 'dunes');
  let dx = 0, dz = 0, cnt = 0;
  for(let j = 0; j < n - 1; j++){
    for(let i = 0; i < n - 1; i++){
      dx += Math.abs(g[j * n + i + 1] - g[j * n + i]);
      dz += Math.abs(g[(j + 1) * n + i] - g[j * n + i]);
      cnt++;
    }
  }
  check(dx / dz > 3, 'dunes: anisotropic (varies across crests, not along them)',
    `ratio ${(dx / dz).toFixed(2)}`);
}

//Mesas: bimodal — texels cluster at the plain (≈0) and the caprock (≈amp).
{
  const P = NF.defaults('mesas');
  const g = genFull(NF, 'mesas');
  let low = 0, high = 0;
  for(let i = 0; i < g.length; i++){
    const m = g[i] * WORLD.vScale;
    if(Math.abs(m) < 0.1 * P.amplitude) low++;
    else if(Math.abs(m - P.amplitude) < 0.2 * P.amplitude) high++;
  }
  check((low + high) > g.length * 0.55, 'mesas: bimodal plain/caprock split',
    `plain ${(100 * low / g.length).toFixed(1)}% caprock ${(100 * high / g.length).toFixed(1)}%`);
}

finish();
