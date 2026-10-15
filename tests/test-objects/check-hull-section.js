//check-hull-section — the water-mask outline of a hull (2026-10-14).
//
//a-water hides sea ABOVE the topmost layer-30 surface, so a boat's mask is a flat cap: the hull's
//outline at the waterline, laid at the keel. core/hullSection makes that outline: cut the hull's
//triangles at a height, chain the cut into a loop, pull it in by a margin. A cap that reaches past
//the skin hides open sea outside the boat, so the margin is the property that matters most.
const fs = require('fs');
const path = require('path');
const { check, near, finish, ROOT } = require('./common');

const ALand = { core: {} };
new Function('ALand', fs.readFileSync(path.join(ROOT, 'src/js/core/hull-section.js'), 'utf8'))(ALand);
const HS = ALand.core.hullSection;

//A closed box hull, triangulated: x in ±hx, z in ±hz, y 0..h. Optionally TAPERED: the bottom is
//`taper` times as wide as the top (a V-ish hull), so the waterline section depends on height.
function hull(hx, hz, h, taper){
  const t = taper == null ? 1 : taper;
  const top = [[-hx, h, -hz], [hx, h, -hz], [hx, h, hz], [-hx, h, hz]];
  const bot = top.map(([x, , z]) => [x * t, 0, z * t]);
  const quad = (a, b, c, d) => [a, b, c, a, c, d];
  const tris = [];
  for(let i = 0; i < 4; i++){
    const j = (i + 1) % 4;
    tris.push(...quad(bot[i], bot[j], top[j], top[i]));      //walls
  }
  tris.push(...quad(bot[0], bot[3], bot[2], bot[1]));           //keel
  return tris.flat();
}
function extent(poly){
  const xs = poly.map(p => p[0]), zs = poly.map(p => p[1]);
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minZ: Math.min(...zs), maxZ: Math.max(...zs) };
}

//--- 1. a box hull cut at its waterline -------------------------------------------------------
{
  const tri = hull(1, 3, 1.5);
  const o = HS.outline(tri, 0.5, 0);
  check(!!o && o.length === 4, `a box hull cuts to a 4-corner loop (${o && o.length} corners after simplifying)`);
  const e = extent(o);
  check(near(e.minX, -1, 1e-6) && near(e.maxX, 1, 1e-6) && near(e.minZ, -3, 1e-6) && near(e.maxZ, 3, 1e-6),
        'with no margin, the loop is the hull skin exactly');
  check(HS.area(o) > 0, 'and it winds counter-clockwise');

  const m = HS.outline(tri, 0.5, 0.25);
  const em = extent(m);
  check(near(em.maxX, 0.75, 1e-6) && near(em.minZ, -2.75, 1e-6), 'a 0.25 m margin pulls every side in by 0.25 m');
  check(near(Math.abs(HS.area(m)), 1.5 * 5.5, 1e-6), 'so the cap is (2−0.5) × (6−0.5) m');
  check(HS.outline(tri, 2, 0.25) === null, 'above the hull there is nothing to cut');
}

//--- 2. a tapered hull: the outline follows the cut height ------------------------------------
{
  const tri = hull(1, 3, 2, 0.5);          //half as wide at the keel as at the gunwale
  const low = extent(HS.outline(tri, 0.4, 0)), high = extent(HS.outline(tri, 1.6, 0));
  check(near(low.maxX, 0.6, 1e-6) && near(high.maxX, 0.9, 1e-6),
        `the waterline section widens with height (0.60 m at 0.4 m, 0.90 m at 1.6 m)`);
}

//--- 3. a mesh that will not chain falls back to the convex hull of the cut --------------------
{
  const tri = hull(1, 3, 1.5);
  //Shuffle in a stray triangle that also straddles the cut, far inside: an inner fitting.
  tri.push(0, 0, 0, 0.1, 1, 0, 0, 1, 0.1);
  const o = HS.outline(tri, 0.5, 0);
  const e = extent(o);
  check(near(e.maxX, 1, 1e-6) && near(e.maxZ, 3, 1e-6), 'a stray fitting does not shrink the outline to itself');
  //An open, unchainable cut: four lone wall segments with gaps at the corners.
  const segs = [-0.9, -3, 0.9, -3,  1, -2.9, 1, 2.9,  0.9, 3, -0.9, 3,  -1, 2.9, -1, -2.9];
  check(HS.loops(segs, 1e-4).length === 0, 'segments with gaps at the corners do not chain');
  const pts = []; for(let i = 0; i < segs.length; i += 2) pts.push([segs[i], segs[i + 1]]);
  const hullPoly = HS.convexHull(pts);
  check(hullPoly.length === 8 && HS.area(hullPoly) > 0, 'the convex hull of the cut still gives a CCW outline');
}

//--- 4. inset keeps a convex outline convex and inside ------------------------------------------
{
  const sq = [[0, 0], [4, 0], [4, 4], [0, 4]];
  const ins = HS.inset(sq, 1);
  const e = extent(ins);
  check(near(e.minX, 1, 1e-9) && near(e.maxX, 3, 1e-9) && near(e.minZ, 1, 1e-9) && near(e.maxZ, 3, 1e-9),
        'a 1 m inset of a 4 m square is the 2 m square in its middle');
}

finish();
