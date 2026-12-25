//a-land — A-Frame terrain library.
//Namespace root. Loaded first in the concat order so all subsequent files
//can attach to window.ALand.
if(typeof AFRAME === 'undefined'){
  throw new Error('a-land requires A-Frame; load A-Frame before a-land.');
}

window.ALand = {
  VERSION: '0.1.2'
};
