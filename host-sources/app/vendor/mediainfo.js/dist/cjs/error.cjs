"use strict";

Object.defineProperty(exports, "__esModule", {
  value: true
});
exports.unknownToError = unknownToError;
function isError(error) {
  return error !== null && typeof error === 'object' && Object.prototype.hasOwnProperty.call(error, 'message');
}
function unknownToError(error) {
  return isError(error) ? error : new Error(typeof error === 'string' ? error : 'Unknown error');
}
//# sourceMappingURL=error.cjs.map
