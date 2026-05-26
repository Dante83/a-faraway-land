//map.json schema validation. The format is versioned and additive — a map
//with version <= runtime version loads silently; a map with version > runtime
//version loads but emits a warning listing unrecognised top-level fields
//(the runtime renders what it understands and ignores the rest).

ALand.core = ALand.core || {};

//Top-level fields recognised by this runtime version.
//When new first-class fields are added in future versions (objects, scripts,
//lighting, simulation, ...) add their names here.
ALand.core.KNOWN_MAP_FIELDS = [
  'version', 'bounds', 'sources', 'materials', 'layers'
];

//Validate a parsed map.json object.
//Returns {valid: boolean, errors: [string], warnings: [string]}.
ALand.core.validateMap = function(mapJson){
  var errors = [];
  var warnings = [];

  if(!mapJson || typeof mapJson !== 'object'){
    return {valid: false, errors: ['map must be an object'], warnings: []};
  }

  if(typeof mapJson.version !== 'string'){
    errors.push('map.version (string) is required');
  } else {
    try {
      var mapV = ALand.core.parseVersion(mapJson.version);
      var runtimeV = ALand.core.parseVersion(ALand.VERSION);
      if(ALand.core.compareVersions(mapV, runtimeV) > 0){
        var unknown = Object.keys(mapJson).filter(function(k){
          return ALand.core.KNOWN_MAP_FIELDS.indexOf(k) === -1;
        });
        warnings.push(
          'map.json version ' + mapJson.version + ' is newer than a-land runtime ' + ALand.VERSION +
          (unknown.length ? '; unrecognised fields ignored: ' + unknown.join(', ') : '')
        );
      }
    } catch(e){
      errors.push('map.version: ' + e.message);
    }
  }

  if(!mapJson.bounds || typeof mapJson.bounds !== 'object'){
    errors.push('map.bounds is required');
  } else if(!Array.isArray(mapJson.bounds.size) || mapJson.bounds.size.length !== 2){
    errors.push('map.bounds.size must be [width, depth]');
  }

  if(!mapJson.sources || typeof mapJson.sources !== 'object'){
    errors.push('map.sources is required');
  } else {
    Object.keys(mapJson.sources).forEach(function(name){
      var src = mapJson.sources[name];
      if(typeof src.type !== 'string')     errors.push('sources.' + name + '.type required');
      if(typeof src.url !== 'string')      errors.push('sources.' + name + '.url required');
      if(typeof src.tileSize !== 'number') errors.push('sources.' + name + '.tileSize required');
      if(typeof src.maxLod !== 'number')   errors.push('sources.' + name + '.maxLod required');
    });
  }

  if(!Array.isArray(mapJson.materials)) errors.push('map.materials must be an array');
  if(!Array.isArray(mapJson.layers))    errors.push('map.layers must be an array');

  return {valid: errors.length === 0, errors: errors, warnings: warnings};
};
