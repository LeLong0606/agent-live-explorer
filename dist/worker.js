import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);

// src/shared/types.ts
var DEFAULT_PLUGIN_SETTINGS = {
  guardedPaths: [".env*", "migrations/**", "package.json", "*.pem", "*.key"],
  autoExpandActiveFolders: true,
  nativePopupsEnabled: true,
  maxNativePopups: 4
};

// node_modules/chokidar/esm/index.js
import { stat as statcb } from "fs";
import { stat as stat3, readdir as readdir2 } from "fs/promises";
import { EventEmitter } from "events";
import * as sysPath2 from "path";

// node_modules/readdirp/esm/index.js
import { stat, lstat, readdir, realpath } from "node:fs/promises";
import { Readable } from "node:stream";
import { resolve as presolve, relative as prelative, join as pjoin, sep as psep } from "node:path";
var EntryTypes = {
  FILE_TYPE: "files",
  DIR_TYPE: "directories",
  FILE_DIR_TYPE: "files_directories",
  EVERYTHING_TYPE: "all"
};
var defaultOptions = {
  root: ".",
  fileFilter: (_entryInfo) => true,
  directoryFilter: (_entryInfo) => true,
  type: EntryTypes.FILE_TYPE,
  lstat: false,
  depth: 2147483648,
  alwaysStat: false,
  highWaterMark: 4096
};
Object.freeze(defaultOptions);
var RECURSIVE_ERROR_CODE = "READDIRP_RECURSIVE_ERROR";
var NORMAL_FLOW_ERRORS = /* @__PURE__ */ new Set(["ENOENT", "EPERM", "EACCES", "ELOOP", RECURSIVE_ERROR_CODE]);
var ALL_TYPES = [
  EntryTypes.DIR_TYPE,
  EntryTypes.EVERYTHING_TYPE,
  EntryTypes.FILE_DIR_TYPE,
  EntryTypes.FILE_TYPE
];
var DIR_TYPES = /* @__PURE__ */ new Set([
  EntryTypes.DIR_TYPE,
  EntryTypes.EVERYTHING_TYPE,
  EntryTypes.FILE_DIR_TYPE
]);
var FILE_TYPES = /* @__PURE__ */ new Set([
  EntryTypes.EVERYTHING_TYPE,
  EntryTypes.FILE_DIR_TYPE,
  EntryTypes.FILE_TYPE
]);
var isNormalFlowError = (error) => NORMAL_FLOW_ERRORS.has(error.code);
var wantBigintFsStats = process.platform === "win32";
var emptyFn = (_entryInfo) => true;
var normalizeFilter = (filter) => {
  if (filter === void 0)
    return emptyFn;
  if (typeof filter === "function")
    return filter;
  if (typeof filter === "string") {
    const fl = filter.trim();
    return (entry) => entry.basename === fl;
  }
  if (Array.isArray(filter)) {
    const trItems = filter.map((item) => item.trim());
    return (entry) => trItems.some((f) => entry.basename === f);
  }
  return emptyFn;
};
var ReaddirpStream = class extends Readable {
  constructor(options = {}) {
    super({
      objectMode: true,
      autoDestroy: true,
      highWaterMark: options.highWaterMark
    });
    const opts = { ...defaultOptions, ...options };
    const { root, type } = opts;
    this._fileFilter = normalizeFilter(opts.fileFilter);
    this._directoryFilter = normalizeFilter(opts.directoryFilter);
    const statMethod = opts.lstat ? lstat : stat;
    if (wantBigintFsStats) {
      this._stat = (path8) => statMethod(path8, { bigint: true });
    } else {
      this._stat = statMethod;
    }
    this._maxDepth = opts.depth ?? defaultOptions.depth;
    this._wantsDir = type ? DIR_TYPES.has(type) : false;
    this._wantsFile = type ? FILE_TYPES.has(type) : false;
    this._wantsEverything = type === EntryTypes.EVERYTHING_TYPE;
    this._root = presolve(root);
    this._isDirent = !opts.alwaysStat;
    this._statsProp = this._isDirent ? "dirent" : "stats";
    this._rdOptions = { encoding: "utf8", withFileTypes: this._isDirent };
    this.parents = [this._exploreDir(root, 1)];
    this.reading = false;
    this.parent = void 0;
  }
  async _read(batch) {
    if (this.reading)
      return;
    this.reading = true;
    try {
      while (!this.destroyed && batch > 0) {
        const par = this.parent;
        const fil = par && par.files;
        if (fil && fil.length > 0) {
          const { path: path8, depth } = par;
          const slice = fil.splice(0, batch).map((dirent) => this._formatEntry(dirent, path8));
          const awaited = await Promise.all(slice);
          for (const entry of awaited) {
            if (!entry)
              continue;
            if (this.destroyed)
              return;
            const entryType = await this._getEntryType(entry);
            if (entryType === "directory" && this._directoryFilter(entry)) {
              if (depth <= this._maxDepth) {
                this.parents.push(this._exploreDir(entry.fullPath, depth + 1));
              }
              if (this._wantsDir) {
                this.push(entry);
                batch--;
              }
            } else if ((entryType === "file" || this._includeAsFile(entry)) && this._fileFilter(entry)) {
              if (this._wantsFile) {
                this.push(entry);
                batch--;
              }
            }
          }
        } else {
          const parent = this.parents.pop();
          if (!parent) {
            this.push(null);
            break;
          }
          this.parent = await parent;
          if (this.destroyed)
            return;
        }
      }
    } catch (error) {
      this.destroy(error);
    } finally {
      this.reading = false;
    }
  }
  async _exploreDir(path8, depth) {
    let files;
    try {
      files = await readdir(path8, this._rdOptions);
    } catch (error) {
      this._onError(error);
    }
    return { files, depth, path: path8 };
  }
  async _formatEntry(dirent, path8) {
    let entry;
    const basename3 = this._isDirent ? dirent.name : dirent;
    try {
      const fullPath = presolve(pjoin(path8, basename3));
      entry = { path: prelative(this._root, fullPath), fullPath, basename: basename3 };
      entry[this._statsProp] = this._isDirent ? dirent : await this._stat(fullPath);
    } catch (err) {
      this._onError(err);
      return;
    }
    return entry;
  }
  _onError(err) {
    if (isNormalFlowError(err) && !this.destroyed) {
      this.emit("warn", err);
    } else {
      this.destroy(err);
    }
  }
  async _getEntryType(entry) {
    if (!entry && this._statsProp in entry) {
      return "";
    }
    const stats = entry[this._statsProp];
    if (stats.isFile())
      return "file";
    if (stats.isDirectory())
      return "directory";
    if (stats && stats.isSymbolicLink()) {
      const full = entry.fullPath;
      try {
        const entryRealPath = await realpath(full);
        const entryRealPathStats = await lstat(entryRealPath);
        if (entryRealPathStats.isFile()) {
          return "file";
        }
        if (entryRealPathStats.isDirectory()) {
          const len = entryRealPath.length;
          if (full.startsWith(entryRealPath) && full.substr(len, 1) === psep) {
            const recursiveError = new Error(`Circular symlink detected: "${full}" points to "${entryRealPath}"`);
            recursiveError.code = RECURSIVE_ERROR_CODE;
            return this._onError(recursiveError);
          }
          return "directory";
        }
      } catch (error) {
        this._onError(error);
        return "";
      }
    }
  }
  _includeAsFile(entry) {
    const stats = entry && entry[this._statsProp];
    return stats && this._wantsEverything && !stats.isDirectory();
  }
};
function readdirp(root, options = {}) {
  let type = options.entryType || options.type;
  if (type === "both")
    type = EntryTypes.FILE_DIR_TYPE;
  if (type)
    options.type = type;
  if (!root) {
    throw new Error("readdirp: root argument is required. Usage: readdirp(root, options)");
  } else if (typeof root !== "string") {
    throw new TypeError("readdirp: root argument must be a string. Usage: readdirp(root, options)");
  } else if (type && !ALL_TYPES.includes(type)) {
    throw new Error(`readdirp: Invalid type passed. Use one of ${ALL_TYPES.join(", ")}`);
  }
  options.root = root;
  return new ReaddirpStream(options);
}

// node_modules/chokidar/esm/handler.js
import { watchFile, unwatchFile, watch as fs_watch } from "fs";
import { open, stat as stat2, lstat as lstat2, realpath as fsrealpath } from "fs/promises";
import * as sysPath from "path";
import { type as osType } from "os";
var STR_DATA = "data";
var STR_END = "end";
var STR_CLOSE = "close";
var EMPTY_FN = () => {
};
var pl = process.platform;
var isWindows = pl === "win32";
var isMacos = pl === "darwin";
var isLinux = pl === "linux";
var isFreeBSD = pl === "freebsd";
var isIBMi = osType() === "OS400";
var EVENTS = {
  ALL: "all",
  READY: "ready",
  ADD: "add",
  CHANGE: "change",
  ADD_DIR: "addDir",
  UNLINK: "unlink",
  UNLINK_DIR: "unlinkDir",
  RAW: "raw",
  ERROR: "error"
};
var EV = EVENTS;
var THROTTLE_MODE_WATCH = "watch";
var statMethods = { lstat: lstat2, stat: stat2 };
var KEY_LISTENERS = "listeners";
var KEY_ERR = "errHandlers";
var KEY_RAW = "rawEmitters";
var HANDLER_KEYS = [KEY_LISTENERS, KEY_ERR, KEY_RAW];
var binaryExtensions = /* @__PURE__ */ new Set([
  "3dm",
  "3ds",
  "3g2",
  "3gp",
  "7z",
  "a",
  "aac",
  "adp",
  "afdesign",
  "afphoto",
  "afpub",
  "ai",
  "aif",
  "aiff",
  "alz",
  "ape",
  "apk",
  "appimage",
  "ar",
  "arj",
  "asf",
  "au",
  "avi",
  "bak",
  "baml",
  "bh",
  "bin",
  "bk",
  "bmp",
  "btif",
  "bz2",
  "bzip2",
  "cab",
  "caf",
  "cgm",
  "class",
  "cmx",
  "cpio",
  "cr2",
  "cur",
  "dat",
  "dcm",
  "deb",
  "dex",
  "djvu",
  "dll",
  "dmg",
  "dng",
  "doc",
  "docm",
  "docx",
  "dot",
  "dotm",
  "dra",
  "DS_Store",
  "dsk",
  "dts",
  "dtshd",
  "dvb",
  "dwg",
  "dxf",
  "ecelp4800",
  "ecelp7470",
  "ecelp9600",
  "egg",
  "eol",
  "eot",
  "epub",
  "exe",
  "f4v",
  "fbs",
  "fh",
  "fla",
  "flac",
  "flatpak",
  "fli",
  "flv",
  "fpx",
  "fst",
  "fvt",
  "g3",
  "gh",
  "gif",
  "graffle",
  "gz",
  "gzip",
  "h261",
  "h263",
  "h264",
  "icns",
  "ico",
  "ief",
  "img",
  "ipa",
  "iso",
  "jar",
  "jpeg",
  "jpg",
  "jpgv",
  "jpm",
  "jxr",
  "key",
  "ktx",
  "lha",
  "lib",
  "lvp",
  "lz",
  "lzh",
  "lzma",
  "lzo",
  "m3u",
  "m4a",
  "m4v",
  "mar",
  "mdi",
  "mht",
  "mid",
  "midi",
  "mj2",
  "mka",
  "mkv",
  "mmr",
  "mng",
  "mobi",
  "mov",
  "movie",
  "mp3",
  "mp4",
  "mp4a",
  "mpeg",
  "mpg",
  "mpga",
  "mxu",
  "nef",
  "npx",
  "numbers",
  "nupkg",
  "o",
  "odp",
  "ods",
  "odt",
  "oga",
  "ogg",
  "ogv",
  "otf",
  "ott",
  "pages",
  "pbm",
  "pcx",
  "pdb",
  "pdf",
  "pea",
  "pgm",
  "pic",
  "png",
  "pnm",
  "pot",
  "potm",
  "potx",
  "ppa",
  "ppam",
  "ppm",
  "pps",
  "ppsm",
  "ppsx",
  "ppt",
  "pptm",
  "pptx",
  "psd",
  "pya",
  "pyc",
  "pyo",
  "pyv",
  "qt",
  "rar",
  "ras",
  "raw",
  "resources",
  "rgb",
  "rip",
  "rlc",
  "rmf",
  "rmvb",
  "rpm",
  "rtf",
  "rz",
  "s3m",
  "s7z",
  "scpt",
  "sgi",
  "shar",
  "snap",
  "sil",
  "sketch",
  "slk",
  "smv",
  "snk",
  "so",
  "stl",
  "suo",
  "sub",
  "swf",
  "tar",
  "tbz",
  "tbz2",
  "tga",
  "tgz",
  "thmx",
  "tif",
  "tiff",
  "tlz",
  "ttc",
  "ttf",
  "txz",
  "udf",
  "uvh",
  "uvi",
  "uvm",
  "uvp",
  "uvs",
  "uvu",
  "viv",
  "vob",
  "war",
  "wav",
  "wax",
  "wbmp",
  "wdp",
  "weba",
  "webm",
  "webp",
  "whl",
  "wim",
  "wm",
  "wma",
  "wmv",
  "wmx",
  "woff",
  "woff2",
  "wrm",
  "wvx",
  "xbm",
  "xif",
  "xla",
  "xlam",
  "xls",
  "xlsb",
  "xlsm",
  "xlsx",
  "xlt",
  "xltm",
  "xltx",
  "xm",
  "xmind",
  "xpi",
  "xpm",
  "xwd",
  "xz",
  "z",
  "zip",
  "zipx"
]);
var isBinaryPath = (filePath) => binaryExtensions.has(sysPath.extname(filePath).slice(1).toLowerCase());
var foreach = (val, fn) => {
  if (val instanceof Set) {
    val.forEach(fn);
  } else {
    fn(val);
  }
};
var addAndConvert = (main, prop, item) => {
  let container = main[prop];
  if (!(container instanceof Set)) {
    main[prop] = container = /* @__PURE__ */ new Set([container]);
  }
  container.add(item);
};
var clearItem = (cont) => (key) => {
  const set = cont[key];
  if (set instanceof Set) {
    set.clear();
  } else {
    delete cont[key];
  }
};
var delFromSet = (main, prop, item) => {
  const container = main[prop];
  if (container instanceof Set) {
    container.delete(item);
  } else if (container === item) {
    delete main[prop];
  }
};
var isEmptySet = (val) => val instanceof Set ? val.size === 0 : !val;
var FsWatchInstances = /* @__PURE__ */ new Map();
function createFsWatchInstance(path8, options, listener, errHandler, emitRaw) {
  const handleEvent = (rawEvent, evPath) => {
    listener(path8);
    emitRaw(rawEvent, evPath, { watchedPath: path8 });
    if (evPath && path8 !== evPath) {
      fsWatchBroadcast(sysPath.resolve(path8, evPath), KEY_LISTENERS, sysPath.join(path8, evPath));
    }
  };
  try {
    return fs_watch(path8, {
      persistent: options.persistent
    }, handleEvent);
  } catch (error) {
    errHandler(error);
    return void 0;
  }
}
var fsWatchBroadcast = (fullPath, listenerType, val1, val2, val3) => {
  const cont = FsWatchInstances.get(fullPath);
  if (!cont)
    return;
  foreach(cont[listenerType], (listener) => {
    listener(val1, val2, val3);
  });
};
var setFsWatchListener = (path8, fullPath, options, handlers) => {
  const { listener, errHandler, rawEmitter } = handlers;
  let cont = FsWatchInstances.get(fullPath);
  let watcher;
  if (!options.persistent) {
    watcher = createFsWatchInstance(path8, options, listener, errHandler, rawEmitter);
    if (!watcher)
      return;
    return watcher.close.bind(watcher);
  }
  if (cont) {
    addAndConvert(cont, KEY_LISTENERS, listener);
    addAndConvert(cont, KEY_ERR, errHandler);
    addAndConvert(cont, KEY_RAW, rawEmitter);
  } else {
    watcher = createFsWatchInstance(
      path8,
      options,
      fsWatchBroadcast.bind(null, fullPath, KEY_LISTENERS),
      errHandler,
      // no need to use broadcast here
      fsWatchBroadcast.bind(null, fullPath, KEY_RAW)
    );
    if (!watcher)
      return;
    watcher.on(EV.ERROR, async (error) => {
      const broadcastErr = fsWatchBroadcast.bind(null, fullPath, KEY_ERR);
      if (cont)
        cont.watcherUnusable = true;
      if (isWindows && error.code === "EPERM") {
        try {
          const fd = await open(path8, "r");
          await fd.close();
          broadcastErr(error);
        } catch (err) {
        }
      } else {
        broadcastErr(error);
      }
    });
    cont = {
      listeners: listener,
      errHandlers: errHandler,
      rawEmitters: rawEmitter,
      watcher
    };
    FsWatchInstances.set(fullPath, cont);
  }
  return () => {
    delFromSet(cont, KEY_LISTENERS, listener);
    delFromSet(cont, KEY_ERR, errHandler);
    delFromSet(cont, KEY_RAW, rawEmitter);
    if (isEmptySet(cont.listeners)) {
      cont.watcher.close();
      FsWatchInstances.delete(fullPath);
      HANDLER_KEYS.forEach(clearItem(cont));
      cont.watcher = void 0;
      Object.freeze(cont);
    }
  };
};
var FsWatchFileInstances = /* @__PURE__ */ new Map();
var setFsWatchFileListener = (path8, fullPath, options, handlers) => {
  const { listener, rawEmitter } = handlers;
  let cont = FsWatchFileInstances.get(fullPath);
  const copts = cont && cont.options;
  if (copts && (copts.persistent < options.persistent || copts.interval > options.interval)) {
    unwatchFile(fullPath);
    cont = void 0;
  }
  if (cont) {
    addAndConvert(cont, KEY_LISTENERS, listener);
    addAndConvert(cont, KEY_RAW, rawEmitter);
  } else {
    cont = {
      listeners: listener,
      rawEmitters: rawEmitter,
      options,
      watcher: watchFile(fullPath, options, (curr, prev) => {
        foreach(cont.rawEmitters, (rawEmitter2) => {
          rawEmitter2(EV.CHANGE, fullPath, { curr, prev });
        });
        const currmtime = curr.mtimeMs;
        if (curr.size !== prev.size || currmtime > prev.mtimeMs || currmtime === 0) {
          foreach(cont.listeners, (listener2) => listener2(path8, curr));
        }
      })
    };
    FsWatchFileInstances.set(fullPath, cont);
  }
  return () => {
    delFromSet(cont, KEY_LISTENERS, listener);
    delFromSet(cont, KEY_RAW, rawEmitter);
    if (isEmptySet(cont.listeners)) {
      FsWatchFileInstances.delete(fullPath);
      unwatchFile(fullPath);
      cont.options = cont.watcher = void 0;
      Object.freeze(cont);
    }
  };
};
var NodeFsHandler = class {
  constructor(fsW) {
    this.fsw = fsW;
    this._boundHandleError = (error) => fsW._handleError(error);
  }
  /**
   * Watch file for changes with fs_watchFile or fs_watch.
   * @param path to file or dir
   * @param listener on fs change
   * @returns closer for the watcher instance
   */
  _watchWithNodeFs(path8, listener) {
    const opts = this.fsw.options;
    const directory = sysPath.dirname(path8);
    const basename3 = sysPath.basename(path8);
    const parent = this.fsw._getWatchedDir(directory);
    parent.add(basename3);
    const absolutePath = sysPath.resolve(path8);
    const options = {
      persistent: opts.persistent
    };
    if (!listener)
      listener = EMPTY_FN;
    let closer;
    if (opts.usePolling) {
      const enableBin = opts.interval !== opts.binaryInterval;
      options.interval = enableBin && isBinaryPath(basename3) ? opts.binaryInterval : opts.interval;
      closer = setFsWatchFileListener(path8, absolutePath, options, {
        listener,
        rawEmitter: this.fsw._emitRaw
      });
    } else {
      closer = setFsWatchListener(path8, absolutePath, options, {
        listener,
        errHandler: this._boundHandleError,
        rawEmitter: this.fsw._emitRaw
      });
    }
    return closer;
  }
  /**
   * Watch a file and emit add event if warranted.
   * @returns closer for the watcher instance
   */
  _handleFile(file, stats, initialAdd) {
    if (this.fsw.closed) {
      return;
    }
    const dirname3 = sysPath.dirname(file);
    const basename3 = sysPath.basename(file);
    const parent = this.fsw._getWatchedDir(dirname3);
    let prevStats = stats;
    if (parent.has(basename3))
      return;
    const listener = async (path8, newStats) => {
      if (!this.fsw._throttle(THROTTLE_MODE_WATCH, file, 5))
        return;
      if (!newStats || newStats.mtimeMs === 0) {
        try {
          const newStats2 = await stat2(file);
          if (this.fsw.closed)
            return;
          const at = newStats2.atimeMs;
          const mt = newStats2.mtimeMs;
          if (!at || at <= mt || mt !== prevStats.mtimeMs) {
            this.fsw._emit(EV.CHANGE, file, newStats2);
          }
          if ((isMacos || isLinux || isFreeBSD) && prevStats.ino !== newStats2.ino) {
            this.fsw._closeFile(path8);
            prevStats = newStats2;
            const closer2 = this._watchWithNodeFs(file, listener);
            if (closer2)
              this.fsw._addPathCloser(path8, closer2);
          } else {
            prevStats = newStats2;
          }
        } catch (error) {
          this.fsw._remove(dirname3, basename3);
        }
      } else if (parent.has(basename3)) {
        const at = newStats.atimeMs;
        const mt = newStats.mtimeMs;
        if (!at || at <= mt || mt !== prevStats.mtimeMs) {
          this.fsw._emit(EV.CHANGE, file, newStats);
        }
        prevStats = newStats;
      }
    };
    const closer = this._watchWithNodeFs(file, listener);
    if (!(initialAdd && this.fsw.options.ignoreInitial) && this.fsw._isntIgnored(file)) {
      if (!this.fsw._throttle(EV.ADD, file, 0))
        return;
      this.fsw._emit(EV.ADD, file, stats);
    }
    return closer;
  }
  /**
   * Handle symlinks encountered while reading a dir.
   * @param entry returned by readdirp
   * @param directory path of dir being read
   * @param path of this item
   * @param item basename of this item
   * @returns true if no more processing is needed for this entry.
   */
  async _handleSymlink(entry, directory, path8, item) {
    if (this.fsw.closed) {
      return;
    }
    const full = entry.fullPath;
    const dir = this.fsw._getWatchedDir(directory);
    if (!this.fsw.options.followSymlinks) {
      this.fsw._incrReadyCount();
      let linkPath;
      try {
        linkPath = await fsrealpath(path8);
      } catch (e) {
        this.fsw._emitReady();
        return true;
      }
      if (this.fsw.closed)
        return;
      if (dir.has(item)) {
        if (this.fsw._symlinkPaths.get(full) !== linkPath) {
          this.fsw._symlinkPaths.set(full, linkPath);
          this.fsw._emit(EV.CHANGE, path8, entry.stats);
        }
      } else {
        dir.add(item);
        this.fsw._symlinkPaths.set(full, linkPath);
        this.fsw._emit(EV.ADD, path8, entry.stats);
      }
      this.fsw._emitReady();
      return true;
    }
    if (this.fsw._symlinkPaths.has(full)) {
      return true;
    }
    this.fsw._symlinkPaths.set(full, true);
  }
  _handleRead(directory, initialAdd, wh, target, dir, depth, throttler) {
    directory = sysPath.join(directory, "");
    throttler = this.fsw._throttle("readdir", directory, 1e3);
    if (!throttler)
      return;
    const previous = this.fsw._getWatchedDir(wh.path);
    const current = /* @__PURE__ */ new Set();
    let stream = this.fsw._readdirp(directory, {
      fileFilter: (entry) => wh.filterPath(entry),
      directoryFilter: (entry) => wh.filterDir(entry)
    });
    if (!stream)
      return;
    stream.on(STR_DATA, async (entry) => {
      if (this.fsw.closed) {
        stream = void 0;
        return;
      }
      const item = entry.path;
      let path8 = sysPath.join(directory, item);
      current.add(item);
      if (entry.stats.isSymbolicLink() && await this._handleSymlink(entry, directory, path8, item)) {
        return;
      }
      if (this.fsw.closed) {
        stream = void 0;
        return;
      }
      if (item === target || !target && !previous.has(item)) {
        this.fsw._incrReadyCount();
        path8 = sysPath.join(dir, sysPath.relative(dir, path8));
        this._addToNodeFs(path8, initialAdd, wh, depth + 1);
      }
    }).on(EV.ERROR, this._boundHandleError);
    return new Promise((resolve3, reject) => {
      if (!stream)
        return reject();
      stream.once(STR_END, () => {
        if (this.fsw.closed) {
          stream = void 0;
          return;
        }
        const wasThrottled = throttler ? throttler.clear() : false;
        resolve3(void 0);
        previous.getChildren().filter((item) => {
          return item !== directory && !current.has(item);
        }).forEach((item) => {
          this.fsw._remove(directory, item);
        });
        stream = void 0;
        if (wasThrottled)
          this._handleRead(directory, false, wh, target, dir, depth, throttler);
      });
    });
  }
  /**
   * Read directory to add / remove files from `@watched` list and re-read it on change.
   * @param dir fs path
   * @param stats
   * @param initialAdd
   * @param depth relative to user-supplied path
   * @param target child path targeted for watch
   * @param wh Common watch helpers for this path
   * @param realpath
   * @returns closer for the watcher instance.
   */
  async _handleDir(dir, stats, initialAdd, depth, target, wh, realpath2) {
    const parentDir = this.fsw._getWatchedDir(sysPath.dirname(dir));
    const tracked = parentDir.has(sysPath.basename(dir));
    if (!(initialAdd && this.fsw.options.ignoreInitial) && !target && !tracked) {
      this.fsw._emit(EV.ADD_DIR, dir, stats);
    }
    parentDir.add(sysPath.basename(dir));
    this.fsw._getWatchedDir(dir);
    let throttler;
    let closer;
    const oDepth = this.fsw.options.depth;
    if ((oDepth == null || depth <= oDepth) && !this.fsw._symlinkPaths.has(realpath2)) {
      if (!target) {
        await this._handleRead(dir, initialAdd, wh, target, dir, depth, throttler);
        if (this.fsw.closed)
          return;
      }
      closer = this._watchWithNodeFs(dir, (dirPath, stats2) => {
        if (stats2 && stats2.mtimeMs === 0)
          return;
        this._handleRead(dirPath, false, wh, target, dir, depth, throttler);
      });
    }
    return closer;
  }
  /**
   * Handle added file, directory, or glob pattern.
   * Delegates call to _handleFile / _handleDir after checks.
   * @param path to file or ir
   * @param initialAdd was the file added at watch instantiation?
   * @param priorWh depth relative to user-supplied path
   * @param depth Child path actually targeted for watch
   * @param target Child path actually targeted for watch
   */
  async _addToNodeFs(path8, initialAdd, priorWh, depth, target) {
    const ready = this.fsw._emitReady;
    if (this.fsw._isIgnored(path8) || this.fsw.closed) {
      ready();
      return false;
    }
    const wh = this.fsw._getWatchHelpers(path8);
    if (priorWh) {
      wh.filterPath = (entry) => priorWh.filterPath(entry);
      wh.filterDir = (entry) => priorWh.filterDir(entry);
    }
    try {
      const stats = await statMethods[wh.statMethod](wh.watchPath);
      if (this.fsw.closed)
        return;
      if (this.fsw._isIgnored(wh.watchPath, stats)) {
        ready();
        return false;
      }
      const follow = this.fsw.options.followSymlinks;
      let closer;
      if (stats.isDirectory()) {
        const absPath = sysPath.resolve(path8);
        const targetPath = follow ? await fsrealpath(path8) : path8;
        if (this.fsw.closed)
          return;
        closer = await this._handleDir(wh.watchPath, stats, initialAdd, depth, target, wh, targetPath);
        if (this.fsw.closed)
          return;
        if (absPath !== targetPath && targetPath !== void 0) {
          this.fsw._symlinkPaths.set(absPath, targetPath);
        }
      } else if (stats.isSymbolicLink()) {
        const targetPath = follow ? await fsrealpath(path8) : path8;
        if (this.fsw.closed)
          return;
        const parent = sysPath.dirname(wh.watchPath);
        this.fsw._getWatchedDir(parent).add(wh.watchPath);
        this.fsw._emit(EV.ADD, wh.watchPath, stats);
        closer = await this._handleDir(parent, stats, initialAdd, depth, path8, wh, targetPath);
        if (this.fsw.closed)
          return;
        if (targetPath !== void 0) {
          this.fsw._symlinkPaths.set(sysPath.resolve(path8), targetPath);
        }
      } else {
        closer = this._handleFile(wh.watchPath, stats, initialAdd);
      }
      ready();
      if (closer)
        this.fsw._addPathCloser(path8, closer);
      return false;
    } catch (error) {
      if (this.fsw._handleError(error)) {
        ready();
        return path8;
      }
    }
  }
};

