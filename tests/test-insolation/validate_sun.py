#!/usr/bin/env python3
"""validate_sun.py — cross-check the vendored A-Starry-Sky WASM sun positions against
an independent skyfield reference.

Reads the JSON emitted by dump-sun.js (one record per location x UTC instant, each with
the WASM-derived horizon altitude/azimuth in degrees), recomputes the Sun's apparent
altitude/azimuth with skyfield, and reports the differences.

Conventions matched on both sides:
  * UTC civil time in, no timezone offset.
  * Azimuth = compass bearing from North, clockwise (skyfield altaz() default).
  * Geometric horizon (NO atmospheric refraction) — altaz() is called with no pressure,
    so skyfield applies none, matching the engine's purely geometric transform.

The engine is Meeus low-accuracy solar theory (mean obliquity, equation of center); the
reference is full apparent place (nutation + aberration), so we expect agreement at the
~arcminute level, not exact. Tolerance below reflects that.
"""
import json
import sys
import numpy as np
from skyfield.api import load, wgs84
from skyfield.framelib import true_equator_and_equinox_of_date  # noqa: F401 (kept for reference)

ALT_TOL_DEG = 0.20   # max acceptable altitude error (Meeus-vs-apparent gap is ~arcmin).
AZ_TOL_DEG  = 0.30   # azimuth, away from the zenith degeneracy.
AZ_DEGENERATE_ALT = 80.0  # above this |alt|, azimuth is numerically ill-conditioned; skip az check.


def az_delta(a, b):
    """Signed smallest difference between two compass bearings, in degrees (-180, 180]."""
    d = (a - b + 180.0) % 360.0 - 180.0
    return d


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else None
    raw = open(path).read() if path else sys.stdin.read()
    records = json.loads(raw)

    ts = load.timescale()
    eph = load('de421.bsp')
    sun, earth = eph['sun'], eph['earth']

    alt_errs = []
    az_errs = []
    worst = []  # (abs_alt_err, line) for reporting

    for r in records:
        # Parse the UTC instant (e.g. 2024-06-21T12:00:00Z).
        iso = r['utc'].replace('Z', '')
        date, clock = iso.split('T')
        Y, Mo, D = (int(x) for x in date.split('-'))
        h, m, s = (int(x) for x in clock.split(':'))
        t = ts.utc(Y, Mo, D, h, m, s)

        observer = earth + wgs84.latlon(r['lat'], r['lon'])
        alt, az, _ = observer.at(t).observe(sun).apparent().altaz()
        ref_alt, ref_az = alt.degrees, az.degrees

        d_alt = r['altDeg'] - ref_alt
        d_az = az_delta(r['azDeg'], ref_az)
        alt_errs.append(d_alt)

        az_checked = abs(ref_alt) < AZ_DEGENERATE_ALT
        if az_checked:
            az_errs.append(d_az)

        worst.append((abs(d_alt), abs(d_az) if az_checked else float('nan'),
                      "{:9s} {:>20s}  WASM(alt={:7.3f} az={:8.3f})  ref(alt={:7.3f} az={:8.3f})  "
                      "dalt={:+.4f} daz={:+.4f}".format(
                          r['name'], r['utc'], r['altDeg'], r['azDeg'], ref_alt, ref_az,
                          d_alt, d_az)))

    alt_errs = np.array(alt_errs)
    az_errs = np.array(az_errs)

    print("=== sun position: WASM (A-Starry-Sky) vs skyfield ===")
    print("samples: {}   (azimuth checked on {} away from zenith)".format(len(alt_errs), len(az_errs)))
    print("altitude  |err|  mean={:.4f}  max={:.4f} deg".format(np.abs(alt_errs).mean(), np.abs(alt_errs).max()))
    print("azimuth   |err|  mean={:.4f}  max={:.4f} deg".format(np.abs(az_errs).mean(), np.abs(az_errs).max()))
    print()
    print("worst 8 by altitude error:")
    for _, _, line in sorted(worst, key=lambda x: -x[0])[:8]:
        print("  " + line)

    alt_ok = np.abs(alt_errs).max() <= ALT_TOL_DEG
    az_ok = np.abs(az_errs).max() <= AZ_TOL_DEG
    print()
    print("altitude within {:.2f} deg: {}".format(ALT_TOL_DEG, "PASS" if alt_ok else "FAIL"))
    print("azimuth  within {:.2f} deg: {}".format(AZ_TOL_DEG, "PASS" if az_ok else "FAIL"))
    sys.exit(0 if (alt_ok and az_ok) else 1)


if __name__ == '__main__':
    main()
