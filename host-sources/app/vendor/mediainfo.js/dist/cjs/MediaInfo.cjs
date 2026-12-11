"use strict";

Object.defineProperty(exports, "__esModule", {
  value: true
});
exports.default = exports.FORMAT_CHOICES = exports.DEFAULT_OPTIONS = void 0;
var _error = require("./error.cjs");
var _MediaInfoResult = require("./MediaInfoResult.cjs");
/** Format of the result type */

const FORMAT_CHOICES = exports.FORMAT_CHOICES = ['JSON', 'XML', 'HTML', 'text'];

/**
 * MediaInfoLib's `(int64u)-1` file size: `Open_Buffer_Init()` then only moves the read position
 * instead of re-initializing the parser. The native file reader uses it for every seek.
 */
const POSITION_ONLY = -1;

/**
 * Status bits for `Open_Buffer_Continue()`.
 * Bit 0: container format recognized.
 * Bit 3: parser finished.
 */
const STATUS_IS_ACCEPTED = 0x01;
const STATUS_IS_FINISHED = 0x08;
const DEFAULT_OPTIONS = exports.DEFAULT_OPTIONS = {
  coverData: false,
  chunkSize: 256 * 1024,
  format: 'object',
  full: false
};
/**
 * Wrapper for the MediaInfoLib WASM module.
 *
 * This class should not be instantiated directly. Use the {@link mediaInfoFactory} function
 * to create instances of `MediaInfo`.
 *
 * @typeParam TFormat - The format type, defaults to `object`.
 */
class MediaInfo {
  mediainfoModule;
  ptr;
  isAnalyzing = false;

  /** True if container format is recognized. */
  isFormatAccepted = false;

  /** @group General Use */
  options;

  /**
   * The constructor should not be called directly, instead use {@link mediaInfoFactory}.
   *
   * @hidden
   * @param mediainfoModule WASM module
   * @param options User options
   */
  constructor(mediainfoModule, options) {
    this.mediainfoModule = mediainfoModule;
    this.options = options;
    this.ptr = this.instantiateModuleInstance();
  }

  /**
   * Convenience method for analyzing a buffer chunk by chunk.
   *
   * @param size Return total buffer size in bytes.
   * @param readChunk Read chunk of data and return an {@link Uint8Array}.
   * @group General Use
   */

  /**
   * Convenience method for analyzing a buffer chunk by chunk.
   *
   * @param size Return total buffer size in bytes.
   * @param readChunk Read chunk of data and return an {@link Uint8Array}.
   * @param callback Function that is called once the processing is done
   * @group General Use
   */