// node_modules/chokidar/esm/index.js
var SLASH = "/";
var SLASH_SLASH = "//";
var ONE_DOT = ".";
var TWO_DOTS = "..";
var STRING_TYPE = "string";
var BACK_SLASH_RE = /\\/g;
var DOUBLE_SLASH_RE = /\/\//;
var DOT_RE = /\..*\.(sw[px])$|~$|\.subl.*\.tmp/;
var REPLACER_RE = /^\.[/\\]/;
function arrify(item) {
  return Array.isArray(item) ? item : [item];
}
var isMatcherObject = (matcher) => typeof matcher === "object" && matcher !== null && !(matcher instanceof RegExp);
function createPattern(matcher) {
  if (typeof matcher === "function")
    return matcher;
  if (typeof matcher === "string")
    return (string) => matcher === string;
  if (matcher instanceof RegExp)
    return (string) => matcher.test(string);
  if (typeof matcher === "object" && matcher !== null) {
    return (string) => {
      if (matcher.path === string)
        return true;
      if (matcher.recursive) {
        const relative3 = sysPath2.relative(matcher.path, string);
        if (!relative3) {
          return false;
        }
        return !relative3.startsWith("..") && !sysPath2.isAbsolute(relative3);
      }
      return false;
    };
  }
  return () => false;
}
function normalizePath(path8) {
  if (typeof path8 !== "string")
    throw new Error("string expected");
  path8 = sysPath2.normalize(path8);
  path8 = path8.replace(/\\/g, "/");
  let prepend = false;
  if (path8.startsWith("//"))
    prepend = true;
  const DOUBLE_SLASH_RE2 = /\/\//;
  while (path8.match(DOUBLE_SLASH_RE2))
    path8 = path8.replace(DOUBLE_SLASH_RE2, "/");
  if (prepend)
    path8 = "/" + path8;
  return path8;
}
function matchPatterns(patterns, testString, stats) {
  const path8 = normalizePath(testString);
  for (let index = 0; index < patterns.length; index++) {
    const pattern = patterns[index];
    if (pattern(path8, stats)) {
      return true;
    }
  }
  return false;
}
function anymatch(matchers, testString) {
  if (matchers == null) {
    throw new TypeError("anymatch: specify first argument");
  }
  const matchersArray = arrify(matchers);
  const patterns = matchersArray.map((matcher) => createPattern(matcher));
  if (testString == null) {
    return (testString2, stats) => {
      return matchPatterns(patterns, testString2, stats);
    };
  }
  return matchPatterns(patterns, testString);
}
var unifyPaths = (paths_) => {
  const paths = arrify(paths_).flat();
  if (!paths.every((p) => typeof p === STRING_TYPE)) {
    throw new TypeError(`Non-string provided as watch path: ${paths}`);
  }
  return paths.map(normalizePathToUnix);
};
var toUnix = (string) => {
  let str = string.replace(BACK_SLASH_RE, SLASH);
  let prepend = false;
  if (str.startsWith(SLASH_SLASH)) {
    prepend = true;
  }
  while (str.match(DOUBLE_SLASH_RE)) {
    str = str.replace(DOUBLE_SLASH_RE, SLASH);
  }
  if (prepend) {
    str = SLASH + str;
  }
  return str;
};
var normalizePathToUnix = (path8) => toUnix(sysPath2.normalize(toUnix(path8)));
var normalizeIgnored = (cwd = "") => (path8) => {
  if (typeof path8 === "string") {
    return normalizePathToUnix(sysPath2.isAbsolute(path8) ? path8 : sysPath2.join(cwd, path8));
  } else {
    return path8;
  }
};
var getAbsolutePath = (path8, cwd) => {
  if (sysPath2.isAbsolute(path8)) {
    return path8;
  }
  return sysPath2.join(cwd, path8);
};
var EMPTY_SET = Object.freeze(/* @__PURE__ */ new Set());
var DirEntry = class {
  constructor(dir, removeWatcher) {
    this.path = dir;
    this._removeWatcher = removeWatcher;
    this.items = /* @__PURE__ */ new Set();
  }
  add(item) {
    const { items } = this;
    if (!items)
      return;
    if (item !== ONE_DOT && item !== TWO_DOTS)
      items.add(item);
  }
  async remove(item) {
    const { items } = this;
    if (!items)
      return;
    items.delete(item);
    if (items.size > 0)
      return;
    const dir = this.path;
    try {
      await readdir2(dir);
    } catch (err) {
      if (this._removeWatcher) {
        this._removeWatcher(sysPath2.dirname(dir), sysPath2.basename(dir));
      }
    }
  }
  has(item) {
    const { items } = this;
    if (!items)
      return;
    return items.has(item);
  }
  getChildren() {
    const { items } = this;
    if (!items)
      return [];
    return [...items.values()];
  }
  dispose() {
    this.items.clear();
    this.path = "";
    this._removeWatcher = EMPTY_FN;
    this.items = EMPTY_SET;
    Object.freeze(this);
  }
};
var STAT_METHOD_F = "stat";
var STAT_METHOD_L = "lstat";
var WatchHelper = class {
  constructor(path8, follow, fsw) {
    this.fsw = fsw;
    const watchPath = path8;
    this.path = path8 = path8.replace(REPLACER_RE, "");
    this.watchPath = watchPath;
    this.fullWatchPath = sysPath2.resolve(watchPath);
    this.dirParts = [];
    this.dirParts.forEach((parts) => {
      if (parts.length > 1)
        parts.pop();
    });
    this.followSymlinks = follow;
    this.statMethod = follow ? STAT_METHOD_F : STAT_METHOD_L;
  }
  entryPath(entry) {
    return sysPath2.join(this.watchPath, sysPath2.relative(this.watchPath, entry.fullPath));
  }
  filterPath(entry) {
    const { stats } = entry;
    if (stats && stats.isSymbolicLink())
      return this.filterDir(entry);
    const resolvedPath = this.entryPath(entry);
    return this.fsw._isntIgnored(resolvedPath, stats) && this.fsw._hasReadPermissions(stats);
  }
  filterDir(entry) {
    return this.fsw._isntIgnored(this.entryPath(entry), entry.stats);
  }
};
var FSWatcher = class extends EventEmitter {
  // Not indenting methods for history sake; for now.
  constructor(_opts = {}) {
    super();
    this.closed = false;
    this._closers = /* @__PURE__ */ new Map();
    this._ignoredPaths = /* @__PURE__ */ new Set();
    this._throttled = /* @__PURE__ */ new Map();
    this._streams = /* @__PURE__ */ new Set();
    this._symlinkPaths = /* @__PURE__ */ new Map();
    this._watched = /* @__PURE__ */ new Map();
    this._pendingWrites = /* @__PURE__ */ new Map();
    this._pendingUnlinks = /* @__PURE__ */ new Map();
    this._readyCount = 0;
    this._readyEmitted = false;
    const awf = _opts.awaitWriteFinish;
    const DEF_AWF = { stabilityThreshold: 2e3, pollInterval: 100 };
    const opts = {
      // Defaults
      persistent: true,
      ignoreInitial: false,
      ignorePermissionErrors: false,
      interval: 100,
      binaryInterval: 300,
      followSymlinks: true,
      usePolling: false,
      // useAsync: false,
      atomic: true,
      // NOTE: overwritten later (depends on usePolling)
      ..._opts,
      // Change format
      ignored: _opts.ignored ? arrify(_opts.ignored) : arrify([]),
      awaitWriteFinish: awf === true ? DEF_AWF : typeof awf === "object" ? { ...DEF_AWF, ...awf } : false
    };
    if (isIBMi)
      opts.usePolling = true;
    if (opts.atomic === void 0)
      opts.atomic = !opts.usePolling;
    const envPoll = process.env.CHOKIDAR_USEPOLLING;
    if (envPoll !== void 0) {
      const envLower = envPoll.toLowerCase();
      if (envLower === "false" || envLower === "0")
        opts.usePolling = false;
      else if (envLower === "true" || envLower === "1")
        opts.usePolling = true;
      else
        opts.usePolling = !!envLower;
    }
    const envInterval = process.env.CHOKIDAR_INTERVAL;
    if (envInterval)
      opts.interval = Number.parseInt(envInterval, 10);
    let readyCalls = 0;
    this._emitReady = () => {
      readyCalls++;
      if (readyCalls >= this._readyCount) {
        this._emitReady = EMPTY_FN;
        this._readyEmitted = true;
        process.nextTick(() => this.emit(EVENTS.READY));
      }
    };
    this._emitRaw = (...args) => this.emit(EVENTS.RAW, ...args);
    this._boundRemove = this._remove.bind(this);
    this.options = opts;
    this._nodeFsHandler = new NodeFsHandler(this);
    Object.freeze(opts);
  }
  _addIgnoredPath(matcher) {
    if (isMatcherObject(matcher)) {
      for (const ignored of this._ignoredPaths) {
        if (isMatcherObject(ignored) && ignored.path === matcher.path && ignored.recursive === matcher.recursive) {
          return;
        }
      }
    }
    this._ignoredPaths.add(matcher);
  }
  _removeIgnoredPath(matcher) {
    this._ignoredPaths.delete(matcher);
    if (typeof matcher === "string") {
      for (const ignored of this._ignoredPaths) {
        if (isMatcherObject(ignored) && ignored.path === matcher) {
          this._ignoredPaths.delete(ignored);
        }
      }
    }
  }
  // Public methods
  /**
   * Adds paths to be watched on an existing FSWatcher instance.
   * @param paths_ file or file list. Other arguments are unused
   */
  add(paths_, _origAdd, _internal) {
    const { cwd } = this.options;
    this.closed = false;
    this._closePromise = void 0;
    let paths = unifyPaths(paths_);
    if (cwd) {
      paths = paths.map((path8) => {
        const absPath = getAbsolutePath(path8, cwd);
        return absPath;
      });
    }
    paths.forEach((path8) => {
      this._removeIgnoredPath(path8);
    });
    this._userIgnored = void 0;
    if (!this._readyCount)
      this._readyCount = 0;
    this._readyCount += paths.length;
    Promise.all(paths.map(async (path8) => {
      const res = await this._nodeFsHandler._addToNodeFs(path8, !_internal, void 0, 0, _origAdd);
      if (res)
        this._emitReady();
      return res;
    })).then((results) => {
      if (this.closed)
        return;
      results.forEach((item) => {
        if (item)
          this.add(sysPath2.dirname(item), sysPath2.basename(_origAdd || item));
      });
    });
    return this;
  }
  /**
   * Close watchers or start ignoring events from specified paths.
   */
  unwatch(paths_) {
    if (this.closed)
      return this;
    const paths = unifyPaths(paths_);
    const { cwd } = this.options;
    paths.forEach((path8) => {
      if (!sysPath2.isAbsolute(path8) && !this._closers.has(path8)) {
        if (cwd)
          path8 = sysPath2.join(cwd, path8);
        path8 = sysPath2.resolve(path8);
      }
      this._closePath(path8);
      this._addIgnoredPath(path8);
      if (this._watched.has(path8)) {
        this._addIgnoredPath({
          path: path8,
          recursive: true
        });
      }
      this._userIgnored = void 0;
    });
    return this;
  }
  /**
   * Close watchers and remove all listeners from watched paths.
   */
  close() {
    if (this._closePromise) {
      return this._closePromise;
    }
    this.closed = true;
    this.removeAllListeners();
    const closers = [];
    this._closers.forEach((closerList) => closerList.forEach((closer) => {
      const promise = closer();
      if (promise instanceof Promise)
        closers.push(promise);
    }));
    this._streams.forEach((stream) => stream.destroy());
    this._userIgnored = void 0;
    this._readyCount = 0;
    this._readyEmitted = false;
    this._watched.forEach((dirent) => dirent.dispose());
    this._closers.clear();
    this._watched.clear();
    this._streams.clear();
    this._symlinkPaths.clear();
    this._throttled.clear();
    this._closePromise = closers.length ? Promise.all(closers).then(() => void 0) : Promise.resolve();
    return this._closePromise;
  }
  /**
   * Expose list of watched paths
   * @returns for chaining
   */
  getWatched() {
    const watchList = {};
    this._watched.forEach((entry, dir) => {
      const key = this.options.cwd ? sysPath2.relative(this.options.cwd, dir) : dir;
      const index = key || ONE_DOT;
      watchList[index] = entry.getChildren().sort();
    });
    return watchList;
  }
  emitWithAll(event, args) {
    this.emit(event, ...args);
    if (event !== EVENTS.ERROR)
      this.emit(EVENTS.ALL, event, ...args);
  }
  // Common helpers
  // --------------
  /**
   * Normalize and emit events.
   * Calling _emit DOES NOT MEAN emit() would be called!
   * @param event Type of event
   * @param path File or directory path
   * @param stats arguments to be passed with event
   * @returns the error if defined, otherwise the value of the FSWatcher instance's `closed` flag
   */
  async _emit(event, path8, stats) {
    if (this.closed)
      return;
    const opts = this.options;
    if (isWindows)
      path8 = sysPath2.normalize(path8);
    if (opts.cwd)
      path8 = sysPath2.relative(opts.cwd, path8);
    const args = [path8];
    if (stats != null)
      args.push(stats);
    const awf = opts.awaitWriteFinish;
    let pw;
    if (awf && (pw = this._pendingWrites.get(path8))) {
      pw.lastChange = /* @__PURE__ */ new Date();
      return this;
    }
    if (opts.atomic) {
      if (event === EVENTS.UNLINK) {
        this._pendingUnlinks.set(path8, [event, ...args]);
        setTimeout(() => {
          this._pendingUnlinks.forEach((entry, path9) => {
            this.emit(...entry);
            this.emit(EVENTS.ALL, ...entry);
            this._pendingUnlinks.delete(path9);
          });
        }, typeof opts.atomic === "number" ? opts.atomic : 100);
        return this;
      }
      if (event === EVENTS.ADD && this._pendingUnlinks.has(path8)) {
        event = EVENTS.CHANGE;
        this._pendingUnlinks.delete(path8);
      }
    }
    if (awf && (event === EVENTS.ADD || event === EVENTS.CHANGE) && this._readyEmitted) {
      const awfEmit = (err, stats2) => {
        if (err) {
          event = EVENTS.ERROR;
          args[0] = err;
          this.emitWithAll(event, args);
        } else if (stats2) {
          if (args.length > 1) {
            args[1] = stats2;
          } else {
            args.push(stats2);
          }
          this.emitWithAll(event, args);
        }
      };
      this._awaitWriteFinish(path8, awf.stabilityThreshold, event, awfEmit);
      return this;
    }
    if (event === EVENTS.CHANGE) {
      const isThrottled = !this._throttle(EVENTS.CHANGE, path8, 50);
      if (isThrottled)
        return this;
    }
    if (opts.alwaysStat && stats === void 0 && (event === EVENTS.ADD || event === EVENTS.ADD_DIR || event === EVENTS.CHANGE)) {
      const fullPath = opts.cwd ? sysPath2.join(opts.cwd, path8) : path8;
      let stats2;
      try {
        stats2 = await stat3(fullPath);
      } catch (err) {
      }
      if (!stats2 || this.closed)
        return;
      args.push(stats2);
    }
    this.emitWithAll(event, args);
    return this;
  }
  /**
   * Common handler for errors
   * @returns The error if defined, otherwise the value of the FSWatcher instance's `closed` flag
   */
  _handleError(error) {
    const code = error && error.code;
    if (error && code !== "ENOENT" && code !== "ENOTDIR" && (!this.options.ignorePermissionErrors || code !== "EPERM" && code !== "EACCES")) {
      this.emit(EVENTS.ERROR, error);
    }
    return error || this.closed;
  }
  /**
   * Helper utility for throttling
   * @param actionType type being throttled
   * @param path being acted upon
   * @param timeout duration of time to suppress duplicate actions
   * @returns tracking object or false if action should be suppressed
   */
  _throttle(actionType, path8, timeout) {
    if (!this._throttled.has(actionType)) {
      this._throttled.set(actionType, /* @__PURE__ */ new Map());
    }
    const action = this._throttled.get(actionType);
    if (!action)
      throw new Error("invalid throttle");
    const actionPath = action.get(path8);
    if (actionPath) {
      actionPath.count++;
      return false;
    }
    let timeoutObject;
    const clear = () => {
      const item = action.get(path8);
      const count = item ? item.count : 0;
      action.delete(path8);
      clearTimeout(timeoutObject);
      if (item)
        clearTimeout(item.timeoutObject);
      return count;
    };
    timeoutObject = setTimeout(clear, timeout);
    const thr = { timeoutObject, clear, count: 0 };
    action.set(path8, thr);
    return thr;
  }
  _incrReadyCount() {
    return this._readyCount++;
  }
  /**
   * Awaits write operation to finish.
   * Polls a newly created file for size variations. When files size does not change for 'threshold' milliseconds calls callback.
   * @param path being acted upon
   * @param threshold Time in milliseconds a file size must be fixed before acknowledging write OP is finished
   * @param event
   * @param awfEmit Callback to be called when ready for event to be emitted.
   */
  _awaitWriteFinish(path8, threshold, event, awfEmit) {
    const awf = this.options.awaitWriteFinish;
    if (typeof awf !== "object")
      return;
    const pollInterval = awf.pollInterval;
    let timeoutHandler;
    let fullPath = path8;
    if (this.options.cwd && !sysPath2.isAbsolute(path8)) {
      fullPath = sysPath2.join(this.options.cwd, path8);
    }
    const now = /* @__PURE__ */ new Date();
    const writes = this._pendingWrites;
    function awaitWriteFinishFn(prevStat) {
      statcb(fullPath, (err, curStat) => {
        if (err || !writes.has(path8)) {
          if (err && err.code !== "ENOENT")
            awfEmit(err);
          return;
        }
        const now2 = Number(/* @__PURE__ */ new Date());
        if (prevStat && curStat.size !== prevStat.size) {
          writes.get(path8).lastChange = now2;
        }
        const pw = writes.get(path8);
        const df = now2 - pw.lastChange;
        if (df >= threshold) {
          writes.delete(path8);
          awfEmit(void 0, curStat);
        } else {
          timeoutHandler = setTimeout(awaitWriteFinishFn, pollInterval, curStat);
        }
      });
    }
    if (!writes.has(path8)) {
      writes.set(path8, {
        lastChange: now,
        cancelWait: () => {
          writes.delete(path8);
          clearTimeout(timeoutHandler);
          return event;
        }
      });
      timeoutHandler = setTimeout(awaitWriteFinishFn, pollInterval);
    }
  }
  /**
   * Determines whether user has asked to ignore this path.
   */
  _isIgnored(path8, stats) {
    if (this.options.atomic && DOT_RE.test(path8))
      return true;
    if (!this._userIgnored) {
      const { cwd } = this.options;
      const ign = this.options.ignored;
      const ignored = (ign || []).map(normalizeIgnored(cwd));
      const ignoredPaths = [...this._ignoredPaths];
      const list = [...ignoredPaths.map(normalizeIgnored(cwd)), ...ignored];
      this._userIgnored = anymatch(list, void 0);
    }
    return this._userIgnored(path8, stats);
  }
  _isntIgnored(path8, stat4) {
    return !this._isIgnored(path8, stat4);
  }
  /**
   * Provides a set of common helpers and properties relating to symlink handling.
   * @param path file or directory pattern being watched
   */
  _getWatchHelpers(path8) {
    return new WatchHelper(path8, this.options.followSymlinks, this);
  }
  // Directory helpers
  // -----------------
  /**
   * Provides directory tracking objects
   * @param directory path of the directory
   */
  _getWatchedDir(directory) {
    const dir = sysPath2.resolve(directory);
    if (!this._watched.has(dir))
      this._watched.set(dir, new DirEntry(dir, this._boundRemove));
    return this._watched.get(dir);
  }
  // File helpers
  // ------------
  /**
   * Check for read permissions: https://stackoverflow.com/a/11781404/1358405
   */
  _hasReadPermissions(stats) {
    if (this.options.ignorePermissionErrors)
      return true;
    return Boolean(Number(stats.mode) & 256);
  }
  /**
   * Handles emitting unlink events for
   * files and directories, and via recursion, for
   * files and directories within directories that are unlinked
   * @param directory within which the following item is located
   * @param item      base path of item/directory
   */
  _remove(directory, item, isDirectory) {
    const path8 = sysPath2.join(directory, item);
    const fullPath = sysPath2.resolve(path8);
    isDirectory = isDirectory != null ? isDirectory : this._watched.has(path8) || this._watched.has(fullPath);
    if (!this._throttle("remove", path8, 100))
      return;
    if (!isDirectory && this._watched.size === 1) {
      this.add(directory, item, true);
    }
    const wp = this._getWatchedDir(path8);
    const nestedDirectoryChildren = wp.getChildren();
    nestedDirectoryChildren.forEach((nested) => this._remove(path8, nested));
    const parent = this._getWatchedDir(directory);
    const wasTracked = parent.has(item);
    parent.remove(item);
    if (this._symlinkPaths.has(fullPath)) {
      this._symlinkPaths.delete(fullPath);
    }
    let relPath = path8;
    if (this.options.cwd)
      relPath = sysPath2.relative(this.options.cwd, path8);
    if (this.options.awaitWriteFinish && this._pendingWrites.has(relPath)) {
      const event = this._pendingWrites.get(relPath).cancelWait();
      if (event === EVENTS.ADD)
        return;
    }
    this._watched.delete(path8);
    this._watched.delete(fullPath);
    const eventName = isDirectory ? EVENTS.UNLINK_DIR : EVENTS.UNLINK;
    if (wasTracked && !this._isIgnored(path8))
      this._emit(eventName, path8);
    this._closePath(path8);
  }
  /**
   * Closes all watchers for a path
   */
  _closePath(path8) {
    this._closeFile(path8);
    const dir = sysPath2.dirname(path8);
    this._getWatchedDir(dir).remove(sysPath2.basename(path8));
  }
  /**
   * Closes only file-specific watchers
   */
  _closeFile(path8) {
    const closers = this._closers.get(path8);
    if (!closers)
      return;
    closers.forEach((closer) => closer());
    this._closers.delete(path8);
  }
  _addPathCloser(path8, closer) {
    if (!closer)
      return;
    let list = this._closers.get(path8);
    if (!list) {
      list = [];
      this._closers.set(path8, list);
    }
    list.push(closer);
  }
  _readdirp(root, opts) {
    if (this.closed)
      return;
    const options = { type: EVENTS.ALL, alwaysStat: true, lstat: true, ...opts, depth: 0 };
    let stream = readdirp(root, options);
    this._streams.add(stream);
    stream.once(STR_CLOSE, () => {
      stream = void 0;
    });
    stream.once(STR_END, () => {
      if (stream) {
        this._streams.delete(stream);
        stream = void 0;
      }
    });
    return stream;
  }
};
function watch(paths, options = {}) {
  const watcher = new FSWatcher(options);
  watcher.add(paths);
  return watcher;
}
var esm_default = { watch, FSWatcher };

