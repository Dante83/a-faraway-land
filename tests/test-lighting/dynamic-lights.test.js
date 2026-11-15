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
ok(DL.writeCookie(tex, null) === 1 && tex.every((v) => v === 255), 'no pattern: plain white, all the light through (1)');
ok(DL.writeCookie(tex, { size: 2, data: new Uint8Array([0, 50, 100, 200]) }) > 0 && tex[0] === 0 && tex[3] === 255 && tex[(DL.COOKIE_SIZE - 1) * 4] === 50
  && tex[tex.length - 4] === 200 && tex[tex.length - 3] === 200, 'a luminance pattern is spread over the square, grey in all three channels');
ok(DL.writeCookie(tex, { size: 1, data: new Uint8Array([10, 20, 30, 40]) }) && tex[0] === 10 && tex[1] === 20 && tex[2] === 30 && tex[3] === 255, 'RGBA keeps its colour');
ok(DL.writeCookie(tex, { size: 4, data: new Uint8Array(3) }) === 1 && tex[0] === 255, 'too few bytes: white, not garbage');
ok(DL.airScatter(null) === DL.AIR_MIN && DL.airScatter({ density: 0.03 }) === 0.03 && Math.abs(DL.airScatter({ far: 100 }) - 0.03) < 1e-12 && DL.airScatter({ density: 1e-5 }) === DL.AIR_MIN,
  'the air: the fog\'s density, never clearer than a clear night');
ok(c.configure({ cookie: { size: 2, data: new Uint8Array(4) }, beam: 0 }) === true && count() === built, 'a cookie and a beam setting change no count (and nothing breaks without textures)');
//--- the torch spot: the one spot with the cookie and the shadow --------------------------------
{
  class ShadowSpot extends SpotLight { constructor(){ super(); this.isLight = true; this.castShadow = false;
    this.shadow = { mapSize: { set(x, y){ this.x = x; this.y = y; } }, camera: { near: 0.5 }, autoUpdate: true, needsUpdate: false, intensity: 1 }; } }
  class Tex { constructor(d, w, h){ this.image = { data: d, width: w, height: h }; } dispose(){} }
  const T2 = { Group: Obj, PointLight, SpotLight: ShadowSpot, DataTexture: Tex };
  const sc2 = new Obj(), rend = { shadowMap: { enabled: true, autoUpdate: false, needsUpdate: false } };
  const lamp = new ShadowSpot(); lamp.castShadow = true; sc2.add(lamp);                  //a placed lamp of the world's
  const p2 = DL.create(T2, sc2, { spot: 2, point: 0, shadows: true, renderer: () => rend });
  const plain = p2.acquire({ type: 'spot' });
  ok(plain && !plain.torch && !plain.light.map && !plain.light.castShadow, 'a plain request is kept off the torch spot while a plain spot is free');
  const torch = p2.acquire({ type: 'spot', cookie: { size: 1, data: new Uint8Array([128]) }, on: false });
  ok(torch && torch.torch && torch.shadows && torch.light.map && torch.light.castShadow && torch.light.map.image.data[0] === 128, 'a request with a cookie gets it: its pattern, and a shadow');
  ok(p2.stats().shadows && torch.light.shadow.mapSize.x === DL.SHADOW_SIZE && torch.light.shadow.autoUpdate === false, 'its shadow map is its own to redraw');
  ok(torch.light.shadow.intensity === 0 && rend.shadowMap.needsUpdate === false && lamp.shadow.autoUpdate === true, 'switched off it asks for nothing and leaves the world\'s lamps alone');
  torch.setOn(true);
  ok(torch.light.shadow.intensity === 1 && torch.light.shadow.needsUpdate && rend.shadowMap.needsUpdate, 'on: a shadow pass is asked for');
  ok(lamp.shadow.autoUpdate === false && lamp.shadow.needsUpdate === true, 'the placed lamp\'s map is drawn once more, then held still');
  lamp.shadow.needsUpdate = false; rend.shadowMap.needsUpdate = false; torch.light.shadow.needsUpdate = false;
  torch.setPose({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: -1 });
  ok(rend.shadowMap.needsUpdate && torch.light.shadow.needsUpdate && lamp.shadow.needsUpdate === false, 'every frame: the torch\'s map again, not the lamp\'s');
  p2.othersDirty();
  ok(lamp.shadow.needsUpdate === true, 'the world\'s casters changed: the lamp\'s map is due');
  torch.configure({ shadow: false });
  ok(torch.light.shadow.intensity === 0 && torch.light.castShadow === true, 'shadow: false is intensity 0, never castShadow off (a recompile)');
  torch.release();
  const next = p2.acquire({ type: 'spot' });
  ok(next && next.torch && next.light.map.image.data[0] === 255, 'no plain spot left: the torch spot is lent plain, its cookie white again');
  const p3 = DL.create(T2, new Obj(), { spot: 1, point: 0, shadows: false, renderer: () => rend });
  const dark = p3.acquire({ type: 'spot', shadow: true });
  ok(dark && dark.torch && !dark.shadows && !dark.light.castShadow && dark.light.map, 'a world that forbids torch shadows: the cookie, no shadow');
}

