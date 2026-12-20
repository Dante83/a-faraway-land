//Target level: the loudness meter (BS.1770) and the gain worked out from it.
//
//Run: node tests/test-sound/target-level.test.js   (exit 0 = all pass)
const fs = require('fs'), path = require('path');
const ALand = { runtime: {} };
new Function('ALand', fs.readFileSync(path.resolve(__dirname, '../../src/js/runtime/objects/SoundLibrary.js'), 'utf8'))(ALand);
const SL = ALand.runtime.SoundLibrary;

let pass = 0, fail = 0;
function ok(c, m){ if(c) pass++; else { fail++; console.error('  ✗ ' + m); } }
function near(a, b, e, m){ ok(a != null && Math.abs(a - b) <= e, m + ' (got ' + a + ', want ' + b + ')'); }
function sine(amp, sec, sr){ const d = new Float32Array(sec * sr); for(let i = 0; i < d.length; i++) d[i] = amp * Math.sin(2 * Math.PI * 997 * i / sr); return d; }

//The standard's own calibration point: a full-scale 997 Hz sine in one channel reads -3.01.
for(const sr of [44100, 48000]){
  const m = SL.measureChannels([sine(1, 5, sr)], sr);
  near(m.lufs, -3.0, 0.1, 'calibration at ' + sr);
  near(m.peakDb, 0, 0.1, 'peak at ' + sr);
}
near(SL.measureChannels([sine(0.1, 5, 48000), sine(0.1, 5, 48000)], 48000).lufs, -20, 0.1, 'two channels sum');

//Silence between calls must not drag a clip down (the gate).
const gappy = new Float32Array(48000 * 20); gappy.set(sine(0.1, 5, 48000), 0);
near(SL.measureChannels([gappy], 48000).lufs, -23, 0.5, 'silence is gated out');
near(SL.measureChannels([sine(0.1, 0.2, 48000)], 48000).lufs, -23, 1, 'a clip shorter than one block still measures');
ok(SL.measureChannels([new Float32Array(48000)], 48000).lufs === null, 'silence has no loudness');
ok(SL.measureChannels([new Float32Array(0)], 48000).lufs === null, 'nor does an empty clip');

let r = SL.gainForTarget({ lufs: -40, peakDb: -20 }, -30);
near(r.gain, 3.1623, 0.001, '+10 dB'); ok(!r.limited, 'within the peak room');
r = SL.gainForTarget({ lufs: -50, peakDb: -10 }, -30);
near(r.db, 9, 1e-9, 'boost stops at the peak ceiling'); ok(r.limited, 'and says so');
near(SL.gainForTarget({ lufs: -10, peakDb: 0 }, -30).db, -20, 1e-9, 'loud clips come down');
near(SL.gainForTarget({ lufs: -20, peakDb: 0 }, -14).db, 0, 1e-9, 'a hot clip is never turned down when asked to be louder');
ok(SL.gainForTarget({ lufs: null, peakDb: null }, -30) === null, 'silence is left alone');

const lib = new SL();
lib.assets.push({ id: 'a', config: Object.assign(SL.defaultConfig(), { levels: { lufs: -40, peakDb: -20 } }) });
lib.setConfig('a', { targetLufs: -30 });
near(lib.getAsset('a').config.gain, 3.1623, 0.001, 'setConfig derives gain from the target');
lib.setConfig('a', { targetLufs: null, gain: 0.7 });
near(lib.getAsset('a').config.gain, 0.7, 1e-9, 'a hand-set gain is left alone');

console.log((fail ? '✗ ' : '✓ ') + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