// src/worker/path-utils.ts
import path from "node:path";
function normalizeWindowsPath(inputPath) {
  const resolved = path.win32.resolve(inputPath);
  const slashed = resolved.replace(/\\/g, "/");
  if (/^[a-z]:\//.test(slashed)) {
    return slashed[0].toUpperCase() + slashed.slice(1);
  }
  return slashed;
}
function isInsideWorkspace(targetPath, workspaceRoot) {
  if (!targetPath || !workspaceRoot) return false;
  const normTarget = normalizeWindowsPath(targetPath);
  const normRoot = normalizeWindowsPath(workspaceRoot);
  const cmpTarget = process.platform === "win32" ? normTarget.toLowerCase() : normTarget;
  const cmpRoot = process.platform === "win32" ? normRoot.toLowerCase() : normRoot;
  if (cmpTarget === cmpRoot) return false;
  const prefix = cmpRoot.endsWith("/") ? cmpRoot : `${cmpRoot}/`;
  return cmpTarget.startsWith(prefix);
}
function toWorkspaceRelative(targetPath, workspaceRoot) {
  if (!isInsideWorkspace(targetPath, workspaceRoot)) return null;
  const normTarget = normalizeWindowsPath(targetPath);
  const normRoot = normalizeWindowsPath(workspaceRoot);
  const prefix = normRoot.endsWith("/") ? normRoot : `${normRoot}/`;
  return normTarget.slice(prefix.length);
}
function globToRegExp(pattern) {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  let regex = "^";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 3;
        } else {
          regex += ".*";
          i += 2;
        }
      } else {
        regex += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      regex += "[^/]";
      i += 1;
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      regex += `\\${ch}`;
      i += 1;
    } else {
      regex += ch;
      i += 1;
    }
  }
  regex += "$";
  return new RegExp(regex, "i");
}
function matchGlobPattern(relPath, pattern) {
  const cleanRel = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const cleanPat = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  const re = globToRegExp(cleanPat);
  if (re.test(cleanRel)) return true;
  if (!cleanPat.includes("/")) {
    const base = path.posix.basename(cleanRel);
    return re.test(base);
  }
  return false;
}
function isGuardedPath(relPath, patterns) {
  return patterns.some((pattern) => matchGlobPattern(relPath, pattern));
}
var SECRET_PATTERNS = [".env", ".env.*", "*.pem", "*.key", "id_rsa*"];
function isSecretPath(relPath) {
  return SECRET_PATTERNS.some((pattern) => matchGlobPattern(relPath, pattern));
}

// src/worker/adapters/fs-fallback-adapter.ts
var IGNORED_DIRS = [
  "**/.git/**",
  "**/node_modules/**",
  "**/dist/**",
  "**/.next/**",
  "**/.orca/**",
  "**/.venv/**",
  "**/venv/**",
  "**/__pycache__/**",
  "**/.pytest_cache/**"
];
var FsFallbackAdapter = class {
  constructor(workspaceRoot, onEvent, onTreeChange) {
    this.workspaceRoot = workspaceRoot;
    this.onEvent = onEvent;
    this.onTreeChange = onTreeChange;
  }
  watcher = null;
  start() {
    if (!this.workspaceRoot) return;
    this.stop();
    const root = this.workspaceRoot;
    this.watcher = esm_default.watch(root, {
      ignored: IGNORED_DIRS,
      ignoreInitial: true,
      persistent: true,
      awaitWriteFinish: {
        stabilityThreshold: 80,
        pollInterval: 30
      }
    });
    const emitChange = (filePath, action) => {
      const relPath = toWorkspaceRelative(filePath, root);
      if (!relPath) return;
      this.onEvent({
        kind: "fs_change",
        toolName: "fs_watch",
        filePath,
        relPath,
        action,
        timestamp: Date.now(),
        source: "fs-watch"
      });
    };
    this.watcher.on("add", (p) => {
      const rel = toWorkspaceRelative(p, root);
      if (rel) this.onTreeChange?.("add", rel);
      emitChange(p, "creating");
    });
    this.watcher.on("change", (p) => {
      emitChange(p, "recently_modified");
    });
    this.watcher.on("unlink", (p) => {
      const rel = toWorkspaceRelative(p, root);
      if (rel) this.onTreeChange?.("unlink", rel);
    });
    this.watcher.on("addDir", (p) => {
      const rel = toWorkspaceRelative(p, root);
      if (rel) this.onTreeChange?.("addDir", rel);
    });
    this.watcher.on("unlinkDir", (p) => {
      const rel = toWorkspaceRelative(p, root);
      if (rel) this.onTreeChange?.("unlinkDir", rel);
    });
  }
  setWorkspaceRoot(nextRoot) {
    if (nextRoot === this.workspaceRoot) return;
    this.stop();
    this.workspaceRoot = nextRoot;
    this.start();
  }
  stop() {
    if (this.watcher) {
      void this.watcher.close();
      this.watcher = null;
    }
  }
};