//--- exposure: the torch's light, by how much of the view it fills, is added to the eye's meter ---------------
{
  const p4 = DL.create(THREE, new Obj(), { spot: 2, point: 1 });
  ok(p4.exposureEV() === null, 'no torch: the meter is the sky\'s alone');
  const t = p4.acquire({ type: 'spot', candela: 1500, angle: 0.3 });
  t.setPose({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: -1 });
  const ev = p4.exposureEV();
  ok(ev > 1 && ev < 3, 'a pocket torch on what is ' + DL.REACH_M + ' m off: about EV ' + ev.toFixed(2) + ' (a moonlit night meters near -3)');
  //a zoom torch keeps its lumens: focused to a quarter of the cone's solid angle the candela is four times, and the eye barely moves
  const omega = a => 2 * Math.PI * (1 - Math.cos(a));
  const a2 = Math.acos(1 - omega(0.3) / 4 / (2 * Math.PI));
  t.configure({ candela: 6000, angle: a2 });
  const dFocus = p4.exposureEV() - ev, seenSpot = 6000 / Math.pow(2, p4.exposureEV()), seenWide = 1500 / Math.pow(2, ev);
  ok(Math.abs(dFocus) < 0.05 && seenSpot / seenWide > 3.8, 'focused (same lumens): the eye stays put (' + dFocus.toFixed(3) + ' EV) and the hotspot is ' + (seenSpot / seenWide).toFixed(1) + 'x brighter on screen');
  t.configure({ candela: 15000, angle: 0.3 });
  ok(Math.abs(p4.exposureEV() - ev - Math.log2(10)) < 1e-9, 'ten times the light: ten times the share in the meter (land-terrain adds it to the sky\'s)');
  t.configure({ candela: 1500 });
  t.setPose({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: -1 }, 2);
  ok(p4.exposureEV() > ev + 1, 'on something 2 m off it fills more of the view: the eye closes further');
  t.setPose({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: -1 }, 40);
  ok(p4.exposureEV() < ev - 2, 'thrown 40 m: a small far patch, the eye opens for the night round it');
  t.setPose({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: -1 }, 6);
  const plain = p4.exposureEV(), half = new Uint8Array(16 * 16).fill(128);
  t.configure({ cookie: { size: 16, data: half } });
  ok(!t.torch || Math.abs(p4.exposureEV() - plain + 1) < 0.05, 'a cookie that lets half the light through is half the share');
  t.setOn(false);
  ok(p4.exposureEV() === null, 'switched off: the sky\'s again');
  const g = p4.acquire({ type: 'point', candela: 60 });
  ok(g && p4.exposureEV() === null, 'a glow stick does not close the eye');
}

