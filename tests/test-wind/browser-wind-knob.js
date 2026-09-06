//THE WEATHER, FROM THE CONSOLE. Paste once; then call wind(...) as often as you like.
//
//    wind()                       read the current weather back
//    wind({speed: 20})            a gale
//    wind({speed: 2, gust: 0.4})  a still morning with the wave band turned down
//    wind({dir: 180})             from the south
//    wind({hour: 6})              dawn — the diurnal curve decides the speed from here
//    wind({style: 'stylised'})    the game-engine look; 'physical' to go back
//    wind.reset()                 everything back to defaults
//
//Every one is live: land-terrain's update() hands them to WindField.setOptions(), which
//invalidates the cached displacement table so the field ADVECTS at the new speed instead of
//merely leaning at it. Writing wind.options.daySpeedMs by hand does only the second half.
window.wind = function(o){
  var el = document.querySelector('a-land-terrain');
  var C  = el && el.components && el.components['land-terrain'];
  if(!C){ console.warn('no land-terrain'); return; }
  o = o || {};
  var map = { speed:'windSpeed', gust:'windGust', dir:'windDir', hour:'windHour',
              style:'windStyle', amp:'windStyleAmp', timeScale:'windTimeScale' };
  var wrote = 0, k;
  for(k in map) if(o[k] !== undefined){ el.setAttribute('land-terrain', map[k], o[k]); wrote++; }
  var d = C.data;
  var st = C._wind ? C._wind.state(C._worldSeconds(C._windLastTime || 0)) : null;
  console.log('%c wind: ' + (st ? st.speedMs.toFixed(2) : d.windSpeed) + ' m/s' +
    (st ? ' (gusting to ~' + (st.speedMs * st.gustFactor).toFixed(1) + ')' : '') +
    ' from ' + (st ? st.dirDeg.toFixed(0) : d.windDir) + '°' +
    ' · hour ' + d.windHour + ' · gust ×' + d.windGust + ' · ' + d.windStyle,
    'font-weight:bold');
  //⚠ SAY WHAT THE TREES WILL DO, because "20 m/s" means nothing until you know it moves a
  //14 m crown almost two metres. The tempo is fixed by height and does NOT change with speed —
  //that is the whole point of L = U/fn — so only the amplitude moves.
  if(st && ALand.core.WindField){
    var WFc = ALand.core.WindField, H = 14.2;
    var lean = WFc.swayFrac(st.speedMs * st.speedMs, H, 1) * H * 100;
    console.log('   a 14 m tree: leans ~' + lean.toFixed(0) + ' cm, rings at ' +
      WFc.naturalHzForHeight(H).toFixed(2) + ' Hz (' + (1/WFc.naturalHzForHeight(H)).toFixed(1) +
      ' s), gusts arrive every ~' + (40 / st.speedMs).toFixed(1) + ' s');
  }
  return C.data;
};
window.wind.reset = function(){
  return window.wind({ speed:5.5, gust:1, dir:270, hour:14, style:'physical', amp:0.30, timeScale:1 });
};
console.log('%c wind() ready — try wind({speed: 20}) or wind({hour: 6})', 'color:#2a78d6;font-weight:bold');