// src/worker/adapters/orca-hook-adapter.ts
import fs from "node:fs";
import path2 from "node:path";
var READ_TOOLS = /* @__PURE__ */ new Set([
  "read_file",
  "read",
  "view_file",
  "grep_search",
  "find_by_name",
  "list_dir",
  "glob",
  "grep"
]);
var WRITE_TOOLS = /* @__PURE__ */ new Set(["edit_file", "edit", "multi_edit"]);
var CREATE_TOOLS = /* @__PURE__ */ new Set(["write_file", "write", "create_file"]);
function unwrapArgString(val) {
  if (typeof val !== "string" || val.length === 0) return void 0;
  if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
    try {
      const parsed = JSON.parse(val);
      if (typeof parsed === "string" && parsed.length > 0) return parsed;
    } catch {
    }
  }
  return val;
}
function extractStringField(obj, keys) {
  for (const key of keys) {
    const val = unwrapArgString(obj[key]);
    if (val) return val;
  }
  return void 0;
}
function mapToolCallToEvent(kind, toolName, input, workspaceRoot, source) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const args = input;
  const rawPath = extractStringField(args, [
    "Path",
    "path",
    "file_path",
    "filePath",
    "SearchPath",
    "Directory",
    "target_file"
  ]);
  if (!rawPath) return null;
  const relPath = toWorkspaceRelative(rawPath, workspaceRoot);
  if (!relPath) return null;
  const lower = toolName.toLowerCase();
  let action = null;
  if (READ_TOOLS.has(lower)) action = "reading";
  else if (WRITE_TOOLS.has(lower)) action = "writing";
  else if (CREATE_TOOLS.has(lower)) action = "creating";
  if (!action) return null;
  return {
    kind,
    toolName,
    filePath: rawPath,
    relPath,
    action,
    timestamp: Date.now(),
    source,
    previewTarget: extractStringField(args, ["Target", "old_string"]),
    previewReplacement: extractStringField(args, ["Replacement", "new_string"]),
    previewContent: extractStringField(args, ["Content", "content"])
  };
}
var FILE_TOKEN_REGEX = /"([^"]+)"|'([^']+)'|([A-Za-z0-9_.\-\\/:~]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|css|scss|html|htm|md|py|rpy|txt|yml|yaml|toml|sql|sh|ps1))/gi;
function extractWorkspacePathsFromCommand(commandLine, workspaceRoot, maxPaths = 12) {
  if (!commandLine || !workspaceRoot) return [];
  const found = /* @__PURE__ */ new Set();
  const matches = commandLine.matchAll(FILE_TOKEN_REGEX);
  for (const m of matches) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!raw || raw.includes("*") || raw.includes("?")) continue;
    if (/^https?:\/\//i.test(raw)) continue;
    const cleaned = raw.replace(/^["']+|["']+$/g, "").replace(/[;,)\]:]+$/g, "").replace(/\\{2,}/g, "\\");
    if (!cleaned || !cleaned.includes("/") && !cleaned.includes("\\") && !/\.[a-z0-9]{1,5}$/i.test(cleaned)) {
      continue;
    }
    const abs = path2.isAbsolute(cleaned) ? cleaned : path2.resolve(workspaceRoot, cleaned);
    const rel = toWorkspaceRelative(abs, workspaceRoot);
    if (!rel) continue;
    try {
      const stat4 = fs.statSync(abs);
      if (stat4.isFile()) {
        found.add(rel);
        if (found.size >= maxPaths) break;
      }
    } catch {
    }
  }
  return Array.from(found);
}
var OrcaHookAdapter = class {
  constructor(orca, getWorkspaceRoot, onEvent) {
    this.orca = orca;
    this.getWorkspaceRoot = getWorkspaceRoot;
    this.onEvent = onEvent;
  }
  disposables = [];
  start() {
    try {
      const d1 = this.orca.hooks.on("agent.tool.before", (event, next) => {
        const root = this.getWorkspaceRoot();
        if (root) {
          const mapped = mapToolCallToEvent("tool_start", event.tool, event.input, root, "orca-hook");
          if (mapped) this.onEvent(mapped);
        }
        return next(event);
      });
      this.disposables.push(d1);
      const d2 = this.orca.hooks.on("agent.tool.after", (event) => {
        const root = this.getWorkspaceRoot();
        if (root) {
          const mapped = mapToolCallToEvent("tool_end", event.tool, event.input, root, "orca-hook");
          if (mapped) this.onEvent(mapped);
        }
      });
      this.disposables.push(d2);
    } catch (err) {
      this.orca.log(`[antigravity-live-explorer] OrcaHookAdapter unavailable: ${String(err)}`);
    }
  }
  dispose() {
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables = [];
  }
};

// src/worker/adapters/transcript-tailer.ts
import fs2 from "node:fs/promises";
import os from "node:os";
import path3 from "node:path";
var RETRYABLE_CODES = /* @__PURE__ */ new Set(["EBUSY", "EACCES"]);
var ACTIVE_TRANSCRIPT_WINDOW_MS = 10 * 60 * 1e3;
function extractConversationId(transcriptPath) {
  const normalized = transcriptPath.replace(/\\/g, "/");
  const match = normalized.match(/\/([^/]+)\/\.system_generated\/logs\/transcript\.jsonl$/i);
  if (match?.[1]) return match[1];
  return path3.basename(path3.dirname(transcriptPath));
}
async function sleep(ms) {
  await new Promise((resolve3) => setTimeout(resolve3, ms));
}
async function readRangeWithRetry(filePath, offset, length, retries = 2) {
  let attempt = 0;
  while (true) {
    let handle = null;
    try {
      handle = await fs2.open(filePath, "r");
      const buf = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buf, 0, length, offset);
      return buf.subarray(0, bytesRead);
    } catch (err) {
      const code = err?.code;
      if (attempt < retries && code && RETRYABLE_CODES.has(code)) {
        attempt += 1;
        await sleep(50);
        continue;
      }
      throw err;
    } finally {
      if (handle) {
        await handle.close().catch(() => {
        });
      }
    }
  }
}
async function readTextWithRetry(filePath, retries = 2) {
  let attempt = 0;
  while (true) {
    try {
      return await fs2.readFile(filePath, "utf8");
    } catch (err) {
      const code = err?.code;
      if (attempt < retries && code && RETRYABLE_CODES.has(code)) {
        attempt += 1;
        await sleep(50);
        continue;
      }
      throw err;
    }
  }
}
var TranscriptTailer = class {
  brainDir;
  pollIntervalMs;
  rescanIntervalMs;
  getWorkspaceRoot;
  subagentRegistry;
  commandStore;
  onEvent;
  onError;
  cursors = /* @__PURE__ */ new Map();
  pollTimer = null;
  rescanTimer = null;
  reading = false;
  stopped = false;
  constructor(options) {
    this.brainDir = options.brainDir ?? path3.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
    this.pollIntervalMs = options.pollIntervalMs ?? 150;
    this.rescanIntervalMs = options.rescanIntervalMs ?? 2e3;
    this.getWorkspaceRoot = options.getWorkspaceRoot;
    this.subagentRegistry = options.subagentRegistry;
    this.commandStore = options.commandStore;
    this.onEvent = options.onEvent;
    this.onError = options.onError;
  }
  async start() {
    this.stopped = false;
    await this.discoverActiveTranscripts(true);
    this.pollTimer = setInterval(() => {
      void this.poll();
    }, this.pollIntervalMs);
    this.rescanTimer = setInterval(() => {
      void this.discoverActiveTranscripts(false);
    }, this.rescanIntervalMs);
  }
  stop() {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.rescanTimer) clearInterval(this.rescanTimer);
    this.pollTimer = null;
    this.rescanTimer = null;
  }
  async discoverActiveTranscripts(seekToEnd) {
    if (this.stopped) return;
    try {
      const entries = await fs2.readdir(this.brainDir, { withFileTypes: true });
      const cutoff = Date.now() - ACTIVE_TRANSCRIPT_WINDOW_MS;
      const activeSet = /* @__PURE__ */ new Set();
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const candidate = path3.join(
          this.brainDir,
          entry.name,
          ".system_generated",
          "logs",
          "transcript.jsonl"
        );
        try {
          const stat4 = await fs2.stat(candidate);
          if (stat4.mtimeMs >= cutoff) {
            activeSet.add(candidate);
            if (!this.cursors.has(candidate)) {
              this.cursors.set(candidate, {
                offset: seekToEnd ? stat4.size : 0,
                partialLine: "",
                convId: entry.name,
                pendingCommandIds: [],
                pendingInvokeCount: 0
              });
            }
          }
        } catch {
        }
      }
      for (const existing of Array.from(this.cursors.keys())) {
        if (!activeSet.has(existing)) {
          this.cursors.delete(existing);
        }
      }
    } catch {
    }
  }
  /**
   * Exposed for deterministic testing and interval polling.
   */
  async poll() {
    if (this.stopped || this.reading || this.cursors.size === 0) return;
    this.reading = true;
    try {
      for (const [transcriptPath, cursor] of this.cursors.entries()) {
        await this.pollSingleFile(transcriptPath, cursor);
      }
    } finally {
      this.reading = false;
    }
  }
  async pollSingleFile(transcriptPath, cursor) {
    try {
      const stat4 = await fs2.stat(transcriptPath);
      if (stat4.size < cursor.offset) {
        cursor.offset = 0;
        cursor.partialLine = "";
      }
      if (stat4.size === cursor.offset) return;
      const deltaLen = stat4.size - cursor.offset;
      const buf = await readRangeWithRetry(transcriptPath, cursor.offset, deltaLen);
      cursor.offset += buf.length;
      const chunk = cursor.partialLine + buf.toString("utf8");
      const lines = chunk.split("\n");
      cursor.partialLine = lines.pop() ?? "";
      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        await this.processLine(transcriptPath, cursor, trimmed);
      }
    } catch (err) {
      this.onError?.(err);
    }
  }
  async processLine(transcriptPath, cursor, rawJson) {
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return;
    }
    if (Array.isArray(parsed.truncated_fields) && parsed.truncated_fields.length > 0 && typeof parsed.step_index === "number") {
      const fullEntry = await this.readFullStep(transcriptPath, parsed.step_index);
      if (fullEntry) parsed = fullEntry;
    }
    if (parsed.type === "GENERIC" && typeof parsed.content === "string") {
      if (cursor.pendingInvokeCount > 0) {
        cursor.pendingInvokeCount = Math.max(0, cursor.pendingInvokeCount - 1);
        this.subagentRegistry?.bindFromGenericOutput(cursor.convId, parsed.content);
      }
      if (cursor.pendingCommandIds.length > 0) {
        const cmdId = cursor.pendingCommandIds.shift();
        this.commandStore?.completeCommand(cmdId, parsed.content);
      }
      return;
    }
    const hasTelemetry = parsed.type === "PLANNER_RESPONSE" || typeof parsed.input_tokens === "number" || typeof parsed.cache_read_tokens === "number" || typeof parsed.output_tokens === "number" || typeof parsed.thinking === "string";
    let agent = hasTelemetry ? this.subagentRegistry?.recordTurnMetrics(cursor.convId, {
      stepIndex: parsed.step_index,
      model: parsed.model,
      inputTokens: parsed.input_tokens,
      cacheReadTokens: parsed.cache_read_tokens,
      outputTokens: parsed.output_tokens,
      thinking: parsed.thinking
    }) : void 0;
    if (!Array.isArray(parsed.tool_calls) || parsed.tool_calls.length === 0) return;
    if (!agent) {
      agent = this.subagentRegistry?.touchAgent(cursor.convId, parsed.model);
    }
    const root = this.getWorkspaceRoot();
    const kind = parsed.status === "RUNNING" || parsed.status === "PENDING" ? "tool_start" : "tool_end";
    for (const tc of parsed.tool_calls) {
      if (!tc?.name) continue;
      const args = tc.args && typeof tc.args === "object" && !Array.isArray(tc.args) ? tc.args : {};
      if (tc.name === "invoke_subagent") {
        const role = unwrapArgString(args.Role) ?? "Subagent";
        const typeName = unwrapArgString(args.TypeName) ?? "subagent";
        const modelArg = unwrapArgString(args.Model);
        this.subagentRegistry?.registerPendingInvoke(cursor.convId, role, typeName, modelArg);
        cursor.pendingInvokeCount += 1;
        continue;
      }
      if (tc.name === "run_command" && this.commandStore && agent) {
        const commandLine = unwrapArgString(args.CommandLine) ?? "";
        const toolSummary = unwrapArgString(args.toolSummary) ?? "PowerShell command";
        const entry = this.commandStore.startCommand({
          agent,
          commandLine,
          toolSummary
        });
        this.subagentRegistry?.recordTimelineEvent({
          timestamp: Date.now(),
          agentId: agent.id,
          agentRole: agent.role,
          agentColor: agent.color,
          kind: "tool",
          title: `Run: ${toolSummary}`,
          ...commandLine ? { detail: commandLine } : {}
        });
        cursor.pendingCommandIds.push(entry.id);
        if (root && commandLine) {
          const readPaths = extractWorkspacePathsFromCommand(commandLine, root);
          for (const relPath of readPaths) {
            this.subagentRegistry?.recordFileTouch(cursor.convId, relPath, "Read");
            this.onEvent({
              kind,
              toolName: "run_command",
              filePath: path3.resolve(root, relPath),
              relPath,
              action: "reading",
              timestamp: Date.now(),
              source: "transcript",
              agentId: agent.id,
              agentRole: agent.role,
              ...agent.model ? { agentModel: agent.model } : {},
              agentColor: agent.color
            });
          }
        }
        continue;
      }
      if (!root) continue;
      const ev = mapToolCallToEvent(kind, tc.name, tc.args, root, "transcript");
      if (ev) {
        if (agent) {
          ev.agentId = agent.id;
          ev.agentRole = agent.role;
          if (agent.model) ev.agentModel = agent.model;
          ev.agentColor = agent.color;
          const verb = ev.action === "reading" ? "Read" : ev.action === "creating" ? "Created" : "Modified";
          this.subagentRegistry?.recordFileTouch(cursor.convId, ev.relPath, verb);
        }
        this.onEvent(ev);
      }
    }
  }
  async readFullStep(transcriptPath, stepIndex) {
    const fullPath = path3.join(path3.dirname(transcriptPath), "transcript_full.jsonl");
    try {
      const text = await readTextWithRetry(fullPath);
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const obj = JSON.parse(trimmed);
          if (obj.step_index === stepIndex) return obj;
        } catch {
        }
      }
    } catch {
    }
    return null;
  }
  setActiveFileForTest(filePath, initialOffset = 0) {
    this.cursors.clear();
    this.cursors.set(filePath, {
      offset: initialOffset,
      partialLine: "",
      convId: extractConversationId(filePath),
      pendingCommandIds: [],
      pendingInvokeCount: 0
    });
  }
};

// src/worker/command-store.ts
var MAX_COMMANDS = 25;
var MAX_OUTPUT_LINES = 60;
var MAX_OUTPUT_BYTES = 4096;
function redactSecrets(text) {
  return text.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]").replace(
    /(\b(?:API_KEY|TOKEN|SECRET|PASSWORD|PRIVATE_KEY|ACCESS_KEY|AUTH_KEY)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi,
    "$1[REDACTED]"
  );
}
function truncateOutput(text, maxLines = MAX_OUTPUT_LINES, maxBytes = MAX_OUTPUT_BYTES) {
  const lines = text.split(/\r?\n/);
  const slicedLines = lines.length > maxLines ? lines.slice(-maxLines) : lines;
  let joined = slicedLines.join("\n");
  if (Buffer.byteLength(joined, "utf8") > maxBytes) {
    joined = Buffer.from(joined, "utf8").subarray(-maxBytes).toString("utf8");
  }
  return joined;
}
var CommandStore = class {
  constructor(safetyTimeoutMs = 3e4, onChange) {
    this.safetyTimeoutMs = safetyTimeoutMs;
    this.onChange = onChange;
  }
  commands = /* @__PURE__ */ new Map();
  safetyTimers = /* @__PURE__ */ new Map();
  seq = 0;
  startCommand(params) {
    const id = `cmd-${++this.seq}-${Date.now()}`;
    const entry = {
      id,
      agentId: params.agent.id,
      agentRole: params.agent.role,
      ...params.agent.model ? { agentModel: params.agent.model } : {},
      agentColor: params.agent.color,
      commandLine: redactSecrets(params.commandLine),
      toolSummary: params.toolSummary || "PowerShell command",
      status: "running",
      exitCode: null,
      outputPreview: "",
      startedAt: Date.now(),
      finishedAt: null
    };
    this.commands.set(id, entry);
    this.trimToMax();
    const timer = setTimeout(() => {
      this.safetyTimers.delete(id);
      const cur = this.commands.get(id);
      if (cur && cur.status === "running") {
        cur.status = "done";
        cur.finishedAt = Date.now();
        this.onChange?.();
      }
    }, this.safetyTimeoutMs);
    this.safetyTimers.set(id, timer);
    this.onChange?.();
    return { ...entry };
  }
  completeCommand(id, rawOutput) {
    const entry = this.commands.get(id);
    if (!entry) return;
    const timer = this.safetyTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.safetyTimers.delete(id);
    }
    const exitMatch = rawOutput.match(/Command exited with code\s+(-?\d+)/i);
    const exitCode = exitMatch ? Number(exitMatch[1]) : 0;
    entry.exitCode = exitCode;
    entry.status = exitCode === 0 ? "done" : "error";
    entry.outputPreview = truncateOutput(redactSecrets(rawOutput));
    entry.finishedAt = Date.now();
    this.onChange?.();
  }
  clearCompleted() {
    let changed = false;
    for (const [id, entry] of this.commands.entries()) {
      if (entry.status !== "running") {
        this.commands.delete(id);
        changed = true;
      }
    }
    if (changed) this.onChange?.();
  }
  getCommands() {
    return Array.from(this.commands.values()).map((c) => ({ ...c })).sort((a, b) => a.startedAt - b.startedAt);
  }
  trimToMax() {
    while (this.commands.size > MAX_COMMANDS) {
      const oldestKey = this.commands.keys().next().value;
      if (oldestKey === void 0) break;
      const timer = this.safetyTimers.get(oldestKey);
      if (timer) {
        clearTimeout(timer);
        this.safetyTimers.delete(oldestKey);
      }
      this.commands.delete(oldestKey);
    }
  }
  reset() {
    for (const t of this.safetyTimers.values()) clearTimeout(t);
    this.safetyTimers.clear();
    this.commands.clear();
  }
  dispose() {
    this.reset();
  }
};

// src/worker/diff-engine.ts
import { execFile } from "node:child_process";
import fs3 from "node:fs/promises";
import path4 from "node:path";
import { promisify } from "node:util";