//--- prepare: the lights are in the scene before anything is lent (so nothing recompiles when a torch goes on) ----
{
  const sc6 = new Obj(), p6 = DL.create(THREE, sc6, { spot: 2, point: 1 });
  ok(!p6.stats().built && sc6.children.length === 0, 'a pool nobody has asked of: nothing in the scene');
  p6.prepare();
  const n = sc6.children[0] ? sc6.children[0].children.filter((c) => c instanceof Light).length : 0;
  ok(p6.stats().built && n === 3 && p6.stats().spot.lent === 0, 'prepared: all ' + n + ' lights in the scene, none lent, all dark');
  p6.prepare(); p6.acquire({ type: 'spot' });
  ok(sc6.children.length === 1 && sc6.children[0].children.filter((c) => c instanceof Light).length === 3, 'prepared again, then lent: the same lights, none added');
}

//--- perceived: under a night sky the torch is drawn as an adapted eye sees it, per pixel -----------------------
{
  const p5 = DL.create(THREE, new Obj(), { spot: 1, point: 0 });
  const t = p5.acquire({ type: 'spot', candela: 1500, angle: 0.3 });
  t.setPose({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: -1 }, 6);
  p5.adapt(null);
  ok(t.light.intensity === 1500 && t.light.decay === 2, 'no sky to adapt to: drawn as it is');
  const g = DL.EXPOSURE.PERCEIVE, A = DL.EXPOSURE.ALBEDO / Math.PI, La = Math.pow(2, -2) * DL.EXPOSURE.K_METER / 100;
  const drawn = (d) => A * t.light.intensity / Math.pow(d, t.light.decay);          //what the light puts on grey at d
  const want = (cd, d) => La * Math.pow(A * cd / (d * d) / La, g);
  p5.adapt(-2);
  ok(Math.abs(t.light.decay - 2 * g) < 1e-12, 'a moonlit night: the fall-off is d^-' + (2 * g).toFixed(2) + ', not d^-2');
  ok([0.7, 1.5, 6, 20, 60].every((d) => Math.abs(drawn(d) / want(1500, d) - 1) < 1e-9),
    'at every distance the ground is the night\'s grey times its real brightness over that, ^' + g + ' (at 6 m: ' + Math.log2(drawn(6) / La).toFixed(1) + ' stops over, not ' + Math.log2(A * 1500 / 36 / La).toFixed(1) + ')');
  const near = drawn(1.5) / drawn(6);
  ok(near > 2 && near < 3.5, 'the ground at the feet is ' + near.toFixed(1) + 'x the patch at 6 m, not 16x');
  const i6 = t.light.intensity;
  t.setPose({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: -1 }, 1.5); p5.adapt(-2);
  const i15 = t.light.intensity;
  t.setPose({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: -1 }, 40); p5.adapt(-2);
  ok(i15 === i6 && t.light.intensity === i6, 'where it is AIMED changes nothing: a column 1.5 m off and the floor past it are lit as they are');
  t.configure({ candela: 15000 }); p5.adapt(-2);
  ok(Math.abs(t.light.intensity / i6 - Math.pow(10, g)) < 1e-9, 'ten times the candela: ' + Math.pow(10, g).toFixed(2) + 'x as bright, still brighter');
  t.configure({ candela: 0.001 }); p5.adapt(-2);
  ok(t.light.intensity === 0.001 && t.light.decay === 2, 'a torch dimmer than the night at a metre is left alone');
  t.configure({ candela: 1500 }); t.setOn(false); p5.adapt(-2);
  ok(t.light.intensity === 0, 'off stays off');
  t.setOn(true); p5.adapt(14);
  ok(t.light.intensity === 1500 && t.light.decay === 2, 'by day: drawn as it is');
  p5.adapt(-2); t.release();
  const again = p5.acquire({ type: 'spot', candela: 1500 });
  ok(again.light.decay === 2, 'lent again: physical until the next adapt');
}

const st = pool.stats();
ok(st.spot.size === 2 && st.spot.lent === 2 && st.point.lent === 1 && st.point.on === 1 && count() === built, 'stats: ' + JSON.stringify(st));

console.log((fail ? 'FAILED' : 'ok') + ' — dynamic-lights: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
