//Version parsing + comparison helpers used by core/schema.js to detect
//map.json/runtime version mismatches (per the additive-format policy).

ALand.core = ALand.core || {};

ALand.core.parseVersion = function(versionString){
  var match = /^(\d+)\.(\d+)\.(\d+)$/.exec(versionString);
  if(!match){
    throw new Error('a-land: invalid version string "' + versionString + '" (expected major.minor.patch)');
  }
  return {
    major: parseInt(match[1], 10),
    minor: parseInt(match[2], 10),
    patch: parseInt(match[3], 10)
  };
};

//Returns -1, 0, or 1 (a < b, a === b, a > b).
ALand.core.compareVersions = function(a, b){
  var pa = typeof a === 'string' ? ALand.core.parseVersion(a) : a;
  var pb = typeof b === 'string' ? ALand.core.parseVersion(b) : b;
  if(pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if(pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if(pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  return 0;
};