// node_modules/diff/lib/index.mjs
function Diff() {
}
Diff.prototype = {
  diff: function diff(oldString, newString) {
    var _options$timeout;
    var options = arguments.length > 2 && arguments[2] !== void 0 ? arguments[2] : {};
    var callback = options.callback;
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    var self = this;
    function done(value) {
      value = self.postProcess(value, options);
      if (callback) {
        setTimeout(function() {
          callback(value);
        }, 0);
        return true;
      } else {
        return value;
      }
    }
    oldString = this.castInput(oldString, options);
    newString = this.castInput(newString, options);
    oldString = this.removeEmpty(this.tokenize(oldString, options));
    newString = this.removeEmpty(this.tokenize(newString, options));
    var newLen = newString.length, oldLen = oldString.length;
    var editLength = 1;
    var maxEditLength = newLen + oldLen;
    if (options.maxEditLength != null) {
      maxEditLength = Math.min(maxEditLength, options.maxEditLength);
    }
    var maxExecutionTime = (_options$timeout = options.timeout) !== null && _options$timeout !== void 0 ? _options$timeout : Infinity;
    var abortAfterTimestamp = Date.now() + maxExecutionTime;
    var bestPath = [{
      oldPos: -1,
      lastComponent: void 0
    }];
    var newPos = this.extractCommon(bestPath[0], newString, oldString, 0, options);
    if (bestPath[0].oldPos + 1 >= oldLen && newPos + 1 >= newLen) {
      return done(buildValues(self, bestPath[0].lastComponent, newString, oldString, self.useLongestToken));
    }
    var minDiagonalToConsider = -Infinity, maxDiagonalToConsider = Infinity;
    function execEditLength() {
      for (var diagonalPath = Math.max(minDiagonalToConsider, -editLength); diagonalPath <= Math.min(maxDiagonalToConsider, editLength); diagonalPath += 2) {
        var basePath = void 0;
        var removePath = bestPath[diagonalPath - 1], addPath = bestPath[diagonalPath + 1];
        if (removePath) {
          bestPath[diagonalPath - 1] = void 0;
        }
        var canAdd = false;
        if (addPath) {
          var addPathNewPos = addPath.oldPos - diagonalPath;
          canAdd = addPath && 0 <= addPathNewPos && addPathNewPos < newLen;
        }
        var canRemove = removePath && removePath.oldPos + 1 < oldLen;
        if (!canAdd && !canRemove) {
          bestPath[diagonalPath] = void 0;
          continue;
        }
        if (!canRemove || canAdd && removePath.oldPos < addPath.oldPos) {
          basePath = self.addToPath(addPath, true, false, 0, options);
        } else {
          basePath = self.addToPath(removePath, false, true, 1, options);
        }
        newPos = self.extractCommon(basePath, newString, oldString, diagonalPath, options);
        if (basePath.oldPos + 1 >= oldLen && newPos + 1 >= newLen) {
          return done(buildValues(self, basePath.lastComponent, newString, oldString, self.useLongestToken));
        } else {
          bestPath[diagonalPath] = basePath;
          if (basePath.oldPos + 1 >= oldLen) {
            maxDiagonalToConsider = Math.min(maxDiagonalToConsider, diagonalPath - 1);
          }
          if (newPos + 1 >= newLen) {
            minDiagonalToConsider = Math.max(minDiagonalToConsider, diagonalPath + 1);
          }
        }
      }
      editLength++;
    }
    if (callback) {
      (function exec() {
        setTimeout(function() {
          if (editLength > maxEditLength || Date.now() > abortAfterTimestamp) {
            return callback();
          }
          if (!execEditLength()) {
            exec();
          }
        }, 0);
      })();
    } else {
      while (editLength <= maxEditLength && Date.now() <= abortAfterTimestamp) {
        var ret = execEditLength();
        if (ret) {
          return ret;
        }
      }
    }
  },
  addToPath: function addToPath(path8, added, removed, oldPosInc, options) {
    var last = path8.lastComponent;
    if (last && !options.oneChangePerToken && last.added === added && last.removed === removed) {
      return {
        oldPos: path8.oldPos + oldPosInc,
        lastComponent: {
          count: last.count + 1,
          added,
          removed,
          previousComponent: last.previousComponent
        }
      };
    } else {
      return {
        oldPos: path8.oldPos + oldPosInc,
        lastComponent: {
          count: 1,
          added,
          removed,
          previousComponent: last
        }
      };
    }
  },
  extractCommon: function extractCommon(basePath, newString, oldString, diagonalPath, options) {
    var newLen = newString.length, oldLen = oldString.length, oldPos = basePath.oldPos, newPos = oldPos - diagonalPath, commonCount = 0;
    while (newPos + 1 < newLen && oldPos + 1 < oldLen && this.equals(oldString[oldPos + 1], newString[newPos + 1], options)) {
      newPos++;
      oldPos++;
      commonCount++;
      if (options.oneChangePerToken) {
        basePath.lastComponent = {
          count: 1,
          previousComponent: basePath.lastComponent,
          added: false,
          removed: false
        };
      }
    }
    if (commonCount && !options.oneChangePerToken) {
      basePath.lastComponent = {
        count: commonCount,
        previousComponent: basePath.lastComponent,
        added: false,
        removed: false
      };
    }
    basePath.oldPos = oldPos;
    return newPos;
  },
  equals: function equals(left, right, options) {
    if (options.comparator) {
      return options.comparator(left, right);
    } else {
      return left === right || options.ignoreCase && left.toLowerCase() === right.toLowerCase();
    }
  },
  removeEmpty: function removeEmpty(array) {
    var ret = [];
    for (var i = 0; i < array.length; i++) {
      if (array[i]) {
        ret.push(array[i]);
      }
    }
    return ret;
  },
  castInput: function castInput(value) {
    return value;
  },
  tokenize: function tokenize(value) {
    return Array.from(value);
  },
  join: function join3(chars) {
    return chars.join("");
  },
  postProcess: function postProcess(changeObjects) {
    return changeObjects;
  }
};
function buildValues(diff2, lastComponent, newString, oldString, useLongestToken) {
  var components = [];
  var nextComponent;
  while (lastComponent) {
    components.push(lastComponent);
    nextComponent = lastComponent.previousComponent;
    delete lastComponent.previousComponent;
    lastComponent = nextComponent;
  }
  components.reverse();
  var componentPos = 0, componentLen = components.length, newPos = 0, oldPos = 0;
  for (; componentPos < componentLen; componentPos++) {
    var component = components[componentPos];
    if (!component.removed) {
      if (!component.added && useLongestToken) {
        var value = newString.slice(newPos, newPos + component.count);
        value = value.map(function(value2, i) {
          var oldValue = oldString[oldPos + i];
          return oldValue.length > value2.length ? oldValue : value2;
        });
        component.value = diff2.join(value);
      } else {
        component.value = diff2.join(newString.slice(newPos, newPos + component.count));
      }
      newPos += component.count;
      if (!component.added) {
        oldPos += component.count;
      }
    } else {
      component.value = diff2.join(oldString.slice(oldPos, oldPos + component.count));
      oldPos += component.count;
    }
  }
  return components;
}
var characterDiff = new Diff();
function longestCommonPrefix(str1, str2) {
  var i;
  for (i = 0; i < str1.length && i < str2.length; i++) {
    if (str1[i] != str2[i]) {
      return str1.slice(0, i);
    }
  }
  return str1.slice(0, i);
}
function longestCommonSuffix(str1, str2) {
  var i;
  if (!str1 || !str2 || str1[str1.length - 1] != str2[str2.length - 1]) {
    return "";
  }
  for (i = 0; i < str1.length && i < str2.length; i++) {
    if (str1[str1.length - (i + 1)] != str2[str2.length - (i + 1)]) {
      return str1.slice(-i);
    }
  }
  return str1.slice(-i);
}
function replacePrefix(string, oldPrefix, newPrefix) {
  if (string.slice(0, oldPrefix.length) != oldPrefix) {
    throw Error("string ".concat(JSON.stringify(string), " doesn't start with prefix ").concat(JSON.stringify(oldPrefix), "; this is a bug"));
  }
  return newPrefix + string.slice(oldPrefix.length);
}
function replaceSuffix(string, oldSuffix, newSuffix) {
  if (!oldSuffix) {
    return string + newSuffix;
  }
  if (string.slice(-oldSuffix.length) != oldSuffix) {
    throw Error("string ".concat(JSON.stringify(string), " doesn't end with suffix ").concat(JSON.stringify(oldSuffix), "; this is a bug"));
  }
  return string.slice(0, -oldSuffix.length) + newSuffix;
}
function removePrefix(string, oldPrefix) {
  return replacePrefix(string, oldPrefix, "");
}
function removeSuffix(string, oldSuffix) {
  return replaceSuffix(string, oldSuffix, "");
}
function maximumOverlap(string1, string2) {
  return string2.slice(0, overlapCount(string1, string2));
}
function overlapCount(a, b) {
  var startA = 0;
  if (a.length > b.length) {
    startA = a.length - b.length;
  }
  var endB = b.length;
  if (a.length < b.length) {
    endB = a.length;
  }
  var map = Array(endB);
  var k = 0;
  map[0] = 0;
  for (var j = 1; j < endB; j++) {
    if (b[j] == b[k]) {
      map[j] = map[k];
    } else {
      map[j] = k;
    }
    while (k > 0 && b[j] != b[k]) {
      k = map[k];
    }
    if (b[j] == b[k]) {
      k++;
    }
  }
  k = 0;
  for (var i = startA; i < a.length; i++) {
    while (k > 0 && a[i] != b[k]) {
      k = map[k];
    }
    if (a[i] == b[k]) {
      k++;
    }
  }
  return k;
}
var extendedWordChars = "a-zA-Z0-9_\\u{C0}-\\u{FF}\\u{D8}-\\u{F6}\\u{F8}-\\u{2C6}\\u{2C8}-\\u{2D7}\\u{2DE}-\\u{2FF}\\u{1E00}-\\u{1EFF}";
var tokenizeIncludingWhitespace = new RegExp("[".concat(extendedWordChars, "]+|\\s+|[^").concat(extendedWordChars, "]"), "ug");
var wordDiff = new Diff();
wordDiff.equals = function(left, right, options) {
  if (options.ignoreCase) {
    left = left.toLowerCase();
    right = right.toLowerCase();
  }
  return left.trim() === right.trim();
};
wordDiff.tokenize = function(value) {
  var options = arguments.length > 1 && arguments[1] !== void 0 ? arguments[1] : {};
  var parts;
  if (options.intlSegmenter) {
    if (options.intlSegmenter.resolvedOptions().granularity != "word") {
      throw new Error('The segmenter passed must have a granularity of "word"');
    }
    parts = Array.from(options.intlSegmenter.segment(value), function(segment) {
      return segment.segment;
    });
  } else {
    parts = value.match(tokenizeIncludingWhitespace) || [];
  }
  var tokens = [];
  var prevPart = null;
  parts.forEach(function(part) {
    if (/\s/.test(part)) {
      if (prevPart == null) {
        tokens.push(part);
      } else {
        tokens.push(tokens.pop() + part);
      }
    } else if (/\s/.test(prevPart)) {
      if (tokens[tokens.length - 1] == prevPart) {
        tokens.push(tokens.pop() + part);
      } else {
        tokens.push(prevPart + part);
      }
    } else {
      tokens.push(part);
    }
    prevPart = part;
  });
  return tokens;
};
wordDiff.join = function(tokens) {
  return tokens.map(function(token, i) {
    if (i == 0) {
      return token;
    } else {
      return token.replace(/^\s+/, "");
    }
  }).join("");
};
wordDiff.postProcess = function(changes, options) {
  if (!changes || options.oneChangePerToken) {
    return changes;
  }
  var lastKeep = null;
  var insertion = null;
  var deletion = null;
  changes.forEach(function(change) {
    if (change.added) {
      insertion = change;
    } else if (change.removed) {
      deletion = change;
    } else {
      if (insertion || deletion) {
        dedupeWhitespaceInChangeObjects(lastKeep, deletion, insertion, change);
      }
      lastKeep = change;
      insertion = null;
      deletion = null;
    }
  });
  if (insertion || deletion) {
    dedupeWhitespaceInChangeObjects(lastKeep, deletion, insertion, null);
  }
  return changes;
};
function dedupeWhitespaceInChangeObjects(startKeep, deletion, insertion, endKeep) {
  if (deletion && insertion) {
    var oldWsPrefix = deletion.value.match(/^\s*/)[0];
    var oldWsSuffix = deletion.value.match(/\s*$/)[0];
    var newWsPrefix = insertion.value.match(/^\s*/)[0];
    var newWsSuffix = insertion.value.match(/\s*$/)[0];
    if (startKeep) {
      var commonWsPrefix = longestCommonPrefix(oldWsPrefix, newWsPrefix);
      startKeep.value = replaceSuffix(startKeep.value, newWsPrefix, commonWsPrefix);
      deletion.value = removePrefix(deletion.value, commonWsPrefix);
      insertion.value = removePrefix(insertion.value, commonWsPrefix);
    }
    if (endKeep) {
      var commonWsSuffix = longestCommonSuffix(oldWsSuffix, newWsSuffix);
      endKeep.value = replacePrefix(endKeep.value, newWsSuffix, commonWsSuffix);
      deletion.value = removeSuffix(deletion.value, commonWsSuffix);
      insertion.value = removeSuffix(insertion.value, commonWsSuffix);
    }
  } else if (insertion) {
    if (startKeep) {
      insertion.value = insertion.value.replace(/^\s*/, "");
    }
    if (endKeep) {
      endKeep.value = endKeep.value.replace(/^\s*/, "");
    }
  } else if (startKeep && endKeep) {
    var newWsFull = endKeep.value.match(/^\s*/)[0], delWsStart = deletion.value.match(/^\s*/)[0], delWsEnd = deletion.value.match(/\s*$/)[0];
    var newWsStart = longestCommonPrefix(newWsFull, delWsStart);
    deletion.value = removePrefix(deletion.value, newWsStart);
    var newWsEnd = longestCommonSuffix(removePrefix(newWsFull, newWsStart), delWsEnd);
    deletion.value = removeSuffix(deletion.value, newWsEnd);
    endKeep.value = replacePrefix(endKeep.value, newWsFull, newWsEnd);
    startKeep.value = replaceSuffix(startKeep.value, newWsFull, newWsFull.slice(0, newWsFull.length - newWsEnd.length));
  } else if (endKeep) {
    var endKeepWsPrefix = endKeep.value.match(/^\s*/)[0];
    var deletionWsSuffix = deletion.value.match(/\s*$/)[0];
    var overlap = maximumOverlap(deletionWsSuffix, endKeepWsPrefix);
    deletion.value = removeSuffix(deletion.value, overlap);
  } else if (startKeep) {
    var startKeepWsSuffix = startKeep.value.match(/\s*$/)[0];
    var deletionWsPrefix = deletion.value.match(/^\s*/)[0];
    var _overlap = maximumOverlap(startKeepWsSuffix, deletionWsPrefix);
    deletion.value = removePrefix(deletion.value, _overlap);
  }
}
var wordWithSpaceDiff = new Diff();
wordWithSpaceDiff.tokenize = function(value) {
  var regex = new RegExp("(\\r?\\n)|[".concat(extendedWordChars, "]+|[^\\S\\n\\r]+|[^").concat(extendedWordChars, "]"), "ug");
  return value.match(regex) || [];
};
var lineDiff = new Diff();
lineDiff.tokenize = function(value, options) {
  if (options.stripTrailingCr) {
    value = value.replace(/\r\n/g, "\n");
  }
  var retLines = [], linesAndNewlines = value.split(/(\n|\r\n)/);
  if (!linesAndNewlines[linesAndNewlines.length - 1]) {
    linesAndNewlines.pop();
  }
  for (var i = 0; i < linesAndNewlines.length; i++) {
    var line = linesAndNewlines[i];
    if (i % 2 && !options.newlineIsToken) {
      retLines[retLines.length - 1] += line;
    } else {
      retLines.push(line);
    }
  }
  return retLines;
};
lineDiff.equals = function(left, right, options) {
  if (options.ignoreWhitespace) {
    if (!options.newlineIsToken || !left.includes("\n")) {
      left = left.trim();
    }
    if (!options.newlineIsToken || !right.includes("\n")) {
      right = right.trim();
    }
  } else if (options.ignoreNewlineAtEof && !options.newlineIsToken) {
    if (left.endsWith("\n")) {
      left = left.slice(0, -1);
    }
    if (right.endsWith("\n")) {
      right = right.slice(0, -1);
    }
  }
  return Diff.prototype.equals.call(this, left, right, options);
};
function diffLines(oldStr, newStr, callback) {
  return lineDiff.diff(oldStr, newStr, callback);
}
var sentenceDiff = new Diff();
sentenceDiff.tokenize = function(value) {
  return value.split(/(\S.+?[.!?])(?=\s+|$)/);
};
var cssDiff = new Diff();
cssDiff.tokenize = function(value) {
  return value.split(/([{}:;,]|\s+)/);
};
function _typeof(o) {
  "@babel/helpers - typeof";
  return _typeof = "function" == typeof Symbol && "symbol" == typeof Symbol.iterator ? function(o2) {
    return typeof o2;
  } : function(o2) {
    return o2 && "function" == typeof Symbol && o2.constructor === Symbol && o2 !== Symbol.prototype ? "symbol" : typeof o2;
  }, _typeof(o);
}
var jsonDiff = new Diff();
jsonDiff.useLongestToken = true;
jsonDiff.tokenize = lineDiff.tokenize;
jsonDiff.castInput = function(value, options) {
  var undefinedReplacement = options.undefinedReplacement, _options$stringifyRep = options.stringifyReplacer, stringifyReplacer = _options$stringifyRep === void 0 ? function(k, v) {
    return typeof v === "undefined" ? undefinedReplacement : v;
  } : _options$stringifyRep;
  return typeof value === "string" ? value : JSON.stringify(canonicalize(value, null, null, stringifyReplacer), stringifyReplacer, "  ");
};
jsonDiff.equals = function(left, right, options) {
  return Diff.prototype.equals.call(jsonDiff, left.replace(/,([\r\n])/g, "$1"), right.replace(/,([\r\n])/g, "$1"), options);
};
function canonicalize(obj, stack, replacementStack, replacer, key) {
  stack = stack || [];
  replacementStack = replacementStack || [];
  if (replacer) {
    obj = replacer(key, obj);
  }
  var i;
  for (i = 0; i < stack.length; i += 1) {
    if (stack[i] === obj) {
      return replacementStack[i];
    }
  }
  var canonicalizedObj;
  if ("[object Array]" === Object.prototype.toString.call(obj)) {
    stack.push(obj);
    canonicalizedObj = new Array(obj.length);
    replacementStack.push(canonicalizedObj);
    for (i = 0; i < obj.length; i += 1) {
      canonicalizedObj[i] = canonicalize(obj[i], stack, replacementStack, replacer, key);
    }
    stack.pop();
    replacementStack.pop();
    return canonicalizedObj;
  }
  if (obj && obj.toJSON) {
    obj = obj.toJSON();
  }
  if (_typeof(obj) === "object" && obj !== null) {
    stack.push(obj);
    canonicalizedObj = {};
    replacementStack.push(canonicalizedObj);
    var sortedKeys = [], _key;
    for (_key in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, _key)) {
        sortedKeys.push(_key);
      }
    }
    sortedKeys.sort();
    for (i = 0; i < sortedKeys.length; i += 1) {
      _key = sortedKeys[i];
      canonicalizedObj[_key] = canonicalize(obj[_key], stack, replacementStack, replacer, _key);
    }
    stack.pop();
    replacementStack.pop();
  } else {
    canonicalizedObj = obj;
  }
  return canonicalizedObj;
}
var arrayDiff = new Diff();
arrayDiff.tokenize = function(value) {
  return value.slice();
};
arrayDiff.join = arrayDiff.removeEmpty = function(value) {
  return value;
};

