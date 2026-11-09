//check-object-yaw — a yawed object blocks the navmesh where it is DRAWN (2026-11-09).
//The bake turned each object box into its local frame with cos/sin(-yaw) in a formula that needs cos/sin(+yaw): the
//inverse of the instancer's Ry(yaw) came out as Ry(yaw) again, so at any yaw but 0/90/180/270 the blocker was the
//drawn object MIRRORED about its centre - an arch at 30° walled off its opening and left a pillar to walk through.
const { loadALand, flat, assert, finish } = require('./common');
const ALand = loadALand(['src/js/core/movement.js', 'src/js/runtime/terrain/NavmeshBake.js']);
const NB = ALand.runtime.terrain.NavmeshBake;

const n = 64, world = 64;                           //1 m cells
const yaw = 30 * Math.PI / 180;
//a wall 20 m long (local X) by 2 m thick, 3 m tall, at the world's middle, turned by the instancer's Ry(30°)
const r = NB.run({ grid: flat(n, 0.5), w: n, h: n, worldX: world, worldZ: world, verticalRange: [0, 200],
                   objects: [{ x: 32, z: 32, y: null, yaw: yaw, sx: 20, sz: 2, sy: 3 }] });
const zoneAt = (x, z) => r.zone[Math.floor(z) * n + Math.floor(x)];
//Ry(yaw) takes local +X to world (cos, 0, -sin): 8 m along the wall is here...
const drawn = [32 + 8 * Math.cos(yaw), 32 - 8 * Math.sin(yaw)];
//...and its mirror image (where the old bake put the wall) is here
const mirror = [32 + 8 * Math.cos(yaw), 32 + 8 * Math.sin(yaw)];
assert(zoneAt(drawn[0], drawn[1]) === NB.ZONE.BLOCKED, 'blocked along the wall as drawn (' + drawn.map((v) => v.toFixed(1)) + ')');
assert(zoneAt(mirror[0], mirror[1]) !== NB.ZONE.BLOCKED, 'free where its mirror image would be (' + mirror.map((v) => v.toFixed(1)) + ')');
//An arch given as pieces, each at its own height (Collision tab -> navmesh blockers): the bake's vertical test leaves
//the opening under the lintel walkable and blocks the pillars.
const arch = NB.run({ grid: flat(n, 0), w: n, h: n, worldX: world, worldZ: world, verticalRange: [0, 200],   //ground at 0 m
  objects: [{ x: 26.5, z: 32.5, y: 0, yaw: 0, sx: 3, sz: 1, sy: 2.5 },            //left pillar, ground to 2.5 m
            { x: 37.5, z: 32.5, y: 0, yaw: 0, sx: 3, sz: 1, sy: 2.5 },            //right pillar
            { x: 32, z: 32.5, y: 2.5, yaw: 0, sx: 14, sz: 1, sy: 1 }] });         //lintel 2.5 m up: above head height
const az = (x, z) => arch.zone[Math.floor(z) * n + Math.floor(x)];
assert(az(26.5, 32.5) === NB.ZONE.BLOCKED && az(37.5, 32.5) === NB.ZONE.BLOCKED, 'the pillars block');
assert(az(32.5, 32.5) !== NB.ZONE.BLOCKED, 'the opening under the lintel is free');
finish('check-object-yaw');
