async function Module(moduleArg = {}) {
  var Module = moduleArg
  var thisProgram = './this.program'
  var quit_ = (status, toThrow) => {
    throw toThrow
  }
  if (typeof __filename !== 'undefined') __filename
  var scriptDirectory = ''
  function locateFile(path) {
    if (Module['locateFile']) return Module['locateFile'](path, scriptDirectory)
    return scriptDirectory + path
  }
  var readAsync, readBinary
  if (true) {
    var fs = require('node:fs')
    scriptDirectory = __dirname + '/'
    readBinary = (filename) => {
      filename = isFileURI(filename) ? new URL(filename) : filename
      var ret = fs.readFileSync(filename)
      return ret
    }
    readAsync = async (filename, binary = true) => {
      filename = isFileURI(filename) ? new URL(filename) : filename
      var ret = fs.readFileSync(filename, binary ? void 0 : 'utf8')
      return ret
    }
    if (process.argv.length > 1) thisProgram = process.argv[1].replace(/\\/g, '/')
    process.argv.slice(2)
    quit_ = (status, toThrow) => {
      process.exitCode = status
      throw toThrow
    }
  }
  var out = console.log.bind(console)
  var err = console.error.bind(console)
  var ABORT = false
  var EXITSTATUS
  var isFileURI = (filename) => filename.startsWith('file://')
  function getMemoryBuffer() {
    return wasmMemory.buffer
  }
  function updateMemoryViews() {
    if (HEAP8?.buffer?.resizable) return
    var b = getMemoryBuffer()
    HEAP8 = new Int8Array(b)
    Module['HEAPU8'] = HEAPU8 = new Uint8Array(b)
    HEAP32 = new Int32Array(b)
    HEAPU32 = new Uint32Array(b)
  }
  function preRun() {}
  function initRuntime() {
    0
    wasmExports['n']()
  }
  function postRun() {}
  function abort(what) {
    Module['onAbort']?.(what)
    what = `Aborted(${what})`
    err(what)
    ABORT = true
    what += '. Build with -sASSERTIONS for more info.'
    throw new WebAssembly.RuntimeError(what)
  }
  var wasmBinaryFile
  function findWasmBinary() {
    return locateFile('MediaInfoModule.wasm')
  }
  function getBinarySync(file) {
    if (readBinary) return readBinary(file)
    throw 'both async and sync fetching of the wasm failed'
  }
  async function getWasmBinary(binaryFile) {
    if (true)
      try {
        return await readAsync(binaryFile)
      } catch {}
    return getBinarySync(binaryFile)
  }
  async function instantiateArrayBuffer(binaryFile, imports) {
    try {
      var binary = await getWasmBinary(binaryFile)
      var instance = await WebAssembly.instantiate(binary, imports)
      return instance
    } catch (reason) {
      err(`failed to asynchronously prepare wasm: ${reason}`)
      abort(reason)
    }
  }
  async function instantiateAsync(binary, binaryFile, imports) {
    if (!binary && false)
      try {
        var response = fetch(binaryFile, { credentials: 'same-origin' })
        var instantiationResult = await WebAssembly.instantiateStreaming(response, imports)
        return instantiationResult
      } catch (reason) {
        err(`wasm streaming compile failed: ${reason}`)
        err('falling back to ArrayBuffer instantiation')
      }
    return instantiateArrayBuffer(binaryFile, imports)
  }
  function getWasmImports() {
    var imports = { a: wasmImports }
    return imports
  }
  class ExitStatus {
    name = 'ExitStatus'
    constructor(status) {
      this.message = `Program terminated with exit(${status})`
      this.status = status
    }
  }
  var HEAP8
  var HEAP32
  var bigintToI53Checked = (num) =>
    num < -9007199254740992 || num > 9007199254740992 ? NaN : Number(num)
  var handleException = (e) => {
    if (e instanceof ExitStatus || e == 'unwind') return EXITSTATUS
    quit_(1, e)
  }
  var keepRuntimeAlive = () => true
  var _proc_exit = (code) => {
    EXITSTATUS = code
    if (!keepRuntimeAlive()) ABORT = true
    quit_(code, new ExitStatus(code))
  }
  var maybeExit = () => {
    if (!keepRuntimeAlive())
      try {
        _exit(EXITSTATUS)
      } catch (e) {
        handleException(e)
      }
  }
  var callUserCallback = (func, ...args) => {
    if (ABORT) return
    try {
      return func(...args)
    } catch (e) {
      handleException(e)
    } finally {
      maybeExit()
    }
  }
  var timers = {}
  var _emscripten_get_now = () => performance.now()
  var HEAPU32
  var HEAPU8
  var stringToUTF8Array = (str, heap, outIdx, maxBytesToWrite) => {
    if (!(maxBytesToWrite > 0)) return 0
    var startIdx = outIdx
    var endIdx = outIdx + maxBytesToWrite - 1
    for (var i = 0; i < str.length; ++i) {
      var u = str.codePointAt(i)
      if (u <= 127) {
        if (outIdx >= endIdx) break
        heap[outIdx++] = u
      } else if (u <= 2047) {
        if (outIdx + 1 >= endIdx) break
        heap[outIdx++] = 192 | (u >> 6)
        heap[outIdx++] = 128 | (u & 63)
      } else if (u <= 65535) {
        if (outIdx + 2 >= endIdx) break
        heap[outIdx++] = 224 | (u >> 12)
        heap[outIdx++] = 128 | ((u >> 6) & 63)
        heap[outIdx++] = 128 | (u & 63)
      } else {
        if (outIdx + 3 >= endIdx) break
        heap[outIdx++] = 240 | (u >> 18)
        heap[outIdx++] = 128 | ((u >> 12) & 63)
        heap[outIdx++] = 128 | ((u >> 6) & 63)
        heap[outIdx++] = 128 | (u & 63)
        i++
      }
    }
    heap[outIdx] = 0
    return outIdx - startIdx
  }
  var stringToUTF8 = (str, outPtr, maxBytesToWrite) =>
    stringToUTF8Array(str, HEAPU8, outPtr, maxBytesToWrite)
  var alignMemory = (size, alignment) => Math.ceil(size / alignment) * alignment
  var getHeapMax = () => 2147483648
  var growMemory = (size) => {
    var oldHeapSize = wasmMemory.buffer.byteLength
    var pages = ((size - oldHeapSize + 65535) / 65536) | 0
    try {
      wasmMemory.grow(pages)
      updateMemoryViews()
      return 1
    } catch (e) {}
  }
  var ENV = {}
  var getExecutableName = () => thisProgram
  var getEnvStrings = () => {
    if (!getEnvStrings.strings) {
      var lang = (globalThis.navigator?.language ?? 'C').replace('-', '_') + '.UTF-8'
      var env = {
        USER: 'web_user',
        LOGNAME: 'web_user',
        PATH: '/',
        PWD: '/',
        HOME: '/home/web_user',
        LANG: lang,
        _: getExecutableName(),
      }
      for (var x in ENV)
        if (ENV[x] === void 0) delete env[x]
        else env[x] = ENV[x]
      var strings = []
      for (var x in env) strings.push(`${x}=${env[x]}`)
      getEnvStrings.strings = strings
    }
    return getEnvStrings.strings
  }
  var lengthBytesUTF8 = (str) => {
    var len = 0
    for (var i = 0; i < str.length; ++i) {
      var u = str.codePointAt(i)
      if (u <= 127) len++
      else if (u <= 2047) len += 2
      else if (u <= 65535) len += 3
      else {
        len += 4
        i++
      }
    }
    return len
  }
  var UTF8Decoder = new TextDecoder()
  var findStringEnd = (heapOrArray, idx, maxBytesToRead, ignoreNul) => {
    var maxIdx = idx + maxBytesToRead
    if (ignoreNul) return maxIdx
    while (heapOrArray[idx] && !(idx >= maxIdx)) ++idx
    return idx
  }
  var UTF8ArrayToString = (heapOrArray, idx = 0, maxBytesToRead, ignoreNul) => {
    var endPtr = findStringEnd(heapOrArray, idx, maxBytesToRead, ignoreNul)
    return UTF8Decoder.decode(
      heapOrArray.buffer
        ? heapOrArray.subarray(idx, endPtr)
        : new Uint8Array(heapOrArray.slice(idx, endPtr))
    )
  }
  var printCharBuffers = [null, [], []]
  var printChar = (stream, curr) => {
    var buffer = printCharBuffers[stream]
    if (!curr || curr === 10) {
      ;(stream === 1 ? out : err)(UTF8ArrayToString(buffer))
      buffer.length = 0
    } else buffer.push(curr)
  }
  var _exit = (status) => {
    EXITSTATUS = status
    _proc_exit(status)
  }
  if (Module['print']) out = Module['print']
  if (Module['printErr']) err = Module['printErr']
  Module['UTF8ToString'] = (ptr, maxBytesToRead, ignoreNul) => {
    if (!ptr) return ''
    var end = findStringEnd(HEAPU8, ptr, maxBytesToRead, ignoreNul)
    return UTF8Decoder.decode(HEAPU8.subarray(ptr, end))
  }
  Module['stringToUTF8'] = stringToUTF8
  Module['lengthBytesUTF8'] = lengthBytesUTF8
  var __emscripten_timeout, wasmMemory
  function assignWasmExports(wasmExports) {
    Module['_mi_new'] = wasmExports['o']
    Module['_mi_delete'] = wasmExports['p']
    Module['_mi_open_buffer_init'] = wasmExports['q']
    Module['_mi_open_buffer_continue'] = wasmExports['r']
    Module['_mi_open_buffer_continue_goto_get'] = wasmExports['s']
    Module['_mi_open_buffer_finalize'] = wasmExports['t']
    Module['_mi_inform'] = wasmExports['u']
    Module['_mi_close'] = wasmExports['v']
    Module['_malloc'] = wasmExports['w']
    Module['_free'] = wasmExports['x']
    __emscripten_timeout = wasmExports['y']
    wasmMemory = wasmExports['m']
    wasmExports['__indirect_function_table']
  }
  var wasmImports = {
    l: () => abort(''),
    c: () => {
      0
    },
    d: function (time, tmPtr) {
      time = bigintToI53Checked(time)
      var date = new Date(time * 1e3)
      if (isNaN(date.getTime())) return 1
      HEAP32[tmPtr >> 2] = date.getUTCSeconds()
      HEAP32[(tmPtr + 4) >> 2] = date.getUTCMinutes()
      HEAP32[(tmPtr + 8) >> 2] = date.getUTCHours()
      HEAP32[(tmPtr + 12) >> 2] = date.getUTCDate()
      HEAP32[(tmPtr + 16) >> 2] = date.getUTCMonth()
      HEAP32[(tmPtr + 20) >> 2] = date.getUTCFullYear() - 1900
      HEAP32[(tmPtr + 24) >> 2] = date.getUTCDay()
      var start = Date.UTC(date.getUTCFullYear(), 0, 1, 0, 0, 0, 0)
      var yday = ((date.getTime() - start) / 864e5) | 0
      HEAP32[(tmPtr + 28) >> 2] = yday
      return 0
    },
    h: (which, timeout_ms) => {
      if (timers[which]) {
        clearTimeout(timers[which].id)
        delete timers[which]
      }
      if (!timeout_ms) return 0
      var id = setTimeout(() => {
        delete timers[which]
        callUserCallback(__emscripten_timeout, which, _emscripten_get_now())
      }, timeout_ms)
      timers[which] = { id, timeout_ms }
      return 0
    },
    e: (timezone, daylight, std_name, dst_name) => {
      var currentYear = new Date().getFullYear()
      var winter = new Date(currentYear, 0, 1)
      var summer = new Date(currentYear, 6, 1)
      var winterOffset = winter.getTimezoneOffset()
      var summerOffset = summer.getTimezoneOffset()
      var stdTimezoneOffset = Math.max(winterOffset, summerOffset)
      HEAPU32[timezone >> 2] = stdTimezoneOffset * 60
      HEAP32[daylight >> 2] = Number(winterOffset != summerOffset)
      var extractZone = (timezoneOffset) => {
        var sign = timezoneOffset >= 0 ? '-' : '+'
        var absOffset = Math.abs(timezoneOffset)
        var hours = String(Math.floor(absOffset / 60)).padStart(2, '0')
        var minutes = String(absOffset % 60).padStart(2, '0')
        return `UTC${sign}${hours}${minutes}`
      }
      var winterName = extractZone(winterOffset)
      var summerName = extractZone(summerOffset)
      if (summerOffset < winterOffset) {
        stringToUTF8(winterName, std_name, 17)
        stringToUTF8(summerName, dst_name, 17)
      } else {
        stringToUTF8(winterName, dst_name, 17)
        stringToUTF8(summerName, std_name, 17)
      }
    },
    k: () => Date.now(),
    i: (requestedSize) => {
      var oldSize = HEAPU8.length
      requestedSize >>>= 0
      var maxHeapSize = getHeapMax()
      if (requestedSize > maxHeapSize) return false
      for (var cutDown = 1; cutDown <= 4; cutDown *= 2) {
        var overGrownHeapSize = oldSize * (1 + 0.2 / cutDown)
        overGrownHeapSize = Math.min(overGrownHeapSize, requestedSize + 100663296)
        var newSize = Math.min(
          maxHeapSize,
          alignMemory(Math.max(requestedSize, overGrownHeapSize), 65536)
        )
        var replacement = growMemory(newSize)
        if (replacement) return true
      }
      return false
    },
    j: (__environ, environ_buf) => {
      var bufSize = 0
      var envp = 0
      for (var string of getEnvStrings()) {
        var ptr = environ_buf + bufSize
        HEAPU32[(__environ + envp) >> 2] = ptr
        bufSize += stringToUTF8(string, ptr, 1 / 0) + 1
        envp += 4
      }
      return 0
    },
    a: (penviron_count, penviron_buf_size) => {
      var strings = getEnvStrings()
      HEAPU32[penviron_count >> 2] = strings.length
      var bufSize = 0
      for (var string of strings) bufSize += lengthBytesUTF8(string) + 1
      HEAPU32[penviron_buf_size >> 2] = bufSize
      return 0
    },
    f: () => 52,
    g: (fd, iov, iovcnt, pnum) => {
      var num = 0
      for (var i = 0; i < iovcnt; i++) {
        var ptr = HEAPU32[iov >> 2]
        var len = HEAPU32[(iov + 4) >> 2]
        iov += 8
        for (var j = 0; j < len; j++) printChar(fd, HEAPU8[ptr + j])
        num += len
      }
      HEAPU32[pnum >> 2] = num
      return 0
    },
    b: _proc_exit,
  }
  var wasmExports
  wasmExports = await (async function () {
    function receiveInstance(instance) {
      wasmExports = instance.exports
      assignWasmExports(wasmExports)
      updateMemoryViews()
      return wasmExports
    }
    var info = getWasmImports()
    wasmBinaryFile ??= findWasmBinary()
    var result = await instantiateAsync(void 0, wasmBinaryFile, info)
    var exports = (function (result) {
      return receiveInstance(result['instance'])
    })(result)
    return exports
  })()
  await (async function () {
    preRun()
    if (ABORT) return
    initRuntime()
    postRun()
  })()
  return Module
}
if (typeof exports === 'object' && typeof module === 'object') {
  module.exports = Module
  module.exports.default = Module
} else if (typeof define === 'function' && define['amd']) define([], () => Module)