// src/worker/diff-engine.ts
var execFileAsync = promisify(execFile);
var MAX_DIFF_FILE_BYTES = 500 * 1024;
var MAX_CACHE_ENTRIES = 30;
function isBinaryBuffer(buf) {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}
function detectLanguage(relPath) {
  const ext = path4.posix.extname(relPath).toLowerCase();
  switch (ext) {
    case ".ts":
    case ".mts":
    case ".cts":
      return "typescript";
    case ".tsx":
      return "tsx";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "javascript";
    case ".jsx":
      return "jsx";
    case ".json":
      return "json";
    case ".css":
      return "css";
    case ".html":
    case ".htm":
      return "html";
    case ".md":
    case ".mdx":
      return "markdown";
    case ".py":
      return "python";
    case ".go":
      return "go";
    case ".rs":
      return "rust";
    case ".yml":
    case ".yaml":
      return "yaml";
    case ".sh":
    case ".bash":
      return "bash";
    case ".ps1":
      return "powershell";
    case ".sql":
      return "sql";
    default:
      return "text";
  }
}
function computeFocusedDiff(oldText, newText, contextLines = 10) {
  const changes = diffLines(oldText, newText);
  const rawLines = [];
  let oldLine = 1;
  let newLine = 1;
  let added = 0;
  let removed = 0;
  for (const part of changes) {
    const split = part.value.split(/\r?\n/);
    if (split.length > 0 && split[split.length - 1] === "") {
      split.pop();
    }
    for (const lineText of split) {
      if (part.added) {
        added += 1;
        rawLines.push({
          type: "added",
          content: lineText,
          oldLineNumber: null,
          newLineNumber: newLine
        });
        newLine += 1;
      } else if (part.removed) {
        removed += 1;
        rawLines.push({
          type: "removed",
          content: lineText,
          oldLineNumber: oldLine,
          newLineNumber: null
        });
        oldLine += 1;
      } else {
        rawLines.push({
          type: "context",
          content: lineText,
          oldLineNumber: oldLine,
          newLineNumber: newLine
        });
        oldLine += 1;
        newLine += 1;
      }
    }
  }
  const windows = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    if (rawLines[i].type === "context") continue;
    const start = Math.max(0, i - contextLines);
    const end = Math.min(rawLines.length - 1, i + contextLines);
    const prev = windows[windows.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      windows.push({ start, end });
    }
  }
  const hunks = windows.map((w) => {
    const slice = rawLines.slice(w.start, w.end + 1);
    const firstOld = slice.find((l) => l.oldLineNumber !== null)?.oldLineNumber ?? 1;
    const firstNew = slice.find((l) => l.newLineNumber !== null)?.newLineNumber ?? 1;
    const oldCount = slice.filter((l) => l.oldLineNumber !== null).length;
    const newCount = slice.filter((l) => l.newLineNumber !== null).length;
    return {
      oldStart: firstOld,
      oldLines: oldCount,
      newStart: firstNew,
      newLines: newCount,
      lines: slice
    };
  });
  return { hunks, added, removed };
}
var DiffEngine = class {
  cache = /* @__PURE__ */ new Map();
  revealedPaths = /* @__PURE__ */ new Set();
  revealPath(relPath) {
    this.revealedPaths.add(relPath);
  }
  clearRevealed() {
    this.revealedPaths.clear();
  }
  async captureBaseline(workspaceRoot, relPath) {
    if (isSecretPath(relPath) && !this.revealedPaths.has(relPath)) return;
    if (this.cache.has(relPath)) return;
    const absPath = path4.join(workspaceRoot, relPath);
    try {
      const stat4 = await fs3.stat(absPath);
      if (stat4.size > MAX_DIFF_FILE_BYTES) return;
      const buf = await fs3.readFile(absPath);
      if (isBinaryBuffer(buf)) return;
      this.setCache(relPath, buf.toString("utf8"));
    } catch {
    }
  }
  setCache(relPath, content) {
    if (this.cache.has(relPath)) {
      this.cache.delete(relPath);
    } else if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== void 0) this.cache.delete(oldest);
    }
    this.cache.set(relPath, content);
  }
  async readGitHead(workspaceRoot, relPath) {
    const posixRel = relPath.replace(/\\/g, "/");
    try {
      const { stdout } = await execFileAsync("git", ["show", `HEAD:${posixRel}`], {
        cwd: workspaceRoot,
        maxBuffer: MAX_DIFF_FILE_BYTES,
        encoding: "utf8"
      });
      return stdout;
    } catch {
      return null;
    }
  }
  async getDiff(workspaceRoot, relPath, mode, state, guardedPatterns) {
    const isGuarded = isGuardedPath(relPath, guardedPatterns);
    const isSecret = isSecretPath(relPath);
    const language = detectLanguage(relPath);
    if (isSecret && !this.revealedPaths.has(relPath)) {
      return {
        relPath,
        state,
        added: 0,
        removed: 0,
        hunks: [],
        isBinary: false,
        isTooLarge: false,
        isMasked: true,
        isGuarded: true,
        language
      };
    }
    const absPath = path4.join(workspaceRoot, relPath);
    let buf;
    try {
      const stat4 = await fs3.stat(absPath);
      if (stat4.size > MAX_DIFF_FILE_BYTES) {
        return {
          relPath,
          state,
          added: 0,
          removed: 0,
          hunks: [],
          isBinary: false,
          isTooLarge: true,
          sizeBytes: stat4.size,
          isMasked: false,
          isGuarded,
          language
        };
      }
      buf = await fs3.readFile(absPath);
    } catch (err) {
      return {
        relPath,
        state,
        added: 0,
        removed: 0,
        hunks: [],
        isBinary: false,
        isTooLarge: false,
        isMasked: false,
        isGuarded,
        language,
        error: String(err)
      };
    }
    if (isBinaryBuffer(buf)) {
      return {
        relPath,
        state,
        added: 0,
        removed: 0,
        hunks: [],
        isBinary: true,
        isTooLarge: false,
        sizeBytes: buf.length,
        isMasked: false,
        isGuarded,
        language: "text"
      };
    }
    const newText = buf.toString("utf8");
    let oldText = this.cache.get(relPath);
    if (oldText === void 0) {
      const headText = await this.readGitHead(workspaceRoot, relPath);
      oldText = headText ?? "";
      if (headText !== null) {
        this.setCache(relPath, headText);
      }
    }
    const { hunks, added, removed } = computeFocusedDiff(oldText, newText, 10);
    return {
      relPath,
      state,
      added,
      removed,
      hunks,
      ...mode === "full" ? { fullContent: newText } : {},
      isBinary: false,
      isTooLarge: false,
      sizeBytes: buf.length,
      isMasked: false,
      isGuarded,
      language
    };
  }
};

// src/worker/file-actions.ts
import { execFile as execFile2 } from "node:child_process";
import path5 from "node:path";
import { promisify as promisify2 } from "node:util";
var execFileAsync2 = promisify2(execFile2);
async function openFileInOrca(orca, workspaceId, workspaceRoot, relPath) {
  if (!workspaceId || !workspaceRoot) {
    return { opened: false, error: "No active workspace" };
  }
  const absPath = path5.resolve(workspaceRoot, relPath);
  if (!isInsideWorkspace(absPath, workspaceRoot)) {
    return { opened: false, error: "Path outside workspace" };
  }
  try {
    await orca.host.call("editor.open", {
      workspaceId,
      path: absPath
    });
    return { opened: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { opened: false, error: message };
  }
}
async function revertWorkspaceFile(workspaceRoot, relPath) {
  if (!workspaceRoot) {
    return { reverted: false, error: "No active workspace" };
  }
  const absPath = path5.resolve(workspaceRoot, relPath);
  if (!isInsideWorkspace(absPath, workspaceRoot)) {
    return { reverted: false, error: "Path outside workspace" };
  }
  const posixRel = toWorkspaceRelative(absPath, workspaceRoot);
  if (!posixRel || posixRel === ".git" || posixRel.startsWith(".git/")) {
    return { reverted: false, error: "Protected git path" };
  }
  try {
    await execFileAsync2("git", ["checkout", "--", posixRel], {
      cwd: workspaceRoot,
      windowsHide: true
    });
    return { reverted: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { reverted: false, error: message };
  }
}

// src/worker/ipc-bridge.ts
var IpcBridge = class {
  constructor(deps) {
    this.deps = deps;
    this.coalesceMs = deps.coalesceMs ?? 80;
  }
  coalesceMs;
  flushTimer = null;
  pendingTreeChanged = false;
  disposables = [];
  registerHandlers() {
    const { orca, stateMachine, diffEngine, getWorkspaceInfo, getSettings, saveSettings } = this.deps;
    this.disposables.push(
      orca.panels.handle("ping", () => ({
        ok: true,
        workspaceRoot: getWorkspaceInfo().workspaceRoot
      }))
    );
    this.disposables.push(
      orca.panels.handle("getSnapshot", () => {
        const info = getWorkspaceInfo();
        return {
          workspaceRoot: info.workspaceRoot,
          workspaceName: info.workspaceName,
          branch: info.branch,
          tree: info.tree,
          statuses: stateMachine.getStatuses(),
          pinnedFiles: stateMachine.getPinnedFiles(),
          lastModifiedFile: stateMachine.getLastModifiedFile(),
          agents: this.deps.getAgents(),
          commands: this.deps.getCommands(),
          tokenMetrics: this.deps.getTokenMetrics?.() ?? {
            contextTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            totalTurns: 0
          },
          timeline: this.deps.getTimeline?.() ?? [],
          settings: getSettings()
        };
      })
    );
    this.disposables.push(
      orca.panels.handle("getFileDiff", async (input) => {
        const info = getWorkspaceInfo();
        const root = info.workspaceRoot;
        if (!root) {
          return {
            relPath: input.relPath,
            state: "idle",
            added: 0,
            removed: 0,
            hunks: [],
            isBinary: false,
            isTooLarge: false,
            isMasked: false,
            isGuarded: false,
            language: "text",
            error: "No active workspace"
          };
        }
        const entry = stateMachine.getStatuses()[input.relPath];
        return diffEngine.getDiff(
          root,
          input.relPath,
          input.mode,
          entry?.state ?? "idle",
          getSettings().guardedPaths
        );
      })
    );
    this.disposables.push(
      orca.panels.handle("revealMaskedFile", (input) => {
        diffEngine.revealPath(input.relPath);
        return { ok: true };
      })
    );
    this.disposables.push(
      orca.panels.handle("updateSettings", async (input) => {
        const updated = await saveSettings(input);
        stateMachine.updateSettings(updated);
        this.scheduleDelta(false);
        return updated;
      })
    );
    this.disposables.push(
      orca.panels.handle("clearCompletedCommands", () => {
        this.deps.clearCompletedCommands();
        this.scheduleDelta(false);
        return { ok: true };
      })
    );
    this.disposables.push(
      orca.panels.handle("killNativePopups", () => ({
        killed: this.deps.killNativePopups()
      }))
    );
    this.disposables.push(
      orca.panels.handle("testNativePopup", () => ({
        spawned: this.deps.testNativePopup()
      }))
    );
    this.disposables.push(
      orca.panels.handle("openInEditor", async (input) => {
        if (!this.deps.openInEditor) {
          return { opened: false, error: "Not supported" };
        }
        return this.deps.openInEditor(input.path);
      })
    );
    this.disposables.push(
      orca.panels.handle("revertFile", async (input) => {
        if (!this.deps.revertFile) {
          return { reverted: false, error: "Not supported" };
        }
        const res = await this.deps.revertFile(input.path);
        if (res.reverted) {
          this.scheduleDelta(true);
        }
        return res;
      })
    );
  }
  scheduleDelta(treeChanged = false) {
    if (treeChanged) this.pendingTreeChanged = true;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushNow();
    }, this.coalesceMs);
  }
  flushNow() {
    const { orca, stateMachine } = this.deps;
    const payload = {
      statuses: stateMachine.getStatuses(),
      pinnedFiles: stateMachine.getPinnedFiles(),
      lastModifiedFile: stateMachine.getLastModifiedFile(),
      agents: this.deps.getAgents(),
      commands: this.deps.getCommands(),
      tokenMetrics: this.deps.getTokenMetrics?.() ?? {
        contextTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTurns: 0
      },
      timeline: this.deps.getTimeline?.() ?? []
    };
    if (this.pendingTreeChanged) {
      payload.treeChanged = true;
      this.pendingTreeChanged = false;
    }
    orca.panels.post("state:delta", payload);
  }
  notifyWorkspaceSwitched() {
    const { orca, stateMachine, getWorkspaceInfo, getSettings } = this.deps;
    const info = getWorkspaceInfo();
    const snapshot = {
      workspaceRoot: info.workspaceRoot,
      workspaceName: info.workspaceName,
      branch: info.branch,
      tree: [],
      statuses: stateMachine.getStatuses(),
      pinnedFiles: stateMachine.getPinnedFiles(),
      lastModifiedFile: stateMachine.getLastModifiedFile(),
      agents: this.deps.getAgents(),
      commands: this.deps.getCommands(),
      tokenMetrics: this.deps.getTokenMetrics?.() ?? {
        contextTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTurns: 0
      },
      timeline: this.deps.getTimeline?.() ?? [],
      settings: getSettings()
    };
    orca.panels.post("workspace:switched", snapshot);
  }
  dispose() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables = [];
  }
};