  analyzeData(size, readChunk, callback) {
    // Support promise signature
    if (callback === undefined) {
      return new Promise((resolve, reject) => {
        const resultCb = (result, error) => {
          this.isAnalyzing = false;
          if (error || !result) {
            reject((0, _error.unknownToError)(error));
          } else {
            resolve(result);
          }
        };
        this.analyzeData(size, readChunk, resultCb);
      });
    }
    if (this.isAnalyzing) {
      callback(null, new Error('cannot start a new analysis while another is in progress'));
      return;
    }
    this.reset();
    this.isAnalyzing = true;
    const finalize = () => {
      try {
        this.openBufferFinalize();
        const result = this.inform();
        callback(this.options.format === 'object' ? this.parseResultJson(result) : result);
      } finally {
        this.isAnalyzing = false;
      }
    };
    const fail = error => {
      this.isAnalyzing = false;
      callback(null, (0, _error.unknownToError)(error));
    };
    let offset = 0;
    let lastSeekTo = -1;
    const runReadDataLoop = async fileSize => {
      /**
       * Hand one chunk to MediaInfoLib and update the read position.
       *
       * @returns `true` when more data has to be read
       */
      const shouldReadMore = data => {
        if (data.length === 0) {
          return false;
        }
        const isFinished = this.openBufferContinue(data, data.length);
        const seekTo = this.openBufferContinueGotoGet();

        // A pending seek wins over the "finished" flag: MediaInfoLib can raise both in the same
        // call, e.g. when the MP4 parser jumps back to a codec config box after having been given
        // the whole file at once (issue #188). Skipping the seek loses the fields it would fill.
        if (seekTo !== -1) {
          // Past the end of the file, or asked for a second time without any progress in between:
          // the parser can not be satisfied, so let the finalizer wrap it up. Only catches a parser
          // stuck on one target, not an alternating X->Y->X cycle.
          if (seekTo === lastSeekTo || seekTo >= fileSize) {
            return false;
          }
          offset = seekTo;
          lastSeekTo = seekTo;
          // While the parser still expects data, a seek is just a reposition: passing the known
          // file size runs a full re-init, which clears the durations collected so far and aborts
          // the walk FLV does backwards from end of file to find them (issue #164). Only a parser
          // that already reported "finished" needs the full re-init, to get that flag cleared
          // (issue #188).
          // Known limit: if format is only recognized from the whole file, MediaInfoLib
          // triggers the seek and "finished" together, making re-init unavoidable.
          // nextReadSize() avoids this for header-recognized formats.
          this.openBufferInit(isFinished ? fileSize : POSITION_ONLY, seekTo);
          return true;
        }
        lastSeekTo = -1;
        offset += data.length;
        return offset < fileSize && !isFinished;
      };

      /**
       * Number of bytes to request for the read at `offset`.
       *
       * MediaInfoLib ends format detection when a read reaches EOF. If the whole file is read,
       * it may hand the container to a parser that already finished. Re-initializing
       * that parser later can cause duplicate header values (issue #190) or missing fields
       * if no seek is possible (e.g. MPEG-TS).
       *
       * Halving the read during detection prevents premature EOF, mimicking a streaming
       * reader. Truncating the tail (all but the last byte) is avoided as some parsers
       * (e.g. Matroska) stop analysis upon detecting a truncated container.
       */
      const nextReadSize = () => {
        const remaining = fileSize - offset;
        const size = Math.min(this.options.chunkSize, remaining);
        const shouldStopBeforeEndOfFile = !this.isFormatAccepted && size > 1 && size === remaining;
        return shouldStopBeforeEndOfFile ? Math.ceil(size / 2) : size;
      };
      try {
        this.openBufferInit(fileSize, offset);
        for (;;) {
          // await keeps this iterative; mutual recursion with shouldReadMore() would add stack frames per chunk.
          const data = await readChunk(nextReadSize(), offset);
          if (!shouldReadMore(data)) {
            break;
          }
        }
        finalize();
      } catch (error) {
        fail(error);
      }
    };
    const fileSizeValue = typeof size === 'function' ? size() : size;
    if (fileSizeValue instanceof Promise) {
      fileSizeValue.then(runReadDataLoop).catch(fail);
    } else {
      void runReadDataLoop(fileSizeValue);
    }
  }

  /**
   * Close the MediaInfoLib WASM instance.
   *
   * @group General Use
   */
  close() {
    if (this.ptr) {
      this.mediainfoModule._mi_close(this.ptr);
    }
  }

  /**
   * Reset the MediaInfoLib WASM instance to its initial state.
   *
   * This method ensures that the instance is ready for a new parse.
   * @group General Use
   */
  reset() {
    if (this.ptr) {
      this.mediainfoModule._mi_delete(this.ptr);
    }
    this.isFormatAccepted = false;
    this.ptr = this.instantiateModuleInstance();
  }

  /**
   * Receive result data from the WASM instance.
   *
   * (This is a low-level MediaInfoLib function.)
   *
   * @returns Result data (format can be configured in options)
   * @group Low-level
   */
  inform() {
    const resPtr = this.mediainfoModule._mi_inform(this.ptr);
    return this.mediainfoModule.UTF8ToString(resPtr);
  }

