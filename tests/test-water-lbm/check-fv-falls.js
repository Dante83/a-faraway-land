//check-fv-falls.js — WaterFVBake.detectFalls: falls on water the solver routed where D8 did not.
//
//  node check-fv-falls.js
//
//Pure CPU over hand-built solved fields (bed, depth, velocity), so no GPU and no world data.
const fs = require('fs');
const path = require('path');
const { check, done } = require('./common.js');

const ALand = {};
new Function('ALand', fs.readFileSync(path.resolve(__dirname, '../../src/js/runtime/terrain/WaterFVBake.js'), 'utf8'))(ALand);
const FV = ALand.runtime.terrain.WaterFVBake;
const P = Object.assign({}, FV.DEFAULTS);

//A 1 m grid, ground falling gently east (1:50), with a cliff of `drop` metres between x 99
//and x 100. One channel runs east along z [zc-hw, zc+hw] at `h` metres deep, `u` m/s.
function scene(o){
  const W = 200, H = 120, N = W * H;
  const bedM = new Float64Array(N), depth = new Float64Array(N), velX = new Float64Array(N),
        velZ = new Float64Array(N), type = new Uint8Array(N), owner = new Int32Array(N).fill(0);
  for(let z = 0; z < H; z++) for(let x = 0; x < W; x++)
    bedM[z * W + x] = 50 - x / 50 - (x >= 100 ? (o.drop ?? 6) : 0);
  for(const c of o.channels || [{}]){
    const zc = c.zc ?? 60, hw = c.hw ?? 3;
    for(let z = zc - hw; z <= zc + hw; z++) for(let x = 10; x < 190; x++){
      const i = z * W + x;
      depth[i] = c.h ?? 0.3; velX[i] = c.u ?? 1.5; type[i] = 2;
    }
  }
  return { w: W, h: H, dx: 1, vScale: 10, bedM, depth, velX, velZ, type, owner, existing: o.existing || [], P: Object.assign({}, P, o.P) };
}

let f = FV.detectFalls(scene({}));
check('one channel over a 6 m cliff is one fall', f.length === 1, f.length + ' falls');
if(f[0]){
  check('its lip is above the cliff and its foot below', f[0].cx0 <= 99 && f[0].cx1 >= 100, 'x ' + f[0].cx0 + ' -> ' + f[0].cx1);
  check('it drops the cliff', Math.abs(f[0].dropM - 6) < 0.5, f[0].dropM.toFixed(2) + ' m');
  check('it is as wide as the channel', f[0].widthM >= 6 && f[0].widthM <= 8, f[0].widthM + ' m');
  check('it carries the channel\'s discharge', Math.abs(f[0].dischargeM3s - 0.3 * 1.5 * 7) < 0.4, f[0].dischargeM3s.toFixed(2) + ' m3/s');
  check('heights come back normalised like WaterSolve\'s', Math.abs((f[0].h0 - f[0].h1) * 10 - f[0].dropM) < 1e-9);
  check('it is marked as the solver\'s', f[0].fv === true);
  check('it faces down the flow', f[0].nx > 0.99, (f[0].nx ?? NaN).toFixed(2) + ', ' + (f[0].ny ?? NaN).toFixed(2));
  check('its foot is on its lip\'s flow line, not off to one side', Math.abs(f[0].cy1 - f[0].cy0) <= 1.5, 'z ' + f[0].cy0 + ' -> ' + f[0].cy1);
}

f = FV.detectFalls(scene({ channels: [{ zc: 30 }, { zc: 90 }] }));
check('two channels over the same cliff are two falls', f.length === 2, f.length + ' falls');

f = FV.detectFalls(scene({ channels: [{ h: 0.02, u: 1.5 }] }));
check('a 2 cm film over the cliff is not a fall', f.length === 0, f.length + ' falls');

f = FV.detectFalls(scene({ channels: [{ h: 0.1, u: 0.3, hw: 1 }] }));
check('a trickle under fallMinDischargeM3s is not a fall', f.length === 0, f.length + ' falls');

f = FV.detectFalls(scene({ drop: 1 }));
check('a 1 m step is rapids, not a fall', f.length === 0, f.length + ' falls');

f = FV.detectFalls(scene({ existing: [{ cx0: 99, cy0: 61, cx1: 101, cy1: 61, widthM: 7 }] }));
check('a fall D8 already has is left to D8', f.length === 0, f.length + ' falls');

f = FV.detectFalls(scene({ existing: [{ cx0: 99, cy0: 20, cx1: 101, cy1: 20, widthM: 7 }] }));
check('a D8 fall elsewhere on the cliff does not hide this one', f.length === 1, f.length + ' falls');

const s = scene({}); s.owner.fill(-1);
f = FV.detectFalls(s);
check('water the solver did not ship (D8\'s own) is not re-read', f.length === 0, f.length + ' falls');

const t = scene({}); t.type.fill(1);
f = FV.detectFalls(t);
check('a lake is never a fall here (D8 owns lake outlets)', f.length === 0, f.length + ' falls');

done();