// src/worker/native-popup-manager.ts
import { execFile as execFile3 } from "node:child_process";
import fs4 from "node:fs";
import os2 from "node:os";
import path6 from "node:path";
var globalSessionSeq = 0;
function escapePsSingleQuotes(value) {
  return value.replace(/'/g, "''");
}
function buildLabGridWtArgs(slots, windowName = "new") {
  const args = ["-w", windowName];
  slots.forEach((item, idx) => {
    const paneTarget = [
      "--title",
      item.title,
      "--suppressApplicationTitle",
      "powershell.exe",
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      item.scriptPath
    ];
    if (idx === 0) {
      args.push("--size", "145,40", "new-tab", ...paneTarget);
    } else if (idx === 1) {
      args.push(";", "split-pane", "-V", ...paneTarget);
    } else if (idx === 2) {
      args.push(";", "split-pane", "-H", ...paneTarget);
    } else if (idx === 3) {
      args.push(";", "move-focus", "left", ";", "split-pane", "-H", ...paneTarget);
    } else {
      args.push(";", "split-pane", "-V", ...paneTarget);
    }
  });
  return args;
}
function buildTrueColorHighlighterSnippet() {
  return [
    `$E = [char]27`,
    `$Q = [char]34`,
    `$SQ = [char]39`,
    `$RST = "$E[0m"`,
    `$C_CYAN = "$E[38;2;56;189;248m"`,
    `$C_YELLOW = "$E[38;2;250;204;21m"`,
    `$C_PURPLE = "$E[38;2;192;132;252m"`,
    `$C_STR = "$E[38;2;253;224;71m"`,
    `$C_GREEN = "$E[38;2;74;222;128m"`,
    `$C_RED = "$E[38;2;248;113;113m"`,
    `$C_GRAY = "$E[38;2;113;113;122m"`,
    `$C_TEXT = "$E[38;2;226;232;240m"`,
    `$BG_ADD = "$E[48;2;20;48;32m"`,
    `$BG_DEL = "$E[48;2;58;24;28m"`,
    `$kw = '\\b(?:const|let|var|function|async|await|return|import|export|from|if|else|for|while|class|def|try|catch|type|interface|new|true|false|null)\\b'`,
    `$tokenPattern = "(\\/\\/.*$|#.*$|$SQ[^$SQ]*$SQ|$Q[^$Q]*$Q|$kw|\\b\\d+(?:\\.\\d+)?\\b)"`,
    `function Write-TrueColorCode([string]$codeText, [string]$bgPrefix) {`,
    `  $parts = [regex]::Split($codeText, $tokenPattern)`,
    `  $out = $bgPrefix`,
    `  foreach ($p in $parts) {`,
    `    if (-not $p) { continue }`,
    `    if ($p -match '^(\\/\\/|#)') { $out += "$C_GRAY$p" }`,
    `    elseif ($p.StartsWith([string]$SQ) -or $p.StartsWith([string]$Q)) { $out += "$C_STR$p" }`,
    `    elseif ($p -match "^$kw$") { $out += "$C_PURPLE$p" }`,
    `    elseif ($p -match '^\\d+(\\.\\d+)?$') { $out += "$C_CYAN$p" }`,
    `    else { $out += "$C_TEXT$p" }`,
    `  }`,
    `  Write-Host "$out$RST"`,
    `}`
  ].join("\n");
}
function buildPersistentPaneScript(params) {
  const slotNum = params.slot + 1;
  const safeQueue = escapePsSingleQuotes(params.queueFilePath);
  const safePid = escapePsSingleQuotes(params.pidFilePath);
  const safeExit = escapePsSingleQuotes(params.exitSignalPath);
  return [
    `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`,
    `try { [System.IO.File]::WriteAllText('${safePid}', "$PID") } catch {}`,
    buildTrueColorHighlighterSnippet(),
    `function Draw-LabHeader([string]$titleText, [string]$subText, [string]$badgeColor, [string]$badgeText) {`,
    `  Clear-Host`,
    `  $H = [string][char]0x2500`,
    `  $V = [string][char]0x2502`,
    `  $TL = [string][char]0x256D`,
    `  $TR = [string][char]0x256E`,
    `  $BL = [string][char]0x2570`,
    `  $BR = [string][char]0x256F`,
    `  $bar = $H * 58`,
    `  Write-Host "$C_CYAN$TL$bar$TR$RST"`,
    `  Write-Host "$C_CYAN$V$RST \${badgeColor}[$badgeText]$RST \${C_YELLOW}$titleText$C_GRAY  [BAY 0${slotNum}/0${params.maxSlots}]$RST"`,
    `  Write-Host "$C_CYAN$V$RST $C_PURPLE$subText$RST"`,
    `  Write-Host "$C_CYAN$BL$bar$BR$RST"`,
    `  Write-Host ""`,
    `}`,
    `Draw-LabHeader "ANTIGRAVITY LAB MONITOR" "Awaiting agent stream..." $C_GRAY "STANDBY"`,
    `$cursorLine = 0`,
    `while ($true) {`,
    `  if (Test-Path -LiteralPath '${safeExit}') {`,
    `    try { Remove-Item -LiteralPath '${safePid}' -Force -ErrorAction SilentlyContinue } catch {}`,
    `    exit 0`,
    `  }`,
    `  if (Test-Path -LiteralPath '${safeQueue}') {`,
    `    $rawLines = @()`,
    `    try { $rawLines = [System.IO.File]::ReadAllLines('${safeQueue}') } catch {}`,
    `    while ($cursorLine -lt $rawLines.Count) {`,
    `      if (Test-Path -LiteralPath '${safeExit}') {`,
    `        try { Remove-Item -LiteralPath '${safePid}' -Force -ErrorAction SilentlyContinue } catch {}`,
    `        exit 0`,
    `      }`,
    `      $jsonLine = $rawLines[$cursorLine]`,
    `      $cursorLine += 1`,
    `      if (-not $jsonLine -or -not $jsonLine.Trim()) { continue }`,
    `      try { $frame = $jsonLine | ConvertFrom-Json } catch { continue }`,
    `      $badgeCol = if ($frame.color -eq 'Red') { $C_RED } else { $C_GREEN }`,
    `      Draw-LabHeader ([string]$frame.title) ([string]$frame.subtitle) $badgeCol "LIVE"`,
    `      foreach ($l in $frame.lines) {`,
    `        $s = [string]$l`,
    `        $t = Get-Date -Format 'HH:mm:ss.fff'`,
    `        if ($s.StartsWith('- ')) {`,
    `          Write-Host "\${C_GRAY}[$t] $BG_DEL$C_RED$s$RST"`,
    `        } elseif ($s.StartsWith('[SECURITY]') -or $s.StartsWith('[REDACTED]')) {`,
    `          Write-Host "\${C_GRAY}[$t] $BG_DEL$C_RED$s$RST"`,
    `        } elseif ($s.StartsWith('[AGENT:') -or $s.StartsWith('[SUBAGENT]')) {`,
    `          Write-Host "\${C_GRAY}[$t] $C_CYAN$s$RST"`,
    `        } elseif ($s.StartsWith('[DONE]') -or $s.StartsWith('[TEST]')) {`,
    `          Write-Host "\${C_GRAY}[$t] $C_GREEN$s$RST"`,
    `        } elseif ($s.StartsWith('+ ')) {`,
    `          Write-Host "\${C_GRAY}[$t] $BG_ADD$C_GREEN+ $RST" -NoNewline`,
    `          Write-TrueColorCode $s.Substring(2) $BG_ADD`,
    `        } else {`,
    `          Write-Host "\${C_GRAY}[$t] $RST" -NoNewline`,
    `          Write-TrueColorCode $s ""`,
    `        }`,
    `        Start-Sleep -Milliseconds 45`,
    `      }`,
    `      Write-Host ""`,
    `      Write-Host "\${C_GREEN}[####################] 100% DONE $([char]0x00B7) READY FOR NEXT$RST"`,
    `      Write-Host "\${C_GRAY}[ANTIGRAVITY] Idle auto-close armed...$RST"`,
    `    }`,
    `  }`,
    `  Start-Sleep -Milliseconds 200`,
    `}`
  ].join("\n");
}
function defaultLaunchLab(slots, onDone, windowName = "new") {
  const wtArgs = buildLabGridWtArgs(slots, windowName);
  execFile3("wt.exe", wtArgs, { windowsHide: true }, (err) => {
    if (!err) {
      onDone(true);
      return;
    }
    const primary = slots[0];
    if (!primary) {
      onDone(false);
      return;
    }
    const launcherCmd = `Start-Process powershell.exe -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','${escapePsSingleQuotes(primary.scriptPath)}' -WindowStyle Normal`;
    execFile3(
      "powershell.exe",
      ["-NoProfile", "-WindowStyle", "Hidden", "-Command", launcherCmd],
      { windowsHide: true },
      (fbErr) => {
        onDone(!fbErr);
      }
    );
  });
}
var NativePopupManager = class {
  enabled;
  maxWindows;
  idleCloseMs;
  tempRoot;
  launchLabFn;
  onError;
  sessionDir = null;
  windowName = "new";
  labLaunched = false;
  labLaunchedAt = 0;
  nextSlot = 0;
  idleCloseTimer = null;
  constructor(options = {}) {
    this.enabled = options.enabled ?? true;
    this.maxWindows = Math.max(1, Math.min(4, options.maxWindows ?? 4));
    this.idleCloseMs = Math.max(1e3, (options.holdSeconds ?? 12) * 1e3);
    this.tempRoot = options.tempRoot ?? os2.tmpdir();
    this.launchLabFn = options.launchLabFn ?? defaultLaunchLab;
    this.onError = options.onError;
  }
  updateConfig(enabled, maxWindows) {
    this.enabled = enabled;
    if (typeof maxWindows === "number" && Number.isFinite(maxWindows)) {
      this.maxWindows = Math.max(1, Math.min(4, maxWindows));
    }
    if (!enabled) {
      this.killAll();
    }
  }
  getActiveCount() {
    return this.isLabAlive() ? this.maxWindows : 0;
  }
  getSessionDir() {
    return this.sessionDir;
  }
  isLabAlive() {
    if (!this.labLaunched || !this.sessionDir) return false;
    if (Date.now() - this.labLaunchedAt < 4e3) return true;
    for (let s = 0; s < this.maxWindows; s += 1) {
      const pidFile = path6.join(this.sessionDir, `pane-${s}.pid`);
      try {
        const raw = fs4.readFileSync(pidFile, "utf8").trim();
        const pid = Number.parseInt(raw, 10);
        if (Number.isFinite(pid) && pid > 0) {
          process.kill(pid, 0);
          return true;
        }
      } catch {
      }
    }
    return false;
  }
  cleanupStaleLabSessions() {
    try {
      const now = Date.now();
      for (const entry of fs4.readdirSync(this.tempRoot)) {
        if (!entry.startsWith("ag-live-lab-")) continue;
        const fullDir = path6.join(this.tempRoot, entry);
        if (fullDir === this.sessionDir) continue;
        const sig = path6.join(fullDir, "exit.signal");
        try {
          if (!fs4.existsSync(sig)) {
            fs4.writeFileSync(sig, "EXIT\n", "utf8");
          }
          const stat4 = fs4.statSync(fullDir);
          if (now - stat4.mtimeMs > 5 * 60 * 1e3) {
            fs4.rmSync(fullDir, { recursive: true, force: true });
          }
        } catch {
        }
      }
    } catch {
    }
  }
  scheduleIdleClose() {
    if (this.idleCloseTimer) {
      clearTimeout(this.idleCloseTimer);
    }
    this.idleCloseTimer = setTimeout(() => {
      this.idleCloseTimer = null;
      this.killAll();
    }, this.idleCloseMs);
    this.idleCloseTimer.unref?.();
  }
  ensureLabSession() {
    if (!this.enabled) return false;
    if (this.isLabAlive()) return true;
    this.cleanupStaleLabSessions();
    globalSessionSeq += 1;
    const dir = path6.join(this.tempRoot, `ag-live-lab-${process.pid}-${globalSessionSeq}`);
    fs4.mkdirSync(dir, { recursive: true });
    this.sessionDir = dir;
    this.windowName = `ag-lab-${process.pid}-${globalSessionSeq}`;
    this.nextSlot = 0;
    const exitSignalPath = path6.join(dir, "exit.signal");
    const slots = [];
    for (let s = 0; s < this.maxWindows; s += 1) {
      const queueFilePath = path6.join(dir, `slot-${s}.jsonl`);
      const pidFilePath = path6.join(dir, `pane-${s}.pid`);
      const scriptPath = path6.join(dir, `pane-${s}.ps1`);
      fs4.writeFileSync(queueFilePath, "", "utf8");
      const script = buildPersistentPaneScript({
        slot: s,
        maxSlots: this.maxWindows,
        queueFilePath,
        pidFilePath,
        exitSignalPath
      });
      fs4.writeFileSync(scriptPath, script, "utf8");
      slots.push({
        slot: s,
        title: `[LAB ${s + 1}/${this.maxWindows}] Antigravity`,
        scriptPath
      });
    }
    this.labLaunched = true;
    this.labLaunchedAt = Date.now();
    try {
      this.launchLabFn(
        slots,
        (ok) => {
          if (!ok) {
            this.labLaunched = false;
            this.onError?.("Failed to launch Persistent 2x2 Lab Grid");
          }
        },
        this.windowName
      );
      return true;
    } catch (err) {
      this.labLaunched = false;
      this.onError?.(`ensureLabSession threw: ${String(err)}`);
      return false;
    }
  }
  enqueueFrame(frame) {
    if (!this.ensureLabSession() || !this.sessionDir) return false;
    const slot = this.nextSlot % this.maxWindows;
    this.nextSlot = (slot + 1) % this.maxWindows;
    const queueFilePath = path6.join(this.sessionDir, `slot-${slot}.jsonl`);
    const safeFrame = {
      title: frame.title.slice(0, 100),
      subtitle: frame.subtitle.slice(0, 90),
      color: frame.color,
      lines: frame.lines.slice(0, 38).map((l) => l.replace(/[\r\n]+/g, " ").slice(0, 200))
    };
    try {
      fs4.appendFileSync(queueFilePath, `${JSON.stringify(safeFrame)}
`, "utf8");
      this.scheduleIdleClose();
      return true;
    } catch (err) {
      this.onError?.(`enqueueFrame failed: ${String(err)}`);
      return false;
    }
  }
  spawnCodePopup(params) {
    const role = params.agentRole ?? "Main Agent";
    const modelTag = params.agentModel ? ` \xB7 ${params.agentModel}` : "";
    const safeLines = params.isSecret ? [
      `[SECURITY] Guarded secret file: ${params.relPath}`,
      `[REDACTED] Content hidden for safety`
    ] : [
      `[AGENT:${role}${modelTag}] Modifying ${params.relPath}`,
      ...params.lines.slice(0, 35),
      `[DONE] ${params.relPath} updated.`
    ];
    const color = params.isSecret || params.isGuarded ? "Red" : "Green";
    return this.enqueueFrame({
      title: `[CODE] ${params.relPath}`,
      subtitle: `${role}${modelTag}`,
      color,
      lines: safeLines
    });
  }
  focusLabWindow() {
    if (this.launchLabFn !== defaultLaunchLab) return;
    execFile3("wt.exe", ["-w", this.windowName, "focus-tab", "-t", "0"], { windowsHide: true }, () => {
    });
  }
  spawnTestPopup() {
    const wasAlive = this.isLabAlive();
    const bay = this.nextSlot % this.maxWindows + 1;
    const ok = this.enqueueFrame({
      title: `[CODE] lab/bay-0${bay}.ts`,
      subtitle: "Main Agent \xB7 gemini-4-neon-medium",
      color: "Green",
      lines: [
        `[AGENT:Main Agent \xB7 gemini-4-neon-medium] Streaming bay-0${bay}.ts`,
        `- const mode = 'popup-spam';`,
        `+ import { LabGrid } from './lab-grid';`,
        `+ export function monitorBay(id = ${bay}) {`,
        `+   return { bay: id, status: "LIVE", exitCode: 0 };`,
        `+ }`,
        `[DONE] lab/bay-0${bay}.ts updated.`
      ]
    });
    if (ok && wasAlive) {
      this.focusLabWindow();
    }
    return ok;
  }
  closeLabTerminalWindow() {
    if (this.launchLabFn !== defaultLaunchLab) return;
    const cmd = "Get-Process WindowsTerminal -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -match '\\[LAB \\d+/\\d+\\] Antigravity' } | ForEach-Object { $_.CloseMainWindow() | Out-Null }";
    execFile3(
      "powershell.exe",
      ["-NoProfile", "-WindowStyle", "Hidden", "-Command", cmd],
      { windowsHide: true },
      () => {
      }
    );
  }
  killAll() {
    if (this.idleCloseTimer) {
      clearTimeout(this.idleCloseTimer);
      this.idleCloseTimer = null;
    }
    if (!this.sessionDir) return 0;
    const dir = this.sessionDir;
    const count = this.labLaunched ? this.maxWindows : 0;
    try {
      fs4.writeFileSync(path6.join(dir, "exit.signal"), "EXIT\n", "utf8");
    } catch {
    }
    this.labLaunched = false;
    this.sessionDir = null;
    this.nextSlot = 0;
    const closeWinTimer = setTimeout(() => {
      this.closeLabTerminalWindow();
    }, 350);
    closeWinTimer.unref?.();
    const cleanupTimer = setTimeout(() => {
      try {
        fs4.rmSync(dir, { recursive: true, force: true });
      } catch {
      }
    }, 1500);
    cleanupTimer.unref?.();
    return count;
  }
};

// src/worker/state-machine.ts
var PRIORITY = {
  creating: 4,
  writing: 3,
  reading: 2,
  recently_modified: 1,
  idle: 0
};
var FileStateMachine = class {
  minDisplayMs;
  readDisplayMs;
  decayMs;
  safetyTimeoutMs;
  maxPinned;
  settings;
  entries = /* @__PURE__ */ new Map();
  timers = /* @__PURE__ */ new Map();
  lastModifiedFile = null;
  onChange;
  constructor(options = {}) {
    this.minDisplayMs = options.minDisplayMs ?? 1200;
    this.readDisplayMs = options.readDisplayMs ?? 6e3;
    this.decayMs = options.decayMs ?? 3e3;
    this.safetyTimeoutMs = options.safetyTimeoutMs ?? 15e3;
    this.maxPinned = options.maxPinned ?? 8;
    this.settings = options.settings ?? { ...DEFAULT_PLUGIN_SETTINGS };
    this.onChange = options.onChange;
  }
  updateSettings(next) {
    this.settings = next;
    const changed = [];
    for (const [relPath, entry] of this.entries) {
      const isGuarded = isGuardedPath(relPath, next.guardedPaths);
      if (entry.isGuarded !== isGuarded) {
        entry.isGuarded = isGuarded;
        changed.push(relPath);
      }
    }
    if (changed.length > 0) this.onChange?.(changed);
  }
  applyEvent(ev) {
    const relPath = ev.relPath;
    const now = ev.timestamp || Date.now();
    const existing = this.entries.get(relPath);
    const entry = existing ?? {
      relPath,
      state: "idle",
      isGuarded: isGuardedPath(relPath, this.settings.guardedPaths),
      isSecret: isSecretPath(relPath),
      lastToolName: ev.toolName,
      lastSource: ev.source,
      updatedAt: now,
      startedAt: now
    };
    entry.lastToolName = ev.toolName;
    entry.lastSource = ev.source;
    entry.updatedAt = now;
    entry.isGuarded = isGuardedPath(relPath, this.settings.guardedPaths);
    entry.isSecret = isSecretPath(relPath);
    if (ev.agentId !== void 0) entry.agentId = ev.agentId;
    if (ev.agentRole !== void 0) entry.agentRole = ev.agentRole;
    if (ev.agentModel !== void 0) entry.agentModel = ev.agentModel;
    if (ev.agentColor !== void 0) entry.agentColor = ev.agentColor;
    if (ev.kind === "tool_start") {
      this.clearTimers(relPath);
      entry.state = ev.action;
      entry.startedAt = now;
      this.entries.set(relPath, entry);
      if (ev.action === "writing" || ev.action === "creating") {
        this.lastModifiedFile = relPath;
      }
      this.scheduleSafetyTimeout(relPath);
      this.onChange?.([relPath]);
      return;
    }
    if (ev.kind === "tool_end") {
      const elapsed = now - entry.startedAt;
      const isMutating = ev.action === "writing" || ev.action === "creating";
      if (isMutating) {
        this.lastModifiedFile = relPath;
      }
      if (entry.state === "idle") {
        entry.state = ev.action;
        entry.startedAt = now;
        this.entries.set(relPath, entry);
        this.onChange?.([relPath]);
      }
      const targetDisplayMs = isMutating ? this.minDisplayMs : this.readDisplayMs;
      const remainingMin = Math.max(0, targetDisplayMs - elapsed);
      this.clearTimers(relPath);
      const t = this.getOrCreateTimers(relPath);
      t.decayTimer = setTimeout(() => {
        if (isMutating) {
          this.transitionTo(relPath, "recently_modified");
          this.scheduleIdleAfterDecay(relPath);
        } else {
          this.transitionTo(relPath, "idle");
        }
      }, remainingMin);
      this.scheduleSafetyTimeout(relPath);
      return;
    }
    if (ev.kind === "fs_change") {
      this.lastModifiedFile = relPath;
      if ((entry.state === "writing" || entry.state === "creating") && now - entry.startedAt < this.minDisplayMs) {
        return;
      }
      this.clearTimers(relPath);
      entry.state = ev.action === "creating" ? "creating" : "recently_modified";
      if (entry.state === "creating") {
        entry.startedAt = now;
        this.entries.set(relPath, entry);
        const t = this.getOrCreateTimers(relPath);
        t.decayTimer = setTimeout(() => {
          this.transitionTo(relPath, "recently_modified");
          this.scheduleIdleAfterDecay(relPath);
        }, this.minDisplayMs);
      } else {
        this.entries.set(relPath, entry);
        this.scheduleIdleAfterDecay(relPath);
      }
      this.scheduleSafetyTimeout(relPath);
      this.onChange?.([relPath]);
    }
  }
  transitionTo(relPath, nextState) {
    const entry = this.entries.get(relPath);
    if (!entry) return;
    entry.state = nextState;
    entry.updatedAt = Date.now();
    if (nextState === "idle") {
      this.clearTimers(relPath);
    }
    this.onChange?.([relPath]);
  }
  scheduleIdleAfterDecay(relPath) {
    const t = this.getOrCreateTimers(relPath);
    if (t.idleTimer) clearTimeout(t.idleTimer);
    t.idleTimer = setTimeout(() => {
      this.transitionTo(relPath, "idle");
    }, this.decayMs);
  }
  scheduleSafetyTimeout(relPath) {
    const t = this.getOrCreateTimers(relPath);
    if (t.safetyTimer) clearTimeout(t.safetyTimer);
    t.safetyTimer = setTimeout(() => {
      this.transitionTo(relPath, "idle");
    }, this.safetyTimeoutMs);
  }
  getOrCreateTimers(relPath) {
    let t = this.timers.get(relPath);
    if (!t) {
      t = {};
      this.timers.set(relPath, t);
    }
    return t;
  }
  clearTimers(relPath) {
    const t = this.timers.get(relPath);
    if (!t) return;
    if (t.decayTimer) clearTimeout(t.decayTimer);
    if (t.safetyTimer) clearTimeout(t.safetyTimer);
    if (t.idleTimer) clearTimeout(t.idleTimer);
    this.timers.delete(relPath);
  }
  getStatuses() {
    const out = {};
    for (const [k, v] of this.entries) {
      if (v.state !== "idle") {
        out[k] = { ...v };
      }
    }
    return out;
  }
  getPinnedFiles() {
    return Array.from(this.entries.values()).filter((e) => e.state !== "idle").sort((a, b) => {
      const pDiff = PRIORITY[b.state] - PRIORITY[a.state];
      if (pDiff !== 0) return pDiff;
      return b.updatedAt - a.updatedAt;
    }).slice(0, this.maxPinned).map((e) => ({ ...e }));
  }
  getLastModifiedFile() {
    return this.lastModifiedFile;
  }
  reset() {
    for (const relPath of Array.from(this.timers.keys())) {
      this.clearTimers(relPath);
    }
    this.entries.clear();
    this.lastModifiedFile = null;
  }
  dispose() {
    this.reset();
  }
};

// src/worker/status-notifier.ts
var STATUS_ITEM_ID = "live-status";
var MAX_STATUS_TEXT_LEN = 64;
var MAX_TOOLTIP_LEN = 256;
function formatCompactTokens(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}
function truncateText(text, maxLen) {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 3)}...`;
}
var StatusBarUpdater = class {
  constructor(orca, debounceMs = 500) {
    this.orca = orca;
    this.debounceMs = debounceMs;
  }
  timer = null;
  lastPayloadKey = "";
  schedule(agents, metrics, activeFile) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush(agents, metrics, activeFile);
    }, this.debounceMs);
  }
  async flush(agents, metrics, activeFile) {
    const working = agents.filter((a) => a.status === "working");
    const workingCount = working.length;
    const ctxLabel = formatCompactTokens(metrics.contextTokens);
    let rawText = "Antigravity Idle";
    let tone = "neutral";
    if (workingCount > 0) {
      tone = "accent";
      const filePart = activeFile ? ` \xB7 ${activeFile.split("/").pop() ?? activeFile}` : "";
      rawText = metrics.contextTokens > 0 ? `${workingCount} working \xB7 ${ctxLabel} ctx${filePart}` : `${workingCount} working${filePart}`;
    } else if (metrics.totalTurns > 0 || metrics.contextTokens > 0) {
      rawText = `Idle \xB7 ${ctxLabel} ctx \xB7 ${metrics.totalTurns}t`;
    }
    const text = truncateText(rawText, MAX_STATUS_TEXT_LEN);
    const workingNames = working.map((a) => a.role).join(", ") || "None";
    const tooltip = truncateText(
      `Working: ${workingNames} | Context: ${metrics.contextTokens.toLocaleString()} | Cache: ${metrics.cacheReadTokens.toLocaleString()} | Output: ${metrics.outputTokens.toLocaleString()}`,
      MAX_TOOLTIP_LEN
    );
    const payloadKey = `${tone}|${text}|${tooltip}`;
    if (payloadKey === this.lastPayloadKey) return;
    this.lastPayloadKey = payloadKey;
    try {
      await this.orca.host.call("statusBar.update", {
        id: STATUS_ITEM_ID,
        text,
        icon: "activity",
        tone,
        tooltip,
        visible: true
      });
    } catch {
    }
  }
  dispose() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
};
var SmartNotifier = class {
  constructor(orca, cooldownMs = 1e4, minRunDurationMs = 2e4) {
    this.orca = orca;
    this.cooldownMs = cooldownMs;
    this.minRunDurationMs = minRunDurationMs;
  }
  lastGuardedAt = /* @__PURE__ */ new Map();
  workingStartedAt = null;
  lastStatusNotifyAt = null;
  async notifyGuardedPath(relPath, agentRole, now = Date.now()) {
    const prev = this.lastGuardedAt.get(relPath);
    if (prev !== void 0 && now - prev < this.cooldownMs) return false;
    this.lastGuardedAt.set(relPath, now);
    const prefix = agentRole ? `[${agentRole}] ` : "";
    try {
      await this.orca.host.call("notifications.show", {
        title: "Guarded Path Touched",
        body: `${prefix}${relPath}`
      });
      return true;
    } catch {
      return false;
    }
  }
  async onAgentStatusChanged(state, agentName, now = Date.now()) {
    if (state === "working") {
      if (this.workingStartedAt === null) {
        this.workingStartedAt = now;
      }
      return false;
    }
    const startedAt = this.workingStartedAt;
    if (state === "done") {
      this.workingStartedAt = null;
      if (startedAt === null || now - startedAt < this.minRunDurationMs) {
        return false;
      }
    } else if (state === "blocked") {
      this.workingStartedAt = null;
    } else {
      return false;
    }
    if (this.lastStatusNotifyAt !== null && now - this.lastStatusNotifyAt < this.cooldownMs) {
      return false;
    }
    this.lastStatusNotifyAt = now;
    const elapsedSec = startedAt !== null ? Math.round((now - startedAt) / 1e3) : 0;
    const label = agentName ? `${agentName} ` : "Agent ";
    const title = state === "blocked" ? "Antigravity Blocked" : "Antigravity Finished";
    const body = state === "blocked" ? `${label}needs input or approval.` : `${label}completed after ${elapsedSec}s.`;
    try {
      await this.orca.host.call("notifications.show", { title, body });
      return true;
    } catch {
      return false;
    }
  }
};

// src/worker/subagent-registry.ts
var MAIN_COLOR = "#f59e0b";
var SUBAGENT_PALETTE = [
  "#a855f7",
  // Purple
  "#06b6d4",
  // Cyan
  "#ec4899",
  // Pink
  "#10b981",
  // Emerald
  "#6366f1",
  // Indigo
  "#f97316"
  // Orange
];
var UUID_REGEX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
var MAX_TIMELINE_EVENTS = 50;
var SubagentRegistry = class {
  constructor(idleTimeoutMs = 8e3, onChange) {
    this.idleTimeoutMs = idleTimeoutMs;
    this.onChange = onChange;
  }
  agents = /* @__PURE__ */ new Map();
  pendingInvokes = [];
  idleTimers = /* @__PURE__ */ new Map();
  seenSteps = /* @__PURE__ */ new Set();
  touchedFilesByAgent = /* @__PURE__ */ new Map();
  timeline = [];
  mainConvId = null;
  subagentCounter = 0;
  timelineCounter = 0;
  ensureAgent(convId, isMainHint = false) {
    const existing = this.agents.get(convId);
    if (existing) return existing;
    const now = Date.now();
    const recentPendingIdx = !isMainHint ? this.pendingInvokes.findIndex((p) => p.parentConvId !== convId && now - p.createdAt <= 3e3) : -1;
    let isMain = isMainHint;
    if (!this.mainConvId && recentPendingIdx === -1) {
      isMain = true;
      this.mainConvId = convId;
    }
    let role = isMain ? "Main Agent" : `Subagent #${++this.subagentCounter}`;
    let typeName = isMain ? "main" : "subagent";
    let model;
    if (recentPendingIdx !== -1) {
      const [pending] = this.pendingInvokes.splice(recentPendingIdx, 1);
      role = pending.role || role;
      typeName = pending.typeName || typeName;
      model = pending.model;
      isMain = false;
    }
    const color = isMain ? MAIN_COLOR : SUBAGENT_PALETTE[(this.subagentCounter - 1) % SUBAGENT_PALETTE.length];
    const info = {
      id: convId,
      role,
      typeName,
      ...model ? { model } : {},
      color,
      isMain,
      status: "idle",
      lastActivityAt: now,
      startedAt: now,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      turns: 0,
      filesTouched: 0
    };
    this.agents.set(convId, info);
    return info;
  }
  registerPendingInvoke(parentConvId, role, typeName, model) {
    this.ensureAgent(parentConvId, this.mainConvId === null);
    this.pendingInvokes.push({
      parentConvId,
      role: role || "Subagent",
      typeName: typeName || "subagent",
      ...model ? { model } : {},
      createdAt: Date.now()
    });
  }
  bindFromGenericOutput(parentConvId, content) {
    if (this.pendingInvokes.length === 0) return null;
    const match = content.match(UUID_REGEX);
    if (!match) return null;
    const targetConvId = match[0];
    if (targetConvId === parentConvId) return null;
    const idx = this.pendingInvokes.findIndex((p) => p.parentConvId === parentConvId);
    if (idx === -1) return null;
    const [pending] = this.pendingInvokes.splice(idx, 1);
    const existing = this.agents.get(targetConvId);
    if (existing) {
      existing.role = pending.role || existing.role;
      existing.typeName = pending.typeName || existing.typeName;
      if (pending.model && !existing.model) existing.model = pending.model;
      existing.isMain = false;
      this.onChange?.();
      return existing;
    }
    this.subagentCounter += 1;
    const now = Date.now();
    const info = {
      id: targetConvId,
      role: pending.role || `Subagent #${this.subagentCounter}`,
      typeName: pending.typeName || "subagent",
      ...pending.model ? { model: pending.model } : {},
      color: SUBAGENT_PALETTE[(this.subagentCounter - 1) % SUBAGENT_PALETTE.length],
      isMain: false,
      status: "working",
      lastActivityAt: now,
      startedAt: now,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      turns: 0,
      filesTouched: 0
    };
    this.agents.set(targetConvId, info);
    this.scheduleIdle(targetConvId);
    this.recordTimelineEvent({
      timestamp: now,
      agentId: info.id,
      agentRole: info.role,
      agentColor: info.color,
      kind: "status",
      title: `Spawned ${info.role}`,
      ...info.model ? { detail: info.model } : {}
    });
    this.onChange?.();
    return info;
  }
  touchAgent(convId, model) {
    const info = this.ensureAgent(convId);
    info.status = "working";
    info.lastActivityAt = Date.now();
    if (model) {
      info.model = model;
    }
    this.scheduleIdle(convId);
    return info;
  }
  recordTurnMetrics(convId, opts) {
    const info = this.touchAgent(convId, opts.model);
    if (typeof opts.thinking === "string") {
      const cleaned = opts.thinking.replace(/\s+/g, " ").trim();
      if (cleaned) {
        info.lastThinking = cleaned.length > 120 ? `${cleaned.slice(0, 117)}...` : cleaned;
      }
    }
    if (typeof opts.stepIndex === "number") {
      const stepKey = `${convId}:${opts.stepIndex}`;
      if (this.seenSteps.has(stepKey)) {
        return info;
      }
      this.seenSteps.add(stepKey);
    }
    const hasTokenData = typeof opts.inputTokens === "number" || typeof opts.cacheReadTokens === "number" || typeof opts.outputTokens === "number";
    if (hasTokenData) {
      info.turns += 1;
      if (typeof opts.inputTokens === "number" && opts.inputTokens >= 0) {
        info.inputTokens = opts.inputTokens;
      }
      if (typeof opts.cacheReadTokens === "number" && opts.cacheReadTokens >= 0) {
        info.cacheReadTokens += opts.cacheReadTokens;
      }
      if (typeof opts.outputTokens === "number" && opts.outputTokens >= 0) {
        info.outputTokens += opts.outputTokens;
      }
    }
    if (info.lastThinking) {
      this.recordTimelineEvent({
        timestamp: Date.now(),
        agentId: info.id,
        agentRole: info.role,
        agentColor: info.color,
        kind: "thinking",
        title: info.lastThinking
      });
    }
    this.onChange?.();
    return info;
  }
  recordFileTouch(convId, relPath, verb = "Modified") {
    const info = this.ensureAgent(convId);
    let set = this.touchedFilesByAgent.get(convId);
    if (!set) {
      set = /* @__PURE__ */ new Set();
      this.touchedFilesByAgent.set(convId, set);
    }
    set.add(relPath);
    info.filesTouched = set.size;
    this.recordTimelineEvent({
      timestamp: Date.now(),
      agentId: info.id,
      agentRole: info.role,
      agentColor: info.color,
      kind: "file",
      title: `${verb} ${relPath}`
    });
  }
  recordTimelineEvent(ev) {
    this.timelineCounter += 1;
    const item = {
      id: `tl-${this.timelineCounter}`,
      timestamp: ev.timestamp,
      agentId: ev.agentId,
      agentRole: ev.agentRole,
      agentColor: ev.agentColor,
      kind: ev.kind,
      title: ev.title,
      ...ev.detail ? { detail: ev.detail } : {}
    };
    this.timeline.unshift(item);
    if (this.timeline.length > MAX_TIMELINE_EVENTS) {
      this.timeline.length = MAX_TIMELINE_EVENTS;
    }
  }
  getTokenMetrics() {
    let contextTokens = 0;
    let cacheReadTokens = 0;
    let outputTokens = 0;
    let totalTurns = 0;
    const main = this.mainConvId ? this.agents.get(this.mainConvId) : void 0;
    if (main) {
      contextTokens = main.inputTokens;
    }
    let latestInput = 0;
    let latestActivity = -1;
    for (const a of this.agents.values()) {
      cacheReadTokens += a.cacheReadTokens;
      outputTokens += a.outputTokens;
      totalTurns += a.turns;
      if (a.lastActivityAt > latestActivity && a.inputTokens > 0) {
        latestActivity = a.lastActivityAt;
        latestInput = a.inputTokens;
      }
    }
    if (!main) {
      contextTokens = latestInput;
    }
    return {
      contextTokens,
      cacheReadTokens,
      outputTokens,
      totalTurns
    };
  }
  getTimeline() {
    return this.timeline.map((t) => ({ ...t }));
  }
  scheduleIdle(convId) {
    const prev = this.idleTimers.get(convId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.idleTimers.delete(convId);
      const entry = this.agents.get(convId);
      if (entry && entry.status !== "idle") {
        entry.status = "idle";
        this.onChange?.();
      }
    }, this.idleTimeoutMs);
    this.idleTimers.set(convId, timer);
  }
  getAgents() {
    return Array.from(this.agents.values()).map((a) => ({ ...a })).sort((a, b) => {
      if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
      return b.lastActivityAt - a.lastActivityAt;
    });
  }
  reset() {
    for (const t of this.idleTimers.values()) clearTimeout(t);
    this.idleTimers.clear();
    this.agents.clear();
    this.pendingInvokes.length = 0;
    this.seenSteps.clear();
    this.touchedFilesByAgent.clear();
    this.timeline.length = 0;
    this.mainConvId = null;
    this.subagentCounter = 0;
    this.timelineCounter = 0;
  }
  dispose() {
    this.reset();
  }
};

