//dynamic-lights.test.js — the pool land-terrain lends visitors' lights from (runtime/objects/DynamicLights.js).
//
//WHAT THIS GUARDS. The one promise that matters: THE SCENE'S LIGHT COUNT NEVER CHANGES after the pool is built,
//whatever a visitor does (acquire, switch off, release, acquire again), because every count change recompiles every
//lit material in the world. And the handle rules: a released handle is dead (it cannot switch on a light someone
//else has since been lent), an empty pool answers null, candela is clamped, pose and aim land on the light.
//
//Run: node tests/test-lighting/dynamic-lights.test.js   (exit 0 = all pass)
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('FAIL: ' + msg); } }

//--- a THREE just big enough (the pool only builds, parents and sets fields) -------------------
function V(){ return { x: 0, y: 0, z: 0, set(x, y, z){ this.x = x; this.y = y; this.z = z; return this; } }; }
class Obj { constructor(){ this.children = []; this.position = V(); this.parent = null; }
  add(o){ this.children.push(o); o.parent = this; } remove(o){ this.children = this.children.filter((c) => c !== o); }
  traverse(fn){ fn(this); this.children.forEach((c) => c.traverse(fn)); } updateMatrixWorld(){} }
class Color { constructor(){ this.r = 1; this.g = 1; this.b = 1; } set(hex){ this.r = ((hex >> 16) & 255) / 255; this.g = ((hex >> 8) & 255) / 255; this.b = (hex & 255) / 255; } setRGB(r, g, b){ this.r = r; this.g = g; this.b = b; } }
class Light extends Obj { constructor(){ super(); this.intensity = 1; this.color = new Color(); this.distance = 0; this.decay = 1; } }
class PointLight extends Light { constructor(){ super(); this.isPointLight = true; } }
class SpotLight extends Light { constructor(){ super(); this.isSpotLight = true; this.angle = 1; this.penumbra = 0; this.target = new Obj(); } }
const THREE = { Group: Obj, PointLight, SpotLight };

global.ALand = { runtime: {}, core: { lights: { kelvinToRGB: (k) => (k < 4000 ? [1, 0.7, 0.4] : [1, 1, 1]) } } };
require(path.join(ROOT, 'src/js/runtime/objects/DynamicLights.js'));
const DL = ALand.runtime.DynamicLights;

const scene = new Obj();
const count = () => { let n = 0; scene.traverse((o) => { if(o instanceof Light){ n++; } }); return n; };
const pool = DL.create(THREE, scene, { spot: 2, point: 1 });
ok(count() === 0 && !pool.stats().built, 'nothing is built until a visitor asks');

const a = pool.acquire({ type: 'spot', candela: 2000, angle: 0.3, kelvin: 3000 });
const built = count();
ok(built === 3, 'the first request builds the whole pool at once: ' + built + ' lights');
ok(a && a.type === 'spot' && a.on && a.light.intensity === 2000 && a.light.decay === 2 && Math.abs(a.light.angle - 0.3) < 1e-9, 'a spot, on, in candela, decay 2');
ok(a.light.color.b < 0.5, 'kelvin sets a warm colour');
a.setPose({ x: 1, y: 2, z: 3 }, { x: 0, y: 0, z: -2 });
ok(a.light.position.z === 3 && a.light.target.position.z === 2 && a.light.target.position.y === 2, 'pose and aim (a unit step along the direction)');
a.setOn(false);
ok(a.light.intensity === 0 && count() === built, 'off is intensity 0, not one light fewer');
const b = pool.acquire({ type: 'spot' });
ok(b && b.light !== a.light && b.light.intensity === 1500, 'a second spot, with the default torch brightness');
ok(pool.acquire({ type: 'spot' }) === null, 'the pool is out of spots: null, not a new light');
ok(count() === built, 'still the same count');
const keep = a.light;
a.release();
ok(a.setOn(true) === false && keep.intensity === 0 && !a.on, 'a released handle is dead');
const c = pool.acquire({ type: 'spot', candela: 1e9 });
ok(c && c.light === keep && c.light.intensity === DL.MAX_CANDELA, 'the freed slot is lent again, and candela is clamped');
ok(a.setOn(true) === false && c.on, 'the old handle cannot touch the new owner\'s light');
const p = pool.acquire({ type: 'point', candela: 40, on: false });
ok(p && p.type === 'point' && p.light.intensity === 0 && !p.on, 'a point light, lent switched off');
p.configure({ candela: 80 }); p.setOn(true);
ok(p.light.intensity === 80, 'configure then on');
//cookies and the air: pure helpers (the textures and the shaft themselves need a renderer: see the header)
const tex = new Uint8Array(DL.COOKIE_SIZE * DL.COOKIE_SIZE * 4);
ok(DL.writeCookie(tex, null) === false && tex.every((v) => v === 255), 'no pattern: plain white');
ok(DL.writeCookie(tex, { size: 2, data: new Uint8Array([0, 50, 100, 200]) }) && tex[0] === 0 && tex[3] === 255 && tex[(DL.COOKIE_SIZE - 1) * 4] === 50
  && tex[tex.length - 4] === 200 && tex[tex.length - 3] === 200, 'a luminance pattern is spread over the square, grey in all three channels');
ok(DL.writeCookie(tex, { size: 1, data: new Uint8Array([10, 20, 30, 40]) }) && tex[0] === 10 && tex[1] === 20 && tex[2] === 30 && tex[3] === 255, 'RGBA keeps its colour');
ok(DL.writeCookie(tex, { size: 4, data: new Uint8Array(3) }) === false && tex[0] === 255, 'too few bytes: white, not garbage');
ok(DL.airScatter(null) === DL.AIR_MIN && DL.airScatter({ density: 0.03 }) === 0.03 && Math.abs(DL.airScatter({ far: 100 }) - 0.03) < 1e-12 && DL.airScatter({ density: 1e-5 }) === DL.AIR_MIN,
  'the air: the fog\'s density, never clearer than a clear night');
ok(c.configure({ cookie: { size: 2, data: new Uint8Array(4) }, beam: 0 }) === true && count() === built, 'a cookie and a beam setting change no count (and nothing breaks without textures)');
const st = pool.stats();
ok(st.spot.size === 2 && st.spot.lent === 2 && st.point.lent === 1 && st.point.on === 1 && count() === built, 'stats: ' + JSON.stringify(st));

console.log((fail ? 'FAILED' : 'ok') + ' — dynamic-lights: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
