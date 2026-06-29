//dump-sun.js — drive the vendored WASM through SunPosition.js and emit the Sun's
//horizon coordinates (altitude, azimuth) for a grid of (location, UTC instant) cases
//as JSON on stdout. The Python skyfield harness consumes this and diffs against an
//independent reference. Keeping the case list HERE (shared by both sides via the JSON)
//guarantees we compare identical instants.
const path = require('path');
const { loadStateEngine } = require('./load-engine');

//SunPosition.js is a pure browser/worker module that expects a global `ALand`; give it one.
global.ALand = {};
require(path.resolve(__dirname, '../../src/js/runtime/terrain/astro/SunPosition.js'));
const astro = global.ALand.runtime.terrain.astro;

const RAD2DEG = 180 / Math.PI;

//A deliberately varied spread: mid-northern, equatorial, southern, and a high-Arctic
//location (where the sun can stay up / down all day) to stress the horizon transform.
const LOCATIONS = [
  { name: 'Boulder',   lat:  40.015, lon: -105.270 },
  { name: 'London',    lat:  51.477, lon:   -0.001 },
  { name: 'Equator',   lat:   0.000, lon:    0.000 },
  { name: 'Sydney',    lat: -33.869, lon:  151.209 },
  { name: 'Svalbard',  lat:  78.223, lon:   15.628 }
];

//Solstices/equinoxes (≈) across a year, each sampled at several UTC hours so we cover
//day, night and twilight — i.e. both signs of altitude and a full sweep of azimuth.
const DATES = ['2024-03-20', '2024-06-21', '2024-09-22', '2024-12-21'];
const HOURS = [0, 4, 8, 12, 16, 20];

loadStateEngine().then(function(Module){
  const out = [];
  for(const loc of LOCATIONS){
    const sampler = astro.createSampler(Module, loc.lat, loc.lon);
    for(const d of DATES){
      for(const h of HOURS){
        const iso = d + 'T' + String(h).padStart(2, '0') + ':00:00Z';
        const s = sampler.sample(new Date(iso));
        out.push({
          name: loc.name, lat: loc.lat, lon: loc.lon, utc: iso,
          altDeg: s.altitude * RAD2DEG,
          azDeg:  s.azimuth  * RAD2DEG
        });
      }
    }
    sampler.dispose();
  }
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
}).catch(function(err){
  console.error(err && err.stack || err);
  process.exit(1);
});
