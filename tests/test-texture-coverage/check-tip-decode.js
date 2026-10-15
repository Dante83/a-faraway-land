//check-tip-decode.js — BrushTip.decodeTipRGBA's two modes.
//
//The seed tips (splatter/cliff/crack) are 24-bit PACKED: a smooth ramp hidden across R,G,B.
//A picture you import is read as brightness × alpha instead (2026-10-14: imported colour
//tips used to be read through the packed unpack, so only RED counted and transparency was
//ignored). On an opaque grey image both modes must agree, so old grey tips are unchanged.

const C = require('./common');
const ALand = C.loadALand();
const decode = ALand.runtime.tools.decodeTipRGBA;

let fail = 0;
function ok(cond, msg){ console.log((cond ? '  ok   ' : '  FAIL ') + msg); if(!cond) fail = 1; }
function near(a, b){ return Math.abs(a - b) < 1e-6; }

//Pixels: opaque grey 128, opaque pure blue, half-transparent white, packed mid-ramp.
const px = new Uint8Array([
  128, 128, 128, 255,
    0,   0, 255, 255,
  255, 255, 255, 128,
  127, 255, 255, 255
]);
const packed = decode(px, 4, 1);
const luma = decode(px, 4, 1, 'luma');

ok(near(packed[0], 128 / 255) && near(luma[0], 128 / 255), 'opaque grey decodes the same in both modes');
ok(near(packed[1], 255 / 16777215), 'packed: pure blue is (nearly) nothing — the old behaviour, kept for seed tips');
ok(near(luma[1], 0.0722), 'luma: pure blue counts as the grey it looks like');
ok(near(packed[2], 1), 'packed: alpha ignored (seed tips are opaque)');
ok(near(luma[2], 128 / 255), 'luma: half-transparent white paints half');
ok(near(packed[3], (127 * 65536 + 255 * 256 + 255) / 16777215), 'packed: the 24-bit ramp still unpacks');
ok(decode(px, 4, 1, 'packed').every((v, i) => v === packed[i]), "explicit 'packed' equals the default");

process.exit(fail);