// src/worker/workspace-tree.ts
import fs5 from "node:fs/promises";
import path7 from "node:path";
var IGNORED_NAMES = /* @__PURE__ */ new Set([
  ".git",
  "node_modules",
  "dist",
  ".next",
  ".orca",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache"
]);
var MAX_SCAN_DEPTH = 12;
async function scanDir(dirPath, relBase, depth) {
  if (depth > MAX_SCAN_DEPTH) return [];
  let entries;
  try {
    entries = await fs5.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirs = [];
  const files = [];
  for (const entry of entries) {
    if (IGNORED_NAMES.has(entry.name)) continue;
    const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      const children = await scanDir(path7.join(dirPath, entry.name), relPath, depth + 1);
      dirs.push({
        name: entry.name,
        relPath,
        kind: "dir",
        depth,
        children
      });
    } else if (entry.isFile()) {
      files.push({
        name: entry.name,
        relPath,
        kind: "file",
        depth
      });
    }
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));
  return [...dirs, ...files];
}
async function buildWorkspaceTree(workspaceRoot) {
  if (!workspaceRoot) return [];
  return scanDir(workspaceRoot, "", 0);
}

// src/worker/index.ts
var SETTINGS_STORAGE_KEY = "antigravity-live-explorer.settings";
var cleanupFn = null;
async function activate(orca) {
  let workspaceId = null;
  let workspaceRoot = null;
  let workspaceName = null;
  let branch = null;
  let tree = [];
  let settings = { ...DEFAULT_PLUGIN_SETTINGS };
  let treeRefreshTimer = null;
  try {
    const saved = await orca.storage.get(SETTINGS_STORAGE_KEY);
    if (saved && typeof saved === "object" && !Array.isArray(saved)) {
      const obj = saved;
      if (Array.isArray(obj.guardedPaths)) {
        settings.guardedPaths = obj.guardedPaths.filter(
          (x) => typeof x === "string"
        );
      }
      if (typeof obj.autoExpandActiveFolders === "boolean") {
        settings.autoExpandActiveFolders = obj.autoExpandActiveFolders;
      }
      if (typeof obj.nativePopupsEnabled === "boolean") {
        settings.nativePopupsEnabled = obj.nativePopupsEnabled;
      }
      if (typeof obj.maxNativePopups === "number") {
        settings.maxNativePopups = obj.maxNativePopups;
      }
    }
  } catch {
  }
  const diffEngine = new DiffEngine();
  const statusBarUpdater = new StatusBarUpdater(orca);
  const smartNotifier = new SmartNotifier(orca);
  let ipcBridge = null;
  const lastPopupAt = /* @__PURE__ */ new Map();
  const popupManager = new NativePopupManager({
    enabled: settings.nativePopupsEnabled,
    maxWindows: settings.maxNativePopups,
    onError: (msg) => orca.log(`[antigravity-live-explorer] Popup: ${msg}`)
  });
  const subagentRegistry = new SubagentRegistry(8e3, () => {
    ipcBridge?.scheduleDelta(false);
    syncStatusBar();
  });
  const commandStore = new CommandStore(3e4, () => {
    ipcBridge?.scheduleDelta(false);
  });
  const stateMachine = new FileStateMachine({
    settings,
    onChange: () => {
      ipcBridge?.scheduleDelta(false);
      syncStatusBar();
    }
  });
  function syncStatusBar() {
    statusBarUpdater.schedule(
      subagentRegistry.getAgents(),
      subagentRegistry.getTokenMetrics(),
      stateMachine.getLastModifiedFile()
    );
  }
  const maybeSpawnCodePopup = async (ev) => {
    if (!workspaceRoot || !settings.nativePopupsEnabled) return;
    if (ev.relPath.startsWith(".orca/")) return;
    const isMutating = ev.action === "writing" || ev.action === "creating" || ev.action === "recently_modified";
    if (!isMutating || ev.kind === "tool_start") return;
    const now = Date.now();
    const prev = lastPopupAt.get(ev.relPath) ?? 0;
    if (now - prev < 2e3) return;
    lastPopupAt.set(ev.relPath, now);
    const isSecret = isSecretPath(ev.relPath);
    const isGuarded = isGuardedPath(ev.relPath, settings.guardedPaths);
    let lines = [];
    if (!isSecret) {
      const diff2 = await diffEngine.getDiff(
        workspaceRoot,
        ev.relPath,
        "focused",
        ev.action,
        settings.guardedPaths
      );
      lines = diff2.hunks.flatMap((h) => h.lines).filter((l) => l.type !== "context").map((l) => `${l.type === "added" ? "+" : "-"} ${l.content}`);
      if (lines.length === 0 && ev.previewContent) {
        lines = ev.previewContent.split(/\r?\n/).slice(0, 35);
      }
    }
    popupManager.spawnCodePopup({
      relPath: ev.relPath,
      agentRole: ev.agentRole,
      agentModel: ev.agentModel,
      lines,
      isGuarded,
      isSecret
    });
  };
  const handleEvent = (ev) => {
    if (workspaceRoot && (ev.kind === "tool_start" || ev.action === "reading")) {
      void diffEngine.captureBaseline(workspaceRoot, ev.relPath);
    }
    if (ev.action !== "reading" && isGuardedPath(ev.relPath, settings.guardedPaths)) {
      void smartNotifier.notifyGuardedPath(ev.relPath, ev.agentRole);
    }
    stateMachine.applyEvent(ev);
    void maybeSpawnCodePopup(ev);
  };
  const scheduleTreeRefresh = () => {
    if (treeRefreshTimer) return;
    treeRefreshTimer = setTimeout(async () => {
      treeRefreshTimer = null;
      tree = await buildWorkspaceTree(workspaceRoot);
      ipcBridge?.scheduleDelta(true);
    }, 150);
  };
  const fsAdapter = new FsFallbackAdapter(null, handleEvent, () => {
    scheduleTreeRefresh();
  });
  const hookAdapter = new OrcaHookAdapter(orca, () => workspaceRoot, handleEvent);
  const tailer = new TranscriptTailer({
    getWorkspaceRoot: () => workspaceRoot,
    subagentRegistry,
    commandStore,
    onEvent: handleEvent,
    onError: (err) => {
      orca.log(`[antigravity-live-explorer] TranscriptTailer error: ${String(err)}`);
    }
  });
  ipcBridge = new IpcBridge({
    orca,
    stateMachine,
    diffEngine,
    getWorkspaceInfo: () => ({ workspaceRoot, workspaceName, branch, tree }),
    getSettings: () => settings,
    saveSettings: async (partial) => {
      settings = { ...settings, ...partial };
      popupManager.updateConfig(settings.nativePopupsEnabled, settings.maxNativePopups);
      try {
        await orca.storage.set(SETTINGS_STORAGE_KEY, settings);
      } catch {
      }
      return settings;
    },
    getAgents: () => subagentRegistry.getAgents(),
    getCommands: () => commandStore.getCommands(),
    getTokenMetrics: () => subagentRegistry.getTokenMetrics(),
    getTimeline: () => subagentRegistry.getTimeline(),
    clearCompletedCommands: () => commandStore.clearCompleted(),
    killNativePopups: () => popupManager.killAll(),
    testNativePopup: () => popupManager.spawnTestPopup(),
    openInEditor: (relPath) => openFileInOrca(orca, workspaceId, workspaceRoot, relPath),
    revertFile: async (relPath) => {
      const res = await revertWorkspaceFile(workspaceRoot, relPath);
      if (res.reverted && workspaceRoot) {
        await diffEngine.captureBaseline(workspaceRoot, relPath);
      }
      return res;
    }
  });
  ipcBridge.registerHandlers();
  hookAdapter.start();
  await tailer.start();
  const resolveActiveWorkspace = async (targetWorkspaceId) => {
    try {
      const listRes = await orca.host.call("workspace.list");
      const workspaces = listRes.workspaces ?? [];
      let match = targetWorkspaceId ? workspaces.find((w) => w.id === targetWorkspaceId) : void 0;
      if (!match) {
        const ctx = await orca.host.call("workspace.readContext");
        if (ctx?.workspaceId) {
          match = workspaces.find((w) => w.id === ctx.workspaceId);
        }
      }
      if (!match) {
        match = workspaces.find((w) => !w.hostId || w.hostId === "local") ?? workspaces[0];
      }
      const nextId = match?.id ?? null;
      const nextRoot = match?.path ? normalizeWindowsPath(match.path) : null;
      const nextName = match?.name ?? null;
      const nextBranch = match?.branch ?? null;
      workspaceId = nextId;
      if (nextRoot !== workspaceRoot) {
        workspaceRoot = nextRoot;
        workspaceName = nextName;
        branch = nextBranch;
        stateMachine.reset();
        subagentRegistry.reset();
        commandStore.reset();
        diffEngine.clearRevealed();
        tree = await buildWorkspaceTree(workspaceRoot);
        fsAdapter.setWorkspaceRoot(workspaceRoot);
        syncStatusBar();
        ipcBridge?.notifyWorkspaceSwitched();
      } else {
        workspaceName = nextName;
        branch = nextBranch;
      }
    } catch (err) {
      orca.log(`[antigravity-live-explorer] Workspace resolve failed: ${String(err)}`);
    }
  };
  await resolveActiveWorkspace();
  syncStatusBar();
  const wsSub = orca.events.on("workspace.changed", (payload) => {
    void resolveActiveWorkspace(payload.context?.workspaceId);
  });
  const agentStatusSub = orca.events.on("agent.status.changed", (payload) => {
    void smartNotifier.onAgentStatusChanged(payload.state, payload.title);
  });
  cleanupFn = () => {
    wsSub.dispose();
    agentStatusSub.dispose();
    statusBarUpdater.dispose();
    hookAdapter.dispose();
    tailer.stop();
    fsAdapter.stop();
    if (treeRefreshTimer) clearTimeout(treeRefreshTimer);
    stateMachine.dispose();
    subagentRegistry.dispose();
    commandStore.dispose();
    ipcBridge?.dispose();
    popupManager.killAll();
  };
  orca.log("[antigravity-live-explorer] Worker ready.");
}
function deactivate() {
  cleanupFn?.();
  cleanupFn = null;
}
export {
  deactivate,
  activate as default
};
/*! Bundled license information:

chokidar/esm/index.js:
  (*! chokidar - MIT License (c) 2012 Paul Miller (paulmillr.com) *)
*/
