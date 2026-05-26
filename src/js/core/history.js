//Per-image PaintCommand + History primitives. The editor is fundamentally
//a drawing application — each editable image (heightmap, each splat mask,
//each future mask type) owns its OWN undo/redo stack. Undoing on the
//heightmap does not unstroke a brush on a splat mask.
//
//Phase B scaffolds the API. Phase E (paint mode) builds on top — every paint
//operation MUST go through a PaintCommand, no direct pixel writes.

ALand.core = ALand.core || {};

//A PaintCommand captures a paint operation as a before/after bbox patch.
//  image: the editable image (must expose writeRegion(bbox, pixels)).
//  bbox: {x, y, w, h} of the affected region.
//  beforePixels, afterPixels: typed-array snapshots of bbox at the two states.
ALand.core.PaintCommand = function(image, bbox, beforePixels, afterPixels){
  this.image = image;
  this.bbox = bbox;
  this.beforePixels = beforePixels;
  this.afterPixels = afterPixels;
};

ALand.core.PaintCommand.prototype.undo = function(){
  this.image.writeRegion(this.bbox, this.beforePixels);
};

ALand.core.PaintCommand.prototype.redo = function(){
  this.image.writeRegion(this.bbox, this.afterPixels);
};

//Per-image undo/redo stack with LRU cap on the undo side.
//New commands invalidate the redo stack (standard editor behaviour).
ALand.core.History = function(maxCommands){
  this.undoStack = [];
  this.redoStack = [];
  this.maxCommands = maxCommands || 100;
};

ALand.core.History.prototype.push = function(command){
  this.undoStack.push(command);
  this.redoStack.length = 0;
  if(this.undoStack.length > this.maxCommands){
    this.undoStack.shift();
  }
};

ALand.core.History.prototype.undo = function(){
  if(this.undoStack.length === 0) return false;
  var cmd = this.undoStack.pop();
  cmd.undo();
  this.redoStack.push(cmd);
  return true;
};

ALand.core.History.prototype.redo = function(){
  if(this.redoStack.length === 0) return false;
  var cmd = this.redoStack.pop();
  cmd.redo();
  this.undoStack.push(cmd);
  return true;
};

ALand.core.History.prototype.canUndo = function(){ return this.undoStack.length > 0; };
ALand.core.History.prototype.canRedo = function(){ return this.redoStack.length > 0; };
ALand.core.History.prototype.clear = function(){
  this.undoStack.length = 0;
  this.redoStack.length = 0;
};