  /**
   * Send more data to the WASM instance.
   *
   * (This is a low-level MediaInfoLib function.)
   *
   * @param data Data buffer
   * @param size Buffer size
   * @returns Processing state: `0` (no bits set) = not finished, Bit `0` set = enough data read for providing information
   * @group Low-level
   */
  openBufferContinue(data, size) {
    // Copy data to Wasm heap
    const dataPtr = this.mediainfoModule._malloc(size);
    this.mediainfoModule.HEAPU8.set(data, dataPtr);
    const result = this.mediainfoModule._mi_open_buffer_continue(this.ptr, dataPtr, size);
    this.mediainfoModule._free(dataPtr);
    if (result & STATUS_IS_ACCEPTED) {
      this.isFormatAccepted = true;
    }
    return !!(result & STATUS_IS_FINISHED);
  }

  /**
   * Retrieve seek position from WASM instance.
   * The MediaInfoLib function `Open_Buffer_GoTo` returns an integer with 64 bit precision.
   * It would be cut at 32 bit due to the JavaScript bindings. Here we transport the low and high
   * parts separately and put them together.
   *
   * (This is a low-level MediaInfoLib function.)
   *
   * @returns Seek position (where MediaInfoLib wants go in the data buffer)
   * @group Low-level
   */
  openBufferContinueGotoGet() {
    // BigInt return value converted to standard JS number
    const seekTo = this.mediainfoModule._mi_open_buffer_continue_goto_get(this.ptr);
    return Number(seekTo);
  }

  /**
   * Inform MediaInfoLib that no more data is being read.
   *
   * (This is a low-level MediaInfoLib function.)
   *
   * @group Low-level
   */
  openBufferFinalize() {
    this.mediainfoModule._mi_open_buffer_finalize(this.ptr);
  }

  /**
   * Prepare MediaInfoLib to process a data buffer.
   *
   * (This is a low-level MediaInfoLib function.)
   *
   * @param size Expected buffer size, or -1 to keep the parser state and only move the read
   * position
   * @param offset Buffer offset
   * @group Low-level
   */
  openBufferInit(size, offset) {
    // Use BigInt for 64-bit compatibility
    this.mediainfoModule._mi_open_buffer_init(this.ptr, BigInt(size), BigInt(offset));
  }

  /**
   * Parse result JSON. Convert integer/float fields.
   *
   * @param result Serialized JSON from MediaInfo
   * @returns Parsed JSON object
   */
  parseResultJson(resultString) {
    const intFields = _MediaInfoResult.INT_FIELDS;
    const floatFields = _MediaInfoResult.FLOAT_FIELDS;

    // Parse JSON
    const result = JSON.parse(resultString);
    if (result.media) {
      const newMedia = {
        ...result.media,
        track: []
      };
      if (Array.isArray(result.media.track)) {
        for (const track of result.media.track) {
          let newTrack = {
            '@type': track['@type']
          };
          for (const [key, val] of Object.entries(track)) {
            if (typeof val === 'string' && intFields.includes(key)) {
              newTrack = {
                ...newTrack,
                [key]: Number.parseInt(val, 10)
              };
            } else if (typeof val === 'string' && floatFields.includes(key)) {
              newTrack = {
                ...newTrack,
                [key]: Number.parseFloat(val)
              };
            } else {
              newTrack = {
                ...newTrack,
                [key]: val
              };
            }
          }
          newMedia.track.push(newTrack);
        }
      }
      return {
        ...result,
        media: newMedia
      };
    }
    return result;
  }

  /**
   * Instantiate a new WASM module instance.
   *
   * @returns MediaInfo module instance
   */
  instantiateModuleInstance() {
    const format = this.options.format === 'object' ? 'JSON' : this.options.format;
    const bytesNeeded = this.mediainfoModule.lengthBytesUTF8(format) + 1;
    const formatPtr = this.mediainfoModule._malloc(bytesNeeded);
    try {
      this.mediainfoModule.stringToUTF8(format, formatPtr, bytesNeeded);
      return this.mediainfoModule._mi_new(formatPtr, this.options.coverData ? 1 : 0, this.options.full ? 1 : 0);
    } finally {
      this.mediainfoModule._free(formatPtr);
    }
  }
}
var _default = exports.default = MediaInfo;
//# sourceMappingURL=MediaInfo.cjs.map
