"use strict";
(() => {
  // native/boot.ts
  var boot;
  var inBrowser = !("ipc" in globalThis);
  async function loadBoot() {
    const injected = globalThis.__GTY_BOOT__;
    if (injected) {
      boot = { ...injected, mode: injected.mode ?? "webview" };
      return boot;
    }
    const r = await fetch("/boot.json", { headers: { "X-Gty": "boot" }, cache: "no-store" });
    if (!r.ok) throw new Error(`the terminal's server refused its start-up data (${r.status})`);
    boot = await r.json();
    return boot;
  }

  // native/ipc.ts
  var socket;
  var queued = [];
  function browserSocket() {
    if (socket) return socket;
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ipc`);
    ws.onopen = () => {
      for (const m of queued.splice(0)) ws.send(m);
    };
    ws.onmessage = (ev) => receive(JSON.parse(String(ev.data)));
    ws.onclose = () => console.warn("code-gty: the connection to the terminal server closed");
    socket = ws;
    return ws;
  }
  function send(m) {
    const text = JSON.stringify(m);
    if (!inBrowser) {
      globalThis.ipc.postMessage(text);
      return;
    }
    const ws = browserSocket();
    if (ws.readyState === WebSocket.OPEN) ws.send(text);
    else queued.push(text);
  }
  function connect() {
    if (inBrowser) browserSocket();
  }
  var nextId = 1;
  var waiting = /* @__PURE__ */ new Map();
  var closeHandlers = [];
  function request(m, timeoutMs = 5e3) {
    const id = nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        resolve(void 0);
      }, timeoutMs);
      waiting.set(id, (v) => {
        clearTimeout(timer);
        resolve(v);
      });
      send({ ...m, id });
    });
  }
  function onClose(fn) {
    closeHandlers.push(fn);
  }
  function receive(e) {
    if (e.type === "reply") {
      const w = waiting.get(e.id);
      waiting.delete(e.id);
      w?.(e.value);
    } else if (e.type === "close") {
      for (const fn of closeHandlers) fn();
    }
  }
  globalThis.__gtyEvent = receive;

  // native/bridge.ts
  var listeners = /* @__PURE__ */ new Set();
  var early = [];
  var STATE_KEY = "code-gty-state";
  var state = inBrowser ? readState() : void 0;
  function readState() {
    try {
      return JSON.parse(sessionStorage.getItem(STATE_KEY) ?? "null") ?? void 0;
    } catch {
      return void 0;
    }
  }
  function savedState() {
    return state;
  }
  globalThis.acquireVsCodeApi = () => ({
    postMessage(m) {
      queueMicrotask(() => {
        if (!listeners.size) early.push(m);
        for (const l of listeners) l(m);
      });
    },
    getState: () => state,
    setState: (s) => {
      state = s;
      if (!inBrowser) return;
      try {
        sessionStorage.setItem(STATE_KEY, JSON.stringify(s));
      } catch {
      }
      if (s.sessionId) send({ type: "session", id: s.sessionId });
    }
  });
  function onPageMessage(fn) {
    listeners.add(fn);
    for (const m of early.splice(0)) fn(m);
    return { dispose: () => listeners.delete(fn) };
  }
  function postToPage(msg) {
    window.dispatchEvent(new MessageEvent("message", { data: msg }));
  }

  // src/shared/keys.ts
  var COMMON_NON_MAC = [
    "ctrl+p",
    // workbench.action.quickOpen
    "ctrl+shift+p",
    // workbench.action.showCommands
    "f1",
    "ctrl+`",
    // terminal toggle
    "ctrl+shift+`",
    // new terminal
    "ctrl+alt+`",
    // new Ghostty terminal (this extension)
    "ctrl+j",
    // workbench.action.togglePanel
    "ctrl+tab",
    // quickOpen recently used editor
    "ctrl+shift+tab",
    "ctrl+pageup",
    // workbench.action.previousEditor
    "ctrl+pagedown",
    // workbench.action.nextEditor
    "ctrl+1",
    "ctrl+2",
    "ctrl+3",
    "ctrl+4",
    "ctrl+5",
    "ctrl+6",
    "ctrl+7",
    "ctrl+8",
    // focus*EditorGroup
    "f6",
    // workbench.action.focusNextPart
    "shift+f6",
    // workbench.action.focusPreviousPart
    "f11",
    // workbench.action.toggleFullScreen
    "ctrl+=",
    "ctrl+-"
    // workbench.action.zoomIn / zoomOut
  ];
  var COMMON_MAC = [
    "cmd+p",
    "cmd+shift+p",
    "f1",
    "ctrl+`",
    "ctrl+shift+`",
    "ctrl+alt+`",
    "cmd+j",
    "cmd+b",
    "ctrl+tab",
    "ctrl+shift+tab",
    "cmd+1",
    "cmd+2",
    "cmd+3",
    "cmd+4",
    "cmd+5",
    "cmd+6",
    "cmd+7",
    "cmd+8",
    "cmd+9",
    "cmd+shift+e",
    "cmd+shift+f",
    "cmd+shift+g",
    "cmd+shift+x",
    "cmd+shift+d",
    "cmd+shift+m",
    "cmd+shift+u",
    "cmd+shift+y",
    "cmd+,",
    "cmd+shift+n",
    "cmd+n",
    "cmd+w",
    "cmd+q",
    "cmd+t",
    "cmd+s",
    "cmd+o",
    "cmd+=",
    "cmd+-",
    "cmd+0",
    "cmd+alt+left",
    "cmd+alt+right",
    "cmd+shift+[",
    "cmd+shift+]"
  ];
  var ALWAYS = { mac: ["cmd+shift+p", "f1"], windows: ["ctrl+shift+p", "f1"], linux: ["ctrl+shift+p", "f1"] };
  function fullScreenPassThrough(platform) {
    return ALWAYS[platform];
  }
  function defaultPassThrough(platform, sendKeybindingsToShell) {
    if (sendKeybindingsToShell) return ALWAYS[platform];
    return platform === "mac" ? COMMON_MAC : COMMON_NON_MAC;
  }
  function parseKey(spec) {
    const parts = spec.toLowerCase().trim().split("+");
    if (spec.endsWith("++")) parts.splice(parts.length - 2, 2, "+");
    const k = { ctrl: false, shift: false, alt: false, meta: false, key: "" };
    for (const p of parts.slice(0, -1)) {
      if (p === "ctrl" || p === "control") k.ctrl = true;
      else if (p === "shift") k.shift = true;
      else if (p === "alt" || p === "option" || p === "opt") k.alt = true;
      else if (p === "cmd" || p === "meta" || p === "win" || p === "super") k.meta = true;
      else return void 0;
    }
    k.key = parts[parts.length - 1];
    return k.key ? k : void 0;
  }
  function keyName(code, key2) {
    if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    if (/^F[0-9]{1,2}$/.test(code)) return code.toLowerCase();
    switch (code) {
      case "Backquote":
        return "`";
      case "Minus":
        return "-";
      case "Equal":
        return "=";
      case "BracketLeft":
        return "[";
      case "BracketRight":
        return "]";
      case "Backslash":
        return "\\";
      case "Semicolon":
        return ";";
      case "Quote":
        return "'";
      case "Comma":
        return ",";
      case "Period":
        return ".";
      case "Slash":
        return "/";
      case "ArrowLeft":
        return "left";
      case "ArrowRight":
        return "right";
      case "ArrowUp":
        return "up";
      case "ArrowDown":
        return "down";
      case "PageUp":
        return "pageup";
      case "PageDown":
        return "pagedown";
      case "Enter":
      case "NumpadEnter":
        return "enter";
      case "Escape":
        return "escape";
      case "Tab":
        return "tab";
      case "Space":
        return "space";
      case "Backspace":
        return "backspace";
      case "Delete":
        return "delete";
      case "Insert":
        return "insert";
      case "Home":
        return "home";
      case "End":
        return "end";
      default:
        return key2.toLowerCase();
    }
  }
  function matches(spec, e) {
    return spec.ctrl === e.ctrlKey && spec.shift === e.shiftKey && spec.alt === e.altKey && spec.meta === e.metaKey && spec.key === keyName(e.code, e.key);
  }
  var KeyMatcher = class {
    specs;
    constructor(list) {
      this.specs = list.map(parseKey).filter((k) => k !== void 0);
    }
    test(e) {
      return this.specs.some((s) => matches(s, e));
    }
  };

  // src/shared/fonts.ts
  var GENERIC = /* @__PURE__ */ new Set([
    "serif",
    "sans-serif",
    "monospace",
    "cursive",
    "fantasy",
    "system-ui",
    "ui-serif",
    "ui-sans-serif",
    "ui-monospace",
    "ui-rounded",
    "emoji",
    "math",
    "fangsong"
  ]);
  function namedFamilies(list) {
    const out = [];
    for (const m of list.matchAll(/\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^,]+)\s*(?:,|$)/g)) {
      let name2 = m[1].trim();
      const quoted = /^(["']).*\1$/s.test(name2);
      if (quoted) name2 = name2.slice(1, -1).replace(/\\(.)/g, "$1");
      else name2 = name2.replace(/\s+/g, " ");
      if (name2 && (quoted || !GENERIC.has(name2.toLowerCase()))) out.push(name2);
    }
    return out;
  }
  function quoteFamily(name2) {
    return `"${name2.replace(/["\\]/g, "\\$&")}"`;
  }

  // vt/layout.generated.ts
  var LAYOUT = {
    "version": "1.0.2",
    "abi": {
      "target": "wasm32",
      "os": "wasi",
      "environment": "musl",
      "pointer_size": 4,
      "usize_size": 4,
      "max_alignment": 16,
      "endian": "little"
    },
    "enums": {
      "GhosttyResult": {
        "SUCCESS": 0,
        "OUT_OF_MEMORY": -1,
        "INVALID_VALUE": -2,
        "OUT_OF_SPACE": -3,
        "NO_VALUE": -4,
        "IO_ERROR": -5,
        "LIMIT_EXCEEDED": -6,
        "REJECTED": -7,
        "UNSUPPORTED": -8
      },
      "GhosttyBuildInfo": {
        "INVALID": 0,
        "SIMD": 1,
        "KITTY_GRAPHICS": 2,
        "TMUX_CONTROL_MODE": 3,
        "OPTIMIZE": 4,
        "VERSION_STRING": 5,
        "VERSION_MAJOR": 6,
        "VERSION_MINOR": 7,
        "VERSION_PATCH": 8,
        "VERSION_PRE": 9,
        "VERSION_BUILD": 10,
        "FEATURE_SNAPSHOT": 11,
        "FEATURE_FORMATTER": 12,
        "FEATURE_SELECTION": 13,
        "FEATURE_SEARCH": 14,
        "FEATURE_RENDER_STATE": 15,
        "FEATURE_INPUT_ENCODE": 16,
        "FEATURE_COLOR": 17,
        "FEATURE_GRID_INTROSPECTION": 18,
        "FEATURE_GLYPH_PROTOCOL": 19
      },
      "GhosttyTerminalOption": {
        "INVALID": 0,
        "USERDATA": 1,
        "WRITE_PTY": 2,
        "BELL": 3,
        "ENQUIRY": 4,
        "XTVERSION": 5,
        "TITLE_CHANGED": 6,
        "SIZE": 7,
        "COLOR_SCHEME": 8,
        "DEVICE_ATTRIBUTES": 9,
        "TITLE": 10,
        "PWD": 11,
        "COLOR_FOREGROUND": 12,
        "COLOR_BACKGROUND": 13,
        "COLOR_CURSOR": 14,
        "COLOR_PALETTE": 15,
        "KITTY_IMAGE_STORAGE_LIMIT": 16,
        "KITTY_IMAGE_MEDIUM_FILE": 17,
        "KITTY_IMAGE_MEDIUM_TEMP_FILE": 18,
        "KITTY_IMAGE_MEDIUM_SHARED_MEM": 19,
        "APC_MAX_BYTES": 20,
        "APC_MAX_BYTES_KITTY": 21,
        "SELECTION": 22,
        "DEFAULT_CURSOR_STYLE": 23,
        "DEFAULT_CURSOR_BLINK": 24,
        "GLYPH_PROTOCOL": 25,
        "PWD_CHANGED": 26,
        "CLIPBOARD_WRITE": 27,
        "SCROLLBACK_MAX_BYTES": 28,
        "SCROLLBACK_MAX_LINES": 29,
        "DESKTOP_NOTIFICATION": 30,
        "PROGRESS_REPORT": 31,
        "CONTINUATION_MAX_BYTES": 32,
        "TITLE_REPORT": 33,
        "MODE_DEFAULT": 34,
        "MODE": 35,
        "UNKNOWN_SEQUENCE": 36,
        "UNKNOWN_MAX_BYTES": 37,
        "TERMINFO_NAME": 38,
        "CLIPBOARD_READ": 39,
        "CLIPBOARD_WRITE_MAX_BYTES": 40,
        "RESIZE_PULL_SCROLLBACK": 41,
        "RENDER_HOLD": 42,
        "SEMANTIC_PROMPT": 43,
        "RESET": 44,
        "XT_CHECKSUM_REPORT": 45,
        "XT_CHECKSUM_EXTENSION": 46,
        "PROGRAM_STATUS": 47,
        "RESIZE_WINDOW": 48
      },
      "GhosttyTerminalData": {
        "INVALID": 0,
        "COLS": 1,
        "ROWS": 2,
        "CURSOR_X": 3,
        "CURSOR_Y": 4,
        "CURSOR_PENDING_WRAP": 5,
        "ACTIVE_SCREEN": 6,
        "CURSOR_VISIBLE": 7,
        "KITTY_KEYBOARD_FLAGS": 8,
        "SCROLLBAR": 9,
        "CURSOR_SGR_STYLE": 10,
        "MOUSE_TRACKING": 11,
        "TITLE": 12,
        "PWD": 13,
        "TOTAL_ROWS": 14,
        "SCROLLBACK_ROWS": 15,
        "WIDTH_PX": 16,
        "HEIGHT_PX": 17,
        "COLOR_FOREGROUND": 18,
        "COLOR_BACKGROUND": 19,
        "COLOR_CURSOR": 20,
        "COLOR_PALETTE": 21,
        "COLOR_FOREGROUND_DEFAULT": 22,
        "COLOR_BACKGROUND_DEFAULT": 23,
        "COLOR_CURSOR_DEFAULT": 24,
        "COLOR_PALETTE_DEFAULT": 25,
        "KITTY_IMAGE_STORAGE_LIMIT": 26,
        "KITTY_IMAGE_MEDIUM_FILE": 27,
        "KITTY_IMAGE_MEDIUM_TEMP_FILE": 28,
        "KITTY_IMAGE_MEDIUM_SHARED_MEM": 29,
        "KITTY_GRAPHICS": 30,
        "SELECTION": 31,
        "VIEWPORT_ACTIVE": 32,
        "VT_PROCESSING_ERROR": 33,
        "SCROLLBACK_MAX_BYTES": 34,
        "SCROLLBACK_MAX_LINES": 35,
        "CONTINUATION_MAX_BYTES": 36,
        "MODE": 37,
        "VT_GROUND": 38,
        "CURSOR_AT_PROMPT": 39,
        "CLIPBOARD_WRITE_MAX_BYTES": 40,
        "MOUSE_SHAPE": 41,
        "MEMORY_USAGE": 42
      },
      "GhosttyTerminalScreen": {
        "PRIMARY": 0,
        "ALTERNATE": 1
      },
      "GhosttyTerminalScrollViewportTag": {
        "TOP": 0,
        "BOTTOM": 1,
        "DELTA": 2,
        "ROW": 3,
        "DELTA_PROMPT": 4
      },
      "GhosttyTerminalBoundary": {
        "GROUND": 1,
        "APC_START": 2,
        "APC_END": 4,
        "DCS_START": 8,
        "DCS_END": 16,
        "OSC_START": 32,
        "OSC_END": 64
      },
      "GhosttyTerminalStringKind": {
        "APC": 0,
        "DCS": 1,
        "OSC": 2
      },
      "GhosttyTerminalStringEnd": {
        "ST_ESC": 0,
        "ST_C1": 1,
        "CANCELLED": 2,
        "ABORTED": 3,
        "BEL": 4
      },
      "GhosttyTerminalCompressionMode": {
        "INCREMENTAL": 0,
        "FULL": 1
      },
      "GhosttyTerminalCompressionResult": {
        "UNSUPPORTED": 0,
        "PENDING": 1,
        "COMPLETE": 2
      },
      "GhosttyTerminalProgressState": {
        "REMOVE": 0,
        "SET": 1,
        "ERROR": 2,
        "INDETERMINATE": 3,
        "PAUSE": 4
      },
      "GhosttyTerminalUnknownSequenceTag": {
        "APC": 0,
        "OSC": 1
      },
      "GhosttyTerminalResizeWindowTag": {
        "GRID": 0
      },
      "GhosttyProgramStatusState": {
        "IDLE": 0,
        "WORKING": 1,
        "DONE": 2,
        "BLOCKED": 3,
        "ERROR": 4,
        "CLEAR": 5
      },
      "GhosttyProgramStatusKind": {
        "NONE": 0,
        "PERMISSION": 1,
        "QUESTION": 2,
        "AUTH": 3
      },
      "GhosttySemanticPromptKind": {
        "INVALID": 0,
        "PROMPT_START": 1,
        "INPUT_START": 2,
        "OUTPUT_START": 3,
        "COMMAND_END": 4
      },
      "GhosttySemanticPromptPromptKind": {
        "PRIMARY": 0,
        "RIGHT": 1,
        "CONTINUATION": 2,
        "SECONDARY": 3
      },
      "GhosttyClipboardLocation": {
        "STANDARD": 0,
        "SELECTION": 1,
        "PRIMARY": 2
      },
      "GhosttyClipboardReadResult": {
        "SUCCESS": 0,
        "DENIED": 1,
        "UNSUPPORTED": 2,
        "BUSY": 3,
        "IO_ERROR": 4
      },
      "GhosttyClipboardWriteResult": {
        "SUCCESS": 0,
        "DENIED": 1,
        "UNSUPPORTED": 2,
        "BUSY": 3,
        "INVALID_DATA": 4,
        "IO_ERROR": 5
      },
      "GhosttyColorScheme": {
        "LIGHT": 0,
        "DARK": 1
      },
      "GhosttyCursorStyle": {
        "BAR": 0,
        "BLOCK": 1,
        "UNDERLINE": 2,
        "BLOCK_HOLLOW": 3
      },
      "GhosttyMouseShape": {
        "DEFAULT": 0,
        "CONTEXT_MENU": 1,
        "HELP": 2,
        "POINTER": 3,
        "PROGRESS": 4,
        "WAIT": 5,
        "CELL": 6,
        "CROSSHAIR": 7,
        "TEXT": 8,
        "VERTICAL_TEXT": 9,
        "ALIAS": 10,
        "COPY": 11,
        "MOVE": 12,
        "NO_DROP": 13,
        "NOT_ALLOWED": 14,
        "GRAB": 15,
        "GRABBING": 16,
        "ALL_SCROLL": 17,
        "COL_RESIZE": 18,
        "ROW_RESIZE": 19,
        "N_RESIZE": 20,
        "E_RESIZE": 21,
        "S_RESIZE": 22,
        "W_RESIZE": 23,
        "NE_RESIZE": 24,
        "NW_RESIZE": 25,
        "SE_RESIZE": 26,
        "SW_RESIZE": 27,
        "EW_RESIZE": 28,
        "NS_RESIZE": 29,
        "NESW_RESIZE": 30,
        "NWSE_RESIZE": 31,
        "ZOOM_IN": 32,
        "ZOOM_OUT": 33
      },
      "GhosttyRenderStateData": {
        "INVALID": 0,
        "COLS": 1,
        "ROWS": 2,
        "DIRTY": 3,
        "ROW_ITERATOR": 4,
        "COLOR_BACKGROUND": 5,
        "COLOR_FOREGROUND": 6,
        "COLOR_CURSOR": 7,
        "COLOR_CURSOR_HAS_VALUE": 8,
        "COLOR_PALETTE": 9,
        "CURSOR_VISUAL_STYLE": 10,
        "CURSOR_VISIBLE": 11,
        "CURSOR_BLINKING": 12,
        "CURSOR_PASSWORD_INPUT": 13,
        "CURSOR_VIEWPORT_HAS_VALUE": 14,
        "CURSOR_VIEWPORT_X": 15,
        "CURSOR_VIEWPORT_Y": 16,
        "CURSOR_VIEWPORT_WIDE_TAIL": 17,
        "CURSOR": 18,
        "COLORS": 19,
        "OVERSCAN": 20,
        "OVERSCAN_REQUEST": 21,
        "IMAGE_ITERATOR": 22,
        "IMAGE_PLACEMENTS_GENERATION": 23
      },
      "GhosttyRenderStateOption": {
        "INVALID": 0,
        "DIRTY": 1,
        "OVERSCAN": 2
      },
      "GhosttyRenderStateDirty": {
        "FALSE": 0,
        "PARTIAL": 1,
        "FULL": 2
      },
      "GhosttyRenderStateRowData": {
        "INVALID": 0,
        "DIRTY": 1,
        "RAW": 2,
        "CELLS": 3,
        "SELECTION": 4,
        "CELLS_RAW": 5,
        "VIEWPORT_Y": 6,
        "ID": 7
      },
      "GhosttyRenderStateRowOption": {
        "INVALID": 0,
        "DIRTY": 1
      },
      "GhosttyRenderStateRowCellsData": {
        "INVALID": 0,
        "RAW": 1,
        "STYLE": 2,
        "GRAPHEMES_LEN": 3,
        "GRAPHEMES_BUF": 4,
        "BG_COLOR": 5,
        "FG_COLOR": 6,
        "SELECTED": 7,
        "HAS_STYLING": 8,
        "GRAPHEMES_UTF8": 9
      },
      "GhosttyRenderStateImageData": {
        "INVALID": 0,
        "PROTOCOL": 1,
        "IMAGE_ID": 2,
        "IMAGE_GENERATION": 3,
        "LAYER": 4,
        "Z": 5,
        "VIEWPORT_COL": 6,
        "VIEWPORT_ROW": 7,
        "GRID_COLS": 8,
        "GRID_ROWS": 9,
        "CELL_OFFSET_X": 10,
        "CELL_OFFSET_Y": 11,
        "PIXEL_WIDTH": 12,
        "PIXEL_HEIGHT": 13,
        "SOURCE_X": 14,
        "SOURCE_Y": 15,
        "SOURCE_WIDTH": 16,
        "SOURCE_HEIGHT": 17,
        "KITTY_PLACEMENT_ID": 18,
        "KITTY_KIND": 19
      },
      "GhosttyImageLayer": {
        "BELOW_BACKGROUND": 0,
        "BELOW_TEXT": 1,
        "ABOVE_TEXT": 2
      },
      "GhosttyImageProtocol": {
        "KITTY": 0
      },
      "GhosttyCellContentTag": {
        "CODEPOINT": 0,
        "CODEPOINT_GRAPHEME": 1,
        "BG_COLOR_PALETTE": 2,
        "BG_COLOR_RGB": 3
      },
      "GhosttyCellWide": {
        "NARROW": 0,
        "WIDE": 1,
        "SPACER_TAIL": 2,
        "SPACER_HEAD": 3
      },
      "GhosttyStyleColorTag": {
        "NONE": 0,
        "PALETTE": 1,
        "RGB": 2
      },
      "GhosttySgrUnderline": {
        "NONE": 0,
        "SINGLE": 1,
        "DOUBLE": 2,
        "CURLY": 3,
        "DOTTED": 4,
        "DASHED": 5
      },
      "GhosttyKey": {
        "UNIDENTIFIED": 0,
        "BACKQUOTE": 1,
        "BACKSLASH": 2,
        "BRACKET_LEFT": 3,
        "BRACKET_RIGHT": 4,
        "COMMA": 5,
        "DIGIT_0": 6,
        "DIGIT_1": 7,
        "DIGIT_2": 8,
        "DIGIT_3": 9,
        "DIGIT_4": 10,
        "DIGIT_5": 11,
        "DIGIT_6": 12,
        "DIGIT_7": 13,
        "DIGIT_8": 14,
        "DIGIT_9": 15,
        "EQUAL": 16,
        "INTL_BACKSLASH": 17,
        "INTL_RO": 18,
        "INTL_YEN": 19,
        "A": 20,
        "B": 21,
        "C": 22,
        "D": 23,
        "E": 24,
        "F": 25,
        "G": 26,
        "H": 27,
        "I": 28,
        "J": 29,
        "K": 30,
        "L": 31,
        "M": 32,
        "N": 33,
        "O": 34,
        "P": 35,
        "Q": 36,
        "R": 37,
        "S": 38,
        "T": 39,
        "U": 40,
        "V": 41,
        "W": 42,
        "X": 43,
        "Y": 44,
        "Z": 45,
        "MINUS": 46,
        "PERIOD": 47,
        "QUOTE": 48,
        "SEMICOLON": 49,
        "SLASH": 50,
        "ALT_LEFT": 51,
        "ALT_RIGHT": 52,
        "BACKSPACE": 53,
        "CAPS_LOCK": 54,
        "CONTEXT_MENU": 55,
        "CONTROL_LEFT": 56,
        "CONTROL_RIGHT": 57,
        "ENTER": 58,
        "META_LEFT": 59,
        "META_RIGHT": 60,
        "SHIFT_LEFT": 61,
        "SHIFT_RIGHT": 62,
        "SPACE": 63,
        "TAB": 64,
        "CONVERT": 65,
        "KANA_MODE": 66,
        "NON_CONVERT": 67,
        "DELETE": 68,
        "END": 69,
        "HELP": 70,
        "HOME": 71,
        "INSERT": 72,
        "PAGE_DOWN": 73,
        "PAGE_UP": 74,
        "ARROW_DOWN": 75,
        "ARROW_LEFT": 76,
        "ARROW_RIGHT": 77,
        "ARROW_UP": 78,
        "NUM_LOCK": 79,
        "NUMPAD_0": 80,
        "NUMPAD_1": 81,
        "NUMPAD_2": 82,
        "NUMPAD_3": 83,
        "NUMPAD_4": 84,
        "NUMPAD_5": 85,
        "NUMPAD_6": 86,
        "NUMPAD_7": 87,
        "NUMPAD_8": 88,
        "NUMPAD_9": 89,
        "NUMPAD_ADD": 90,
        "NUMPAD_BACKSPACE": 91,
        "NUMPAD_CLEAR": 92,
        "NUMPAD_CLEAR_ENTRY": 93,
        "NUMPAD_COMMA": 94,
        "NUMPAD_DECIMAL": 95,
        "NUMPAD_DIVIDE": 96,
        "NUMPAD_ENTER": 97,
        "NUMPAD_EQUAL": 98,
        "NUMPAD_MEMORY_ADD": 99,
        "NUMPAD_MEMORY_CLEAR": 100,
        "NUMPAD_MEMORY_RECALL": 101,
        "NUMPAD_MEMORY_STORE": 102,
        "NUMPAD_MEMORY_SUBTRACT": 103,
        "NUMPAD_MULTIPLY": 104,
        "NUMPAD_PAREN_LEFT": 105,
        "NUMPAD_PAREN_RIGHT": 106,
        "NUMPAD_SUBTRACT": 107,
        "NUMPAD_SEPARATOR": 108,
        "NUMPAD_UP": 109,
        "NUMPAD_DOWN": 110,
        "NUMPAD_RIGHT": 111,
        "NUMPAD_LEFT": 112,
        "NUMPAD_BEGIN": 113,
        "NUMPAD_HOME": 114,
        "NUMPAD_END": 115,
        "NUMPAD_INSERT": 116,
        "NUMPAD_DELETE": 117,
        "NUMPAD_PAGE_UP": 118,
        "NUMPAD_PAGE_DOWN": 119,
        "ESCAPE": 120,
        "F1": 121,
        "F2": 122,
        "F3": 123,
        "F4": 124,
        "F5": 125,
        "F6": 126,
        "F7": 127,
        "F8": 128,
        "F9": 129,
        "F10": 130,
        "F11": 131,
        "F12": 132,
        "F13": 133,
        "F14": 134,
        "F15": 135,
        "F16": 136,
        "F17": 137,
        "F18": 138,
        "F19": 139,
        "F20": 140,
        "F21": 141,
        "F22": 142,
        "F23": 143,
        "F24": 144,
        "F25": 145,
        "FN": 146,
        "FN_LOCK": 147,
        "PRINT_SCREEN": 148,
        "SCROLL_LOCK": 149,
        "PAUSE": 150,
        "BROWSER_BACK": 151,
        "BROWSER_FAVORITES": 152,
        "BROWSER_FORWARD": 153,
        "BROWSER_HOME": 154,
        "BROWSER_REFRESH": 155,
        "BROWSER_SEARCH": 156,
        "BROWSER_STOP": 157,
        "EJECT": 158,
        "LAUNCH_APP_1": 159,
        "LAUNCH_APP_2": 160,
        "LAUNCH_MAIL": 161,
        "MEDIA_PLAY_PAUSE": 162,
        "MEDIA_SELECT": 163,
        "MEDIA_STOP": 164,
        "MEDIA_TRACK_NEXT": 165,
        "MEDIA_TRACK_PREVIOUS": 166,
        "POWER": 167,
        "SLEEP": 168,
        "AUDIO_VOLUME_DOWN": 169,
        "AUDIO_VOLUME_MUTE": 170,
        "AUDIO_VOLUME_UP": 171,
        "WAKE_UP": 172,
        "COPY": 173,
        "CUT": 174,
        "PASTE": 175
      },
      "GhosttyKeyAction": {
        "RELEASE": 0,
        "PRESS": 1,
        "REPEAT": 2
      },
      "GhosttyKeyEncoderOption": {
        "INVALID": 0,
        "CURSOR_KEY_APPLICATION": 1,
        "KEYPAD_KEY_APPLICATION": 2,
        "IGNORE_KEYPAD_WITH_NUMLOCK": 3,
        "ALT_ESC_PREFIX": 4,
        "MODIFY_OTHER_KEYS_STATE_2": 5,
        "KITTY_FLAGS": 6,
        "MACOS_OPTION_AS_ALT": 7,
        "BACKARROW_KEY_MODE": 8
      },
      "GhosttyOptionAsAlt": {
        "FALSE": 0,
        "TRUE": 1,
        "LEFT": 2,
        "RIGHT": 3
      },
      "GhosttyMouseAction": {
        "PRESS": 0,
        "RELEASE": 1,
        "MOTION": 2
      },
      "GhosttyMouseButton": {
        "UNKNOWN": 0,
        "LEFT": 1,
        "RIGHT": 2,
        "MIDDLE": 3,
        "FOUR": 4,
        "FIVE": 5,
        "SIX": 6,
        "SEVEN": 7,
        "EIGHT": 8,
        "NINE": 9,
        "TEN": 10,
        "ELEVEN": 11
      },
      "GhosttyMouseEncoderOption": {
        "INVALID": 0,
        "EVENT": 1,
        "FORMAT": 2,
        "SIZE": 3,
        "ANY_BUTTON_PRESSED": 4,
        "TRACK_LAST_CELL": 5
      },
      "GhosttyMouseTrackingMode": {
        "NONE": 0,
        "X10": 1,
        "NORMAL": 2,
        "BUTTON": 3,
        "ANY": 4
      },
      "GhosttyMouseFormat": {
        "X10": 0,
        "UTF8": 1,
        "SGR": 2,
        "URXVT": 3,
        "SGR_PIXELS": 4
      },
      "GhosttyFocusEvent": {
        "GAINED": 0,
        "LOST": 1
      },
      "GhosttyPasteSource": {
        "CLIPBOARD": 0,
        "TEXT": 1
      },
      "GhosttyPointTag": {
        "ACTIVE": 0,
        "VIEWPORT": 1,
        "SCREEN": 2,
        "HISTORY": 3
      },
      "GhosttySelectionOrder": {
        "FORWARD": 0,
        "REVERSE": 1,
        "MIRRORED_FORWARD": 2,
        "MIRRORED_REVERSE": 3
      },
      "GhosttySelectionAdjust": {
        "LEFT": 0,
        "RIGHT": 1,
        "UP": 2,
        "DOWN": 3,
        "HOME": 4,
        "END": 5,
        "PAGE_UP": 6,
        "PAGE_DOWN": 7,
        "BEGINNING_OF_LINE": 8,
        "END_OF_LINE": 9
      },
      "GhosttySelectionGestureAutoscroll": {
        "NONE": 0,
        "UP": 1,
        "DOWN": 2
      },
      "GhosttySelectionGestureEventType": {
        "PRESS": 0,
        "RELEASE": 1,
        "DRAG": 2,
        "AUTOSCROLL_TICK": 3,
        "DEEP_PRESS": 4
      },
      "GhosttySelectionGestureEventOption": {
        "INVALID": 0,
        "REF": 1,
        "POSITION": 2,
        "REPEAT_DISTANCE": 3,
        "TIME_NS": 4,
        "REPEAT_INTERVAL_NS": 5,
        "WORD_BOUNDARY_CODEPOINTS": 6,
        "BEHAVIORS": 7,
        "RECTANGLE": 8,
        "GEOMETRY": 9,
        "VIEWPORT": 10
      },
      "GhosttySelectionGestureBehavior": {
        "CELL": 0,
        "WORD": 1,
        "LINE": 2,
        "OUTPUT": 3
      },
      "GhosttySelectionGestureData": {
        "INVALID": 0,
        "CLICK_COUNT": 1,
        "DRAGGED": 2,
        "AUTOSCROLL": 3,
        "BEHAVIOR": 4,
        "ANCHOR": 5
      },
      "GhosttySearchOption": {
        "INVALID": 0,
        "NEEDLE": 1,
        "SELECT_SCROLL": 4
      },
      "GhosttySearchData": {
        "INVALID": 0,
        "STATUS": 1,
        "NEEDLE": 2,
        "TOTAL_MATCHES": 3,
        "SELECTED_INDEX": 4,
        "SELECTED_MATCH": 5,
        "MATCHES": 6,
        "VIEWPORT_MATCHES": 7,
        "SELECT_SCROLL": 8
      },
      "GhosttySearchStatus": {
        "RUNNING": 0,
        "FEED_REQUIRED": 1,
        "COMPLETE": 2
      },
      "GhosttySearchScroll": {
        "IF_NEEDED": 0,
        "NONE": 1
      },
      "GhosttyFormatterOption": {
        "INVALID": 0,
        "EMIT": 1,
        "UNWRAP": 2,
        "TRIM": 3,
        "SELECTION": 4,
        "EXTRAS": 5
      },
      "GhosttyFormatterFormat": {
        "PLAIN": 0,
        "VT": 1,
        "HTML": 2
      },
      "GhosttySnapshotDecoderOption": {
        "INVALID": 0,
        "MAX_CONTINUATION_BYTES": 1,
        "RETAIN_CONTINUATION": 2,
        "COMPRESS_HISTORY": 3,
        "KITTY_IMAGE_STORAGE_LIMIT": 4
      },
      "GhosttySnapshotDecoderData": {
        "INVALID": 0,
        "MAX_CONTINUATION_BYTES": 1,
        "SOURCE_OFFSET": 2,
        "HISTORY_ROWS_PRIMARY": 3,
        "HISTORY_ROWS_ALTERNATE": 4,
        "PROGRESS_SCREEN": 5,
        "PROGRESS_ROWS": 6,
        "PROGRESS_REMAINING": 7,
        "RETAIN_CONTINUATION": 8,
        "COMPRESS_HISTORY": 9,
        "KITTY_IMAGE_STORAGE_LIMIT": 10,
        "PROGRESS_KIND": 11,
        "PROGRESS_IMAGE_ID": 12,
        "PROGRESS_IMAGE_FRAME": 13,
        "PROGRESS_IMAGE_BYTES": 14,
        "KITTY_IMAGES_PRIMARY": 15,
        "KITTY_IMAGES_ALTERNATE": 16,
        "KITTY_PENDING_BYTES_PRIMARY": 17,
        "KITTY_PENDING_BYTES_ALTERNATE": 18
      },
      "GhosttySnapshotDecoderProgressKind": {
        "PAGE": 0,
        "IMAGE": 1
      },
      "GhosttySysOption": {
        "INVALID": 0,
        "USERDATA": 1,
        "DECODE_PNG": 2,
        "LOG": 3,
        "RANDOM_SECURE": 4
      },
      "GhosttySysLogLevel": {
        "ERROR": 0,
        "WARNING": 1,
        "INFO": 2,
        "DEBUG": 3
      },
      "GhosttyKittyGraphicsData": {
        "INVALID": 0,
        "PLACEMENT_ITERATOR": 1,
        "GENERATION": 2
      },
      "GhosttyKittyGraphicsImageData": {
        "INVALID": 0,
        "ID": 1,
        "NUMBER": 2,
        "WIDTH": 3,
        "HEIGHT": 4,
        "FORMAT": 5,
        "COMPRESSION": 6,
        "PIXELS": 7,
        "EXPECTED_LEN": 8,
        "GENERATION": 9
      },
      "GhosttyKittyImageFormat": {
        "RGB": 0,
        "RGBA": 1,
        "PNG": 2,
        "GRAY_ALPHA": 3,
        "GRAY": 4
      },
      "GhosttyOscTerminator": {
        "ST": 0,
        "BEL": 1
      }
    },
    "structs": {
      "GhosttyString": {
        "size": 8,
        "f": {
          "ptr": 0,
          "len": 4
        }
      },
      "GhosttyBuffer": {
        "size": 12,
        "f": {
          "ptr": 0,
          "cap": 4,
          "len": 8
        }
      },
      "GhosttyCodepointBuffer": {
        "size": 12,
        "f": {
          "ptr": 0,
          "cap": 4,
          "len": 8
        }
      },
      "GhosttySelectionBuffer": {
        "size": 12,
        "f": {
          "ptr": 0,
          "cap": 4,
          "len": 8
        }
      },
      "GhosttyColorRgb": {
        "size": 3,
        "f": {
          "r": 0,
          "g": 1,
          "b": 2
        }
      },
      "GhosttyStyle": {
        "size": 16,
        "f": {
          "fg_color": 0,
          "bg_color": 4,
          "underline_color": 8,
          "flags": 12,
          "reserved": 14
        }
      },
      "GhosttyStyleColor": {
        "size": 4,
        "f": {
          "tag": 0,
          "value": 1
        }
      },
      "GhosttyTerminalScrollViewport": {
        "size": 24,
        "f": {
          "tag": 0,
          "value": 8
        }
      },
      "GhosttyTerminalScrollbar": {
        "size": 24,
        "f": {
          "total": 0,
          "offset": 8,
          "len": 16
        }
      },
      "GhosttyTerminalWriteStop": {
        "size": 28,
        "f": {
          "size": 0,
          "consumed": 4,
          "reached": 8,
          "kind": 12,
          "introducer": 16,
          "end": 20,
          "byte": 24
        }
      },
      "GhosttyTerminalModeConfig": {
        "size": 4,
        "f": {
          "mode": 0,
          "value": 2
        }
      },
      "GhosttyTerminalMemoryUsage": {
        "size": 104,
        "f": {
          "size": 0,
          "compression_supported": 4,
          "primary_pages": 8,
          "primary_virtual_bytes": 16,
          "primary_resident_bytes": 24,
          "primary_compressed_pages": 32,
          "primary_compressed_bytes": 40,
          "primary_image_bytes": 48,
          "alternate_pages": 56,
          "alternate_virtual_bytes": 64,
          "alternate_resident_bytes": 72,
          "alternate_compressed_pages": 80,
          "alternate_compressed_bytes": 88,
          "alternate_image_bytes": 96
        }
      },
      "GhosttyTerminalUnknownSequence": {
        "size": 136,
        "f": {
          "tag": 0,
          "value": 8
        }
      },
      "GhosttyTerminalUnknownOscSequence": {
        "size": 16,
        "f": {
          "truncated": 0,
          "content": 4,
          "terminator": 12
        }
      },
      "GhosttyTerminalUnknownStringSequence": {
        "size": 12,
        "f": {
          "truncated": 0,
          "content": 4
        }
      },
      "GhosttyTerminalResizeWindow": {
        "size": 24,
        "f": {
          "tag": 0,
          "value": 8
        }
      },
      "GhosttyTerminalResizeWindowGrid": {
        "size": 4,
        "f": {
          "rows": 0,
          "columns": 2
        }
      },
      "GhosttyTerminalDesktopNotification": {
        "size": 16,
        "f": {
          "title": 0,
          "body": 8
        }
      },
      "GhosttyTerminalProgressReport": {
        "size": 8,
        "f": {
          "state": 0,
          "progress": 4
        }
      },
      "GhosttyTerminalProgramStatus": {
        "size": 44,
        "f": {
          "state": 0,
          "kind": 4,
          "progress": 8,
          "id": 12,
          "app": 20,
          "title": 28,
          "message": 36
        }
      },
      "GhosttyTerminalSemanticPrompt": {
        "size": 32,
        "f": {
          "kind": 0,
          "prompt_kind": 4,
          "has_exit_code": 8,
          "exit_code": 12,
          "command": 16,
          "error": 24
        }
      },
      "GhosttyTerminalSelectWordOptions": {
        "size": 20,
        "f": {
          "size": 0,
          "ref": 4,
          "boundary_codepoints": 12,
          "boundary_codepoints_len": 16
        }
      },
      "GhosttyTerminalSelectLineOptions": {
        "size": 24,
        "f": {
          "size": 0,
          "ref": 4,
          "whitespace": 12,
          "whitespace_len": 16,
          "semantic_prompt_boundary": 20
        }
      },
      "GhosttyTerminalSelectWordBetweenOptions": {
        "size": 28,
        "f": {
          "size": 0,
          "start": 4,
          "end": 12,
          "boundary_codepoints": 20,
          "boundary_codepoints_len": 24
        }
      },
      "GhosttyCodepoints": {
        "size": 8,
        "f": {
          "ptr": 0,
          "len": 4
        }
      },
      "GhosttyClipboardContent": {
        "size": 16,
        "f": {
          "mime": 0,
          "data": 8
        }
      },
      "GhosttyClipboardWrite": {
        "size": 32,
        "f": {
          "location": 0,
          "contents": 4,
          "contents_len": 8,
          "name": 12,
          "granted": 20,
          "can_remember": 21,
          "ctx": 24,
          "reply": 28
        }
      },
      "GhosttyClipboardWriteReply": {
        "size": 12,
        "f": {
          "size": 0,
          "result": 4,
          "remember": 8
        }
      },
      "GhosttyClipboardRead": {
        "size": 36,
        "f": {
          "location": 0,
          "mimes": 4,
          "mimes_len": 8,
          "list": 12,
          "name": 16,
          "granted": 24,
          "can_remember": 25,
          "ctx": 28,
          "reply": 32
        }
      },
      "GhosttyClipboardReadReply": {
        "size": 28,
        "f": {
          "size": 0,
          "result": 4,
          "contents": 8,
          "contents_len": 12,
          "available": 16,
          "available_len": 20,
          "remember": 24
        }
      },
      "GhosttyDeviceAttributes": {
        "size": 148,
        "f": {
          "primary": 0,
          "secondary": 136,
          "tertiary": 144
        }
      },
      "GhosttyDeviceAttributesPrimary": {
        "size": 136,
        "f": {
          "conformance_level": 0,
          "features": 2,
          "num_features": 132
        }
      },
      "GhosttyDeviceAttributesSecondary": {
        "size": 6,
        "f": {
          "device_type": 0,
          "firmware_version": 2,
          "rom_cartridge": 4
        }
      },
      "GhosttyDeviceAttributesTertiary": {
        "size": 4,
        "f": {
          "unit_id": 0
        }
      },
      "GhosttySizeReportSize": {
        "size": 12,
        "f": {
          "rows": 0,
          "columns": 2,
          "cell_width": 4,
          "cell_height": 8
        }
      },
      "GhosttyRenderStateColors": {
        "size": 784,
        "f": {
          "size": 0,
          "background": 4,
          "foreground": 7,
          "cursor": 10,
          "cursor_has_value": 13,
          "palette": 14
        }
      },
      "GhosttyRenderStateCursor": {
        "size": 20,
        "f": {
          "size": 0,
          "viewport_has_value": 4,
          "viewport_x": 6,
          "viewport_y": 8,
          "wide_tail": 10,
          "visible": 11,
          "blinking": 12,
          "password_input": 13,
          "visual_style": 16
        }
      },
      "GhosttyRenderStateRowSelection": {
        "size": 8,
        "f": {
          "size": 0,
          "start_x": 4,
          "end_x": 6
        }
      },
      "GhosttyRenderStateRowId": {
        "size": 16,
        "f": {
          "bits": 0
        }
      },
      "GhosttyCellsView": {
        "size": 8,
        "f": {
          "ptr": 0,
          "len": 4
        }
      },
      "GhosttyGridRef": {
        "size": 8,
        "f": {
          "node": 0,
          "x": 4,
          "y": 6
        }
      },
      "GhosttyPoint": {
        "size": 24,
        "f": {
          "tag": 0,
          "value": 8
        }
      },
      "GhosttyPointCoordinate": {
        "size": 8,
        "f": {
          "x": 0,
          "y": 4
        }
      },
      "GhosttySelection": {
        "size": 20,
        "f": {
          "start": 0,
          "end": 8,
          "rectangle": 16
        }
      },
      "GhosttySelectionGestureGeometry": {
        "size": 16,
        "f": {
          "columns": 0,
          "cell_width": 4,
          "padding_left": 8,
          "screen_height": 12
        }
      },
      "GhosttySelectionGestureBehaviors": {
        "size": 12,
        "f": {
          "single_click": 0,
          "double_click": 4,
          "triple_click": 8
        }
      },
      "GhosttySurfacePosition": {
        "size": 16,
        "f": {
          "x": 0,
          "y": 8
        }
      },
      "GhosttyMouseEncoderSize": {
        "size": 36,
        "f": {
          "size": 0,
          "screen_width": 4,
          "screen_height": 8,
          "cell_width": 12,
          "cell_height": 16,
          "padding_top": 20,
          "padding_bottom": 24,
          "padding_right": 28,
          "padding_left": 32
        }
      },
      "GhosttyMousePosition": {
        "size": 8,
        "f": {
          "x": 0,
          "y": 4
        }
      },
      "GhosttyPaste": {
        "size": 32,
        "f": {
          "size": 0,
          "location": 4,
          "source": 8,
          "mimes": 12,
          "mimes_len": 16,
          "reader": 20,
          "allow_unsafe": 28
        }
      },
      "GhosttyMimeReader": {
        "size": 8,
        "f": {
          "read": 0,
          "userdata": 4
        }
      },
      "GhosttyWriter": {
        "size": 8,
        "f": {
          "write": 0,
          "userdata": 4
        }
      },
      "GhosttyReader": {
        "size": 8,
        "f": {
          "read": 0,
          "userdata": 4
        }
      },
      "GhosttySysImage": {
        "size": 16,
        "f": {
          "width": 0,
          "height": 4,
          "data": 8,
          "data_len": 12
        }
      },
      "GhosttyKittyGraphicsPlacementRenderInfo": {
        "size": 48,
        "f": {
          "size": 0,
          "pixel_width": 4,
          "pixel_height": 8,
          "grid_cols": 12,
          "grid_rows": 16,
          "viewport_col": 20,
          "viewport_row": 24,
          "viewport_visible": 28,
          "source_x": 32,
          "source_y": 36,
          "source_width": 40,
          "source_height": 44
        }
      },
      "GhosttyPointValue": {
        "size": 16,
        "f": {
          "coordinate": 0
        }
      }
    },
    "packed": {
      "GhosttyCell": {
        "size": 8,
        "bits": {
          "content_tag": [
            0,
            2
          ],
          "content": [
            2,
            24
          ],
          "content.CODEPOINT.codepoint": [
            2,
            21
          ],
          "content.CODEPOINT_GRAPHEME.codepoint": [
            2,
            21
          ],
          "content.BG_COLOR_PALETTE.index": [
            2,
            8
          ],
          "content.BG_COLOR_RGB.r": [
            2,
            8
          ],
          "content.BG_COLOR_RGB.g": [
            10,
            8
          ],
          "content.BG_COLOR_RGB.b": [
            18,
            8
          ],
          "style_id": [
            26,
            16
          ],
          "wide": [
            42,
            2
          ],
          "protected": [
            44,
            1
          ],
          "hyperlink": [
            45,
            1
          ],
          "semantic_content": [
            46,
            2
          ]
        }
      },
      "GhosttyStyleFlags": {
        "size": 2,
        "bits": {
          "bold": [
            0,
            1
          ],
          "italic": [
            1,
            1
          ],
          "faint": [
            2,
            1
          ],
          "blink": [
            3,
            1
          ],
          "inverse": [
            4,
            1
          ],
          "invisible": [
            5,
            1
          ],
          "strikethrough": [
            6,
            1
          ],
          "overline": [
            7,
            1
          ],
          "underline": [
            8,
            3
          ]
        }
      }
    }
  };

  // vt/core.ts
  var E = LAYOUT.enums;
  var S = LAYOUT.structs;
  var P = LAYOUT.packed;
  var BINDINGS_VERSION = LAYOUT.version;
  var RESULT_NAMES = Object.fromEntries(Object.entries(E.GhosttyResult).map(([k, v]) => [v, k]));
  var VtError = class extends Error {
    constructor(code, op) {
      super(`${op}: ${RESULT_NAMES[code] ?? code}`);
      this.code = code;
      this.op = op;
      this.name = "VtError";
    }
  };
  var VtUnsupportedError = class extends VtError {
    constructor(op) {
      super(E.GhosttyResult.UNSUPPORTED, op);
      this.name = "VtUnsupportedError";
    }
  };
  var OK = E.GhosttyResult.SUCCESS;
  var NO_VALUE = E.GhosttyResult.NO_VALUE;
  var OUT_OF_SPACE = E.GhosttyResult.OUT_OF_SPACE;
  var enc = new TextEncoder();
  var dec = new TextDecoder();
  var VALTYPE = { i32: 127, i64: 126, f32: 125, f64: 124 };
  function leb(n) {
    const out = [];
    do {
      let b = n & 127;
      n >>>= 7;
      if (n) b |= 128;
      out.push(b);
    } while (n);
    return out;
  }
  function section(id, body) {
    return [id, ...leb(body.length), ...body];
  }
  function name(s) {
    const b = [...enc.encode(s)];
    return [...leb(b.length), ...b];
  }
  function thunkModuleBytes(sig) {
    const params = sig.params.map((p) => VALTYPE[p]);
    const results = sig.result ? [VALTYPE[sig.result]] : [];
    const type = [96, ...leb(params.length), ...params, ...leb(results.length), ...results];
    const body = [0];
    for (let i = 0; i < params.length; i++) body.push(32, ...leb(i));
    body.push(16, 0, 11);
    const bytes = [
      0,
      97,
      115,
      109,
      1,
      0,
      0,
      0,
      ...section(1, [1, ...type]),
      ...section(2, [1, ...name("e"), ...name("f"), 0, 0]),
      ...section(3, [1, 0]),
      ...section(7, [1, ...name("f"), 0, 1]),
      ...section(10, [1, ...leb(body.length), ...body])
    ];
    return new Uint8Array(bytes);
  }
  var Scratch = class {
    constructor(base, size) {
      this.base = base;
      this.size = size;
    }
    top = 0;
    mark() {
      return this.top;
    }
    release(mark) {
      this.top = mark;
    }
    /** Zeroed, aligned bytes; valid until the enclosing mark is released. */
    take(vt2, len, align = 8) {
      const start = this.top + align - 1 & ~(align - 1);
      if (start + len > this.size) throw new Error(`gty-vt scratch exhausted (${start + len} > ${this.size})`);
      this.top = start + len;
      const p = this.base + start;
      vt2.u8.fill(0, p, p + len);
      return p;
    }
  };
  var Vt = class {
    ex;
    memory;
    table;
    scratch;
    version;
    features;
    leaks;
    cachedBuffer;
    cachedU8 = new Uint8Array(0);
    cachedDv = new DataView(new ArrayBuffer(0));
    thunks = /* @__PURE__ */ new Map();
    /** Reusable opaque-handle slot for constructors. */
    slot;
    constructor(instance, opts = {}) {
      this.ex = instance.exports;
      this.memory = this.ex.memory;
      this.table = this.ex.__indirect_function_table;
      const SCRATCH = 64 * 1024;
      const base = this.ex.ghostty_wasm_alloc(SCRATCH) >>> 0;
      if (!base) throw new Error("gty-vt: out of memory");
      this.scratch = new Scratch(base, SCRATCH);
      this.slot = this.ex.ghostty_wasm_alloc_opaque() >>> 0;
      this.version = this.cstr(this.ex.ghostty_version() >>> 0);
      this.features = this.readFeatures();
      this.leaks = opts.trackLeaks ? new FinalizationRegistry((what) => opts.log?.(`gty-vt leak: ${what} was not disposed`)) : void 0;
    }
    // ---- memory ------------------------------------------------------------
    refresh() {
      const buf = this.memory.buffer;
      if (buf !== this.cachedBuffer || buf.byteLength !== this.cachedU8.byteLength) {
        this.cachedBuffer = buf;
        this.cachedU8 = new Uint8Array(buf);
        this.cachedDv = new DataView(buf);
      }
    }
    get u8() {
      this.refresh();
      return this.cachedU8;
    }
    get dv() {
      this.refresh();
      return this.cachedDv;
    }
    alloc(len) {
      if (len === 0) return 0;
      const p = this.ex.ghostty_wasm_alloc(len) >>> 0;
      if (!p) throw new VtError(E.GhosttyResult.OUT_OF_MEMORY, "ghostty_wasm_alloc");
      return p;
    }
    free(ptr, len) {
      if (ptr) this.ex.ghostty_wasm_free(ptr, len);
    }
    /** Frees a buffer returned by an allocating API (`*_alloc`). */
    freeLib(ptr, len) {
      if (ptr) this.ex.ghostty_free(0, ptr, len);
    }
    /** Copies bytes into a fresh allocation. Caller frees with `free(ptr, len)`. */
    copyIn(bytes) {
      const p = this.alloc(bytes.length);
      if (p) this.u8.set(bytes, p);
      return p;
    }
    copyOut(ptr, len) {
      return this.u8.slice(ptr, ptr + len);
    }
    text(ptr, len) {
      return len ? dec.decode(this.u8.subarray(ptr, ptr + len)) : "";
    }
    cstr(ptr) {
      const u8 = this.u8;
      let end = ptr;
      while (u8[end]) end++;
      return dec.decode(u8.subarray(ptr, end));
    }
    /** Reads a GhosttyString at `p`. */
    gstr(p) {
      const dv = this.dv;
      return this.text(dv.getUint32(p, true), dv.getUint32(p + 4, true));
    }
    gbytes(p) {
      const dv = this.dv;
      return this.copyOut(dv.getUint32(p, true), dv.getUint32(p + 4, true));
    }
    rgb(p) {
      const u8 = this.u8;
      return u8[p] << 16 | u8[p + 1] << 8 | u8[p + 2];
    }
    setRgb(p, c) {
      const u8 = this.u8;
      u8[p] = c >> 16 & 255;
      u8[p + 1] = c >> 8 & 255;
      u8[p + 2] = c & 255;
    }
    /** Runs `fn` with a scratch mark that is released afterwards, even on throw. */
    withScratch(fn) {
      const m = this.scratch.mark();
      try {
        return fn((len, align) => this.scratch.take(this, len, align));
      } finally {
        this.scratch.release(m);
      }
    }
    /** Writes a sized struct header (its `size` field) into zeroed memory at `p`. */
    sized(p, size) {
      this.dv.setUint32(p, size, true);
      return p;
    }
    /** A GhosttyString in scratch that points at a scratch copy of `s`. */
    scratchString(take, s) {
      const bytes = typeof s === "string" ? enc.encode(s) : s;
      const sp = take(8, 4);
      const data = bytes.length ? take(bytes.length, 1) : 0;
      if (data) this.u8.set(bytes, data);
      const dv = this.dv;
      dv.setUint32(sp, data, true);
      dv.setUint32(sp + 4, bytes.length, true);
      return sp;
    }
    // ---- results and handles ----------------------------------------------
    check(r, op) {
      if (r === OK) return;
      if (r === E.GhosttyResult.UNSUPPORTED) throw new VtUnsupportedError(op);
      throw new VtError(r, op);
    }
    /** Calls a constructor that writes a handle to an out-slot and returns it. */
    construct(op, call) {
      const r = call(this.slot);
      const handle2 = this.ex.ghostty_wasm_take_opaque(this.slot) >>> 0;
      this.check(r, op);
      if (!handle2) throw new VtError(E.GhosttyResult.OUT_OF_MEMORY, op);
      return handle2;
    }
    // ---- callbacks ---------------------------------------------------------
    /**
     * Installs `fn` in the function table under `key` (once per key) and
     * returns its table index, the value C sees as a function pointer.
     */
    callback(key2, sig, fn) {
      const existing = this.thunks.get(key2);
      if (existing !== void 0) return existing;
      const mod = new WebAssembly.Module(thunkModuleBytes(sig));
      const inst = new WebAssembly.Instance(mod, { e: { f: fn } });
      const index = this.table.grow(1);
      this.table.set(index, inst.exports.f);
      this.thunks.set(key2, index);
      return index;
    }
    /** Calls a C function pointer (a table index) found in library memory. */
    callPtr(index, ...args) {
      const f = this.table.get(index);
      if (!f) throw new Error(`gty-vt: null function pointer ${index}`);
      return f(...args);
    }
    // ---- build info ----------------------------------------------------------
    buildBool(key2) {
      return this.withScratch((take) => {
        const out = take(4);
        const r = this.ex.ghostty_build_info(E.GhosttyBuildInfo[key2], out);
        return r === OK && this.u8[out] !== 0;
      });
    }
    readFeatures() {
      const optimize = this.withScratch((take) => {
        const out = take(4);
        const r = this.ex.ghostty_build_info(E.GhosttyBuildInfo.OPTIMIZE, out);
        const names = ["debug", "release-safe", "release-small", "release-fast"];
        return r === OK ? names[this.dv.getInt32(out, true)] ?? "unknown" : "unknown";
      });
      return {
        simd: this.buildBool("SIMD"),
        kittyGraphics: this.buildBool("KITTY_GRAPHICS"),
        snapshot: this.buildBool("FEATURE_SNAPSHOT"),
        formatter: this.buildBool("FEATURE_FORMATTER"),
        selection: this.buildBool("FEATURE_SELECTION"),
        search: this.buildBool("FEATURE_SEARCH"),
        renderState: this.buildBool("FEATURE_RENDER_STATE"),
        inputEncode: this.buildBool("FEATURE_INPUT_ENCODE"),
        optimize
      };
    }
  };

  // vt/png.ts
  var MAX_PIXELS = 1e4 * 1e4;
  var LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
  var LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
  var DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
  var DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
  var CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  function huffman(lengths) {
    const counts = new Uint16Array(16);
    for (const l of lengths) counts[l]++;
    counts[0] = 0;
    const offs = new Uint16Array(16);
    for (let i = 1; i < 16; i++) offs[i] = offs[i - 1] + counts[i - 1];
    const symbols = new Uint16Array(lengths.length);
    for (let s = 0; s < lengths.length; s++) if (lengths[s]) symbols[offs[lengths[s]]++] = s;
    return { counts, symbols };
  }
  var BitReader = class {
    constructor(data) {
      this.data = data;
    }
    pos = 0;
    bit = 0;
    bits = 0;
    need(n) {
      while (this.bits < n) {
        if (this.pos >= this.data.length) throw new Error("png: truncated deflate stream");
        this.bit |= this.data[this.pos++] << this.bits;
        this.bits += 8;
      }
      const v = this.bit & (1 << n) - 1;
      this.bit >>>= n;
      this.bits -= n;
      return v;
    }
    decode(h) {
      let code = 0;
      let first = 0;
      let index = 0;
      for (let len = 1; len < 16; len++) {
        code |= this.need(1);
        const count = h.counts[len];
        if (code - first < count) return h.symbols[index + code - first];
        index += count;
        first = first + count << 1;
        code <<= 1;
      }
      throw new Error("png: bad Huffman code");
    }
    align() {
      this.bit = 0;
      this.bits = 0;
    }
  };
  var FIXED_LIT = (() => {
    const l = new Uint8Array(288);
    l.fill(8, 0, 144);
    l.fill(9, 144, 256);
    l.fill(7, 256, 280);
    l.fill(8, 280, 288);
    return huffman(l);
  })();
  var FIXED_DIST = huffman(new Uint8Array(30).fill(5));
  function inflate(zlib, maxOut) {
    if (zlib.length < 2 || (zlib[0] & 15) !== 8 || (zlib[0] << 8 | zlib[1]) % 31 !== 0) throw new Error("png: bad zlib header");
    const r = new BitReader(zlib.subarray(2));
    let out = new Uint8Array(Math.min(maxOut, Math.max(1024, zlib.length * 4)));
    let n = 0;
    const ensure = (k) => {
      if (n + k <= out.length) return;
      if (n + k > maxOut) throw new Error("png: image data too large");
      const next = new Uint8Array(Math.min(maxOut, Math.max(out.length * 2, n + k)));
      next.set(out.subarray(0, n));
      out = next;
    };
    for (; ; ) {
      const last = r.need(1);
      const type = r.need(2);
      if (type === 0) {
        r.align();
        const d = r.data;
        if (r.pos + 4 > d.length) throw new Error("png: truncated stored block");
        const len = d[r.pos] | d[r.pos + 1] << 8;
        r.pos += 4;
        ensure(len);
        out.set(d.subarray(r.pos, r.pos + len), n);
        n += len;
        r.pos += len;
      } else if (type === 1 || type === 2) {
        let lit = FIXED_LIT;
        let dist = FIXED_DIST;
        if (type === 2) {
          const hlit = r.need(5) + 257;
          const hdist = r.need(5) + 1;
          const hclen = r.need(4) + 4;
          const cl = new Uint8Array(19);
          for (let i = 0; i < hclen; i++) cl[CL_ORDER[i]] = r.need(3);
          const clh = huffman(cl);
          const lens = new Uint8Array(hlit + hdist);
          for (let i = 0; i < hlit + hdist; ) {
            const sym = r.decode(clh);
            if (sym < 16) lens[i++] = sym;
            else {
              const [rep, val] = sym === 16 ? [3 + r.need(2), i ? lens[i - 1] : 0] : sym === 17 ? [3 + r.need(3), 0] : [11 + r.need(7), 0];
              for (let k = 0; k < rep && i < lens.length; k++) lens[i++] = val;
            }
          }
          lit = huffman(lens.subarray(0, hlit));
          dist = huffman(lens.subarray(hlit));
        }
        for (; ; ) {
          const sym = r.decode(lit);
          if (sym < 256) {
            ensure(1);
            out[n++] = sym;
          } else if (sym === 256) {
            break;
          } else {
            const li = sym - 257;
            if (li >= 29) throw new Error("png: bad length code");
            const len = LEN_BASE[li] + r.need(LEN_EXTRA[li]);
            const di = r.decode(dist);
            if (di >= 30) throw new Error("png: bad distance code");
            const d = DIST_BASE[di] + r.need(DIST_EXTRA[di]);
            if (d > n) throw new Error("png: distance too far back");
            ensure(len);
            for (let k = 0; k < len; k++, n++) out[n] = out[n - d];
          }
        }
      } else {
        throw new Error("png: bad block type");
      }
      if (last) break;
    }
    return out.subarray(0, n);
  }
  function paeth(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  }
  function unfilter(data, offset, width, height, bpp, stride) {
    let prev = -1;
    let p = offset;
    for (let y = 0; y < height; y++) {
      const ft = data[p++];
      const row = p;
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? data[row + x - bpp] : 0;
        const b = prev >= 0 ? data[prev + x] : 0;
        const c = prev >= 0 && x >= bpp ? data[prev + x - bpp] : 0;
        const v = data[row + x];
        switch (ft) {
          case 0:
            break;
          case 1:
            data[row + x] = v + a & 255;
            break;
          case 2:
            data[row + x] = v + b & 255;
            break;
          case 3:
            data[row + x] = v + (a + b >> 1) & 255;
            break;
          case 4:
            data[row + x] = v + paeth(a, b, c) & 255;
            break;
          default:
            throw new Error(`png: bad filter ${ft}`);
        }
      }
      prev = row;
      p += stride;
    }
    void width;
    return p;
  }
  function decodePng(bytes) {
    const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
    if (bytes.length < 8 || SIG.some((b, i) => bytes[i] !== b)) throw new Error("png: not a PNG");
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = 8;
    let width = 0;
    let height = 0;
    let depth = 0;
    let ctype = 0;
    let interlace = 0;
    let palette;
    let trns;
    const idat = [];
    while (pos + 8 <= bytes.length) {
      const len = dv.getUint32(pos);
      const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
      const body = bytes.subarray(pos + 8, pos + 8 + len);
      if (body.length !== len) throw new Error("png: truncated chunk");
      pos += 12 + len;
      if (type === "IHDR") {
        const h = new DataView(body.buffer, body.byteOffset, body.byteLength);
        width = h.getUint32(0);
        height = h.getUint32(4);
        depth = body[8];
        ctype = body[9];
        interlace = body[12];
      } else if (type === "PLTE") palette = body;
      else if (type === "tRNS") trns = body;
      else if (type === "IDAT") idat.push(body);
      else if (type === "IEND") break;
    }
    if (!width || !height || width * height > MAX_PIXELS) throw new Error("png: bad size");
    const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ctype];
    if (!channels || ![1, 2, 4, 8, 16].includes(depth)) throw new Error("png: unsupported format");
    const bitsPerPixel = channels * depth;
    const bpp = Math.max(1, bitsPerPixel >> 3);
    const zlib = new Uint8Array(idat.reduce((n, c) => n + c.length, 0));
    let off = 0;
    for (const c of idat) {
      zlib.set(c, off);
      off += c.length;
    }
    const strideOf = (w) => Math.ceil(w * bitsPerPixel / 8);
    const passes = interlace ? [
      [0, 0, 8, 8],
      [4, 0, 8, 8],
      [0, 4, 4, 8],
      [2, 0, 4, 4],
      [0, 2, 2, 4],
      [1, 0, 2, 2],
      [0, 1, 1, 2]
    ] : [[0, 0, 1, 1]];
    let expected = 0;
    for (const [x0, y0, dx, dy] of passes) {
      const pw = Math.ceil((width - x0) / dx);
      const ph = Math.ceil((height - y0) / dy);
      if (pw > 0 && ph > 0) expected += ph * (1 + strideOf(pw));
    }
    const raw = inflate(zlib, expected);
    if (raw.length < expected) throw new Error("png: image data too short");
    const rgba = new Uint8Array(width * height * 4);
    const sample = (row, x, ch) => {
      if (depth === 8) return raw[row + x * channels + ch];
      if (depth === 16) return raw[row + (x * channels + ch) * 2];
      const bit = (x * channels + ch) * depth;
      const v = raw[row + (bit >> 3)] >> 8 - depth - (bit & 7) & (1 << depth) - 1;
      return ctype === 3 ? v : Math.round(v * 255 / ((1 << depth) - 1));
    };
    const raw16 = (row, x, ch) => raw[row + (x * channels + ch) * 2] << 8 | raw[row + (x * channels + ch) * 2 + 1];
    let p = 0;
    for (const [x0, y0, dx, dy] of passes) {
      const pw = Math.ceil((width - x0) / dx);
      const ph = Math.ceil((height - y0) / dy);
      if (pw <= 0 || ph <= 0) continue;
      const stride = strideOf(pw);
      const start = p;
      p = unfilter(raw, p, pw, ph, bpp, stride);
      for (let y = 0; y < ph; y++) {
        const row = start + y * (stride + 1) + 1;
        for (let x = 0; x < pw; x++) {
          const o = ((y0 + y * dy) * width + (x0 + x * dx)) * 4;
          let r, g, b;
          let a = 255;
          if (ctype === 3) {
            const i = sample(row, x, 0);
            if (!palette || i * 3 + 2 >= palette.length) throw new Error("png: bad palette index");
            r = palette[i * 3];
            g = palette[i * 3 + 1];
            b = palette[i * 3 + 2];
            if (trns && i < trns.length) a = trns[i];
          } else if (ctype === 0 || ctype === 4) {
            r = g = b = sample(row, x, 0);
            if (ctype === 4) a = sample(row, x, 1);
            else if (trns && trns.length >= 2) {
              const key2 = trns[0] << 8 | trns[1];
              const v = depth === 16 ? raw16(row, x, 0) : depth === 8 ? raw[row + x] : raw[row + (x * depth >> 3)] >> 8 - depth - (x * depth & 7) & (1 << depth) - 1;
              if (v === key2) a = 0;
            }
          } else {
            r = sample(row, x, 0);
            g = sample(row, x, 1);
            b = sample(row, x, 2);
            if (ctype === 6) a = sample(row, x, 3);
            else if (trns && trns.length >= 6) {
              const k = [0, 2, 4].map((i) => trns[i] << 8 | trns[i + 1]);
              const v = depth === 16 ? [0, 1, 2].map((c) => raw16(row, x, c)) : [r, g, b];
              if (v[0] === k[0] && v[1] === k[1] && v[2] === k[2]) a = 0;
            }
          }
          rgba[o] = r;
          rgba[o + 1] = g;
          rgba[o + 2] = b;
          rgba[o + 3] = a;
        }
      }
    }
    return { width, height, rgba };
  }

  // vt/kitty.ts
  var ID = E.GhosttyRenderStateImageData;
  var KD = E.GhosttyKittyGraphicsImageData;
  var installed = /* @__PURE__ */ new WeakSet();
  function installPngDecoder(vt2, log2) {
    if (installed.has(vt2) || !vt2.features.kittyGraphics) return;
    installed.add(vt2);
    const fn = vt2.callback("decode_png", { params: ["i32", "i32", "i32", "i32", "i32"], result: "i32" }, (_ud, allocator, data, len, out) => {
      try {
        const img = decodePng(vt2.copyOut(data >>> 0, len >>> 0));
        const p = vt2.ex.ghostty_alloc(allocator, img.rgba.length) >>> 0;
        if (!p) return 0;
        vt2.u8.set(img.rgba, p);
        const f = S.GhosttySysImage.f;
        const dv = vt2.dv;
        dv.setUint32((out >>> 0) + f.width, img.width, true);
        dv.setUint32((out >>> 0) + f.height, img.height, true);
        dv.setUint32((out >>> 0) + f.data, p, true);
        dv.setUint32((out >>> 0) + f.data_len, img.rgba.length, true);
        return 1;
      } catch (e) {
        log2?.(`PNG decode failed: ${e.message}`);
        return 0;
      }
    });
    vt2.check(vt2.ex.ghostty_sys_set(E.GhosttySysOption.DECODE_PNG, fn), "sys_set decode_png");
  }
  var KittyImages = class {
    constructor(vt2) {
      this.vt = vt2;
      this.iter = vt2.construct("image_iterator_new", (slot) => vt2.ex.ghostty_render_state_image_iterator_new(0, slot));
    }
    iter;
    disposed = false;
    /** Placements of the last render state update, in iteration order. */
    placements(rs) {
      const vt2 = this.vt;
      const ex = vt2.ex;
      const out = [];
      vt2.withScratch((take) => {
        const slot = take(4);
        vt2.dv.setUint32(slot, this.iter, true);
        if (ex.ghostty_render_state_get(rs.handle, E.GhosttyRenderStateData.IMAGE_ITERATOR, slot) !== OK) return;
        const v = take(8);
        const u32 = (k) => ex.ghostty_render_state_image_get(this.iter, k, v) === OK ? vt2.dv.getUint32(v, true) : 0;
        const i32 = (k) => ex.ghostty_render_state_image_get(this.iter, k, v) === OK ? vt2.dv.getInt32(v, true) : 0;
        while (ex.ghostty_render_state_image_iterator_next(this.iter)) {
          if (i32(ID.PROTOCOL) !== E.GhosttyImageProtocol.KITTY) continue;
          ex.ghostty_render_state_image_get(this.iter, ID.IMAGE_GENERATION, v);
          const generation = vt2.dv.getBigUint64(v, true);
          out.push({
            imageId: u32(ID.IMAGE_ID),
            generation,
            layer: Math.max(0, Math.min(2, i32(ID.LAYER))),
            z: i32(ID.Z),
            col: i32(ID.VIEWPORT_COL),
            row: i32(ID.VIEWPORT_ROW),
            offsetX: u32(ID.CELL_OFFSET_X),
            offsetY: u32(ID.CELL_OFFSET_Y),
            width: u32(ID.PIXEL_WIDTH),
            height: u32(ID.PIXEL_HEIGHT),
            sx: u32(ID.SOURCE_X),
            sy: u32(ID.SOURCE_Y),
            sw: u32(ID.SOURCE_WIDTH),
            sh: u32(ID.SOURCE_HEIGHT)
          });
        }
      });
      return out;
    }
    graphics(term2) {
      const vt2 = this.vt;
      return vt2.withScratch((take) => {
        const p = take(4);
        return vt2.ex.ghostty_terminal_get(term2.handle, E.GhosttyTerminalData.KITTY_GRAPHICS, p) === OK ? vt2.dv.getUint32(p, true) : 0;
      });
    }
    /** Reads and converts an image's pixels (call while the terminal is unchanged since the update). */
    pixels(term2, imageId) {
      const vt2 = this.vt;
      const ex = vt2.ex;
      const g = this.graphics(term2);
      if (!g) return void 0;
      const img = ex.ghostty_kitty_graphics_image(g, imageId) >>> 0;
      if (!img) return void 0;
      return vt2.withScratch((take) => {
        const v = take(8);
        const u32 = (k) => ex.ghostty_kitty_graphics_image_get(img, k, v) === OK ? vt2.dv.getUint32(v, true) : 0;
        const width = u32(KD.WIDTH);
        const height = u32(KD.HEIGHT);
        const format2 = u32(KD.FORMAT);
        if (ex.ghostty_kitty_graphics_image_get(img, KD.PIXELS, v) !== OK) return void 0;
        const ptr = vt2.dv.getUint32(v, true);
        const len = vt2.dv.getUint32(v + 4, true);
        if (!width || !height || !len) return void 0;
        const src = vt2.u8.subarray(ptr, ptr + len);
        const n = width * height;
        const rgba = new Uint8ClampedArray(n * 4);
        const F = E.GhosttyKittyImageFormat;
        if (format2 === F.RGBA) rgba.set(src.subarray(0, n * 4));
        else
          for (let i = 0; i < n; i++) {
            const o = i * 4;
            if (format2 === F.RGB) {
              rgba[o] = src[i * 3];
              rgba[o + 1] = src[i * 3 + 1];
              rgba[o + 2] = src[i * 3 + 2];
              rgba[o + 3] = 255;
            } else if (format2 === F.GRAY_ALPHA) {
              rgba[o] = rgba[o + 1] = rgba[o + 2] = src[i * 2];
              rgba[o + 3] = src[i * 2 + 1];
            } else {
              rgba[o] = rgba[o + 1] = rgba[o + 2] = src[i];
              rgba[o + 3] = 255;
            }
          }
        return { width, height, rgba };
      });
    }
    /** Advances animations; returns ms until the next frame is due, if any. */
    tick(term2, nowMs) {
      const vt2 = this.vt;
      const g = this.graphics(term2);
      if (!g) return void 0;
      return vt2.withScratch((take) => {
        const next = take(8);
        const f = vt2.ex.ghostty_kitty_graphics_animation_tick;
        if (f(g, BigInt(Math.floor(nowMs)), next) !== OK) return void 0;
        const at = Number(vt2.dv.getBigUint64(next, true));
        return at > 0 ? Math.max(0, at - nowMs) : void 0;
      });
    }
    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      this.vt.ex.ghostty_render_state_image_iterator_free(this.iter);
    }
  };

  // vt/loader.ts
  var VtVersionError = class extends Error {
  };
  var WASI_ESUCCESS = 0;
  var WASI_EBADF = 8;
  var WASI_ENOSYS = 52;
  function randomFill(bytes) {
    for (let off = 0; off < bytes.length; off += 65536) {
      globalThis.crypto.getRandomValues(bytes.subarray(off, Math.min(bytes.length, off + 65536)));
    }
  }
  function wasiImports(ref, log2) {
    const mem = () => ref.memory;
    const dv = () => new DataView(mem().buffer);
    const dec2 = new TextDecoder();
    let pending = "";
    const imports = {
      clock_time_get(_id, _precision, out) {
        const now = typeof performance !== "undefined" ? performance.timeOrigin + performance.now() : Date.now();
        dv().setBigUint64(out, BigInt(Math.round(now * 1e6)), true);
        return WASI_ESUCCESS;
      },
      clock_res_get(_id, out) {
        dv().setBigUint64(out, 1000n, true);
        return WASI_ESUCCESS;
      },
      random_get(ptr, len) {
        randomFill(new Uint8Array(mem().buffer, ptr, len));
        return WASI_ESUCCESS;
      },
      fd_write(fd, iovs, iovsLen, nwritten) {
        if (fd !== 1 && fd !== 2) return WASI_EBADF;
        const view = dv();
        let total = 0;
        for (let i = 0; i < iovsLen; i++) {
          const p = view.getUint32(iovs + i * 8, true);
          const n = view.getUint32(iovs + i * 8 + 4, true);
          pending += dec2.decode(new Uint8Array(mem().buffer, p, n), { stream: true });
          total += n;
        }
        let nl;
        while ((nl = pending.indexOf("\n")) >= 0) {
          log2(pending.slice(0, nl));
          pending = pending.slice(nl + 1);
        }
        view.setUint32(nwritten, total, true);
        return WASI_ESUCCESS;
      },
      environ_sizes_get(count, size) {
        dv().setUint32(count, 0, true);
        dv().setUint32(size, 0, true);
        return WASI_ESUCCESS;
      },
      environ_get() {
        return WASI_ESUCCESS;
      },
      args_sizes_get(count, size) {
        dv().setUint32(count, 0, true);
        dv().setUint32(size, 0, true);
        return WASI_ESUCCESS;
      },
      args_get() {
        return WASI_ESUCCESS;
      },
      sched_yield() {
        return WASI_ESUCCESS;
      },
      proc_exit(code) {
        throw new Error(`libghostty-vt called proc_exit(${code})`);
      }
    };
    return imports;
  }
  function buildImports(module, ref, log2) {
    const imports = {};
    const wasi = wasiImports(ref, log2);
    for (const imp of WebAssembly.Module.imports(module)) {
      if (imp.kind !== "function") throw new Error(`libghostty-vt imports unsupported ${imp.kind} ${imp.module}.${imp.name}`);
      const table = imports[imp.module] ??= {};
      if (imp.module === "wasi_snapshot_preview1" && wasi[imp.name]) {
        table[imp.name] = wasi[imp.name];
      } else {
        table[imp.name] = (() => WASI_ENOSYS);
      }
    }
    return imports;
  }
  async function loadVt(source, opts = {}) {
    const module = source instanceof WebAssembly.Module ? source : await WebAssembly.compile(source);
    const r = {};
    const instance = await WebAssembly.instantiate(module, buildImports(module, r, opts.log ?? (() => void 0)));
    return finish(instance, opts, r);
  }
  function loadVtSync(source, opts = {}) {
    const module = source instanceof WebAssembly.Module ? source : new WebAssembly.Module(source);
    const r = {};
    const instance = new WebAssembly.Instance(module, buildImports(module, r, opts.log ?? (() => void 0)));
    return finish(instance, opts, r);
  }
  function finish(instance, opts, r) {
    const ex = instance.exports;
    r.memory = ex.memory;
    if (typeof ex._initialize === "function") ex._initialize();
    const vt2 = new Vt(instance, opts);
    if (opts.strictVersion !== false && vt2.version !== BINDINGS_VERSION) {
      throw new VtVersionError(`libghostty-vt ${vt2.version} does not match the bindings (${BINDINGS_VERSION}); regenerate vt/layout.generated.ts`);
    }
    installPngDecoder(vt2, opts.log);
    return vt2;
  }

  // vt/input.ts
  var Mods = {
    SHIFT: 1 << 0,
    CTRL: 1 << 1,
    ALT: 1 << 2,
    SUPER: 1 << 3,
    CAPS_LOCK: 1 << 4,
    NUM_LOCK: 1 << 5,
    SHIFT_RIGHT: 1 << 6,
    CTRL_RIGHT: 1 << 7,
    ALT_RIGHT: 1 << 8,
    SUPER_RIGHT: 1 << 9
  };
  var KEY_CODES = (() => {
    const m = /* @__PURE__ */ new Map();
    for (const [name2, value] of Object.entries(E.GhosttyKey)) {
      if (name2 === "UNIDENTIFIED") continue;
      const code = /^[A-Z]$/.test(name2) ? `Key${name2}` : name2.split("_").map((p) => p.charAt(0) + p.slice(1).toLowerCase()).join("");
      m.set(code, value);
    }
    m.set("OSLeft", E.GhosttyKey.META_LEFT);
    m.set("OSRight", E.GhosttyKey.META_RIGHT);
    return m;
  })();
  var KA = E.GhosttyKeyAction;
  var KeyEncoder = class {
    constructor(vt2) {
      this.vt = vt2;
      this.encoder = vt2.construct("key_encoder_new", (slot) => vt2.ex.ghostty_key_encoder_new(0, slot));
      this.event = vt2.construct("key_event_new", (slot) => vt2.ex.ghostty_key_event_new(0, slot));
      this.out = vt2.alloc(this.outCap);
    }
    encoder;
    event;
    textPtr = 0;
    textCap = 0;
    out = 0;
    outCap = 256;
    disposed = false;
    macOptionAsAlt = "false";
    /** Copies the terminal's keyboard modes (cursor keys, keypad, Kitty flags...). */
    sync(term2, kittyKeyboard = true) {
      const vt2 = this.vt;
      vt2.check(vt2.ex.ghostty_key_encoder_set_from_terminal(this.encoder, term2.handle), "key_encoder_set_from_terminal");
      vt2.withScratch((take) => {
        const p = take(4);
        vt2.dv.setInt32(p, E.GhosttyOptionAsAlt[this.macOptionAsAlt.toUpperCase()], true);
        vt2.check(vt2.ex.ghostty_key_encoder_set(this.encoder, E.GhosttyKeyEncoderOption.MACOS_OPTION_AS_ALT, p), "option as alt");
        if (!kittyKeyboard) {
          vt2.u8[p] = 0;
          vt2.check(vt2.ex.ghostty_key_encoder_set(this.encoder, E.GhosttyKeyEncoderOption.KITTY_FLAGS, p), "kitty flags");
        }
      });
    }
    encode(k) {
      const vt2 = this.vt;
      const ex = vt2.ex;
      const ev = this.event;
      ex.ghostty_key_event_set_action(ev, k.action === "release" ? KA.RELEASE : k.action === "repeat" ? KA.REPEAT : KA.PRESS);
      ex.ghostty_key_event_set_key(ev, k.key);
      ex.ghostty_key_event_set_mods(ev, k.mods);
      ex.ghostty_key_event_set_consumed_mods(ev, k.consumedMods ?? 0);
      ex.ghostty_key_event_set_composing(ev, k.composing ? 1 : 0);
      ex.ghostty_key_event_set_unshifted_codepoint(ev, k.unshifted ?? 0);
      const text = k.text && !/^[\x00-\x1f\x7f]/.test(k.text) ? enc.encode(k.text) : new Uint8Array(0);
      if (text.length > this.textCap) {
        vt2.free(this.textPtr, this.textCap);
        this.textCap = Math.max(64, text.length);
        this.textPtr = vt2.alloc(this.textCap);
      }
      if (text.length) vt2.u8.set(text, this.textPtr);
      vt2.withScratch((take) => {
        const s = take(8, 4);
        vt2.dv.setUint32(s, text.length ? this.textPtr : 0, true);
        vt2.dv.setUint32(s + 4, text.length, true);
        vt2.check(ex.ghostty_key_event_set_utf8(ev, s), "key_event_set_utf8");
      });
      return this.run((buf, cap, written) => ex.ghostty_key_encoder_encode(this.encoder, ev, buf, cap, written));
    }
    run(call) {
      const vt2 = this.vt;
      for (; ; ) {
        const r = vt2.withScratch((take) => {
          const w = take(4);
          const res = call(this.out, this.outCap, w);
          return { res, n: vt2.dv.getUint32(w, true) };
        });
        if (r.res === OK) return vt2.copyOut(this.out, r.n);
        if (r.res !== OUT_OF_SPACE) vt2.check(r.res, "key_encoder_encode");
        vt2.free(this.out, this.outCap);
        this.outCap = Math.max(r.n, this.outCap * 2);
        this.out = vt2.alloc(this.outCap);
      }
    }
    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      this.vt.ex.ghostty_key_event_free(this.event);
      this.vt.ex.ghostty_key_encoder_free(this.encoder);
      this.vt.free(this.textPtr, this.textCap);
      this.vt.free(this.out, this.outCap);
    }
  };
  var MA = E.GhosttyMouseAction;
  var MouseEncoder = class {
    constructor(vt2) {
      this.vt = vt2;
      this.encoder = vt2.construct("mouse_encoder_new", (slot) => vt2.ex.ghostty_mouse_encoder_new(0, slot));
      this.event = vt2.construct("mouse_event_new", (slot) => vt2.ex.ghostty_mouse_event_new(0, slot));
      this.out = vt2.alloc(128);
      vt2.withScratch((take) => {
        const p = take(1);
        vt2.u8[p] = 1;
        vt2.check(vt2.ex.ghostty_mouse_encoder_set(this.encoder, E.GhosttyMouseEncoderOption.TRACK_LAST_CELL, p), "track last cell");
      });
    }
    encoder;
    event;
    out;
    disposed = false;
    sync(term2) {
      this.vt.check(this.vt.ex.ghostty_mouse_encoder_set_from_terminal(this.encoder, term2.handle), "mouse_encoder_set_from_terminal");
    }
    setGeometry(g) {
      const vt2 = this.vt;
      vt2.withScratch((take) => {
        const s = S.GhosttyMouseEncoderSize;
        const p = vt2.sized(take(s.size), s.size);
        const dv = vt2.dv;
        const u = (k, v) => dv.setUint32(p + s.f[k], Math.max(0, Math.round(v ?? 0)), true);
        u("screen_width", g.screenWidth);
        u("screen_height", g.screenHeight);
        u("cell_width", Math.max(1, g.cellWidth));
        u("cell_height", Math.max(1, g.cellHeight));
        u("padding_top", g.paddingTop);
        u("padding_bottom", g.paddingBottom);
        u("padding_left", g.paddingLeft);
        u("padding_right", g.paddingRight);
        vt2.check(vt2.ex.ghostty_mouse_encoder_set(this.encoder, E.GhosttyMouseEncoderOption.SIZE, p), "mouse size");
      });
    }
    setAnyButtonPressed(pressed) {
      const vt2 = this.vt;
      vt2.withScratch((take) => {
        const p = take(1);
        vt2.u8[p] = pressed ? 1 : 0;
        vt2.check(vt2.ex.ghostty_mouse_encoder_set(this.encoder, E.GhosttyMouseEncoderOption.ANY_BUTTON_PRESSED, p), "any button pressed");
      });
    }
    reset() {
      this.vt.ex.ghostty_mouse_encoder_reset(this.encoder);
    }
    encode(m) {
      const vt2 = this.vt;
      const ex = vt2.ex;
      const ev = this.event;
      ex.ghostty_mouse_event_set_action(ev, m.action === "press" ? MA.PRESS : m.action === "release" ? MA.RELEASE : MA.MOTION);
      if (m.button) ex.ghostty_mouse_event_set_button(ev, m.button);
      else ex.ghostty_mouse_event_clear_button(ev);
      ex.ghostty_mouse_event_set_mods(ev, m.mods);
      return vt2.withScratch((take) => {
        const pos = take(S.GhosttyMousePosition.size, 4);
        vt2.dv.setFloat32(pos + S.GhosttyMousePosition.f.x, m.x, true);
        vt2.dv.setFloat32(pos + S.GhosttyMousePosition.f.y, m.y, true);
        ex.ghostty_mouse_event_set_position(ev, pos);
        const w = take(4);
        const r = ex.ghostty_mouse_encoder_encode(this.encoder, ev, this.out, 128, w);
        if (r !== OK) return new Uint8Array(0);
        return vt2.copyOut(this.out, vt2.dv.getUint32(w, true));
      });
    }
    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      this.vt.ex.ghostty_mouse_event_free(this.event);
      this.vt.ex.ghostty_mouse_encoder_free(this.encoder);
      this.vt.free(this.out, 128);
    }
  };
  function encodeFocus(vt2, gained) {
    return vt2.withScratch((take) => {
      const buf = take(16, 1);
      const w = take(4);
      vt2.check(vt2.ex.ghostty_focus_encode(gained ? E.GhosttyFocusEvent.GAINED : E.GhosttyFocusEvent.LOST, buf, 16, w), "focus_encode");
      return vt2.copyOut(buf, vt2.dv.getUint32(w, true));
    });
  }

  // vt/render.ts
  var RD = E.GhosttyRenderStateData;
  var RowD = E.GhosttyRenderStateRowData;
  var CellD = E.GhosttyRenderStateRowCellsData;
  var CT = E.GhosttyCellContentTag;
  var CURSOR_STYLE = ["bar", "block", "underline", "hollow"];
  function bits(name2) {
    return P.GhosttyCell.bits[name2];
  }
  var B_TAG = bits("content_tag");
  var B_CP = bits("content.CODEPOINT.codepoint");
  var B_STYLE = bits("style_id");
  var B_WIDE = bits("wide");
  var B_LINK = bits("hyperlink");
  var B_PAL = bits("content.BG_COLOR_PALETTE.index");
  var B_R = bits("content.BG_COLOR_RGB.r");
  var B_G = bits("content.BG_COLOR_RGB.g");
  var B_B = bits("content.BG_COLOR_RGB.b");
  function field(lo, hi, [lsb, width]) {
    let v;
    if (lsb >= 32) v = hi >>> lsb - 32;
    else if (lsb + width <= 32) v = lo >>> lsb;
    else v = lo >>> lsb | hi << 32 - lsb;
    return width >= 32 ? v >>> 0 : v & (1 << width) - 1;
  }
  var SF = P.GhosttyStyleFlags.bits;
  function readStyleColor(vt2, p, palette) {
    const u8 = vt2.u8;
    const tag = u8[p + S.GhosttyStyleColor.f.tag];
    const v = p + S.GhosttyStyleColor.f.value;
    if (tag === E.GhosttyStyleColorTag.PALETTE) return { rgb: palette[u8[v]], index: u8[v] };
    if (tag === E.GhosttyStyleColorTag.RGB) return { rgb: u8[v] << 16 | u8[v + 1] << 8 | u8[v + 2], index: -1 };
    return { rgb: void 0, index: -1 };
  }
  var decoder = new TextDecoder();
  function parseStyle(vt2, style, palette) {
    const raw = vt2.dv.getUint16(style + S.GhosttyStyle.f.flags, true);
    const bit = (k) => raw >>> SF[k][0] & (1 << SF[k][1]) - 1;
    let flags = 0;
    if (bit("bold")) flags |= 1 /* Bold */;
    if (bit("italic")) flags |= 2 /* Italic */;
    if (bit("faint")) flags |= 4 /* Faint */;
    if (bit("blink")) flags |= 8 /* Blink */;
    if (bit("inverse")) flags |= 16 /* Inverse */;
    if (bit("invisible")) flags |= 32 /* Invisible */;
    if (bit("strikethrough")) flags |= 64 /* Strikethrough */;
    if (bit("overline")) flags |= 128 /* Overline */;
    const fg = readStyleColor(vt2, style + S.GhosttyStyle.f.fg_color, palette);
    if (fg.index >= 0 && fg.index < 8) flags |= 1024 /* FgBasePalette */;
    return {
      flags,
      underline: bit("underline"),
      fg: fg.rgb,
      fgIndex: fg.index,
      bg: readStyleColor(vt2, style + S.GhosttyStyle.f.bg_color, palette).rgb,
      underlineColor: readStyleColor(vt2, style + S.GhosttyStyle.f.underline_color, palette).rgb
    };
  }
  var RenderState = class _RenderState {
    constructor(vt2) {
      this.vt = vt2;
      this.handle = vt2.construct("render_state_new", (slot) => vt2.ex.ghostty_render_state_new(0, slot));
      this.rowIter = vt2.construct("row_iterator_new", (slot) => vt2.ex.ghostty_render_state_row_iterator_new(0, slot));
      this.rowCells = vt2.construct("row_cells_new", (slot) => vt2.ex.ghostty_render_state_row_cells_new(0, slot));
      this.buf = vt2.alloc(_RenderState.BUF);
      vt2.leaks?.register(this, "render state", this);
    }
    handle;
    rowIter;
    rowCells;
    disposed = false;
    /** Scratch for per-row reads, allocated once. */
    buf;
    static BUF = 4096;
    /** Captures the terminal as it is now. */
    update(term2) {
      this.vt.check(this.vt.ex.ghostty_render_state_update(this.handle, term2.handle), "render_state_update");
    }
    getU(data, size, read) {
      return this.vt.withScratch((take) => {
        const p = take(Math.max(size, 8));
        const r = this.vt.ex.ghostty_render_state_get(this.handle, data, p);
        if (r === NO_VALUE) return void 0;
        this.vt.check(r, `render_state_get ${data}`);
        return read(p);
      });
    }
    get dirty() {
      const d = this.getU(RD.DIRTY, 4, (p) => this.vt.dv.getInt32(p, true));
      return d === E.GhosttyRenderStateDirty.FULL ? "full" : d === E.GhosttyRenderStateDirty.PARTIAL ? "partial" : "clean";
    }
    get cols() {
      return this.getU(RD.COLS, 2, (p) => this.vt.dv.getUint16(p, true));
    }
    get rows() {
      return this.getU(RD.ROWS, 2, (p) => this.vt.dv.getUint16(p, true));
    }
    /** Marks the frame fully drawn (clears global and per-row dirty state). */
    clean() {
      this.vt.check(this.vt.ex.ghostty_render_state_clean(this.handle), "render_state_clean");
    }
    /** Forces the next frame to be a full redraw. */
    markFull() {
      this.vt.withScratch((take) => {
        const p = take(4);
        this.vt.dv.setInt32(p, E.GhosttyRenderStateDirty.FULL, true);
        this.vt.check(this.vt.ex.ghostty_render_state_set(this.handle, E.GhosttyRenderStateOption.DIRTY, p), "render_state_set dirty");
      });
    }
    colors() {
      const vt2 = this.vt;
      return vt2.withScratch((take) => {
        const s = S.GhosttyRenderStateColors;
        const p = vt2.sized(take(s.size), s.size);
        vt2.check(vt2.ex.ghostty_render_state_get(this.handle, RD.COLORS, p), "render colors");
        const palette = [];
        for (let i = 0; i < 256; i++) palette.push(vt2.rgb(p + s.f.palette + i * 3));
        return {
          foreground: vt2.rgb(p + s.f.foreground),
          background: vt2.rgb(p + s.f.background),
          cursor: vt2.u8[p + s.f.cursor_has_value] ? vt2.rgb(p + s.f.cursor) : void 0,
          palette
        };
      });
    }
    cursor() {
      const vt2 = this.vt;
      return vt2.withScratch((take) => {
        const s = S.GhosttyRenderStateCursor;
        const p = vt2.sized(take(s.size), s.size);
        vt2.check(vt2.ex.ghostty_render_state_get(this.handle, RD.CURSOR, p), "render cursor");
        const u8 = vt2.u8;
        const dv = vt2.dv;
        const inView = u8[p + s.f.viewport_has_value] !== 0;
        return {
          visible: u8[p + s.f.visible] !== 0,
          blinking: u8[p + s.f.blinking] !== 0,
          passwordInput: u8[p + s.f.password_input] !== 0,
          style: CURSOR_STYLE[dv.getInt32(p + s.f.visual_style, true)] ?? "block",
          x: inView ? dv.getUint16(p + s.f.viewport_x, true) : void 0,
          y: inView ? dv.getUint16(p + s.f.viewport_y, true) : void 0,
          wideTail: u8[p + s.f.wide_tail] !== 0
        };
      });
    }
    /**
     * Reads every row (or only dirty ones). Row data is copied out, so it stays
     * valid after the next update.
     */
    readRows(palette, onlyDirty) {
      const vt2 = this.vt;
      const ex = vt2.ex;
      const out = [];
      vt2.withScratch((take) => {
        const iterSlot = take(4);
        vt2.dv.setUint32(iterSlot, this.rowIter, true);
        vt2.check(ex.ghostty_render_state_get(this.handle, RD.ROW_ITERATOR, iterSlot), "row iterator");
        const cellsSlot = take(4);
        const view = take(S.GhosttyCellsView.size);
        const sel = take(S.GhosttyRenderStateRowSelection.size);
        const tmp = take(8);
        const idp = take(16);
        const style = take(S.GhosttyStyle.size);
        const gbuf = take(S.GhosttyBuffer.size);
        let y = 0;
        while (ex.ghostty_render_state_row_iterator_next(this.rowIter)) {
          const rowY = y++;
          vt2.check(ex.ghostty_render_state_row_get(this.rowIter, RowD.DIRTY, tmp), "row dirty");
          const dirty = vt2.u8[tmp] !== 0;
          if (onlyDirty && !dirty) continue;
          ex.ghostty_render_state_row_get(this.rowIter, RowD.ID, idp);
          const dv = vt2.dv;
          const id = `${dv.getUint32(idp, true)}:${dv.getUint32(idp + 4, true)}:${dv.getUint32(idp + 8, true)}:${dv.getUint32(idp + 12, true)}`;
          vt2.sized(sel, S.GhosttyRenderStateRowSelection.size);
          const sr = ex.ghostty_render_state_row_get(this.rowIter, RowD.SELECTION, sel);
          const selection = sr === OK ? [vt2.dv.getUint16(sel + S.GhosttyRenderStateRowSelection.f.start_x, true), vt2.dv.getUint16(sel + S.GhosttyRenderStateRowSelection.f.end_x, true)] : void 0;
          vt2.check(ex.ghostty_render_state_row_get(this.rowIter, RowD.CELLS_RAW, view), "row cells raw");
          const cellsPtr = vt2.dv.getUint32(view + S.GhosttyCellsView.f.ptr, true);
          const n = vt2.dv.getUint32(view + S.GhosttyCellsView.f.len, true);
          const raw = new Uint32Array(vt2.u8.slice(cellsPtr, cellsPtr + n * 8).buffer);
          vt2.dv.setUint32(cellsSlot, this.rowCells, true);
          vt2.check(ex.ghostty_render_state_row_get(this.rowIter, RowD.CELLS, cellsSlot), "row cells");
          const cells = new Array(n);
          const styles = /* @__PURE__ */ new Map();
          for (let x = 0; x < n; x++) {
            const lo = raw[x * 2];
            const hi = raw[x * 2 + 1];
            const tag = field(lo, hi, B_TAG);
            const styleId = field(lo, hi, B_STYLE);
            const cell = { text: "", wide: field(lo, hi, B_WIDE), flags: field(lo, hi, B_LINK) ? 256 /* Hyperlink */ : 0, underline: 0 /* None */, fg: void 0, bg: void 0, underlineColor: void 0, fgIndex: -1 };
            if (tag === CT.CODEPOINT) {
              const cp = field(lo, hi, B_CP);
              if (cp) cell.text = String.fromCodePoint(cp);
            } else if (tag === CT.BG_COLOR_PALETTE) {
              cell.bg = palette[field(lo, hi, B_PAL)];
            } else if (tag === CT.BG_COLOR_RGB) {
              cell.bg = field(lo, hi, B_R) << 16 | field(lo, hi, B_G) << 8 | field(lo, hi, B_B);
            }
            const needText = tag === CT.CODEPOINT_GRAPHEME;
            if (needText || styleId !== 0 && !styles.has(styleId)) {
              ex.ghostty_render_state_row_cells_select(this.rowCells, x);
              if (needText) {
                const g = S.GhosttyBuffer.f;
                const d2 = vt2.dv;
                d2.setUint32(gbuf + g.ptr, this.buf, true);
                d2.setUint32(gbuf + g.cap, _RenderState.BUF, true);
                if (ex.ghostty_render_state_row_cells_get(this.rowCells, CellD.GRAPHEMES_UTF8, gbuf) === OK) {
                  const len = vt2.dv.getUint32(gbuf + g.len, true);
                  cell.text = decoder.decode(vt2.u8.subarray(this.buf, this.buf + len));
                }
              }
              if (styleId !== 0 && !styles.has(styleId) && ex.ghostty_render_state_row_cells_get(this.rowCells, CellD.STYLE, style) === OK) {
                styles.set(styleId, parseStyle(vt2, style, palette));
              }
            }
            const st = styleId !== 0 ? styles.get(styleId) : void 0;
            if (st) {
              cell.flags |= st.flags;
              cell.underline = st.underline;
              cell.fg = st.fg;
              cell.fgIndex = st.fgIndex;
              if (st.bg !== void 0) cell.bg = st.bg;
              cell.underlineColor = st.underlineColor;
            }
            if (selection && x >= selection[0] && x <= selection[1]) cell.flags |= 512 /* Selected */;
            cells[x] = cell;
          }
          out.push({ y: rowY, dirty, id, cells, selection });
        }
      });
      return out;
    }
    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      this.vt.leaks?.unregister(this);
      this.vt.ex.ghostty_render_state_row_cells_free(this.rowCells);
      this.vt.ex.ghostty_render_state_row_iterator_free(this.rowIter);
      this.vt.ex.ghostty_render_state_free(this.handle);
      this.vt.free(this.buf, _RenderState.BUF);
    }
  };
  function rowText(row) {
    let s = "";
    for (const c of row.cells) {
      if (c.wide === 2 /* SpacerTail */ || c.wide === 3 /* SpacerHead */) continue;
      s += c.text && c.text.codePointAt(0) !== 1109742 ? c.text : " ";
    }
    return s.replace(/\s+$/, "");
  }

  // vt/selection.ts
  var TAG = {
    active: E.GhosttyPointTag.ACTIVE,
    viewport: E.GhosttyPointTag.VIEWPORT,
    screen: E.GhosttyPointTag.SCREEN,
    history: E.GhosttyPointTag.HISTORY
  };
  function writePoint(vt2, p, space, c) {
    const dv = vt2.dv;
    dv.setInt32(p + S.GhosttyPoint.f.tag, TAG[space], true);
    const v = p + S.GhosttyPoint.f.value + S.GhosttyPointValue.f.coordinate;
    dv.setUint16(v + S.GhosttyPointCoordinate.f.x, c.x, true);
    dv.setUint32(v + S.GhosttyPointCoordinate.f.y, c.y, true);
  }
  function gridRef(term2, space, c) {
    const vt2 = term2.vt;
    return vt2.withScratch((take) => {
      const pt = take(S.GhosttyPoint.size);
      writePoint(vt2, pt, space, c);
      const out = take(S.GhosttyGridRef.size);
      const r = vt2.ex.ghostty_terminal_grid_ref(term2.handle, pt, out);
      return r === OK ? vt2.copyOut(out, S.GhosttyGridRef.size) : void 0;
    });
  }
  function refPoint(term2, ref, space) {
    const vt2 = term2.vt;
    return vt2.withScratch((take) => {
      const rp = take(ref.length);
      vt2.u8.set(ref, rp);
      const out = take(S.GhosttyPointCoordinate.size);
      const r = vt2.ex.ghostty_terminal_point_from_grid_ref(term2.handle, rp, TAG[space], out);
      if (r !== OK) return void 0;
      return { x: vt2.dv.getUint16(out + S.GhosttyPointCoordinate.f.x, true), y: vt2.dv.getUint32(out + S.GhosttyPointCoordinate.f.y, true) };
    });
  }
  function hyperlinkAt(term2, c) {
    const ref = gridRef(term2, "viewport", c);
    if (!ref) return void 0;
    const vt2 = term2.vt;
    return vt2.withScratch((take) => {
      const rp = take(ref.length);
      vt2.u8.set(ref, rp);
      const w = take(4);
      let r = vt2.ex.ghostty_grid_ref_hyperlink_uri(rp, 0, 0, w);
      if (r === NO_VALUE) return void 0;
      const need = vt2.dv.getUint32(w, true);
      if (!need) return void 0;
      const buf = take(need, 1);
      r = vt2.ex.ghostty_grid_ref_hyperlink_uri(rp, buf, need, w);
      return r === OK ? dec.decode(vt2.u8.subarray(buf, buf + vt2.dv.getUint32(w, true))) : void 0;
    });
  }
  function selEnds(term2, sel, space) {
    const f = S.GhosttySelection.f;
    const start = refPoint(term2, sel.subarray(f.start, f.start + S.GhosttyGridRef.size), space);
    const end = refPoint(term2, sel.subarray(f.end, f.end + S.GhosttyGridRef.size), space);
    if (!start || !end) return void 0;
    return { start, end, rectangle: sel[f.rectangle] !== 0 };
  }
  function selCall(term2, fill) {
    const vt2 = term2.vt;
    return vt2.withScratch((take) => {
      const out = take(S.GhosttySelection.size);
      const r = fill(take, out);
      if (r === NO_VALUE) return void 0;
      vt2.check(r, "select");
      return vt2.copyOut(out, S.GhosttySelection.size);
    });
  }
  function codepoints(vt2, take, chars) {
    if (!chars) return [0, 0];
    const cps = [...chars].map((c) => c.codePointAt(0));
    const p = take(cps.length * 4, 4);
    cps.forEach((cp, i) => vt2.dv.setUint32(p + i * 4, cp, true));
    return [p, cps.length];
  }
  function selectWord(term2, space, c, separators) {
    const ref = gridRef(term2, space, c);
    if (!ref) return void 0;
    const vt2 = term2.vt;
    return selCall(term2, (take, out) => {
      const s = S.GhosttyTerminalSelectWordOptions;
      const o = vt2.sized(take(s.size), s.size);
      vt2.u8.set(ref, o + s.f.ref);
      const [p, n] = codepoints(vt2, take, separators);
      vt2.dv.setUint32(o + s.f.boundary_codepoints, p, true);
      vt2.dv.setUint32(o + s.f.boundary_codepoints_len, n, true);
      return vt2.ex.ghostty_terminal_select_word(term2.handle, o, out);
    });
  }
  function selectAll(term2) {
    return selCall(term2, (_take, out) => term2.vt.ex.ghostty_terminal_select_all(term2.handle, out));
  }
  function selectOutput(term2, space, c) {
    const ref = gridRef(term2, space, c);
    if (!ref) return void 0;
    const vt2 = term2.vt;
    return selCall(term2, (take, out) => {
      const rp = take(ref.length);
      vt2.u8.set(ref, rp);
      return vt2.ex.ghostty_terminal_select_output(term2.handle, rp, out);
    });
  }
  function setSelection(term2, sel) {
    const vt2 = term2.vt;
    vt2.withScratch((take) => {
      let p = 0;
      if (sel) {
        p = take(sel.length);
        vt2.u8.set(sel, p);
      }
      vt2.check(vt2.ex.ghostty_terminal_set(term2.handle, E.GhosttyTerminalOption.SELECTION, p), "set selection");
    });
  }
  function getSelection(term2) {
    const vt2 = term2.vt;
    return vt2.withScratch((take) => {
      const out = take(S.GhosttySelection.size);
      const r = vt2.ex.ghostty_terminal_get(term2.handle, E.GhosttyTerminalData.SELECTION, out);
      return r === OK ? vt2.copyOut(out, S.GhosttySelection.size) : void 0;
    });
  }
  function format(term2, opts = {}) {
    const vt2 = term2.vt;
    const f = vt2.construct("formatter_new", (slot) => vt2.ex.ghostty_formatter_terminal_new(0, slot, term2.handle));
    try {
      return vt2.withScratch((take) => {
        const FO = E.GhosttyFormatterOption;
        const v = take(4);
        vt2.dv.setInt32(v, E.GhosttyFormatterFormat[(opts.format ?? "plain").toUpperCase()], true);
        vt2.check(vt2.ex.ghostty_formatter_set(f, FO.EMIT, v), "formatter emit");
        const b = take(1);
        vt2.u8[b] = opts.trim === false ? 0 : 1;
        vt2.check(vt2.ex.ghostty_formatter_set(f, FO.TRIM, b), "formatter trim");
        const u = take(1);
        vt2.u8[u] = opts.unwrap ? 1 : 0;
        vt2.check(vt2.ex.ghostty_formatter_set(f, FO.UNWRAP, u), "formatter unwrap");
        if (opts.selection) {
          const sp = take(opts.selection.length);
          vt2.u8.set(opts.selection, sp);
          vt2.check(vt2.ex.ghostty_formatter_set(f, FO.SELECTION, sp), "formatter selection");
        }
        const outPtr = take(4);
        const outLen = take(4);
        vt2.check(vt2.ex.ghostty_formatter_format_alloc(f, 0, outPtr, outLen), "formatter_format");
        const p = vt2.dv.getUint32(outPtr, true);
        const n = vt2.dv.getUint32(outLen, true);
        const s = vt2.text(p, n);
        vt2.freeLib(p, n);
        return s;
      });
    } finally {
      vt2.ex.ghostty_formatter_free(f);
    }
  }
  var GT = E.GhosttySelectionGestureEventType;
  var GO = E.GhosttySelectionGestureEventOption;
  var SelectionGesture = class {
    constructor(vt2, term2) {
      this.vt = vt2;
      this.term = term2;
      this.gesture = vt2.construct("selection_gesture_new", (slot) => vt2.ex.ghostty_selection_gesture_new(0, slot));
      const ev = (type) => vt2.construct("gesture_event_new", (slot) => vt2.ex.ghostty_selection_gesture_event_new(0, slot, type));
      this.events = { press: ev(GT.PRESS), release: ev(GT.RELEASE), drag: ev(GT.DRAG), tick: ev(GT.AUTOSCROLL_TICK) };
    }
    gesture;
    events;
    disposed = false;
    setOpt(ev, opt, write, size) {
      const vt2 = this.vt;
      vt2.withScratch((take) => {
        const p = take(size);
        write(p);
        vt2.check(vt2.ex.ghostty_selection_gesture_event_set(ev, opt, p), `gesture option ${opt}`);
      });
    }
    setCommon(ev, o) {
      const vt2 = this.vt;
      if (o.ref) this.setOpt(ev, GO.REF, (p) => vt2.u8.set(o.ref, p), S.GhosttyGridRef.size);
      if (o.x !== void 0 && o.y !== void 0) {
        this.setOpt(
          ev,
          GO.POSITION,
          (p) => {
            vt2.dv.setFloat64(p + S.GhosttySurfacePosition.f.x, o.x, true);
            vt2.dv.setFloat64(p + S.GhosttySurfacePosition.f.y, o.y, true);
          },
          S.GhosttySurfacePosition.size
        );
      }
      if (o.rectangle !== void 0) this.setOpt(ev, GO.RECTANGLE, (p) => vt2.u8[p] = o.rectangle ? 1 : 0, 1);
      if (o.geometry) {
        const g = o.geometry;
        const f = S.GhosttySelectionGestureGeometry.f;
        this.setOpt(
          ev,
          GO.GEOMETRY,
          (p) => {
            const dv = vt2.dv;
            dv.setUint32(p + f.columns, g.columns, true);
            dv.setUint32(p + f.cell_width, Math.max(1, Math.round(g.cellWidth)), true);
            dv.setUint32(p + f.padding_left, Math.max(0, Math.round(g.paddingLeft)), true);
            dv.setUint32(p + f.screen_height, Math.max(1, Math.round(g.screenHeight)), true);
          },
          S.GhosttySelectionGestureGeometry.size
        );
      }
      if (o.separators !== void 0) {
        vt2.withScratch((take) => {
          const [cp, n] = codepoints(vt2, take, o.separators);
          const s = take(8, 4);
          vt2.dv.setUint32(s, cp, true);
          vt2.dv.setUint32(s + 4, n, true);
          vt2.check(vt2.ex.ghostty_selection_gesture_event_set(ev, GO.WORD_BOUNDARY_CODEPOINTS, s), "gesture separators");
        });
      }
    }
    run(ev) {
      const vt2 = this.vt;
      return vt2.withScratch((take) => {
        const out = take(S.GhosttySelection.size);
        const r = vt2.ex.ghostty_selection_gesture_event(this.gesture, this.term.handle, ev, out);
        if (r === NO_VALUE) return void 0;
        vt2.check(r, "selection_gesture_event");
        return vt2.copyOut(out, S.GhosttySelection.size);
      });
    }
    /**
     * A button press. Repeat clicks count when they come within
     * `repeatIntervalMs` and `repeatDistance` pixels of the previous one; the
     * library's defaults for both are zero, which disables double clicks.
     */
    press(o) {
      const vt2 = this.vt;
      const ev = this.events.press;
      this.setCommon(ev, o);
      this.setOpt(ev, GO.TIME_NS, (p) => vt2.dv.setBigUint64(p, BigInt(Math.round(o.timeMs * 1e6)), true), 8);
      this.setOpt(ev, GO.REPEAT_INTERVAL_NS, (p) => vt2.dv.setBigUint64(p, BigInt(Math.round((o.repeatIntervalMs ?? 500) * 1e6)), true), 8);
      this.setOpt(ev, GO.REPEAT_DISTANCE, (p) => vt2.dv.setFloat64(p, o.repeatDistance ?? 6, true), 8);
      if (o.behaviors) {
        const B = E.GhosttySelectionGestureBehavior;
        const f = S.GhosttySelectionGestureBehaviors.f;
        const val = (b) => B[b.toUpperCase()];
        this.setOpt(
          ev,
          GO.BEHAVIORS,
          (p) => {
            vt2.dv.setInt32(p + f.single_click, val(o.behaviors[0]), true);
            vt2.dv.setInt32(p + f.double_click, val(o.behaviors[1]), true);
            vt2.dv.setInt32(p + f.triple_click, val(o.behaviors[2]), true);
          },
          S.GhosttySelectionGestureBehaviors.size
        );
      }
      return this.run(ev);
    }
    drag(o) {
      this.setCommon(this.events.drag, o);
      return this.run(this.events.drag);
    }
    release(ref) {
      if (ref) this.setCommon(this.events.release, { ref });
      this.run(this.events.release);
    }
    /** Scrolls one row in the autoscroll direction and continues the drag. */
    autoscrollTick(o) {
      const vt2 = this.vt;
      const ev = this.events.tick;
      this.setCommon(ev, o);
      this.setOpt(
        ev,
        GO.VIEWPORT,
        (p) => {
          vt2.dv.setUint16(p + S.GhosttyPointCoordinate.f.x, o.viewport.x, true);
          vt2.dv.setUint32(p + S.GhosttyPointCoordinate.f.y, o.viewport.y, true);
        },
        S.GhosttyPointCoordinate.size
      );
      return this.run(ev);
    }
    /** 'up' or 'down' while the pointer is dragged past an edge. */
    get autoscroll() {
      const vt2 = this.vt;
      const v = vt2.withScratch((take) => {
        const p = take(4);
        const r = vt2.ex.ghostty_selection_gesture_get(this.gesture, this.term.handle, E.GhosttySelectionGestureData.AUTOSCROLL, p);
        return r === OK ? vt2.dv.getInt32(p, true) : 0;
      });
      return v === 1 ? "up" : v === 2 ? "down" : "none";
    }
    get dragged() {
      const vt2 = this.vt;
      return vt2.withScratch((take) => {
        const p = take(1);
        return vt2.ex.ghostty_selection_gesture_get(this.gesture, this.term.handle, E.GhosttySelectionGestureData.DRAGGED, p) === OK && vt2.u8[p] !== 0;
      });
    }
    get clickCount() {
      const vt2 = this.vt;
      return vt2.withScratch((take) => {
        const p = take(1);
        return vt2.ex.ghostty_selection_gesture_get(this.gesture, this.term.handle, E.GhosttySelectionGestureData.CLICK_COUNT, p) === OK ? vt2.u8[p] : 0;
      });
    }
    reset() {
      this.vt.ex.ghostty_selection_gesture_reset(this.gesture, this.term.handle);
    }
    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      for (const ev of Object.values(this.events)) this.vt.ex.ghostty_selection_gesture_event_free(ev);
      this.vt.ex.ghostty_selection_gesture_free(this.gesture, this.term.isDisposed ? 0 : this.term.handle);
    }
  };

  // vt/terminal.ts
  var O = E.GhosttyTerminalOption;
  var D = E.GhosttyTerminalData;
  function mode(value, ansi = false) {
    return value & 32767 | (ansi ? 32768 : 0);
  }
  var Modes = {
    INSERT: mode(4, true),
    LINEFEED: mode(20, true),
    CURSOR_KEYS: mode(1),
    REVERSE_COLORS: mode(5),
    ORIGIN: mode(6),
    WRAPAROUND: mode(7),
    CURSOR_BLINKING: mode(12),
    CURSOR_VISIBLE: mode(25),
    KEYPAD_KEYS: mode(66),
    MOUSE_EVENT_X10: mode(9),
    MOUSE_EVENT_NORMAL: mode(1e3),
    MOUSE_EVENT_BUTTON: mode(1002),
    MOUSE_EVENT_ANY: mode(1003),
    FOCUS_EVENT: mode(1004),
    MOUSE_ALTERNATE_SCROLL: mode(1007),
    ALT_SCREEN: mode(1047),
    ALT_SCREEN_1049: mode(1049),
    BRACKETED_PASTE: mode(2004),
    SYNCHRONIZED_OUTPUT: mode(2026),
    GRAPHEME_CLUSTER: mode(2027),
    REPORT_COLOR_SCHEME: mode(2031),
    IN_BAND_SIZE_REPORTS: mode(2048),
    KITTY_PASTE_EVENTS: mode(5522)
  };
  var LOCATIONS = ["standard", "selection", "primary"];
  var GHOSTTY_MODE_DEFAULTS = { [mode(2027)]: true };
  var SEMANTIC_KIND = ["promptStart", "promptStart", "inputStart", "outputStart", "commandEnd"];
  var PROMPT_KIND = ["primary", "right", "continuation", "secondary"];
  var STATUS_STATE = ["idle", "working", "done", "blocked", "error", "clear"];
  var STATUS_KIND = ["none", "permission", "question", "auth"];
  var PROGRESS_STATE = ["remove", "set", "error", "indeterminate", "pause"];
  var STRING_KIND = ["apc", "dcs", "osc"];
  var registry = /* @__PURE__ */ new WeakMap();
  var nextId2 = 1;
  function lookup(vt2, userdata) {
    return registry.get(vt2)?.get(userdata >>> 0);
  }
  var Terminal = class _Terminal {
    constructor(vt2, handle2, effects) {
      this.vt = vt2;
      this.handle = handle2;
      this.id = nextId2++;
      this.effects = effects;
      let map = registry.get(vt2);
      if (!map) registry.set(vt2, map = /* @__PURE__ */ new Map());
      map.set(this.id, this);
      vt2.check(vt2.ex.ghostty_terminal_set(handle2, O.USERDATA, this.id), "set userdata");
      vt2.leaks?.register(this, `terminal ${this.id}`, this);
    }
    id;
    disposed = false;
    inPtr = 0;
    inCap = 0;
    stopPtr = 0;
    replyStrings = [];
    effects;
    /** Data for an in-flight paste, read by the mime-reader thunk. */
    pasteData;
    static create(vt2, opts) {
      const handle2 = vt2.construct("ghostty_terminal_new", (slot) => vt2.ex.ghostty_terminal_new(0, slot, opts.cols, opts.rows));
      const t = new _Terminal(vt2, handle2, opts.effects ?? {});
      t.configure(opts);
      return t;
    }
    /** Wraps a terminal produced by the snapshot decoder. */
    static adopt(vt2, handle2, opts) {
      const t = new _Terminal(vt2, handle2, opts.effects ?? {});
      const { modeDefaults, ...rest } = opts;
      t.configure({ ...rest, cols: 0, rows: 0 });
      for (const [m, on] of Object.entries(modeDefaults ?? {})) t.setModeDefault(Number(m), on, false);
      return t;
    }
    configure(opts) {
      if (opts.scrollbackBytes !== void 0) this.setU32(O.SCROLLBACK_MAX_BYTES, opts.scrollbackBytes);
      if (opts.scrollbackLines !== void 0) this.setU32(O.SCROLLBACK_MAX_LINES, opts.scrollbackLines);
      if (opts.continuationMaxBytes !== void 0) this.setU32(O.CONTINUATION_MAX_BYTES, opts.continuationMaxBytes);
      if (opts.unknownMaxBytes !== void 0) this.setU32(O.UNKNOWN_MAX_BYTES, opts.unknownMaxBytes);
      if (opts.clipboardWriteMaxBytes !== void 0) this.setU32(O.CLIPBOARD_WRITE_MAX_BYTES, opts.clipboardWriteMaxBytes);
      if (opts.titleReport !== void 0) this.setBool(O.TITLE_REPORT, opts.titleReport);
      if (opts.kittyImageStorageLimit !== void 0 && this.vt.features.kittyGraphics) this.setU64(O.KITTY_IMAGE_STORAGE_LIMIT, opts.kittyImageStorageLimit);
      for (const [m, on] of Object.entries(opts.modeDefaults ?? {})) this.setModeDefault(Number(m), on);
      if (opts.colors) this.setColors(opts.colors);
      if (opts.cursorStyle) this.setCursorDefaults(opts.cursorStyle, opts.cursorBlink ?? false);
      this.setReplyStrings(opts.xtversion ?? "", opts.answerback ?? "");
      this.setEffects(opts.effects ?? {});
    }
    // ---- options -----------------------------------------------------------
    set(option, value, what) {
      this.vt.check(this.vt.ex.ghostty_terminal_set(this.handle, option, value), what);
    }
    setU32(option, v) {
      this.vt.withScratch((take) => {
        const p = take(4);
        this.vt.dv.setUint32(p, Math.min(v, 4294967295) >>> 0, true);
        this.set(option, p, `set option ${option}`);
      });
    }
    setU64(option, v) {
      this.vt.withScratch((take) => {
        const p = take(8);
        this.vt.dv.setBigUint64(p, BigInt(Math.max(0, Math.floor(v))), true);
        this.set(option, p, `set option ${option}`);
      });
    }
    setBool(option, v) {
      this.vt.withScratch((take) => {
        const p = take(1);
        this.vt.u8[p] = v ? 1 : 0;
        this.set(option, p, `set option ${option}`);
      });
    }
    /** Kitty graphics storage limit; 0 turns the protocol off and drops every image. */
    setKittyImageLimit(bytes) {
      if (this.vt.features.kittyGraphics) this.setU64(O.KITTY_IMAGE_STORAGE_LIMIT, bytes);
    }
    setScrollback(bytes, lines) {
      if (bytes !== void 0) this.setU32(O.SCROLLBACK_MAX_BYTES, bytes);
      if (lines !== void 0) this.setU32(O.SCROLLBACK_MAX_LINES, lines);
    }
    /** Sets the default colours (what OSC 10/11/12/4 resets return to). */
    setColors(c) {
      const vt2 = this.vt;
      vt2.withScratch((take) => {
        const rgb2 = take(3, 1);
        const one = (opt, v) => {
          if (v === void 0) return;
          vt2.setRgb(rgb2, v);
          this.set(opt, rgb2, "set colour");
        };
        one(O.COLOR_FOREGROUND, c.foreground);
        one(O.COLOR_BACKGROUND, c.background);
        one(O.COLOR_CURSOR, c.cursor);
        if (c.palette?.length) {
          const pal = take(768, 1);
          const cur = this.palette(true);
          for (let i = 0; i < 256; i++) vt2.setRgb(pal + i * 3, c.palette[i] ?? cur[i]);
          this.set(O.COLOR_PALETTE, pal, "set palette");
        }
      });
    }
    setCursorDefaults(style, blink) {
      const v = { bar: E.GhosttyCursorStyle.BAR, block: E.GhosttyCursorStyle.BLOCK, underline: E.GhosttyCursorStyle.UNDERLINE }[style];
      this.vt.withScratch((take) => {
        const p = take(4);
        this.vt.dv.setInt32(p, v, true);
        this.set(O.DEFAULT_CURSOR_STYLE, p, "set cursor style");
      });
      this.setBool(O.DEFAULT_CURSOR_BLINK, blink);
    }
    /** XTVERSION and ENQ replies are read by the library after the callback returns, so they live in our own allocations. */
    setReplyStrings(xtversion, answerback) {
      for (const s of this.replyStrings) this.vt.free(s.ptr, s.len + 1);
      this.replyStrings = [xtversion, answerback].map((s) => {
        const bytes = enc.encode(s);
        const ptr = this.vt.alloc(bytes.length + 1);
        this.vt.u8.set(bytes, ptr);
        return { ptr, len: bytes.length };
      });
    }
    /** Replaces the effect handlers. Options for absent handlers are cleared. */
    setEffects(effects) {
      this.effects = effects;
      const vt2 = this.vt;
      const has = (k) => effects[k] !== void 0;
      const reg = (opt, enabled, key2, sig, fn) => {
        this.set(opt, enabled ? vt2.callback(key2, sig, fn) : 0, `set effect ${key2}`);
      };
      const v = (n) => ["i32", ...Array(n - 1).fill("i32")];
      const call = (ud, f, fallback) => {
        const t = lookup(vt2, ud);
        if (!t || t.disposed) return fallback;
        try {
          return f(t);
        } catch (e) {
          t.effects.onError?.(e);
          return fallback;
        }
      };
      reg(
        O.WRITE_PTY,
        has("writePty"),
        "write_pty",
        { params: v(4) },
        (_t, ud, ptr, len) => call(ud, (t) => t.effects.writePty?.(vt2.copyOut(ptr >>> 0, len >>> 0)), void 0)
      );
      reg(O.BELL, has("bell"), "bell", { params: v(2) }, (_t, ud) => call(ud, (t) => t.effects.bell?.(), void 0));
      reg(
        O.TITLE_CHANGED,
        has("titleChanged"),
        "title",
        { params: v(2) },
        (_t, ud) => call(ud, (t) => t.effects.titleChanged?.(t.title), void 0)
      );
      reg(O.PWD_CHANGED, has("pwdChanged"), "pwd", { params: v(2) }, (_t, ud) => call(ud, (t) => t.effects.pwdChanged?.(t.pwd), void 0));
      reg(
        O.XTVERSION,
        true,
        "xtversion",
        { params: v(3) },
        (out, _t, ud) => call(ud, (t) => t.writeReplyString(out >>> 0, 0), void 0)
      );
      reg(O.ENQUIRY, true, "enquiry", { params: v(3) }, (out, _t, ud) => call(ud, (t) => t.writeReplyString(out >>> 0, 1), void 0));
      reg(
        O.SIZE,
        has("size"),
        "size",
        { params: v(3), result: "i32" },
        (_t, ud, out) => call(
          ud,
          (t) => {
            const s = t.effects.size?.();
            if (!s) return 0;
            const f = S.GhosttySizeReportSize.f;
            const dv = vt2.dv;
            const p = out >>> 0;
            dv.setUint16(p + f.rows, s.rows, true);
            dv.setUint16(p + f.columns, s.cols, true);
            dv.setUint32(p + f.cell_width, Math.round(s.cellWidth), true);
            dv.setUint32(p + f.cell_height, Math.round(s.cellHeight), true);
            return 1;
          },
          0
        )
      );
      reg(
        O.COLOR_SCHEME,
        has("colorScheme"),
        "color_scheme",
        { params: v(3), result: "i32" },
        (_t, ud, out) => call(
          ud,
          (t) => {
            const s = t.effects.colorScheme?.();
            if (!s) return 0;
            vt2.dv.setInt32(out >>> 0, s === "dark" ? E.GhosttyColorScheme.DARK : E.GhosttyColorScheme.LIGHT, true);
            return 1;
          },
          0
        )
      );
      reg(
        O.DEVICE_ATTRIBUTES,
        has("deviceAttributes"),
        "device_attributes",
        { params: v(3), result: "i32" },
        (_t, ud, out) => call(
          ud,
          (t) => {
            const da = t.effects.deviceAttributes?.();
            if (!da) return 0;
            const dv = vt2.dv;
            const p = out >>> 0;
            const pri = S.GhosttyDeviceAttributes.f.primary;
            const pf = S.GhosttyDeviceAttributesPrimary.f;
            dv.setUint16(p + pri + pf.conformance_level, da.conformance, true);
            const feats = da.features.slice(0, 64);
            feats.forEach((n, i) => dv.setUint16(p + pri + pf.features + i * 2, n, true));
            dv.setUint32(p + pri + pf.num_features, feats.length, true);
            const sec = p + S.GhosttyDeviceAttributes.f.secondary;
            const sf = S.GhosttyDeviceAttributesSecondary.f;
            dv.setUint16(sec + sf.device_type, da.deviceType, true);
            dv.setUint16(sec + sf.firmware_version, da.firmwareVersion, true);
            dv.setUint16(sec + sf.rom_cartridge, da.romCartridge, true);
            dv.setUint32(p + S.GhosttyDeviceAttributes.f.tertiary + S.GhosttyDeviceAttributesTertiary.f.unit_id, da.unitId >>> 0, true);
            return 1;
          },
          0
        )
      );
      reg(
        O.CLIPBOARD_WRITE,
        has("clipboardWrite"),
        "clipboard_write",
        { params: v(3) },
        (_t, ud, req) => call(ud, (t) => t.onClipboardWrite(req >>> 0), void 0)
      );
      reg(
        O.CLIPBOARD_READ,
        has("clipboardRead"),
        "clipboard_read",
        { params: v(3) },
        (_t, ud, req) => call(ud, (t) => t.onClipboardRead(req >>> 0), void 0)
      );
      reg(
        O.DESKTOP_NOTIFICATION,
        has("desktopNotification"),
        "notification",
        { params: v(3) },
        (_t, ud, p) => call(
          ud,
          (t) => {
            const f = S.GhosttyTerminalDesktopNotification.f;
            t.effects.desktopNotification?.(vt2.gstr((p >>> 0) + f.title), vt2.gstr((p >>> 0) + f.body));
          },
          void 0
        )
      );
      reg(
        O.PROGRESS_REPORT,
        has("progressReport"),
        "progress",
        { params: v(3) },
        (_t, ud, p) => call(
          ud,
          (t) => {
            const f = S.GhosttyTerminalProgressReport.f;
            const dv = vt2.dv;
            t.effects.progressReport?.(PROGRESS_STATE[dv.getInt32((p >>> 0) + f.state, true)] ?? "remove", dv.getInt8((p >>> 0) + f.progress));
          },
          void 0
        )
      );
      reg(
        O.PROGRAM_STATUS,
        has("programStatus"),
        "program_status",
        { params: v(3) },
        (_t, ud, p) => call(
          ud,
          (t) => {
            const f = S.GhosttyTerminalProgramStatus.f;
            const dv = vt2.dv;
            const b = p >>> 0;
            t.effects.programStatus?.({
              state: STATUS_STATE[dv.getInt32(b + f.state, true)] ?? "idle",
              kind: STATUS_KIND[dv.getInt32(b + f.kind, true)] ?? "none",
              progress: dv.getInt8(b + f.progress),
              id: vt2.gstr(b + f.id),
              app: vt2.gstr(b + f.app),
              title: vt2.gstr(b + f.title),
              message: vt2.gstr(b + f.message)
            });
          },
          void 0
        )
      );
      reg(
        O.UNKNOWN_SEQUENCE,
        has("unknownSequence"),
        "unknown",
        { params: v(3) },
        (_t, ud, p) => call(
          ud,
          (t) => {
            const b = p >>> 0;
            const dv = vt2.dv;
            const tag = dv.getInt32(b + S.GhosttyTerminalUnknownSequence.f.tag, true);
            const val = b + S.GhosttyTerminalUnknownSequence.f.value;
            if (tag === E.GhosttyTerminalUnknownSequenceTag.OSC) {
              const f = S.GhosttyTerminalUnknownOscSequence.f;
              t.effects.unknownSequence?.({
                kind: "osc",
                truncated: vt2.u8[val + f.truncated] !== 0,
                content: vt2.gbytes(val + f.content),
                terminator: dv.getInt32(val + f.terminator, true) === E.GhosttyOscTerminator.BEL ? "bel" : "st"
              });
            } else if (tag === E.GhosttyTerminalUnknownSequenceTag.APC) {
              const f = S.GhosttyTerminalUnknownStringSequence.f;
              t.effects.unknownSequence?.({ kind: "apc", truncated: vt2.u8[val + f.truncated] !== 0, content: vt2.gbytes(val + f.content) });
            }
          },
          void 0
        )
      );
      reg(
        O.RENDER_HOLD,
        has("renderHold"),
        "render_hold",
        { params: v(3) },
        (_t, ud, held) => call(ud, (t) => t.effects.renderHold?.(held !== 0), void 0)
      );
      reg(
        O.SEMANTIC_PROMPT,
        has("semanticPrompt"),
        "semantic_prompt",
        { params: v(3) },
        (_t, ud, p) => call(
          ud,
          (t) => {
            const f = S.GhosttyTerminalSemanticPrompt.f;
            const b = p >>> 0;
            const dv = vt2.dv;
            const kind = dv.getInt32(b + f.kind, true);
            if (kind < 1 || kind > 4) return;
            t.effects.semanticPrompt?.({
              kind: SEMANTIC_KIND[kind],
              promptKind: PROMPT_KIND[dv.getInt32(b + f.prompt_kind, true)] ?? "primary",
              exitCode: vt2.u8[b + f.has_exit_code] ? dv.getInt32(b + f.exit_code, true) : void 0,
              command: vt2.gstr(b + f.command),
              error: vt2.gstr(b + f.error)
            });
          },
          void 0
        )
      );
      reg(O.RESET, has("reset"), "reset", { params: v(2) }, (_t, ud) => call(ud, (t) => t.effects.reset?.(), void 0));
      reg(
        O.RESIZE_WINDOW,
        has("resizeWindow"),
        "resize_window",
        { params: v(3) },
        (_t, ud, p) => call(
          ud,
          (t) => {
            const b = p >>> 0;
            if (vt2.dv.getInt32(b + S.GhosttyTerminalResizeWindow.f.tag, true) !== E.GhosttyTerminalResizeWindowTag.GRID) return;
            const g = b + S.GhosttyTerminalResizeWindow.f.value;
            const gf = S.GhosttyTerminalResizeWindowGrid.f;
            t.effects.resizeWindow?.(vt2.dv.getUint16(g + gf.rows, true), vt2.dv.getUint16(g + gf.columns, true));
          },
          void 0
        )
      );
    }
    writeReplyString(out, which) {
      const s = this.replyStrings[which];
      const dv = this.vt.dv;
      dv.setUint32(out, s?.len ? s.ptr : 0, true);
      dv.setUint32(out + 4, s?.len ?? 0, true);
    }
    onClipboardWrite(req) {
      const vt2 = this.vt;
      const f = S.GhosttyClipboardWrite.f;
      const dv = vt2.dv;
      const contentsPtr = dv.getUint32(req + f.contents, true);
      const n = dv.getUint32(req + f.contents_len, true);
      const contents = [];
      for (let i = 0; i < n; i++) {
        const c = contentsPtr + i * S.GhosttyClipboardContent.size;
        contents.push({ mime: vt2.gstr(c + S.GhosttyClipboardContent.f.mime), data: vt2.gbytes(c + S.GhosttyClipboardContent.f.data) });
      }
      const answer = this.effects.clipboardWrite({
        location: LOCATIONS[dv.getInt32(req + f.location, true)] ?? "standard",
        contents,
        name: vt2.gstr(req + f.name),
        granted: vt2.u8[req + f.granted] !== 0,
        canRemember: vt2.u8[req + f.can_remember] !== 0
      });
      const replyFn = vt2.dv.getUint32(req + f.reply, true);
      vt2.withScratch((take) => {
        const rf = S.GhosttyClipboardWriteReply;
        const r = vt2.sized(take(rf.size), rf.size);
        vt2.dv.setInt32(r + rf.f.result, E.GhosttyClipboardWriteResult[answer.result], true);
        vt2.u8[r + rf.f.remember] = answer.remember ? 1 : 0;
        vt2.callPtr(replyFn, req, r);
      });
    }
    onClipboardRead(req) {
      const vt2 = this.vt;
      const f = S.GhosttyClipboardRead.f;
      const dv = vt2.dv;
      const mimesPtr = dv.getUint32(req + f.mimes, true);
      const nm = dv.getUint32(req + f.mimes_len, true);
      const mimes = [];
      for (let i = 0; i < nm; i++) mimes.push(vt2.gstr(mimesPtr + i * 8));
      const answer = this.effects.clipboardRead({
        location: LOCATIONS[dv.getInt32(req + f.location, true)] ?? "standard",
        mimes,
        list: vt2.u8[req + f.list] !== 0,
        name: vt2.gstr(req + f.name),
        granted: vt2.u8[req + f.granted] !== 0,
        canRemember: vt2.u8[req + f.can_remember] !== 0
      });
      const replyFn = vt2.dv.getUint32(req + f.reply, true);
      const allocs = [];
      const put = (bytes) => {
        const p = vt2.alloc(Math.max(1, bytes.length));
        allocs.push([p, Math.max(1, bytes.length)]);
        vt2.u8.set(bytes, p);
        return p;
      };
      try {
        const contents = answer.contents ?? [];
        const available = answer.available ?? [];
        const cArr = put(new Uint8Array(Math.max(1, contents.length) * S.GhosttyClipboardContent.size));
        contents.forEach((c, i) => {
          const mime = enc.encode(c.mime);
          const mp = put(mime);
          const dp = put(c.data);
          const base = cArr + i * S.GhosttyClipboardContent.size;
          const d = vt2.dv;
          d.setUint32(base + S.GhosttyClipboardContent.f.mime, mp, true);
          d.setUint32(base + S.GhosttyClipboardContent.f.mime + 4, mime.length, true);
          d.setUint32(base + S.GhosttyClipboardContent.f.data, dp, true);
          d.setUint32(base + S.GhosttyClipboardContent.f.data + 4, c.data.length, true);
        });
        const aArr = put(new Uint8Array(Math.max(1, available.length) * 8));
        available.forEach((m, i) => {
          const b = enc.encode(m);
          const mp = put(b);
          vt2.dv.setUint32(aArr + i * 8, mp, true);
          vt2.dv.setUint32(aArr + i * 8 + 4, b.length, true);
        });
        vt2.withScratch((take) => {
          const rf = S.GhosttyClipboardReadReply;
          const r = vt2.sized(take(rf.size), rf.size);
          const d = vt2.dv;
          d.setInt32(r + rf.f.result, E.GhosttyClipboardReadResult[answer.result], true);
          d.setUint32(r + rf.f.contents, contents.length ? cArr : 0, true);
          d.setUint32(r + rf.f.contents_len, contents.length, true);
          d.setUint32(r + rf.f.available, available.length ? aArr : 0, true);
          d.setUint32(r + rf.f.available_len, available.length, true);
          vt2.u8[r + rf.f.remember] = answer.remember ? 1 : 0;
          vt2.callPtr(replyFn, req, r);
        });
      } finally {
        for (const [p, n] of allocs) vt2.free(p, n);
      }
    }
    // ---- writing -----------------------------------------------------------
    input(data) {
      if (data.length > this.inCap) {
        this.vt.free(this.inPtr, this.inCap);
        this.inCap = Math.max(data.length, 64 * 1024);
        this.inPtr = this.vt.alloc(this.inCap);
      }
      this.vt.u8.set(data, this.inPtr);
      return this.inPtr;
    }
    /** Feeds output from the program. Effects run during this call. */
    write(data) {
      const bytes = typeof data === "string" ? enc.encode(data) : data;
      if (!bytes.length) return;
      const p = this.input(bytes);
      this.vt.ex.ghostty_terminal_vt_write(this.handle, p, bytes.length);
    }
    /**
     * Feeds `data`, stopping right after the first byte that reaches one of
     * `boundaries` (GhosttyTerminalBoundary flags). Returns where it stopped,
     * or undefined if everything was consumed without reaching one.
     */
    writeUntil(data, boundaries) {
      if (!data.length) return void 0;
      const vt2 = this.vt;
      const p = this.input(data);
      const st = S.GhosttyTerminalWriteStop;
      if (!this.stopPtr) this.stopPtr = vt2.alloc(st.size);
      vt2.u8.fill(0, this.stopPtr, this.stopPtr + st.size);
      vt2.sized(this.stopPtr, st.size);
      const r = vt2.ex.ghostty_terminal_vt_write_until(this.handle, p, data.length, boundaries, this.stopPtr);
      if (r === NO_VALUE) return void 0;
      vt2.check(r, "vt_write_until");
      const dv = vt2.dv;
      return {
        consumed: dv.getUint32(this.stopPtr + st.f.consumed, true),
        reached: dv.getUint32(this.stopPtr + st.f.reached, true),
        kind: STRING_KIND[dv.getInt32(this.stopPtr + st.f.kind, true)] ?? "osc",
        byte: vt2.u8[this.stopPtr + st.f.byte]
      };
    }
    resize(cols, rows, cellWidth, cellHeight) {
      this.vt.check(this.vt.ex.ghostty_terminal_resize(this.handle, cols, rows, Math.max(1, Math.round(cellWidth)), Math.max(1, Math.round(cellHeight))), "resize");
    }
    reset() {
      this.vt.ex.ghostty_terminal_reset(this.handle);
    }
    scrollViewport(to) {
      const vt2 = this.vt;
      const T = E.GhosttyTerminalScrollViewportTag;
      vt2.withScratch((take) => {
        const s = S.GhosttyTerminalScrollViewport;
        const p = take(s.size);
        const dv = vt2.dv;
        const val = p + s.f.value;
        if ("top" in to) dv.setInt32(p, T.TOP, true);
        else if ("bottom" in to) dv.setInt32(p, T.BOTTOM, true);
        else if ("delta" in to) {
          dv.setInt32(p, T.DELTA, true);
          dv.setInt32(val, Math.trunc(to.delta), true);
        } else if ("row" in to) {
          dv.setInt32(p, T.ROW, true);
          dv.setUint32(val, Math.max(0, Math.trunc(to.row)), true);
        } else {
          dv.setInt32(p, T.DELTA_PROMPT, true);
          dv.setInt32(val, Math.trunc(to.prompts), true);
        }
        vt2.check(vt2.ex.ghostty_terminal_scroll_viewport(this.handle, p), "scroll_viewport");
      });
    }
    // ---- reading -----------------------------------------------------------
    get(data, size, read) {
      return this.vt.withScratch((take) => {
        const p = take(Math.max(size, 8));
        const r = this.vt.ex.ghostty_terminal_get(this.handle, data, p);
        if (r === NO_VALUE) return void 0;
        this.vt.check(r, `terminal_get ${data}`);
        return read(p);
      });
    }
    u16(data) {
      return this.get(data, 2, (p) => this.vt.dv.getUint16(p, true));
    }
    u32(data) {
      return this.get(data, 4, (p) => this.vt.dv.getUint32(p, true));
    }
    bool(data) {
      return this.get(data, 1, (p) => this.vt.u8[p] !== 0);
    }
    str(data) {
      return this.get(data, 8, (p) => this.vt.gstr(p)) ?? "";
    }
    color(data) {
      return this.get(data, 3, (p) => this.vt.rgb(p));
    }
    get cols() {
      return this.u16(D.COLS);
    }
    get rows() {
      return this.u16(D.ROWS);
    }
    get cursorX() {
      return this.u16(D.CURSOR_X);
    }
    get cursorY() {
      return this.u16(D.CURSOR_Y);
    }
    get cursorVisible() {
      return this.bool(D.CURSOR_VISIBLE);
    }
    get title() {
      return this.str(D.TITLE);
    }
    get pwd() {
      return this.str(D.PWD);
    }
    get altScreen() {
      return this.get(D.ACTIVE_SCREEN, 4, (p) => this.vt.dv.getInt32(p, true)) === E.GhosttyTerminalScreen.ALTERNATE;
    }
    get mouseTracking() {
      return this.bool(D.MOUSE_TRACKING);
    }
    get kittyKeyboardFlags() {
      return this.get(D.KITTY_KEYBOARD_FLAGS, 1, (p) => this.vt.u8[p]);
    }
    get totalRows() {
      return this.u32(D.TOTAL_ROWS);
    }
    get scrollbackRows() {
      return this.u32(D.SCROLLBACK_ROWS);
    }
    get viewportAtBottom() {
      return this.bool(D.VIEWPORT_ACTIVE);
    }
    get atGround() {
      return this.bool(D.VT_GROUND);
    }
    get cursorAtPrompt() {
      return this.bool(D.CURSOR_AT_PROMPT);
    }
    get mouseShape() {
      return this.get(D.MOUSE_SHAPE, 4, (p) => this.vt.dv.getInt32(p, true));
    }
    get foreground() {
      return this.color(D.COLOR_FOREGROUND);
    }
    get background() {
      return this.color(D.COLOR_BACKGROUND);
    }
    get cursorColor() {
      return this.color(D.COLOR_CURSOR);
    }
    get scrollbar() {
      return this.get(D.SCROLLBAR, S.GhosttyTerminalScrollbar.size, (p) => {
        const dv = this.vt.dv;
        const f = S.GhosttyTerminalScrollbar.f;
        return { total: Number(dv.getBigUint64(p + f.total, true)), offset: Number(dv.getBigUint64(p + f.offset, true)), len: Number(dv.getBigUint64(p + f.len, true)) };
      });
    }
    palette(defaults = false) {
      return this.get(defaults ? D.COLOR_PALETTE_DEFAULT : D.COLOR_PALETTE, 768, (p) => {
        const out = [];
        for (let i = 0; i < 256; i++) out.push(this.vt.rgb(p + i * 3));
        return out;
      });
    }
    getMode(m) {
      return this.vt.withScratch((take) => {
        const s = S.GhosttyTerminalModeConfig;
        const p = take(s.size);
        this.vt.dv.setUint16(p + s.f.mode, m, true);
        const r = this.vt.ex.ghostty_terminal_get(this.handle, D.MODE, p);
        if (r !== OK) return false;
        return this.vt.u8[p + s.f.value] !== 0;
      });
    }
    /** Sets a mode's default (what RIS restores) and, for a new terminal, its value. */
    setModeDefault(m, value, applyNow = true) {
      this.vt.withScratch((take) => {
        const s = S.GhosttyTerminalModeConfig;
        const p = take(s.size);
        this.vt.dv.setUint16(p + s.f.mode, m, true);
        this.vt.u8[p + s.f.value] = value ? 1 : 0;
        this.set(O.MODE_DEFAULT, p, "set mode default");
      });
      if (applyNow) this.setMode(m, value);
    }
    setMode(m, value) {
      this.vt.withScratch((take) => {
        const s = S.GhosttyTerminalModeConfig;
        const p = take(s.size);
        this.vt.dv.setUint16(p + s.f.mode, m, true);
        this.vt.u8[p + s.f.value] = value ? 1 : 0;
        this.set(O.MODE, p, "set mode");
      });
    }
    memoryUsage() {
      return this.vt.withScratch((take) => {
        const s = S.GhosttyTerminalMemoryUsage;
        const p = this.vt.sized(take(s.size), s.size);
        this.vt.check(this.vt.ex.ghostty_terminal_get(this.handle, D.MEMORY_USAGE, p), "memory usage");
        const dv = this.vt.dv;
        const n = (k) => Number(dv.getBigUint64(p + s.f[k], true));
        return { residentBytes: n("primary_resident_bytes") + n("alternate_resident_bytes"), compressionSupported: this.vt.u8[p + s.f.compression_supported] !== 0 };
      });
    }
    /** Opaque token; compression is worth trying again only after it changes. */
    compressionActivity() {
      return this.vt.withScratch((take) => {
        const p = take(8);
        this.vt.check(this.vt.ex.ghostty_terminal_compression_activity(this.handle, p), "compression_activity");
        return this.vt.dv.getBigUint64(p, true);
      });
    }
    /** One incremental compression step. Returns 'pending' while more work remains. */
    compress(full = false) {
      return this.vt.withScratch((take) => {
        const p = take(4);
        const M = E.GhosttyTerminalCompressionMode;
        this.vt.check(this.vt.ex.ghostty_terminal_compress(this.handle, full ? M.FULL : M.INCREMENTAL, p), "compress");
        const r = this.vt.dv.getInt32(p, true);
        return r === E.GhosttyTerminalCompressionResult.PENDING ? "pending" : r === E.GhosttyTerminalCompressionResult.COMPLETE ? "complete" : "unsupported";
      });
    }
    // ---- paste -------------------------------------------------------------
    /**
     * Pastes text the way the program asked for: bracketed (2004), as a Kitty
     * paste event (5522), or with newlines as CR. Returns 'rejected' when the
     * text could inject commands and `allowUnsafe` is false; nothing is written
     * then. Output goes through the writePty effect.
     */
    paste(text, opts = {}) {
      const vt2 = this.vt;
      const reader = vt2.callback("paste_reader", { params: ["i32", "i32", "i32"], result: "i32" }, (ud, mimePtr, writerPtr) => {
        const t = lookup(vt2, ud);
        const data = t?.pasteData;
        if (!t || !data) return 0;
        const mime = vt2.gstr(mimePtr >>> 0);
        if (mime !== "text/plain" && mime !== "text/plain;charset=utf-8") return 0;
        const writeFn = vt2.dv.getUint32((writerPtr >>> 0) + S.GhosttyWriter.f.write, true);
        const writerUd = vt2.dv.getUint32((writerPtr >>> 0) + S.GhosttyWriter.f.userdata, true);
        const CHUNK2 = 64 * 1024;
        for (let off = 0; off < data.length; off += CHUNK2) {
          const piece = data.subarray(off, off + CHUNK2);
          const p = vt2.alloc(piece.length);
          try {
            vt2.u8.set(piece, p);
            if (!vt2.callPtr(writeFn, writerUd, p, piece.length)) return 0;
          } finally {
            vt2.free(p, piece.length);
          }
        }
        return 1;
      });
      this.pasteData = enc.encode(text);
      try {
        return vt2.withScratch((take) => {
          const s = S.GhosttyPaste;
          const p = vt2.sized(take(s.size), s.size);
          const mime = vt2.scratchString(take, "text/plain");
          const dv = vt2.dv;
          dv.setInt32(p + s.f.location, E.GhosttyClipboardLocation.STANDARD, true);
          dv.setInt32(p + s.f.source, opts.source === "text" ? E.GhosttyPasteSource.TEXT : E.GhosttyPasteSource.CLIPBOARD, true);
          dv.setUint32(p + s.f.mimes, mime, true);
          dv.setUint32(p + s.f.mimes_len, 1, true);
          dv.setUint32(p + s.f.reader + S.GhosttyMimeReader.f.read, reader, true);
          dv.setUint32(p + s.f.reader + S.GhosttyMimeReader.f.userdata, this.id, true);
          vt2.u8[p + s.f.allow_unsafe] = opts.allowUnsafe ? 1 : 0;
          const out = take(1);
          const r = vt2.ex.ghostty_terminal_paste(this.handle, p, out);
          if (r === E.GhosttyResult.REJECTED) return "rejected";
          vt2.check(r, "terminal_paste");
          return vt2.u8[out] ? "pasted" : "empty";
        });
      } finally {
        this.pasteData = void 0;
      }
    }
    // ---- snapshots and continuation -----------------------------------------
    /** Complete state as bytes, for a mirror engine from the same build. */
    snapshot() {
      const vt2 = this.vt;
      return vt2.withScratch((take) => {
        const outPtr = take(4);
        const outLen = take(4);
        vt2.check(vt2.ex.ghostty_snapshot_encode_alloc(this.handle, 0, outPtr, outLen), "snapshot_encode");
        const p = vt2.dv.getUint32(outPtr, true);
        const n = vt2.dv.getUint32(outLen, true);
        const bytes = vt2.copyOut(p, n);
        vt2.freeLib(p, n);
        return bytes;
      });
    }
    // ---- lifecycle ---------------------------------------------------------
    get isDisposed() {
      return this.disposed;
    }
    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      this.vt.leaks?.unregister(this);
      registry.get(this.vt)?.delete(this.id);
      this.vt.ex.ghostty_terminal_free(this.handle);
      this.vt.free(this.inPtr, this.inCap);
      this.vt.free(this.stopPtr, S.GhosttyTerminalWriteStop.size);
      for (const s of this.replyStrings) this.vt.free(s.ptr, s.len + 1);
      this.replyStrings = [];
    }
  };

  // vt/snapshot.ts
  var SnapshotRestore = class {
    constructor(vt2, bytes) {
      this.vt = vt2;
      this.len = Math.max(1, bytes.length);
      this.ptr = vt2.alloc(this.len);
      vt2.u8.set(bytes, this.ptr);
      this.decoder = vt2.construct("snapshot_decoder_new_buf", (slot) => vt2.ex.ghostty_snapshot_decoder_new_buf(0, slot, this.ptr, bytes.length));
      vt2.withScratch((take) => {
        const b = take(4);
        vt2.dv.setUint32(b, 64 * 1024, true);
        vt2.check(vt2.ex.ghostty_snapshot_decoder_set(this.decoder, E.GhosttySnapshotDecoderOption.MAX_CONTINUATION_BYTES, b), "snapshot max continuation");
        vt2.u8[b] = 1;
        vt2.check(vt2.ex.ghostty_snapshot_decoder_set(this.decoder, E.GhosttySnapshotDecoderOption.RETAIN_CONTINUATION, b), "snapshot retain continuation");
        vt2.check(vt2.ex.ghostty_snapshot_decoder_set(this.decoder, E.GhosttySnapshotDecoderOption.COMPRESS_HISTORY, b), "snapshot compress history");
      });
    }
    decoder;
    ptr;
    len;
    done = false;
    disposed = false;
    /** Decodes through READY and returns a renderable terminal. */
    ready(opts) {
      const vt2 = this.vt;
      const handle2 = vt2.construct("snapshot_decoder_ready", (slot) => vt2.ex.ghostty_snapshot_decoder_ready(this.decoder, slot));
      return Terminal.adopt(vt2, handle2, opts);
    }
    /** Restores one more history record. Returns false once FINISH is reached. */
    next() {
      if (this.done) return false;
      const r = this.vt.ex.ghostty_snapshot_decoder_next(this.decoder);
      if (r === NO_VALUE) {
        this.done = true;
        return false;
      }
      this.vt.check(r, "snapshot_decoder_next");
      return true;
    }
    /** Restores history for up to `budgetMs`. Returns true when finished. */
    step(budgetMs = 8) {
      const deadline = Date.now() + budgetMs;
      while (this.next()) if (Date.now() >= deadline) return false;
      return true;
    }
    get finished() {
      return this.done;
    }
    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      this.vt.ex.ghostty_snapshot_decoder_free(this.decoder);
      this.vt.free(this.ptr, this.len);
    }
  };
  function restoreSnapshot(vt2, bytes, opts) {
    const r = new SnapshotRestore(vt2, bytes);
    try {
      const t = r.ready(opts);
      while (r.next()) ;
      return t;
    } finally {
      r.dispose();
    }
  }

  // term/fileLinks.ts
  var URL_RE = /\b(?:https?|ftp|file|mailto|ssh|git):[^\s"'<>`]+/g;
  var PATH_RE = /(?:[A-Za-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|[\\/])?(?:[\w.@+~-]+[\\/])*[\w.@+~-]+(?::\d+(?::\d+)?|\(\d+(?:,\s*\d+)?\))?/g;
  function findFileLinks(line2) {
    const urls = [];
    for (const m of line2.matchAll(URL_RE)) urls.push([m.index, m.index + m[0].length]);
    const out = [];
    for (const m of line2.matchAll(PATH_RE)) {
      let text = m[0];
      const start = m.index;
      text = text.replace(/[.,;:]+$/, "");
      if (text.length < 2) continue;
      const end = start + text.length;
      if (urls.some(([a, b]) => start < b && end > a)) continue;
      const hasSep = /[\\/]/.test(text);
      const hasLine = /:\d+(?::\d+)?$|\(\d+(?:,\s*\d+)?\)$/.test(text);
      const hasExt = /\.[A-Za-z][A-Za-z0-9]{0,9}(?::\d+(?::\d+)?|\(\d+(?:,\s*\d+)?\))?$/.test(text);
      if (!hasSep && !(hasLine && hasExt)) continue;
      if (!/[A-Za-z]/.test(text)) continue;
      if (hasSep && !hasExt && !hasLine && !/^(?:[A-Za-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|[\\/])/.test(text)) continue;
      out.push({ start, end, text });
    }
    return out;
  }

  // vt/search.ts
  var SD = E.GhosttySearchData;
  var Search = class {
    constructor(vt2, term2) {
      this.vt = vt2;
      this.term = term2;
      this.handle = vt2.construct("search_new", (slot) => vt2.ex.ghostty_search_new(0, slot, term2.handle));
      vt2.withScratch((take) => {
        const p = take(4);
        vt2.dv.setInt32(p, E.GhosttySearchScroll.IF_NEEDED, true);
        vt2.check(vt2.ex.ghostty_search_set(this.handle, E.GhosttySearchOption.SELECT_SCROLL, p), "search select scroll");
      });
    }
    handle;
    needlePtr = 0;
    needleLen = 0;
    disposed = false;
    /** Sets the needle; an unchanged needle keeps its results, '' clears. */
    setNeedle(text) {
      const vt2 = this.vt;
      vt2.free(this.needlePtr, this.needleLen);
      const bytes = enc.encode(text);
      this.needleLen = bytes.length;
      this.needlePtr = bytes.length ? vt2.copyIn(bytes) : 0;
      vt2.withScratch((take) => {
        const s = take(8, 4);
        vt2.dv.setUint32(s, this.needlePtr, true);
        vt2.dv.setUint32(s + 4, this.needleLen, true);
        vt2.check(vt2.ex.ghostty_search_set(this.handle, E.GhosttySearchOption.NEEDLE, bytes.length ? s : 0), "search needle");
      });
    }
    /** Bounded progress on already-copied data. */
    tick() {
      const vt2 = this.vt;
      return vt2.withScratch((take) => {
        const p = take(4);
        vt2.check(vt2.ex.ghostty_search_tick(this.handle, p), "search_tick");
        const s = vt2.dv.getInt32(p, true);
        return s === E.GhosttySearchStatus.RUNNING ? "running" : s === E.GhosttySearchStatus.FEED_REQUIRED ? "feed" : "complete";
      });
    }
    /** Reads the terminal to pick up new data and changes. */
    feed() {
      this.vt.check(this.vt.ex.ghostty_search_feed(this.handle), "search_feed");
    }
    /** Feeds and ticks, up to a time budget. Returns whether it is caught up. */
    step(budgetMs = 4) {
      const deadline = Date.now() + budgetMs;
      for (; ; ) {
        const s = this.tick();
        if (s === "complete") return true;
        if (s === "feed") this.feed();
        if (Date.now() >= deadline) return false;
      }
    }
    next() {
      return this.vt.ex.ghostty_search_select_next(this.handle) === OK;
    }
    prev() {
      return this.vt.ex.ghostty_search_select_prev(this.handle) === OK;
    }
    u32(key2) {
      const vt2 = this.vt;
      return vt2.withScratch((take) => {
        const p = take(4);
        return vt2.ex.ghostty_search_get(this.handle, key2, p) === OK ? vt2.dv.getUint32(p, true) : void 0;
      });
    }
    get total() {
      return this.u32(SD.TOTAL_MATCHES) ?? 0;
    }
    /** 0 is the newest match. */
    get selectedIndex() {
      return this.u32(SD.SELECTED_INDEX);
    }
    get selectedMatch() {
      const vt2 = this.vt;
      return vt2.withScratch((take) => {
        const p = take(S.GhosttySelection.size);
        return vt2.ex.ghostty_search_get(this.handle, SD.SELECTED_MATCH, p) === OK ? vt2.copyOut(p, S.GhosttySelection.size) : void 0;
      });
    }
    /** Matches on (or near) the viewport, as selection snapshots. */
    viewportMatches(max = 256) {
      const vt2 = this.vt;
      const size = S.GhosttySelection.size;
      const storage = vt2.alloc(max * size);
      try {
        return vt2.withScratch((take) => {
          const b = take(S.GhosttySelectionBuffer.size);
          const f = S.GhosttySelectionBuffer.f;
          vt2.dv.setUint32(b + f.ptr, storage, true);
          vt2.dv.setUint32(b + f.cap, max, true);
          const r = vt2.ex.ghostty_search_get(this.handle, SD.VIEWPORT_MATCHES, b);
          if (r !== OK && r !== E.GhosttyResult.OUT_OF_SPACE) return [];
          const n = Math.min(max, vt2.dv.getUint32(b + f.len, true));
          const out = [];
          for (let i = 0; i < n; i++) out.push(vt2.copyOut(storage + i * size, size));
          return out;
        });
      } finally {
        vt2.free(storage, max * size);
      }
    }
    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      this.vt.ex.ghostty_search_free(this.handle);
      this.vt.free(this.needlePtr, this.needleLen);
    }
  };

  // term/find.ts
  var FindController = class {
    constructor(host2, root) {
      this.host = host2;
      this.root = root;
      this.input = root.querySelector("#find-input");
      this.count = root.querySelector("#find-count");
      const signal = this.abort.signal;
      this.input.addEventListener("input", () => this.update(), { signal });
      this.input.addEventListener(
        "keydown",
        (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            this.step(e.shiftKey ? -1 : 1);
          } else if (e.key === "Escape") {
            e.preventDefault();
            this.close();
          }
          if (!e.ctrlKey && !e.metaKey) e.stopPropagation();
        },
        { signal }
      );
      root.querySelector("#find-next")?.addEventListener("click", () => this.step(1), { signal });
      root.querySelector("#find-prev")?.addEventListener("click", () => this.step(-1), { signal });
      root.querySelector("#find-close")?.addEventListener("click", () => this.close(), { signal });
    }
    input;
    count;
    search;
    searchTerm;
    timer;
    abort = new AbortController();
    selected = false;
    get isOpen() {
      return !this.root.hidden;
    }
    open() {
      this.root.hidden = false;
      const sel = this.host.selectionText();
      if (sel && !sel.includes("\n")) this.input.value = sel;
      this.input.focus();
      this.input.select();
      this.update();
    }
    close() {
      if (this.root.hidden) return;
      this.root.hidden = true;
      this.search?.setNeedle("");
      this.selected = false;
      this.host.refresh();
      this.host.focusTerminal();
    }
    /** The terminal was replaced (snapshot attach). */
    reset() {
      this.search?.dispose();
      this.search = void 0;
      this.searchTerm = void 0;
      if (this.isOpen) this.update();
    }
    ensure() {
      const term2 = this.host.mirror;
      if (!term2) return void 0;
      if (this.searchTerm !== term2) {
        this.search?.dispose();
        this.search = new Search(term2.vt, term2);
        this.searchTerm = term2;
      }
      return this.search;
    }
    update() {
      const s = this.ensure();
      if (!s) return;
      s.setNeedle(this.input.value);
      this.selected = false;
      this.pump();
    }
    /** Called after output: keep matches in step with the terminal. */
    onOutput() {
      if (!this.isOpen || !this.input.value) return;
      this.pump();
    }
    pump() {
      if (this.timer) return;
      const run = () => {
        this.timer = void 0;
        const s = this.search;
        if (!s || !this.isOpen) return;
        s.feed();
        const done = s.step(6);
        this.render();
        this.host.refresh();
        if (!done) this.timer = setTimeout(run, 0);
      };
      this.timer = setTimeout(run, 0);
    }
    step(delta) {
      const s = this.ensure();
      if (!s || !this.input.value) return;
      s.feed();
      s.step(20);
      if (delta > 0) s.next();
      else s.prev();
      this.selected = true;
      this.render();
      this.host.refresh();
    }
    render() {
      const s = this.search;
      if (!this.input.value || !s) {
        this.count.textContent = "";
        return;
      }
      const n = s.total;
      const i = this.selected ? s.selectedIndex : void 0;
      this.count.textContent = n ? i !== void 0 ? `${i + 1} of ${n}` : `${n} found` : "No results";
    }
    /** Highlight rectangles for the visible rows. */
    highlights() {
      const s = this.search;
      const term2 = this.host.mirror;
      if (!s || !term2 || !this.isOpen || !this.input.value) return [];
      const out = [];
      const current = this.selected ? s.selectedMatch : void 0;
      const cur = current ? selEnds(term2, current, "viewport") : void 0;
      const cols = this.host.cols();
      const rows = this.host.rows();
      const add = (sel, isCurrent) => {
        const e = selEnds(term2, sel, "viewport");
        if (!e) return;
        for (let y = e.start.y; y <= e.end.y && y < rows; y++) {
          out.push({ y, start: y === e.start.y ? e.start.x : 0, end: y === e.end.y ? e.end.x : cols - 1, current: isCurrent });
        }
      };
      for (const m of s.viewportMatches()) {
        const e = selEnds(term2, m, "viewport");
        const isCur = !!cur && !!e && e.start.x === cur.start.x && e.start.y === cur.start.y;
        add(m, isCur);
      }
      return out;
    }
    dispose() {
      clearTimeout(this.timer);
      this.abort.abort();
      this.search?.dispose();
    }
  };

  // term/keyboard.ts
  var US = {
    Backquote: "`",
    Minus: "-",
    Equal: "=",
    BracketLeft: "[",
    BracketRight: "]",
    Backslash: "\\",
    IntlBackslash: "\\",
    Semicolon: ";",
    Quote: "'",
    Comma: ",",
    Period: ".",
    Slash: "/",
    Space: " "
  };
  for (let c = 65; c <= 90; c++) US[`Key${String.fromCharCode(c)}`] = String.fromCharCode(c + 32);
  for (let d = 0; d <= 9; d++) US[`Digit${d}`] = String(d);
  var layout;
  async function loadLayoutMap() {
    try {
      const kb = navigator.keyboard;
      if (kb?.getLayoutMap) layout = new Map(await kb.getLayoutMap());
    } catch {
      layout = void 0;
    }
  }
  function unshiftedCodepoint(code) {
    const ch = layout?.get(code) ?? US[code];
    return ch ? ch.codePointAt(0) : 0;
  }
  function modsOf(e) {
    let m = 0;
    if (e.shiftKey) m |= Mods.SHIFT;
    if (e.ctrlKey) m |= Mods.CTRL;
    if (e.altKey) m |= Mods.ALT;
    if (e.metaKey) m |= Mods.SUPER;
    if ("getModifierState" in e) {
      if (e.getModifierState("CapsLock")) m |= Mods.CAPS_LOCK;
      if (e.getModifierState("NumLock")) m |= Mods.NUM_LOCK;
    }
    if ("location" in e && e.location === 2) {
      if (e.key === "Shift") m |= Mods.SHIFT_RIGHT;
      if (e.key === "Control") m |= Mods.CTRL_RIGHT;
      if (e.key === "Alt") m |= Mods.ALT_RIGHT;
      if (e.key === "Meta") m |= Mods.SUPER_RIGHT;
    }
    return m;
  }
  function keyText(e) {
    const k = e.key;
    if (!k || k === "Dead" || k === "Unidentified" || k === "Process") return "";
    if ([...k].length === 1) return k;
    return "";
  }
  function toKeyInput(e, action, macOptionProducesText) {
    const mods = modsOf(e);
    const text = keyText(e);
    const unshifted = unshiftedCodepoint(e.code);
    let consumed = 0;
    if (text) {
      if (e.shiftKey && text.codePointAt(0) !== unshifted) consumed |= Mods.SHIFT;
      if (e.altKey && macOptionProducesText) consumed |= Mods.ALT;
    }
    return {
      action,
      key: KEY_CODES.get(e.code) ?? 0,
      mods,
      consumedMods: consumed,
      text,
      unshifted,
      composing: e.isComposing
    };
  }

  // term/sprites.ts
  function isSprite(cp) {
    return cp >= 9472 && cp <= 9631 || cp >= 10240 && cp <= 10495 || cp >= 129792 && cp <= 129851 || cp >= 57520 && cp <= 57535;
  }
  function drawSprite(ctx, cp, b) {
    if (cp >= 9472 && cp <= 9599) return boxDrawing(ctx, cp, b);
    if (cp >= 9600 && cp <= 9631) return block(ctx, cp, b);
    if (cp >= 10240 && cp <= 10495) return braille(ctx, cp, b);
    if (cp >= 129792 && cp <= 129851) return sextant(ctx, cp, b);
    if (cp >= 57520 && cp <= 57535) return powerline(ctx, cp, b);
    return false;
  }
  function lightWidth(b) {
    return Math.max(1, Math.round((b.y1 - b.y0) / 16));
  }
  var BOX = {};
  function def(from, list) {
    list.split(" ").forEach((s, i) => {
      if (s !== "-") BOX[from + i] = s.split("").map(Number);
    });
  }
  def(9472, "0101 0202 1010 2020 - - - - - - - - 0110 0210 0120 0220");
  def(9488, "0011 0012 0021 0022 1100 1200 2100 2200 1001 1002 2001 2002 1110 1210 2110 1120");
  def(9504, "2120 2210 1220 2220 1011 1012 2011 1021 2021 2012 1022 2022 0111 0112 0211 0212");
  def(9520, "0121 0122 0221 0222 1101 1102 1201 1202 2101 2102 2201 2202 1111 1112 1211 1212");
  def(9536, "2111 1121 2121 2112 2211 1122 1221 2212 1222 2122 2221 2222");
  def(9552, "0303 3030 0310 0130 0330 0013 0031 0033 1300 3100 3300 1003 3001 3003 1310 3130");
  def(9568, "3330 1013 3031 3033 0313 0131 0333 1303 3101 3303 1313 3131 3333");
  def(9588, "0001 1000 0100 0010 0002 2000 0200 0020 0201 1020 0102 2010");
  var DASHED = {
    9476: [false, false, 3],
    9477: [false, true, 3],
    9478: [true, false, 3],
    9479: [true, true, 3],
    9480: [false, false, 4],
    9481: [false, true, 4],
    9482: [true, false, 4],
    9483: [true, true, 4],
    9548: [false, false, 2],
    9549: [false, true, 2],
    9550: [true, false, 2],
    9551: [true, true, 2]
  };
  function boxDrawing(ctx, cp, b) {
    const { x0, y0, x1, y1 } = b;
    const lw = lightWidth(b);
    const hw = lw * 2;
    const w = x1 - x0;
    const h = y1 - y0;
    const cx = (t) => x0 + Math.floor((w - t) / 2);
    const cy = (t) => y0 + Math.floor((h - t) / 2);
    const rect = (ax, ay, bx, by) => ctx.fillRect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay));
    const dashed = DASHED[cp];
    if (dashed) {
      const [vertical2, heavy, n] = dashed;
      const t = heavy ? hw : lw;
      const len = vertical2 ? h : w;
      const seg = len / n;
      const gap = Math.max(1, Math.round(seg / 4));
      for (let i = 0; i < n; i++) {
        const a = Math.round(i * seg);
        const e = Math.round((i + 1) * seg) - gap;
        if (vertical2) rect(cx(t), y0 + a, cx(t) + t, y0 + e);
        else rect(x0 + a, cy(t), x0 + e, cy(t) + t);
      }
      return true;
    }
    if (cp >= 9581 && cp <= 9584) {
      ctx.save();
      ctx.strokeStyle = ctx.fillStyle;
      ctx.lineWidth = lw;
      const mx = cx(lw) + lw / 2;
      const my = cy(lw) + lw / 2;
      const r = Math.min(w, h) / 2;
      ctx.beginPath();
      if (cp === 9581) {
        ctx.moveTo(mx, y1);
        ctx.arcTo(mx, my, x1, my, r);
        ctx.lineTo(x1, my);
      } else if (cp === 9582) {
        ctx.moveTo(mx, y1);
        ctx.arcTo(mx, my, x0, my, r);
        ctx.lineTo(x0, my);
      } else if (cp === 9583) {
        ctx.moveTo(mx, y0);
        ctx.arcTo(mx, my, x0, my, r);
        ctx.lineTo(x0, my);
      } else {
        ctx.moveTo(mx, y0);
        ctx.arcTo(mx, my, x1, my, r);
        ctx.lineTo(x1, my);
      }
      ctx.stroke();
      ctx.restore();
      return true;
    }
    if (cp >= 9585 && cp <= 9587) {
      ctx.save();
      ctx.strokeStyle = ctx.fillStyle;
      ctx.lineWidth = lw;
      ctx.beginPath();
      if (cp !== 9586) {
        ctx.moveTo(x1, y0);
        ctx.lineTo(x0, y1);
      }
      if (cp !== 9585) {
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
      }
      ctx.stroke();
      ctx.restore();
      return true;
    }
    const arms = BOX[cp];
    if (!arms) return false;
    const [up, right, down, left] = arms;
    const thick = (k) => k === 2 ? hw : lw;
    const hasDouble = arms.includes(3);
    const vMax = Math.max(up === 3 ? lw * 3 : thick(up) * (up ? 1 : 0), down === 3 ? lw * 3 : thick(down) * (down ? 1 : 0));
    const hMax = Math.max(left === 3 ? lw * 3 : thick(left) * (left ? 1 : 0), right === 3 ? lw * 3 : thick(right) * (right ? 1 : 0));
    const midX = x0 + w / 2;
    const midY = y0 + h / 2;
    if (!hasDouble) {
      const arm = (k, dir) => {
        if (!k) return;
        const t = thick(k);
        if (dir === 0) rect(cx(t), y0, cx(t) + t, Math.ceil(midY + hMax / 2));
        if (dir === 2) rect(cx(t), Math.floor(midY - hMax / 2), cx(t) + t, y1);
        if (dir === 3) rect(x0, cy(t), Math.ceil(midX + vMax / 2), cy(t) + t);
        if (dir === 1) rect(Math.floor(midX - vMax / 2), cy(t), x1, cy(t) + t);
      };
      arm(up, 0);
      arm(right, 1);
      arm(down, 2);
      arm(left, 3);
      return true;
    }
    const g = lw;
    const vx = [Math.round(midX - g - lw * 1.5), Math.round(midX + g + lw * 0.5) - lw];
    const hy = [Math.round(midY - g - lw * 1.5), Math.round(midY + g + lw * 0.5) - lw];
    const single = (k) => k === 1 || k === 2;
    const vertical = (k, toTop) => {
      if (!k) return;
      if (single(k)) {
        const t = thick(k);
        const end = toTop ? Math.ceil(midY + (hMax ? hy[1] + lw - midY : 0)) : Math.floor(midY - (hMax ? midY - hy[0] : 0));
        if (toTop) rect(cx(t), y0, cx(t) + t, end);
        else rect(cx(t), end, cx(t) + t, y1);
        return;
      }
      for (let side = 0; side < 2; side++) {
        const x = vx[side];
        const perpendicular = side === 0 ? left : right;
        const inner = perpendicular ? toTop ? hy[0] : hy[1] + lw : toTop ? hy[1] + lw : hy[0];
        const stop = perpendicular === 1 || perpendicular === 2 ? toTop ? cy(thick(perpendicular)) : cy(thick(perpendicular)) + thick(perpendicular) : inner;
        if (toTop) rect(x, y0, x + lw, stop);
        else rect(x, stop, x + lw, y1);
      }
    };
    const horizontal = (k, toLeft) => {
      if (!k) return;
      if (single(k)) {
        const t = thick(k);
        if (toLeft) rect(x0, cy(t), vMax ? vx[1] + lw : Math.ceil(midX), cy(t) + t);
        else rect(vMax ? vx[0] : Math.floor(midX), cy(t), x1, cy(t) + t);
        return;
      }
      for (let side = 0; side < 2; side++) {
        const y = hy[side];
        const perpendicular = side === 0 ? up : down;
        const inner = perpendicular ? toLeft ? vx[0] : vx[1] + lw : toLeft ? vx[1] + lw : vx[0];
        const stop = perpendicular === 1 || perpendicular === 2 ? toLeft ? cx(thick(perpendicular)) : cx(thick(perpendicular)) + thick(perpendicular) : inner;
        if (toLeft) rect(x0, y, stop, y + lw);
        else rect(stop, y, x1, y + lw);
      }
    };
    if (up === 3 && down === 3 && !left && !right) {
      rect(vx[0], y0, vx[0] + lw, y1);
      rect(vx[1], y0, vx[1] + lw, y1);
      return true;
    }
    if (left === 3 && right === 3 && !up && !down) {
      rect(x0, hy[0], x1, hy[0] + lw);
      rect(x0, hy[1], x1, hy[1] + lw);
      return true;
    }
    vertical(up, true);
    vertical(down, false);
    horizontal(left, true);
    horizontal(right, false);
    return true;
  }
  var QUADRANTS = [2, 1, 8, 11, 9, 14, 13, 4, 6, 7];
  function block(ctx, cp, b) {
    const { x0, y0, x1, y1 } = b;
    const fx = (f) => Math.round(x0 + (x1 - x0) * f);
    const fy = (f) => Math.round(y0 + (y1 - y0) * f);
    const rect = (ax, ay, bx, by) => ctx.fillRect(ax, ay, bx - ax, by - ay);
    if (cp === 9600) return rect(x0, y0, x1, fy(1 / 2)), true;
    if (cp >= 9601 && cp <= 9608) return rect(x0, fy(1 - (cp - 9600) / 8), x1, y1), true;
    if (cp >= 9609 && cp <= 9615) return rect(x0, y0, fx((9616 - cp) / 8), y1), true;
    if (cp === 9616) return rect(fx(1 / 2), y0, x1, y1), true;
    if (cp >= 9617 && cp <= 9619) {
      const alpha = ctx.globalAlpha;
      ctx.globalAlpha = alpha * ((cp - 9616) / 4);
      rect(x0, y0, x1, y1);
      ctx.globalAlpha = alpha;
      return true;
    }
    if (cp === 9620) return rect(x0, y0, x1, fy(1 / 8)), true;
    if (cp === 9621) return rect(fx(7 / 8), y0, x1, y1), true;
    if (cp >= 9622 && cp <= 9631) {
      const q = QUADRANTS[cp - 9622];
      const mx = fx(1 / 2), my = fy(1 / 2);
      if (q & 8) rect(x0, y0, mx, my);
      if (q & 4) rect(mx, y0, x1, my);
      if (q & 2) rect(x0, my, mx, y1);
      if (q & 1) rect(mx, my, x1, y1);
      return true;
    }
    return false;
  }
  function braille(ctx, cp, b) {
    const bits2 = cp - 10240;
    if (!bits2) return true;
    const { x0, y0, x1, y1 } = b;
    const w = x1 - x0;
    const h = y1 - y0;
    const DOTS = [
      [0, 0],
      [0, 1],
      [0, 2],
      [1, 0],
      [1, 1],
      [1, 2],
      [0, 3],
      [1, 3]
    ];
    const size = Math.max(1, Math.round(Math.min(w / 4, h / 8)));
    for (let i = 0; i < 8; i++) {
      if (!(bits2 & 1 << i)) continue;
      const [c, r] = DOTS[i];
      const x = Math.round(x0 + w * (c * 2 + 1) / 4 - size / 2);
      const y = Math.round(y0 + h * (r * 2 + 1) / 8 - size / 2);
      ctx.fillRect(x, y, size, size);
    }
    return true;
  }
  function sextant(ctx, cp, b) {
    let pattern = cp - 129792 + 1;
    if (pattern >= 21) pattern++;
    if (pattern >= 42) pattern++;
    const { x0, y0, x1, y1 } = b;
    const xs = [x0, Math.round((x0 + x1) / 2), x1];
    const ys = [y0, Math.round(y0 + (y1 - y0) / 3), Math.round(y0 + (y1 - y0) * 2 / 3), y1];
    for (let i = 0; i < 6; i++) {
      if (!(pattern & 1 << i)) continue;
      const c = i % 2;
      const r = i / 2 | 0;
      ctx.fillRect(xs[c], ys[r], xs[c + 1] - xs[c], ys[r + 1] - ys[r]);
    }
    return true;
  }
  function poly(ctx, pts) {
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (const [x, y] of pts.slice(1)) ctx.lineTo(x, y);
    ctx.closePath();
    ctx.fill();
  }
  function line(ctx, b, pts) {
    ctx.save();
    ctx.strokeStyle = ctx.fillStyle;
    ctx.lineWidth = lightWidth(b);
    ctx.lineJoin = "miter";
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (const [x, y] of pts.slice(1)) ctx.lineTo(x, y);
    ctx.stroke();
    ctx.restore();
  }
  function halfCircle(ctx, b, bulgeRight, thin) {
    const w = b.x1 - b.x0;
    const h = b.y1 - b.y0;
    const cx = bulgeRight ? b.x0 : b.x1;
    const cy = (b.y0 + b.y1) / 2;
    const [start, end] = bulgeRight ? [-Math.PI / 2, Math.PI / 2] : [Math.PI / 2, 3 * Math.PI / 2];
    if (!thin) {
      ctx.beginPath();
      ctx.ellipse(cx, cy, w, h / 2, 0, start, end);
      ctx.closePath();
      ctx.fill();
      return;
    }
    const lw = lightWidth(b);
    ctx.save();
    ctx.strokeStyle = ctx.fillStyle;
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.ellipse(cx, cy, Math.max(w - lw / 2, 0), Math.max(h / 2 - lw / 2, 0), 0, start, end);
    ctx.stroke();
    ctx.restore();
  }
  function powerline(ctx, cp, b) {
    const { x0, y0, x1, y1 } = b;
    const my = (y0 + y1) / 2;
    switch (cp) {
      case 57520:
        poly(ctx, [[x0, y0], [x1, my], [x0, y1]]);
        return true;
      case 57521:
        line(ctx, b, [[x0, y0], [x1, my], [x0, y1]]);
        return true;
      case 57522:
        poly(ctx, [[x1, y0], [x0, my], [x1, y1]]);
        return true;
      case 57523:
        line(ctx, b, [[x1, y0], [x0, my], [x1, y1]]);
        return true;
      case 57524:
        halfCircle(ctx, b, true, false);
        return true;
      case 57525:
        halfCircle(ctx, b, true, true);
        return true;
      case 57526:
        halfCircle(ctx, b, false, false);
        return true;
      case 57527:
        halfCircle(ctx, b, false, true);
        return true;
      case 57528:
        poly(ctx, [[x0, y0], [x0, y1], [x1, y1]]);
        return true;
      case 57529:
      case 57535:
        line(ctx, b, [[x0, y0], [x1, y1]]);
        return true;
      case 57530:
        poly(ctx, [[x1, y0], [x1, y1], [x0, y1]]);
        return true;
      case 57531:
      case 57533:
        line(ctx, b, [[x0, y1], [x1, y0]]);
        return true;
      case 57532:
        poly(ctx, [[x0, y0], [x1, y0], [x0, y1]]);
        return true;
      case 57534:
        poly(ctx, [[x0, y0], [x1, y0], [x1, y1]]);
        return true;
    }
    return false;
  }

  // term/renderer.ts
  var IMAGE_PLACEHOLDER = 1109742;
  var css = (c) => `#${c.toString(16).padStart(6, "0")}`;
  function luminance(c) {
    const ch = (v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * ch(c >> 16 & 255) + 0.7152 * ch(c >> 8 & 255) + 0.0722 * ch(c & 255);
  }
  function contrast(a, b) {
    const la = luminance(a);
    const lb = luminance(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  }
  function mix(c, toward, t) {
    const m = (s) => Math.round((c >> s & 255) * (1 - t) + (toward >> s & 255) * t);
    return m(16) << 16 | m(8) << 8 | m(0);
  }
  var contrastCache = /* @__PURE__ */ new Map();
  function ensureContrast(fg, bg, ratio) {
    if (ratio <= 1 || contrast(fg, bg) >= ratio) return fg;
    const key2 = `${fg},${bg},${ratio}`;
    const hit = contrastCache.get(key2);
    if (hit !== void 0) return hit;
    const target = luminance(bg) > 0.5 ? 0 : 16777215;
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 12; i++) {
      const mid = (lo + hi) / 2;
      if (contrast(mix(fg, target, mid), bg) >= ratio) hi = mid;
      else lo = mid;
    }
    const out = mix(fg, target, hi);
    if (contrastCache.size > 4096) contrastCache.clear();
    contrastCache.set(key2, out);
    return out;
  }
  function makeCanvas(w, h) {
    if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    return c;
  }
  var GlyphCache = class {
    constructor(max = 6e3) {
      this.max = max;
    }
    map = /* @__PURE__ */ new Map();
    clear() {
      this.map.clear();
    }
    get(key2, make2) {
      let g = this.map.get(key2);
      if (g) {
        this.map.delete(key2);
        this.map.set(key2, g);
        return g;
      }
      g = make2();
      if (this.map.size >= this.max) this.map.delete(this.map.keys().next().value);
      this.map.set(key2, g);
      return g;
    }
  };
  var Renderer = class {
    constructor(canvas, opts, palette) {
      this.canvas = canvas;
      const ctx = canvas.getContext("2d", { alpha: false });
      if (!ctx) throw new Error("canvas 2D is not available");
      this.ctx = ctx;
      this.opts = opts;
      this.pal = palette;
      this.measure();
    }
    ctx;
    metrics;
    glyphs = new GlyphCache();
    opts;
    pal;
    /** Last drawn content per viewport row. */
    rows = [];
    cols = 0;
    rowCount = 0;
    lastCursorRow;
    lastHighlightRows = /* @__PURE__ */ new Set();
    lastHoverRow;
    blinkRows = /* @__PURE__ */ new Set();
    hadImages = false;
    needFull = true;
    get cellMetrics() {
      return this.metrics;
    }
    font(bold, italic) {
      const o = this.opts;
      const weight = bold ? o.fontWeightBold : o.fontWeight;
      return `${italic ? "italic " : ""}${weight} ${o.fontSize * this.metrics.dpr}px ${o.fontFamily}`;
    }
    /** Measures the cell from the font. Call after fonts load or DPR/options change. */
    measure() {
      const dpr = window.devicePixelRatio || 1;
      const o = this.opts;
      const ctx = this.ctx;
      ctx.font = `${o.fontWeight} ${o.fontSize * dpr}px ${o.fontFamily}`;
      const m = ctx.measureText("M");
      const asc = m.fontBoundingBoxAscent ?? m.actualBoundingBoxAscent ?? o.fontSize * dpr * 0.8;
      const desc = m.fontBoundingBoxDescent ?? o.fontSize * dpr * 0.2;
      const cellW = Math.max(1, Math.round(m.width + o.letterSpacing * dpr));
      const natural = Math.ceil(asc + desc);
      const cellH = Math.max(1, Math.ceil(natural * Math.max(1, o.lineHeight)));
      const baseline = Math.round((cellH - natural) / 2 + asc);
      const lineW = Math.max(1, Math.round(o.fontSize * dpr / 14));
      const x = ctx.measureText("x");
      const xh = x.actualBoundingBoxAscent || asc * 0.5;
      this.metrics = {
        dpr,
        cellW,
        cellH,
        baseline,
        underlineY: Math.min(cellH - lineW, baseline + Math.max(1, Math.round(desc * 0.35))),
        strikeY: Math.round(baseline - xh / 2),
        lineW,
        cssCellWidth: cellW / dpr,
        cssCellHeight: cellH / dpr
      };
      this.glyphs.clear();
      this.needFull = true;
      return this.metrics;
    }
    setOptions(o) {
      const fontChanged = ["fontFamily", "fontSize", "lineHeight", "letterSpacing", "fontWeight", "fontWeightBold"].some((k) => o[k] !== this.opts[k]);
      this.opts = o;
      if (fontChanged) this.measure();
      this.glyphs.clear();
      this.needFull = true;
    }
    setPalette(p) {
      this.pal = p;
      this.glyphs.clear();
      this.needFull = true;
    }
    /** Updates colours the program changed (OSC 4/10/11/12); redraws only if they differ. */
    setPaletteQuiet(p) {
      const a = this.pal;
      const same = a.foreground === p.foreground && a.background === p.background && a.cursor === p.cursor && a.palette.length === p.palette.length && a.palette.every((c, i) => c === p.palette[i]);
      this.pal = p;
      if (!same) {
        this.glyphs.clear();
        this.needFull = true;
      }
    }
    invalidate() {
      this.needFull = true;
    }
    /** Sizes the canvas backing store to the container (CSS pixels). */
    resizeCanvas(cssWidth, cssHeight) {
      const dpr = this.metrics.dpr;
      const w = Math.max(1, Math.round(cssWidth * dpr));
      const h = Math.max(1, Math.round(cssHeight * dpr));
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
        this.canvas.style.width = `${w / dpr}px`;
        this.canvas.style.height = `${h / dpr}px`;
        this.needFull = true;
      }
    }
    /**
     * Draws one frame. `fresh` holds the rows read from the render state this
     * frame (all rows when `full`, otherwise only dirty ones).
     */
    draw(fresh, full, cols, rowCount, cursor, state2) {
      const ctx = this.ctx;
      const m = this.metrics;
      full = full || this.needFull || cols !== this.cols || rowCount !== this.rowCount || state2.images.length > 0 || this.hadImages;
      this.hadImages = state2.images.length > 0;
      if (cols !== this.cols || rowCount !== this.rowCount) this.rows = [];
      for (const r of fresh) this.rows[r.y] = r;
      this.rows.length = rowCount;
      this.cols = cols;
      this.rowCount = rowCount;
      const redraw = /* @__PURE__ */ new Set();
      if (full) {
        ctx.fillStyle = css(this.pal.background);
        ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
        for (let y = 0; y < rowCount; y++) redraw.add(y);
      } else {
        for (const r of fresh) redraw.add(r.y);
        if (this.lastCursorRow !== void 0) redraw.add(this.lastCursorRow);
        if (cursor.y !== void 0) redraw.add(cursor.y);
        for (const y of this.blinkRows) redraw.add(y);
        for (const y of this.lastHighlightRows) redraw.add(y);
        for (const h of state2.highlights) redraw.add(h.y);
        if (this.lastHoverRow !== void 0) redraw.add(this.lastHoverRow);
        if (state2.hover) redraw.add(state2.hover.y);
      }
      this.lastHighlightRows = new Set(state2.highlights.map((h) => h.y));
      this.lastHoverRow = state2.hover?.y;
      this.lastCursorRow = cursor.y;
      const byRow = /* @__PURE__ */ new Map();
      for (const h of state2.highlights) {
        const list = byRow.get(h.y) ?? [];
        list.push(h);
        byRow.set(h.y, list);
      }
      const layers = (l) => state2.images.filter((i) => i.layer === l).sort((a, b) => a.z - b.z);
      if (full) for (const img of layers(0)) this.drawImage(img);
      const blink = /* @__PURE__ */ new Set();
      for (const y of [...redraw].sort((a, b) => a - b)) {
        const row = this.rows[y];
        if (!row) continue;
        if (this.drawRowBackground(row, cols, byRow.get(y))) blink.add(y);
      }
      if (full) for (const img of layers(1)) this.drawImage(img);
      for (const y of redraw) {
        const row = this.rows[y];
        if (row) this.drawRowText(row, cols, state2, cursor);
      }
      if (full) for (const img of layers(2)) this.drawImage(img);
      this.blinkRows = blink;
      if (cursor.y !== void 0 && cursor.x !== void 0 && redraw.has(cursor.y)) this.drawCursor(cursor, state2);
      if (full) {
        ctx.fillStyle = css(this.pal.background);
        ctx.fillRect(cols * m.cellW, 0, this.canvas.width - cols * m.cellW, this.canvas.height);
        ctx.fillRect(0, rowCount * m.cellH, this.canvas.width, this.canvas.height - rowCount * m.cellH);
      }
      this.needFull = false;
    }
    drawImage(i) {
      try {
        this.ctx.drawImage(i.source, i.sx, i.sy, i.sw, i.sh, i.dx, i.dy, i.dw, i.dh);
      } catch {
      }
    }
    /** Resolved fg/bg for a cell, honouring inverse, selection and bold-as-bright. */
    colors(c) {
      const p = this.pal;
      let fg = c.fg ?? p.foreground;
      if (this.opts.drawBoldTextInBrightColors && c.flags & 1 /* Bold */ && c.flags & 1024 /* FgBasePalette */ && c.fgIndex >= 0 && c.fgIndex < 8) {
        fg = p.palette[c.fgIndex + 8];
      }
      let bg = c.bg ?? p.background;
      let bgSet = c.bg !== void 0;
      if (c.flags & 16 /* Inverse */) {
        [fg, bg] = [bg, fg];
        bgSet = true;
      }
      if (c.flags & 512 /* Selected */) {
        bg = p.selectionBackground;
        bgSet = true;
        if (p.selectionForeground !== void 0) fg = p.selectionForeground;
      }
      return { fg, bg, bgSet };
    }
    /** Returns true if the row has blinking text. */
    drawRowBackground(row, cols, highlights) {
      const ctx = this.ctx;
      const m = this.metrics;
      const y0 = row.y * m.cellH;
      ctx.fillStyle = css(this.pal.background);
      ctx.fillRect(0, y0, cols * m.cellW, m.cellH);
      let blink = false;
      let runStart = 0;
      let runColor;
      const flush = (end) => {
        if (runColor !== void 0 && end > runStart) {
          ctx.fillStyle = css(runColor);
          ctx.fillRect(runStart * m.cellW, y0, (end - runStart) * m.cellW, m.cellH);
        }
      };
      for (let x = 0; x < cols; x++) {
        const c = row.cells[x];
        let color;
        if (c) {
          if (c.flags & 8 /* Blink */) blink = true;
          const { bg, bgSet } = this.colors(c);
          if (bgSet) color = bg;
        }
        if (color !== runColor) {
          flush(x);
          runStart = x;
          runColor = color;
        }
      }
      flush(cols);
      for (const h of highlights ?? []) {
        ctx.fillStyle = css(h.current ? this.pal.findMatch : this.pal.findMatchHighlight);
        ctx.fillRect(h.start * m.cellW, y0, (h.end - h.start + 1) * m.cellW, m.cellH);
      }
      return blink;
    }
    drawRowText(row, cols, state2, cursor) {
      const m = this.metrics;
      const y0 = row.y * m.cellH;
      for (let x = 0; x < cols; x++) {
        const c = row.cells[x];
        if (!c || c.wide === 2 /* SpacerTail */ || c.wide === 3 /* SpacerHead */) continue;
        if (c.text.codePointAt(0) === IMAGE_PLACEHOLDER) continue;
        const span = c.wide === 1 /* Wide */ ? 2 : 1;
        const { fg, bg } = this.colors(c);
        let color = this.opts.minimumContrastRatio > 1 ? ensureContrast(fg, bg, this.opts.minimumContrastRatio) : fg;
        const underBlock = cursor.visible && state2.cursorOn && state2.focused && cursor.style === "block" && row.y === cursor.y && x === cursor.x;
        if (underBlock) continue;
        const hidden = c.flags & 32 /* Invisible */ || c.flags & 8 /* Blink */ && !state2.blinkOn;
        const alpha = c.flags & 4 /* Faint */ ? 0.5 : 1;
        if (c.text && !hidden) this.drawText(c, x, y0, span, color, alpha);
        const hovered = state2.hover && state2.hover.y === row.y && x >= state2.hover.start && x <= state2.hover.end;
        if (c.underline !== 0 /* None */ || c.flags & (64 /* Strikethrough */ | 128 /* Overline */) || hovered) {
          if (c.underlineColor !== void 0 && c.underline !== 0 /* None */) color = c.underlineColor;
          this.drawDecorations(c, x, y0, span, c.underlineColor ?? color, color, alpha, !!hovered);
        }
      }
    }
    drawText(c, x, y0, span, color, alpha) {
      const ctx = this.ctx;
      const m = this.metrics;
      const cp = c.text.codePointAt(0);
      if (this.opts.customGlyphs && c.text.length <= 2 && isSprite(cp) && String.fromCodePoint(cp) === c.text) {
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.fillStyle = css(color);
        drawSprite(ctx, cp, { x0: x * m.cellW, y0, x1: (x + span) * m.cellW, y1: y0 + m.cellH, dpr: m.dpr });
        ctx.restore();
        return;
      }
      const bold = !!(c.flags & 1 /* Bold */);
      const italic = !!(c.flags & 2 /* Italic */);
      const key2 = `${c.text}\0${bold ? 1 : 0}${italic ? 1 : 0}${span}\0${color}`;
      const g = this.glyphs.get(key2, () => {
        const pad = m.cellW;
        const w = m.cellW * span + pad * 2;
        const canvas = makeCanvas(w, m.cellH);
        const gc = canvas.getContext("2d");
        gc.font = this.font(bold, italic);
        gc.fillStyle = css(color);
        gc.textBaseline = "alphabetic";
        const metrics = gc.measureText(c.text);
        const dx = Math.max(0, Math.round((m.cellW * span - metrics.width) / 2));
        gc.fillText(c.text, pad + dx, m.baseline);
        return { canvas, pad };
      });
      ctx.globalAlpha = alpha;
      ctx.drawImage(g.canvas, x * m.cellW - g.pad, y0);
      ctx.globalAlpha = 1;
    }
    drawDecorations(c, x, y0, span, ulColor, color, alpha, hovered) {
      const ctx = this.ctx;
      const m = this.metrics;
      const x0 = x * m.cellW;
      const w = m.cellW * span;
      const t = m.lineW;
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.fillStyle = css(ulColor);
      ctx.strokeStyle = css(ulColor);
      ctx.lineWidth = t;
      const uy = y0 + m.underlineY;
      switch (c.underline) {
        case 1 /* Single */:
          ctx.fillRect(x0, uy, w, t);
          break;
        case 2 /* Double */:
          ctx.fillRect(x0, uy - t, w, t);
          ctx.fillRect(x0, Math.min(y0 + m.cellH - t, uy + t), w, t);
          break;
        case 3 /* Curly */: {
          const amp = Math.max(1, t);
          ctx.beginPath();
          for (let i = 0; i <= w; i++) {
            const yy = uy + Math.sin((x0 + i) / m.cellW * Math.PI * 2) * amp;
            if (i === 0) ctx.moveTo(x0 + i, yy);
            else ctx.lineTo(x0 + i, yy);
          }
          ctx.stroke();
          break;
        }
        case 4 /* Dotted */:
          for (let i = 0; i < w; i += t * 2) ctx.fillRect(x0 + i, uy, t, t);
          break;
        case 5 /* Dashed */: {
          const dash = Math.max(2, Math.round(m.cellW / 3));
          for (let i = 0; i < w; i += dash * 2) ctx.fillRect(x0 + i, uy, Math.min(dash, w - i), t);
          break;
        }
      }
      if (hovered && c.underline === 0 /* None */) ctx.fillRect(x0, uy, w, t);
      ctx.fillStyle = css(color);
      if (c.flags & 64 /* Strikethrough */) ctx.fillRect(x0, y0 + m.strikeY, w, t);
      if (c.flags & 128 /* Overline */) ctx.fillRect(x0, y0, w, t);
      ctx.restore();
    }
    drawCursor(cur, state2) {
      if (cur.x === void 0 || cur.y === void 0) return;
      const ctx = this.ctx;
      const m = this.metrics;
      const row = this.rows[cur.y];
      const cell = row?.cells[cur.x];
      const span = cell?.wide === 1 /* Wide */ ? 2 : 1;
      const x0 = cur.x * m.cellW;
      const y0 = cur.y * m.cellH;
      const w = m.cellW * span;
      const color = this.pal.cursor ?? (cell ? this.colors(cell).fg : this.pal.foreground);
      if (state2.preedit) {
        ctx.fillStyle = css(this.pal.background);
        const pw = m.cellW * Math.max(1, [...state2.preedit].length);
        ctx.fillRect(x0, y0, pw, m.cellH);
        ctx.font = this.font(false, false);
        ctx.fillStyle = css(this.pal.foreground);
        ctx.fillText(state2.preedit, x0, y0 + m.baseline);
        ctx.fillRect(x0, y0 + m.underlineY, pw, m.lineW);
        return;
      }
      if (!cur.visible || !state2.cursorOn) return;
      ctx.fillStyle = css(color);
      ctx.strokeStyle = css(color);
      if (cur.passwordInput) {
        this.drawLock(x0, y0, m.cellW, m.cellH);
        return;
      }
      const style = !state2.focused ? "hollow" : cur.style;
      if (style === "hollow") {
        const t = Math.max(1, Math.round(m.dpr));
        ctx.lineWidth = t;
        ctx.strokeRect(x0 + t / 2, y0 + t / 2, w - t, m.cellH - t);
      } else if (style === "bar") {
        ctx.fillRect(x0, y0, Math.max(1, Math.round(this.opts.cursorWidth * m.dpr)), m.cellH);
      } else if (style === "underline") {
        const t = Math.max(1, Math.round(2 * m.dpr));
        ctx.fillRect(x0, y0 + m.cellH - t, w, t);
      } else {
        ctx.fillRect(x0, y0, w, m.cellH);
        if (cell?.text) {
          const accent = this.pal.cursorAccent;
          this.drawText({ ...cell, flags: cell.flags & ~(4 /* Faint */ | 8 /* Blink */ | 32 /* Invisible */) }, cur.x, y0, span, accent, 1);
        }
      }
    }
    /** A small padlock, shown at the cursor while a program reads a password. */
    drawLock(x0, y0, w, h) {
      const ctx = this.ctx;
      const bodyW = Math.round(w * 0.7);
      const bodyH = Math.round(h * 0.35);
      const bx = x0 + Math.round((w - bodyW) / 2);
      const by = y0 + Math.round(h * 0.5);
      ctx.fillRect(bx, by, bodyW, bodyH);
      ctx.lineWidth = Math.max(1, Math.round(w / 8));
      ctx.beginPath();
      const r = bodyW * 0.32;
      ctx.arc(x0 + w / 2, by, r, Math.PI, 0);
      ctx.stroke();
    }
  };

  // term/theme.ts
  var ANSI_KEYS = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white", "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"];
  var ANSI = [
    ["black", "ansiBlack"],
    ["red", "ansiRed"],
    ["green", "ansiGreen"],
    ["yellow", "ansiYellow"],
    ["blue", "ansiBlue"],
    ["magenta", "ansiMagenta"],
    ["cyan", "ansiCyan"],
    ["white", "ansiWhite"],
    ["brightBlack", "ansiBrightBlack"],
    ["brightRed", "ansiBrightRed"],
    ["brightGreen", "ansiBrightGreen"],
    ["brightYellow", "ansiBrightYellow"],
    ["brightBlue", "ansiBrightBlue"],
    ["brightMagenta", "ansiBrightMagenta"],
    ["brightCyan", "ansiBrightCyan"],
    ["brightWhite", "ansiBrightWhite"]
  ];
  var FALLBACK = {
    black: "#000000",
    red: "#cd3131",
    green: "#0dbc79",
    yellow: "#e5e510",
    blue: "#2472c8",
    magenta: "#bc3fbc",
    cyan: "#11a8cd",
    white: "#e5e5e5",
    brightBlack: "#666666",
    brightRed: "#f14c4c",
    brightGreen: "#23d18b",
    brightYellow: "#f5f543",
    brightBlue: "#3b8eea",
    brightMagenta: "#d670d6",
    brightCyan: "#29b8db",
    brightWhite: "#e5e5e5"
  };
  function normalizeColor(value, under = "#000000") {
    if (!value) return void 0;
    const v = value.trim();
    let r, g, b, a = 1;
    let m;
    if (m = /^#([0-9a-f]{3})$/i.exec(v)) {
      [r, g, b] = m[1].split("").map((c) => parseInt(c + c, 16));
    } else if (m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(v)) {
      r = parseInt(m[1].slice(0, 2), 16);
      g = parseInt(m[1].slice(2, 4), 16);
      b = parseInt(m[1].slice(4, 6), 16);
      if (m[2]) a = parseInt(m[2], 16) / 255;
    } else if (m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/i.exec(v)) {
      r = +m[1];
      g = +m[2];
      b = +m[3];
      if (m[4]) a = m[4].endsWith("%") ? parseFloat(m[4]) / 100 : +m[4];
    } else {
      return void 0;
    }
    if (a < 1) {
      const u = normalizeColor(under) ?? "#000000";
      const ur = parseInt(u.slice(1, 3), 16);
      const ug = parseInt(u.slice(3, 5), 16);
      const ub = parseInt(u.slice(5, 7), 16);
      r = r * a + ur * (1 - a);
      g = g * a + ug * (1 - a);
      b = b * a + ub * (1 - a);
    }
    const hex = (n) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, "0");
    return `#${hex(r)}${hex(g)}${hex(b)}`;
  }
  function readTheme(style, overrides) {
    const css2 = (name2) => style.getPropertyValue(`--vscode-${name2}`).trim() || void 0;
    const background = normalizeColor(css2("terminal-background") ?? css2("panel-background") ?? css2("editor-background")) ?? "#1e1e1e";
    const foreground = normalizeColor(css2("terminal-foreground") ?? css2("editor-foreground"), background) ?? "#cccccc";
    const theme2 = {
      background,
      foreground,
      cursor: normalizeColor(css2("terminalCursor-foreground"), background) ?? foreground,
      cursorAccent: normalizeColor(css2("terminalCursor-background"), background) ?? background,
      selectionBackground: normalizeColor(css2("terminal-selectionBackground") ?? css2("editor-selectionBackground"), background) ?? "#264f78"
    };
    const selFg = normalizeColor(css2("terminal-selectionForeground"), background);
    if (selFg) theme2.selectionForeground = selFg;
    const fm = normalizeColor(css2("terminal-findMatchBackground") ?? css2("editor-findMatchBackground"), background);
    if (fm) theme2.findMatchBackground = fm;
    const fmh = normalizeColor(css2("terminal-findMatchHighlightBackground") ?? css2("editor-findMatchHighlightBackground"), background);
    if (fmh) theme2.findMatchHighlightBackground = fmh;
    for (const [key2, token] of ANSI) {
      theme2[key2] = normalizeColor(css2(`terminal-${token}`), background) ?? FALLBACK[key2];
    }
    for (const [k, v] of Object.entries(overrides)) {
      const c = normalizeColor(v, background);
      if (c) theme2[k] = c;
    }
    return theme2;
  }
  function sameTheme(a, b) {
    return !!a && JSON.stringify(a) === JSON.stringify(b);
  }
  function hexToRgb(hex) {
    return parseInt(hex.slice(1, 7), 16);
  }
  function themePalette(t) {
    return ANSI_KEYS.map((k) => hexToRgb(t[k] ?? FALLBACK[k]));
  }

  // term/terminal.ts
  var BYTES_PER_LINE = 512;
  var HOLD_TIMEOUT_MS = 1e3;
  var BLINK_MS = 600;
  var URL_RE2 = /\b(?:https?|ftp|file|mailto|ssh|git):[^\s"'<>`]+[^\s"'<>`.,;:!?)\]}]/g;
  var GtyTerminal = class {
    constructor(vt2, container2, findRoot, opts, theme2, hooks) {
      this.vt = vt2;
      this.hooks = hooks;
      this.opts = opts;
      this.theme = theme2;
      this.root = container2;
      container2.replaceChildren();
      container2.classList.add("gty");
      this.canvas = document.createElement("canvas");
      this.canvas.className = "gty-canvas";
      this.textarea = document.createElement("textarea");
      this.textarea.className = "gty-input";
      this.textarea.setAttribute("autocorrect", "off");
      this.textarea.setAttribute("autocapitalize", "off");
      this.textarea.setAttribute("spellcheck", "false");
      this.textarea.setAttribute("aria-label", "Terminal input");
      this.textarea.tabIndex = 0;
      this.scrollbar = document.createElement("div");
      this.scrollbar.className = "gty-scrollbar";
      this.thumb = document.createElement("div");
      this.thumb.className = "gty-thumb";
      this.scrollbar.append(this.thumb);
      container2.append(this.canvas, this.textarea, this.scrollbar);
      this.palette = this.makePalette(theme2);
      this.renderer = new Renderer(this.canvas, opts, this.palette);
      this.keys = new KeyEncoder(vt2);
      this.mouse = new MouseEncoder(vt2);
      const mirror = () => this.term;
      this.find = new FindController(
        {
          get mirror() {
            return mirror();
          },
          refresh: () => this.schedule(true),
          focusTerminal: () => this.focus(),
          selectionText: () => this.getSelection(),
          cols: () => this.cols,
          rows: () => this.rows
        },
        findRoot
      );
      this.bindEvents();
      this.resizeObserver = new ResizeObserver(() => this.fit());
      this.resizeObserver.observe(container2);
      this.watchDpr();
      void loadLayoutMap();
      this.restartBlink();
    }
    root;
    canvas;
    textarea;
    scrollbar;
    thumb;
    renderer;
    term;
    rs;
    keys;
    mouse;
    gesture;
    restore;
    find;
    opts;
    theme;
    palette;
    cols = 0;
    rows = 0;
    focused = false;
    held = false;
    holdTimer;
    frame;
    forceFull = true;
    cursorOn = true;
    blinkOn = true;
    blinkTimer;
    preedit = "";
    composing = false;
    hover;
    lastRows = [];
    buttons = 0;
    dragging = false;
    autoscrollTimer;
    lastPointer = { x: 0, y: 0 };
    resizeObserver;
    dprQuery;
    abort = new AbortController();
    disposed = false;
    wheelRemainder = 0;
    selectionText = "";
    // ---- engine ---------------------------------------------------------------
    terminalOptions() {
      const t = this.theme;
      return {
        scrollbackLines: this.opts.scrollback,
        scrollbackBytes: Math.max(1, this.opts.scrollback) * BYTES_PER_LINE,
        kittyImageStorageLimit: this.opts.images ? 320 * 1024 * 1024 : 0,
        continuationMaxBytes: 0,
        modeDefaults: GHOSTTY_MODE_DEFAULTS,
        colors: { foreground: hexToRgb(t.foreground), background: hexToRgb(t.background), cursor: hexToRgb(t.cursor), palette: themePalette(t) },
        cursorStyle: this.opts.cursorStyle,
        cursorBlink: this.opts.cursorBlink,
        effects: {
          renderHold: (held) => this.onRenderHold(held),
          bell: () => this.hooks.bell(),
          onError: (e) => this.hooks.log("error", `mirror: ${String(e)}`)
        }
      };
    }
    /**
     * Starts the mirror: from a host snapshot (exact restore, history streamed
     * in afterwards) or empty, sized `cols` x `rows`.
     */
    attach(snapshot, cols, rows) {
      this.detach();
      if (snapshot?.length) {
        this.restore = new SnapshotRestore(this.vt, snapshot);
        this.term = this.restore.ready(this.terminalOptions());
        this.pumpHistory();
      } else {
        this.term = Terminal.create(this.vt, { cols, rows, ...this.terminalOptions() });
      }
      this.rs = new RenderState(this.vt);
      this.gesture = new SelectionGesture(this.vt, this.term);
      this.term.resize(cols, rows, this.renderer.cellMetrics.cellW, this.renderer.cellMetrics.cellH);
      this.cols = cols;
      this.rows = rows;
      this.find.reset();
      this.syncMouseGeometry();
      this.schedule(true);
    }
    pumpHistory() {
      const step = () => {
        const r = this.restore;
        if (!r || this.disposed) return;
        try {
          if (r.step(8)) {
            r.dispose();
            this.restore = void 0;
            this.schedule(false);
            return;
          }
        } catch (e) {
          this.hooks.log("warn", `snapshot history: ${String(e)}`);
          r.dispose();
          this.restore = void 0;
          return;
        }
        setTimeout(step, 0);
      };
      setTimeout(step, 0);
    }
    detach() {
      this.restore?.dispose();
      this.restore = void 0;
      this.gesture?.dispose();
      this.gesture = void 0;
      this.rs?.dispose();
      this.rs = void 0;
      this.term?.dispose();
      this.term = void 0;
      this.held = false;
      clearTimeout(this.holdTimer);
    }
    get mirror() {
      return this.term;
    }
    /** Output the host has processed, in stream order. */
    write(data) {
      const t = this.term;
      if (!t) return;
      t.write(data);
      this.find.onOutput();
      this.hooks.outputProcessed?.();
      this.schedule(false);
    }
    /** The host resized its engine and the PTY: resize the mirror at the same point in the stream. */
    applyResize(cols, rows) {
      const t = this.term;
      if (!t) return;
      const m = this.renderer.cellMetrics;
      t.resize(cols, rows, m.cellW, m.cellH);
      this.cols = cols;
      this.rows = rows;
      this.syncMouseGeometry();
      this.schedule(true);
    }
    onRenderHold(held) {
      if (held && this.rs && this.term) this.rs.update(this.term);
      this.held = held;
      clearTimeout(this.holdTimer);
      if (held) {
        this.holdTimer = setTimeout(() => {
          if (this.held && this.term) {
            this.term.setMode(Modes.SYNCHRONIZED_OUTPUT, false);
            this.held = false;
            this.schedule(false);
          }
        }, HOLD_TIMEOUT_MS);
      }
    }
    // ---- options ------------------------------------------------------------------
    makePalette(t) {
      const pal16 = themePalette(t);
      return {
        foreground: hexToRgb(t.foreground),
        background: hexToRgb(t.background),
        cursor: hexToRgb(t.cursor),
        cursorAccent: hexToRgb(t.cursorAccent),
        selectionBackground: hexToRgb(t.selectionBackground),
        selectionForeground: t.selectionForeground ? hexToRgb(t.selectionForeground) : void 0,
        findMatch: hexToRgb(t.findMatchBackground ?? "#9e6a03"),
        findMatchHighlight: hexToRgb(t.findMatchHighlightBackground ?? "#623315"),
        palette: pal16
      };
    }
    setTheme(theme2) {
      this.theme = theme2;
      this.palette = this.makePalette(theme2);
      this.term?.setColors(this.terminalOptions().colors);
      this.schedule(true);
    }
    setOptions(opts) {
      const prev = this.opts;
      this.opts = opts;
      const before = this.renderer.cellMetrics;
      this.renderer.setOptions(opts);
      const after = this.renderer.cellMetrics;
      if (before.cellW !== after.cellW || before.cellH !== after.cellH) {
        this.term?.resize(this.cols, this.rows, after.cellW, after.cellH);
        this.syncMouseGeometry();
      }
      if (prev.images !== opts.images) this.term?.setKittyImageLimit(opts.images ? 320 * 1024 * 1024 : 0);
      if (prev.scrollback !== opts.scrollback) this.term?.setScrollback(Math.max(1, opts.scrollback) * BYTES_PER_LINE, opts.scrollback);
      if (prev.cursorStyle !== opts.cursorStyle || prev.cursorBlink !== opts.cursorBlink) this.term?.setCursorDefaults(opts.cursorStyle, opts.cursorBlink);
      this.restartBlink();
      this.fit();
      this.schedule(true);
    }
    /** Re-measures the font (after it loads, or on zoom) and refits. */
    remeasure() {
      const m = this.renderer.measure();
      this.term?.resize(this.cols, this.rows, m.cellW, m.cellH);
      this.syncMouseGeometry();
      this.fit();
      this.schedule(true);
    }
    watchDpr() {
      this.dprQuery?.removeEventListener("change", this.onDpr);
      this.dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      this.dprQuery.addEventListener("change", this.onDpr);
    }
    onDpr = () => {
      this.watchDpr();
      this.remeasure();
    };
    get cellMetrics() {
      const m = this.renderer.cellMetrics;
      return { cellWidth: m.cellW, cellHeight: m.cellH, dpr: m.dpr };
    }
    /** Measures the container and asks the host for the size that fits. */
    fit() {
      const pad = this.opts.padding;
      const w = Math.max(0, this.root.clientWidth - pad * 2 - 10);
      const h = Math.max(0, this.root.clientHeight - pad * 2);
      this.renderer.resizeCanvas(w + 10, h);
      const m = this.renderer.cellMetrics;
      const cols = Math.max(2, Math.floor(w / m.cssCellWidth));
      const rows = Math.max(1, Math.floor(h / m.cssCellHeight));
      if (!w || !h) return;
      this.hooks.requestResize(cols, rows, m.cellW, m.cellH);
      this.schedule(true);
    }
    syncMouseGeometry() {
      const m = this.renderer.cellMetrics;
      this.mouse.setGeometry({ screenWidth: this.cols * m.cellW, screenHeight: this.rows * m.cellH, cellWidth: m.cellW, cellHeight: m.cellH });
    }
    // ---- rendering ----------------------------------------------------------------
    /** Schedules a frame. `full` forces a complete redraw. */
    schedule(full) {
      if (full) this.forceFull = true;
      if (this.frame !== void 0 || this.disposed) return;
      this.frame = requestAnimationFrame(() => {
        this.frame = void 0;
        this.drawFrame();
      });
    }
    drawFrame() {
      const t = this.term;
      const rs = this.rs;
      if (!t || !rs) return;
      try {
        if (!this.held) rs.update(t);
        const dirty = rs.dirty;
        const full = this.forceFull || dirty === "full";
        this.forceFull = false;
        const colors = rs.colors();
        this.palette = { ...this.palette, foreground: colors.foreground, background: colors.background, cursor: colors.cursor ?? this.palette.cursor, palette: colors.palette };
        this.renderer.setPaletteQuiet(this.palette);
        const fresh = dirty === "clean" && !full ? [] : rs.readRows(colors.palette, !full);
        for (const r of fresh) this.lastRows[r.y] = r;
        this.lastRows.length = this.rows;
        const cursor = rs.cursor();
        const state2 = {
          focused: this.focused,
          cursorOn: this.cursorOn,
          blinkOn: this.blinkOn,
          preedit: this.preedit,
          highlights: this.find.highlights(),
          hover: this.hover ? { y: this.hover.y, start: this.hover.start, end: this.hover.end } : void 0,
          images: this.images()
        };
        this.renderer.draw(fresh, full, rs.cols, rs.rows, cursor, state2);
        if (!this.held) rs.clean();
        this.placeTextarea(cursor.x, cursor.y);
        this.updateScrollbar();
        this.updatePointerShape();
      } catch (e) {
        this.hooks.log("error", `render: ${e.stack ?? e}`);
      }
    }
    kitty;
    imageCache = /* @__PURE__ */ new Map();
    animationTimer;
    /** Kitty graphics placements of the current frame, with their pixels. */
    images() {
      const t = this.term;
      const rs = this.rs;
      if (!t || !rs || !this.vt.features.kittyGraphics) return [];
      this.kitty ??= new KittyImages(this.vt);
      const placements = this.kitty.placements(rs);
      if (!placements.length) {
        if (this.imageCache.size) this.imageCache.clear();
        return [];
      }
      const m = this.renderer.cellMetrics;
      const used = /* @__PURE__ */ new Set();
      const out = [];
      for (const p of placements) {
        const key2 = `${p.imageId}:${p.generation}`;
        used.add(key2);
        let source = this.imageCache.get(key2);
        if (!source) {
          const px = t.isDisposed ? void 0 : this.kitty.pixels(t, p.imageId);
          if (!px) continue;
          const c = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(px.width, px.height) : Object.assign(document.createElement("canvas"), { width: px.width, height: px.height });
          c.getContext("2d").putImageData(new ImageData(px.rgba, px.width, px.height), 0, 0);
          source = c;
          this.imageCache.set(key2, c);
        }
        out.push({ layer: p.layer, z: p.z, source, sx: p.sx, sy: p.sy, sw: p.sw, sh: p.sh, dx: p.col * m.cellW + p.offsetX, dy: p.row * m.cellH + p.offsetY, dw: p.width, dh: p.height });
      }
      for (const k of [...this.imageCache.keys()]) if (!used.has(k)) this.imageCache.delete(k);
      const next = this.kitty.tick(t, performance.timeOrigin + performance.now());
      clearTimeout(this.animationTimer);
      if (next !== void 0) this.animationTimer = setTimeout(() => this.schedule(true), Math.max(16, next));
      return out;
    }
    placeTextarea(x, y) {
      if (x === void 0 || y === void 0) return;
      const m = this.renderer.cellMetrics;
      this.textarea.style.left = `${this.opts.padding + x * m.cssCellWidth}px`;
      this.textarea.style.top = `${this.opts.padding + y * m.cssCellHeight}px`;
      this.textarea.style.height = `${m.cssCellHeight}px`;
    }
    updateScrollbar() {
      const t = this.term;
      if (!t) return;
      const sb = t.scrollbar;
      if (sb.total <= sb.len) {
        this.scrollbar.hidden = true;
        return;
      }
      this.scrollbar.hidden = false;
      const h = this.scrollbar.clientHeight;
      const th = Math.max(20, sb.len / sb.total * h);
      this.thumb.style.height = `${th}px`;
      this.thumb.style.top = `${sb.offset / Math.max(1, sb.total - sb.len) * (h - th)}px`;
    }
    updatePointerShape() {
      const t = this.term;
      if (!t) return;
      if (this.hover) {
        this.canvas.style.cursor = "pointer";
        return;
      }
      const SHAPES = ["", "context-menu", "help", "pointer", "progress", "wait", "cell", "crosshair", "text", "vertical-text", "alias", "copy", "move", "no-drop", "not-allowed", "grab", "grabbing", "all-scroll", "col-resize", "row-resize", "n-resize", "e-resize", "s-resize", "w-resize", "ne-resize", "nw-resize", "se-resize", "sw-resize", "ew-resize", "ns-resize", "nesw-resize", "nwse-resize", "zoom-in", "zoom-out"];
      const shape = SHAPES[t.mouseShape] || (t.mouseTracking ? "default" : "text");
      this.canvas.style.cursor = shape;
    }
    restartBlink() {
      clearInterval(this.blinkTimer);
      this.cursorOn = true;
      this.blinkTimer = setInterval(() => {
        this.blinkOn = !this.blinkOn;
        const cur = this.rs ? this.rs.cursor() : void 0;
        if (cur?.blinking && this.focused) this.cursorOn = !this.cursorOn;
        else this.cursorOn = true;
        this.schedule(false);
      }, BLINK_MS);
    }
    // ---- text access --------------------------------------------------------------
    hasSelection() {
      return !!this.term && getSelection(this.term) !== void 0;
    }
    getSelection() {
      const t = this.term;
      if (!t) return "";
      const sel = getSelection(t);
      return sel ? format(t, { selection: sel, unwrap: true }) : "";
    }
    /** The selection as HTML, for a second clipboard flavour. */
    getSelectionHtml() {
      const t = this.term;
      const sel = t && getSelection(t);
      return t && sel ? format(t, { selection: sel, format: "html", unwrap: true }) : "";
    }
    clearSelection() {
      if (this.term) setSelection(this.term, void 0);
      this.selectionChanged();
    }
    selectAll() {
      const t = this.term;
      if (!t) return;
      setSelection(t, selectAll(t));
      this.selectionChanged();
    }
    /** Selects the word at a viewport cell (right-click "selectWord"). */
    selectWordAt(x, y) {
      const t = this.term;
      if (!t) return;
      setSelection(t, selectWord(t, "viewport", { x, y }, this.opts.wordSeparators));
      this.selectionChanged();
    }
    selectionChanged() {
      const text = this.getSelection();
      if (text !== this.selectionText) {
        this.selectionText = text;
        this.hooks.selectionChanged(text);
      }
      this.schedule(true);
    }
    /** The visible rows as text, for the accessibility region. */
    visibleText() {
      const lines = this.lastRows.map((r) => r ? rowText(r) : "");
      while (lines.length && !lines[lines.length - 1]) lines.pop();
      return lines.join("\n");
    }
    get hasBracketedPaste() {
      return !!this.term?.getMode(Modes.BRACKETED_PASTE);
    }
    // ---- scrolling ----------------------------------------------------------------
    scrollLines(n) {
      this.term?.scrollViewport({ delta: n });
      this.schedule(true);
    }
    scrollToBottom() {
      this.term?.scrollViewport({ bottom: true });
      this.schedule(true);
    }
    /** Moves the viewport to the previous (-1) or next (+1) shell prompt. */
    scrollToPrompt(delta) {
      this.term?.scrollViewport({ prompts: delta });
      this.schedule(true);
    }
    // ---- focus ----------------------------------------------------------------------
    focus() {
      this.textarea.focus({ preventScroll: true });
    }
    setFocused(f) {
      if (this.focused === f) return;
      this.focused = f;
      this.cursorOn = true;
      const t = this.term;
      if (t?.getMode(Modes.FOCUS_EVENT)) this.send(encodeFocus(this.vt, f));
      this.schedule(false);
    }
    // ---- input ------------------------------------------------------------------------
    send(bytes) {
      if (!bytes.length) return;
      let binary = false;
      for (const b of bytes) if (b >= 128) binary = true;
      if (binary) {
        try {
          this.hooks.input(new TextDecoder("utf-8", { fatal: true }).decode(bytes), false);
          return;
        } catch {
        }
        this.hooks.input(String.fromCharCode(...bytes), true);
      } else {
        this.hooks.input(String.fromCharCode(...bytes), false);
      }
      this.cursorOn = true;
    }
    /** Sends typed text (IME commits, dead-key results) as UTF-8. */
    sendText(text) {
      if (!text) return;
      this.hooks.input(text, false);
      this.term?.scrollViewport({ bottom: true });
      this.schedule(false);
    }
    /** Encodes and sends a key with the mirror's current modes. */
    sendKey(k) {
      const t = this.term;
      if (!t) return false;
      this.keys.macOptionAsAlt = this.opts.isMac ? this.opts.macOptionIsMeta ? "true" : "false" : "true";
      this.keys.sync(t, this.opts.kittyKeyboard);
      const bytes = this.keys.encode(k);
      if (!bytes.length) return false;
      if (k.action !== "release") {
        t.scrollViewport({ bottom: true });
        if (this.hasSelection() && !this.opts.isMac) this.clearSelection();
      }
      this.send(bytes);
      this.schedule(false);
      return true;
    }
    bindEvents() {
      const signal = this.abort.signal;
      const ta = this.textarea;
      ta.addEventListener("focus", () => this.setFocused(true), { signal });
      ta.addEventListener("blur", () => this.setFocused(false), { signal });
      ta.addEventListener(
        "keydown",
        (e) => {
          if (this.hooks.keyFilter(e)) return;
          if (this.composing || e.isComposing || e.key === "Process" || e.keyCode === 229) return;
          const k = toKeyInput(e, e.repeat ? "repeat" : "press", this.opts.isMac && !this.opts.macOptionIsMeta);
          if (e.key === "Dead") return;
          if (this.sendKey(k)) {
            e.preventDefault();
            e.stopPropagation();
          }
        },
        { signal }
      );
      ta.addEventListener(
        "keyup",
        (e) => {
          if (this.composing || e.isComposing) return;
          if (this.term && this.term.kittyKeyboardFlags & 2) this.sendKey(toKeyInput(e, "release", this.opts.isMac && !this.opts.macOptionIsMeta));
        },
        { signal }
      );
      ta.addEventListener("compositionstart", () => {
        this.composing = true;
        this.preedit = "";
      }, { signal });
      ta.addEventListener("compositionupdate", (e) => {
        this.preedit = e.data ?? "";
        this.schedule(false);
      }, { signal });
      ta.addEventListener("compositionend", (e) => {
        this.composing = false;
        this.preedit = "";
        this.sendText(e.data ?? "");
        ta.value = "";
        this.schedule(false);
      }, { signal });
      ta.addEventListener("input", (e) => {
        const ie = e;
        if (this.composing || ie.isComposing) return;
        if (ie.inputType === "insertText" && ie.data) this.sendText(ie.data);
        ta.value = "";
      }, { signal });
      const c = this.canvas;
      c.addEventListener("mousedown", (e) => this.onMouseDown(e), { signal });
      window.addEventListener("mousemove", (e) => this.onMouseMove(e), { signal });
      window.addEventListener("mouseup", (e) => this.onMouseUp(e), { signal });
      c.addEventListener("wheel", (e) => this.onWheel(e), { signal, passive: false });
      c.addEventListener("mouseleave", () => {
        if (this.hover) {
          this.hover = void 0;
          this.schedule(false);
        }
      }, { signal });
      this.thumb.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const t = this.term;
        if (!t) return;
        const startY = e.clientY;
        const sb = t.scrollbar;
        const h = this.scrollbar.clientHeight;
        const th = Math.max(20, sb.len / sb.total * h);
        const move = (ev) => {
          const frac = (ev.clientY - startY) / Math.max(1, h - th);
          t.scrollViewport({ row: Math.round(sb.offset + frac * (sb.total - sb.len)) });
          this.schedule(true);
        };
        const up = () => {
          window.removeEventListener("mousemove", move);
          window.removeEventListener("mouseup", up);
        };
        window.addEventListener("mousemove", move);
        window.addEventListener("mouseup", up);
      }, { signal });
    }
    /** Device-pixel position inside the grid, and the cell under it. */
    pointer(e) {
      const rect = this.canvas.getBoundingClientRect();
      const m = this.renderer.cellMetrics;
      const px = (e.clientX - rect.left) * m.dpr;
      const py = (e.clientY - rect.top) * m.dpr;
      const col = Math.max(0, Math.min(this.cols - 1, Math.floor(px / m.cellW)));
      const row = Math.max(0, Math.min(this.rows - 1, Math.floor(py / m.cellH)));
      return { px, py, col, row };
    }
    reportsMouse(e) {
      return !!this.term?.mouseTracking && !e.shiftKey;
    }
    mouseButton(e) {
      return e.button === 0 ? 1 : e.button === 1 ? 3 : e.button === 2 ? 2 : e.button === 3 ? 8 : e.button === 4 ? 9 : 0;
    }
    onMouseDown(e) {
      const t = this.term;
      if (!t) return;
      this.focus();
      e.preventDefault();
      const p = this.pointer(e);
      this.lastPointer = { x: p.px, y: p.py };
      if (this.hover && e.button === 0 && this.hooks.linkModifierHeld(e)) {
        this.hooks.openLink(this.hover.kind, this.hover.text);
        return;
      }
      if (this.reportsMouse(e)) {
        this.buttons |= 1 << e.button;
        this.mouse.sync(t);
        this.mouse.setAnyButtonPressed(true);
        this.send(this.mouse.encode({ action: "press", button: this.mouseButton(e), mods: modsOf(e), x: p.px, y: p.py }));
        return;
      }
      if (e.button !== 0 || !this.gesture) return;
      const ref = gridRef(t, "viewport", { x: p.col, y: p.row });
      if (!ref) return;
      const sel = this.gesture.press({ ref, x: p.px, y: p.py, timeMs: e.timeStamp, separators: this.opts.wordSeparators });
      setSelection(t, sel);
      this.dragging = true;
      this.schedule(true);
    }
    geometry() {
      const m = this.renderer.cellMetrics;
      return { columns: this.cols, cellWidth: m.cellW, paddingLeft: 0, screenHeight: this.rows * m.cellH };
    }
    onMouseMove(e) {
      const t = this.term;
      if (!t) return;
      const p = this.pointer(e);
      this.lastPointer = { x: p.px, y: p.py };
      if (this.reportsMouse(e) && (this.buttons || e.target === this.canvas)) {
        this.mouse.sync(t);
        this.mouse.setAnyButtonPressed(this.buttons !== 0);
        const btn = this.buttons & 1 ? 1 : this.buttons & 4 ? 3 : this.buttons & 2 ? 2 : 0;
        this.send(this.mouse.encode({ action: "motion", button: btn, mods: modsOf(e), x: p.px, y: p.py }));
        return;
      }
      if (this.dragging && this.gesture) {
        const ref = gridRef(t, "viewport", { x: p.col, y: p.row });
        if (ref) {
          const sel = this.gesture.drag({ ref, x: p.px, y: p.py, geometry: this.geometry(), rectangle: e.altKey, separators: this.opts.wordSeparators });
          if (sel) setSelection(t, sel);
          this.schedule(true);
        }
        this.updateAutoscroll();
        return;
      }
      if (e.target === this.canvas) this.updateHover(p.col, p.row);
    }
    updateAutoscroll() {
      const dir = this.gesture?.autoscroll ?? "none";
      if (dir === "none") {
        clearInterval(this.autoscrollTimer);
        this.autoscrollTimer = void 0;
        return;
      }
      if (this.autoscrollTimer) return;
      this.autoscrollTimer = setInterval(() => {
        const t = this.term;
        const g = this.gesture;
        if (!t || !g || !this.dragging || g.autoscroll === "none") {
          clearInterval(this.autoscrollTimer);
          this.autoscrollTimer = void 0;
          return;
        }
        const m = this.renderer.cellMetrics;
        const col = Math.max(0, Math.min(this.cols - 1, Math.floor(this.lastPointer.x / m.cellW)));
        const sel = g.autoscrollTick({ viewport: { x: col, y: g.autoscroll === "up" ? 0 : this.rows - 1 }, x: this.lastPointer.x, y: this.lastPointer.y, geometry: this.geometry() });
        if (sel) setSelection(t, sel);
        this.schedule(true);
      }, 50);
    }
    onMouseUp(e) {
      const t = this.term;
      if (!t) return;
      if (this.buttons) {
        this.buttons &= ~(1 << e.button);
        const p2 = this.pointer(e);
        this.mouse.sync(t);
        this.mouse.setAnyButtonPressed(this.buttons !== 0);
        this.send(this.mouse.encode({ action: "release", button: this.mouseButton(e), mods: modsOf(e), x: p2.px, y: p2.py }));
        return;
      }
      if (!this.dragging) return;
      this.dragging = false;
      clearInterval(this.autoscrollTimer);
      this.autoscrollTimer = void 0;
      const p = this.pointer(e);
      this.gesture?.release(gridRef(t, "viewport", { x: p.col, y: p.row }));
      const sel = getSelection(t);
      if (sel && !this.gesture?.dragged && (this.gesture?.clickCount ?? 0) <= 1) setSelection(t, void 0);
      this.selectionChanged();
    }
    onWheel(e) {
      const t = this.term;
      if (!t) return;
      e.preventDefault();
      const m = this.renderer.cellMetrics;
      const lines = e.deltaMode === 1 ? e.deltaY : e.deltaMode === 2 ? e.deltaY * this.rows : e.deltaY / (m.cssCellHeight || 16);
      this.wheelRemainder += lines;
      const n = Math.trunc(this.wheelRemainder);
      if (!n) return;
      this.wheelRemainder -= n;
      if (this.reportsMouse(e)) {
        const p = this.pointer(e);
        this.mouse.sync(t);
        for (let i = 0; i < Math.min(Math.abs(n), 10); i++) {
          this.send(this.mouse.encode({ action: "press", button: n < 0 ? 4 : 5, mods: modsOf(e), x: p.px, y: p.py }));
        }
        return;
      }
      if (t.altScreen && t.getMode(Modes.MOUSE_ALTERNATE_SCROLL)) {
        const code = n < 0 ? "ArrowUp" : "ArrowDown";
        for (let i = 0; i < Math.min(Math.abs(n), 10); i++) this.sendKey({ action: "press", key: KEY_CODES.get(code) ?? 0, mods: 0 });
        return;
      }
      t.scrollViewport({ delta: n });
      this.schedule(true);
    }
    // ---- links ------------------------------------------------------------------------
    updateHover(col, row) {
      const t = this.term;
      if (!t) return;
      const next = this.linkAt(col, row);
      const same = next?.y === this.hover?.y && next?.start === this.hover?.start && next?.text === this.hover?.text;
      if (same) return;
      this.hover = next;
      this.schedule(false);
    }
    linkAt(col, row) {
      const t = this.term;
      if (!t) return void 0;
      const uri = hyperlinkAt(t, { x: col, y: row });
      if (uri) {
        const r2 = this.lastRows[row];
        let start = col;
        let end = col;
        const linked = (x) => !!(r2?.cells[x] && r2.cells[x].flags & 256 /* Hyperlink */) && hyperlinkAt(t, { x, y: row }) === uri;
        while (start > 0 && linked(start - 1)) start--;
        while (end < this.cols - 1 && linked(end + 1)) end++;
        return { kind: "url", text: uri, y: row, start, end };
      }
      const r = this.lastRows[row];
      if (!r) return void 0;
      let text = "";
      const colOf = [];
      r.cells.forEach((c, x) => {
        if (c.wide === 2 || c.wide === 3) return;
        const s = c.text || " ";
        for (let i = 0; i < s.length; i++) colOf.push(x);
        text += s;
      });
      colOf.push(r.cells.length);
      const hit = (start, end) => colOf[start] <= col && col <= colOf[end - 1];
      for (const m of text.matchAll(URL_RE2)) {
        if (hit(m.index, m.index + m[0].length)) return { kind: "url", text: m[0], y: row, start: colOf[m.index], end: colOf[m.index + m[0].length - 1] };
      }
      for (const l of findFileLinks(text)) {
        if (hit(l.start, l.end)) return { kind: "file", text: l.text, y: row, start: colOf[l.start], end: colOf[l.end - 1] };
      }
      return void 0;
    }
    // ---- lifecycle --------------------------------------------------------------------
    /** The cell under a mouse event (viewport coordinates). */
    cellAt(e) {
      const p = this.pointer(e);
      return { x: p.col, y: p.row };
    }
    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      this.abort.abort();
      this.resizeObserver.disconnect();
      this.dprQuery?.removeEventListener("change", this.onDpr);
      clearInterval(this.blinkTimer);
      clearInterval(this.autoscrollTimer);
      if (this.frame !== void 0) cancelAnimationFrame(this.frame);
      this.find.dispose();
      clearTimeout(this.animationTimer);
      this.kitty?.dispose();
      this.detach();
      this.keys.dispose();
      this.mouse.dispose();
    }
  };

  // webview/main.ts
  var vscode = acquireVsCodeApi();
  var post = (m) => vscode.postMessage(m);
  var container = document.getElementById("terminal");
  var findEl = document.getElementById("find");
  var noticeEl = document.getElementById("notice");
  var a11yEl = document.getElementById("a11y");
  var vt;
  var term;
  var config;
  var theme;
  var passThrough = new KeyMatcher([]);
  var shellKeys = new KeyMatcher([]);
  var fullScreenPassThrough2 = new KeyMatcher([]);
  var chordPending = false;
  var exited = false;
  var toWorkbench = /* @__PURE__ */ new WeakSet();
  function log(level, message) {
    post({ type: "log", level, message });
  }
  window.addEventListener("error", (e) => log("error", `${e.message} at ${e.filename}:${e.lineno}`));
  window.addEventListener("unhandledrejection", (e) => log("error", `unhandled rejection: ${String(e.reason)}`));
  function showNotice(text) {
    noticeEl.textContent = text;
    noticeEl.hidden = false;
  }
  async function loadFonts(cfg) {
    if (!document.fonts) return;
    const styles = [`${cfg.fontWeight} `, `${cfg.fontWeightBold} `, `italic ${cfg.fontWeight} `, `italic ${cfg.fontWeightBold} `];
    const loads = styles.map((s) => document.fonts.load(`${s}${cfg.fontSize}px ${cfg.fontFamily}`, "M"));
    const timeout = new Promise((resolve) => setTimeout(resolve, 3e3));
    await Promise.race([Promise.allSettled(loads), timeout]);
    checkFonts(cfg);
  }
  function fontAvailable(family, weight) {
    const ctx = document.createElement("canvas").getContext("2d");
    if (!ctx) return true;
    const sample = "mmmmmmmmmmlli10OQ@#WMgjy";
    for (const generic of ["monospace", "serif", "sans-serif"]) {
      ctx.font = `${weight} 72px ${generic}`;
      const fallback = ctx.measureText(sample).width;
      ctx.font = `${weight} 72px ${quoteFamily(family)}, ${generic}`;
      if (ctx.measureText(sample).width !== fallback) return true;
    }
    return false;
  }
  function checkFonts(cfg) {
    const families = namedFamilies(cfg.fontFamily);
    if (families.length === 0 || families.some((f) => fontAvailable(f, cfg.fontWeight))) return;
    log("warn", `no font in ${JSON.stringify(cfg.fontFamily)} is available; drawing with a generic font`);
    post({ type: "fontMissing", fontFamily: cfg.fontFamily });
  }
  function termOptions(cfg) {
    return {
      fontFamily: cfg.fontFamily,
      fontSize: cfg.fontSize,
      lineHeight: cfg.lineHeight,
      letterSpacing: cfg.letterSpacing,
      fontWeight: cfg.fontWeight,
      fontWeightBold: cfg.fontWeightBold,
      cursorStyle: cfg.cursorStyle,
      cursorWidth: cfg.cursorWidth,
      cursorBlink: cfg.cursorBlink,
      drawBoldTextInBrightColors: cfg.drawBoldTextInBrightColors,
      minimumContrastRatio: cfg.minimumContrastRatio,
      customGlyphs: cfg.customGlyphs,
      scrollback: cfg.scrollback,
      wordSeparators: cfg.wordSeparators,
      macOptionIsMeta: cfg.macOptionIsMeta,
      isMac: cfg.platform === "mac",
      kittyKeyboard: cfg.kittyKeyboard,
      images: cfg.images,
      padding: 0
    };
  }
  function computeTheme() {
    return readTheme(getComputedStyle(document.documentElement), config?.colors ?? {});
  }
  function sendTheme(t) {
    post({ type: "theme", foreground: hexToRgb(t.foreground), background: hexToRgb(t.background), cursor: hexToRgb(t.cursor), palette: themePalette(t) });
  }
  function applyConfig(next) {
    const prev = config;
    config = next;
    passThrough = new KeyMatcher(next.passThroughKeys);
    shellKeys = new KeyMatcher(next.shellKeys);
    fullScreenPassThrough2 = new KeyMatcher(next.fullScreenPassThroughKeys ?? []);
    if (!term || !prev) return;
    const nextTheme = computeTheme();
    if (!sameTheme(theme, nextTheme)) {
      theme = nextTheme;
      term.setTheme(nextTheme);
      sendTheme(nextTheme);
      document.body.style.backgroundColor = nextTheme.background;
    }
    const fontChanged = prev.fontFamily !== next.fontFamily || prev.fontSize !== next.fontSize || prev.fontWeight !== next.fontWeight || prev.fontWeightBold !== next.fontWeightBold;
    if (fontChanged) {
      void loadFonts(next).then(() => {
        if (term && config === next) term.setOptions(termOptions(next));
      });
    } else {
      term.setOptions(termOptions(next));
    }
  }
  var themeTimer;
  var themeObserver = new MutationObserver(() => {
    clearTimeout(themeTimer);
    themeTimer = setTimeout(() => {
      if (!term) return;
      const next = computeTheme();
      if (sameTheme(theme, next)) return;
      theme = next;
      term.setTheme(next);
      sendTheme(next);
      document.body.style.backgroundColor = next.background;
    }, 50);
  });
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "class"] });
  themeObserver.observe(document.body, { attributes: true, attributeFilter: ["class"] });
  var MODIFIER_KEYS = /* @__PURE__ */ new Set(["Control", "Shift", "Alt", "AltGraph", "Meta", "OS", "Hyper", "Super", "CapsLock", "NumLock", "Fn"]);
  function sendToWorkbench(e) {
    toWorkbench.add(e);
    return true;
  }
  var isMac = () => config?.platform === "mac";
  var isWin = () => config?.platform === "windows";
  var key = (spec, e) => {
    const k = parseKey(spec);
    return !!k && matches(k, e);
  };
  function keyFilter(e) {
    const t = term;
    if (!t) return true;
    const handled = () => {
      e.preventDefault();
      e.stopPropagation();
      return true;
    };
    const fullScreen = !!config?.fullScreenPassThroughKeys && !!t.mirror?.altScreen;
    if (chordPending) {
      if (!MODIFIER_KEYS.has(e.key)) chordPending = false;
      return sendToWorkbench(e);
    }
    if (isMac() ? key("cmd+c", e) : key("ctrl+shift+c", e) || key("ctrl+insert", e) || isWin() && key("ctrl+c", e) && t.hasSelection()) {
      if (t.hasSelection()) {
        post({ type: "copy", text: t.getSelection() });
        if (!isMac()) t.clearSelection();
      }
      return handled();
    }
    if (isMac() ? key("cmd+v", e) : key("ctrl+shift+v", e) || key("shift+insert", e) || isWin() && !fullScreen && key("ctrl+v", e)) {
      post({ type: "paste" });
      return handled();
    }
    if (shellKeys.test(e)) return false;
    if (fullScreen) {
      if (fullScreenPassThrough2.test(e)) return sendToWorkbench(e);
      if (isMac() && e.metaKey) return sendToWorkbench(e);
      return false;
    }
    if (isMac() ? key("cmd+f", e) : key("ctrl+f", e)) {
      t.find.open();
      return handled();
    }
    if (isMac() && key("cmd+k", e)) {
      post({ type: "clear" });
      return handled();
    }
    if (isMac() ? key("cmd+a", e) : key("ctrl+shift+a", e)) {
      t.selectAll();
      return handled();
    }
    if (isMac() ? key("cmd+up", e) : key("ctrl+up", e)) {
      t.scrollToPrompt(-1);
      return handled();
    }
    if (isMac() ? key("cmd+down", e) : key("ctrl+down", e)) {
      t.scrollToPrompt(1);
      return handled();
    }
    if (key("shift+pageup", e)) {
      t.scrollLines(-t.mirror.rows + 1);
      return handled();
    }
    if (key("shift+pagedown", e)) {
      t.scrollLines(t.mirror.rows - 1);
      return handled();
    }
    if (config?.allowChords && !config.sendKeybindingsToShell && (isMac() ? key("cmd+k", e) : key("ctrl+k", e))) {
      chordPending = true;
      return sendToWorkbench(e);
    }
    if (passThrough.test(e)) return sendToWorkbench(e);
    if (isMac() && e.metaKey) return sendToWorkbench(e);
    return false;
  }
  document.addEventListener("keydown", (e) => {
    if (!container.contains(e.target)) return;
    if (toWorkbench.has(e)) return;
    e.stopPropagation();
  });
  container.addEventListener(
    "paste",
    (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      const text = e.clipboardData?.getData("text/plain");
      post(text ? { type: "paste", text } : { type: "paste" });
    },
    { capture: true }
  );
  container.addEventListener("contextmenu", (e) => {
    const t = term;
    if (!t || !config) return;
    switch (config.rightClickBehavior) {
      case "copyPaste":
        e.preventDefault();
        e.stopPropagation();
        if (t.hasSelection()) {
          post({ type: "copy", text: t.getSelection() });
          t.clearSelection();
        } else {
          post({ type: "paste" });
        }
        break;
      case "paste":
        e.preventDefault();
        e.stopPropagation();
        post({ type: "paste" });
        break;
      case "nothing":
        e.preventDefault();
        e.stopPropagation();
        break;
      case "selectWord": {
        const c = t.cellAt(e);
        if (!t.hasSelection()) t.selectWordAt(c.x, c.y);
        break;
      }
      default:
        break;
    }
  });
  window.addEventListener("focus", () => post({ type: "focusChanged", focused: true }));
  window.addEventListener("blur", () => post({ type: "focusChanged", focused: false }));
  var audio;
  function bell() {
    post({ type: "bell" });
    if (!config?.enableBell) return;
    document.body.classList.add("bell");
    setTimeout(() => document.body.classList.remove("bell"), 150);
    try {
      audio ??= new AudioContext();
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      gain.gain.value = 0.05;
      osc.frequency.value = 880;
      osc.connect(gain).connect(audio.destination);
      osc.start();
      osc.stop(audio.currentTime + 0.08);
    } catch {
    }
  }
  var a11yTimer;
  function scheduleA11y() {
    if (!config?.accessibility || a11yTimer) return;
    a11yTimer = setTimeout(() => {
      a11yTimer = void 0;
      if (term) a11yEl.textContent = term.visibleText();
    }, 500);
  }
  function linkModifierHeld(ev) {
    if (config?.linkModifier === "alt") return ev.altKey;
    return config?.platform === "mac" ? ev.metaKey : ev.ctrlKey;
  }
  async function init(cfg) {
    config = cfg;
    passThrough = new KeyMatcher(cfg.passThroughKeys);
    shellKeys = new KeyMatcher(cfg.shellKeys);
    fullScreenPassThrough2 = new KeyMatcher(cfg.fullScreenPassThroughKeys ?? []);
    if (term) return;
    try {
      if (!vt) {
        const res = await fetch(document.body.dataset.wasm);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        vt = await loadVt(await res.arrayBuffer(), { log: (l) => log("info", `vt: ${l}`) });
        log("info", `libghostty-vt ${vt.version} ${JSON.stringify(vt.features)}`);
      }
    } catch (e) {
      showNotice(`Could not load the terminal engine: ${e.message}`);
      log("error", `wasm load failed: ${e.stack ?? e}`);
      return;
    }
    await loadFonts(cfg);
    theme = computeTheme();
    document.body.style.backgroundColor = theme.background;
    term = new GtyTerminal(vt, container, findEl, termOptions(cfg), theme, {
      input: (data, binary) => post({ type: "input", data, binary }),
      requestResize: (cols, rows, cellWidth, cellHeight) => post({ type: "resize", cols, rows, cellWidth, cellHeight }),
      bell,
      selectionChanged: (text) => {
        if (config?.copyOnSelection && text) post({ type: "copy", text });
      },
      openLink: (kind, text) => post({ type: "openLink", kind, text }),
      keyFilter,
      linkModifierHeld,
      log,
      outputProcessed: scheduleA11y
    });
    sendTheme(theme);
    term.fit();
  }
  var chain = Promise.resolve();
  function enqueue(fn) {
    chain = chain.then(fn).catch((e) => log("error", `message handling: ${e.stack ?? e}`));
  }
  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg.type === "init") return enqueue(() => init(msg.config));
    enqueue(() => handle(msg));
  });
  function handle(msg) {
    switch (msg.type) {
      case "config":
        applyConfig(msg.config);
        break;
      case "attach":
        term?.attach(msg.snapshot, msg.cols, msg.rows);
        term?.fit();
        break;
      case "output":
        term?.write(msg.data);
        if (msg.ack !== false) post({ type: "ack", bytes: msg.data.length });
        break;
      case "resized":
        term?.applyResize(msg.cols, msg.rows);
        break;
      case "focus":
        term?.focus();
        break;
      case "selectAll":
        term?.selectAll();
        break;
      case "copySelection":
        if (term?.hasSelection()) post({ type: "copy", text: term.getSelection() });
        break;
      case "find":
        term?.find.open();
        break;
      case "scrollToCommand":
        term?.scrollToPrompt(msg.direction === "previous" ? -1 : 1);
        break;
      case "exit":
        exited = true;
        if (!term?.mirror) showNotice(msg.message);
        break;
      case "persist":
        vscode.setState(msg.state);
        break;
    }
  }
  if (window.__gtyEnableTestHooks) {
    window.__gty = {
      get term() {
        return term;
      },
      get exited() {
        return exited;
      },
      text: () => term?.visibleText() ?? "",
      selection: () => term?.getSelection() ?? ""
    };
  }
  post({ type: "ready" });

  // src/shared/base64.ts
  var NodeBuf = globalThis.Buffer;
  function encodeBase64(bytes) {
    if (NodeBuf) return NodeBuf.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
    return encodeBase64Portable(bytes);
  }
  function encodeBase64Portable(bytes) {
    let bin = "";
    for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode(...bytes.subarray(i, i + 32768));
    return btoa(bin);
  }
  function decodeBase64(text) {
    if (NodeBuf) {
      const b = NodeBuf.from(text, "base64");
      return new Uint8Array(b.buffer, b.byteOffset, b.length).slice();
    }
    return decodeBase64Portable(text);
  }
  function decodeBase64Portable(text) {
    const eq = text.indexOf("=");
    const clean = (eq < 0 ? text : text.slice(0, eq)).replace(/[^A-Za-z0-9+/\-_]/g, "").replace(/-/g, "+").replace(/_/g, "/");
    const usable = clean.length - (clean.length % 4 === 1 ? 1 : 0);
    const padded = clean.slice(0, usable) + "=".repeat((4 - usable % 4) % 4);
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // src/engine/kittyNotify.ts
  var ID2 = /^[A-Za-z0-9\-_+.]+$/;
  var VALUE = /^[A-Za-z0-9\-_+./,(){}[\]*&^%$#@!`~=?]*$/;
  var MAX_PENDING = 16;
  var RATE_LIMIT = 8;
  var RATE_WINDOW_MS = 1e4;
  var MAX_TRACKED = 64;
  var MAX_TEXT = 8 * 1024;
  var MAX_BUTTONS = 8;
  function readMetadata(metadata) {
    const out = /* @__PURE__ */ new Map();
    for (const field2 of metadata.split(":")) {
      const eq = field2.indexOf("=");
      if (eq < 0) continue;
      const key2 = field2.slice(0, eq).trim();
      const value = field2.slice(eq + 1).trim();
      if (!VALUE.test(value) || out.has(key2)) continue;
      out.set(key2, value);
    }
    return out;
  }
  var KittyNotifications = class {
    constructor(host2) {
      this.host = host2;
    }
    pending = /* @__PURE__ */ new Map();
    /** Shown and not yet closed (id → whether to report closing). */
    open = /* @__PURE__ */ new Map();
    recent = [];
    /** One complete OSC 99, without the `99;` prefix and the terminator. */
    handle(body, terminator) {
      const semi = body.indexOf(";");
      if (semi < 0) return;
      const meta = readMetadata(body.slice(0, semi));
      let payload = body.slice(semi + 1);
      const rawId = meta.get("i");
      const id = rawId !== void 0 && ID2.test(rawId) ? rawId : void 0;
      const end = terminator === "bel" ? "\x07" : "\x1B\\";
      const kind = meta.get("p") ?? "title";
      if (kind === "?") {
        this.host.reply(`\x1B]99;i=${id ?? "0"}:p=?;a=focus,report:o=always,unfocused,invisible:u=0,1,2:p=title,body,buttons,?,alive:c=1${end}`);
        return;
      }
      if (kind === "alive") {
        if (id) this.host.reply(`\x1B]99;i=${id}:p=alive;${[...this.open.keys()].join(",")}${end}`);
        return;
      }
      if (kind === "close") {
        if (id) this.open.delete(id);
        return;
      }
      if (kind !== "title" && kind !== "body" && kind !== "buttons") return;
      if (meta.get("e") === "1") {
        try {
          payload = new TextDecoder().decode(decodeBase64(payload));
        } catch {
          return;
        }
      }
      const key2 = id ?? "";
      let n = this.pending.get(key2);
      if (!n) {
        if (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value);
        n = { title: "", body: "", buttons: "", urgency: "normal", occasion: "always", focus: true, report: false, closeReport: false };
        this.pending.set(key2, n);
      }
      const u = meta.get("u");
      if (u !== void 0) n.urgency = u === "0" ? "low" : u === "2" ? "critical" : "normal";
      const o = meta.get("o");
      if (o === "always" || o === "unfocused" || o === "invisible") n.occasion = o;
      const a = meta.get("a");
      if (a !== void 0) {
        let focus = true;
        let report = false;
        for (const part of a.split(",")) {
          const p = part.trim();
          const on = !p.startsWith("-");
          const name2 = on ? p : p.slice(1);
          if (name2 === "focus") focus = on;
          else if (name2 === "report") report = on;
        }
        n.focus = focus;
        n.report = report;
      }
      if (meta.get("c") === "1") n.closeReport = true;
      else if (meta.get("c") === "0") n.closeReport = false;
      const field2 = kind;
      n[field2] = (n[field2] + payload).slice(0, MAX_TEXT);
      if (meta.get("d") === "0") return;
      this.pending.delete(key2);
      this.display(id, n);
    }
    display(id, n) {
      if (!n.title && !n.body) return;
      const now = Date.now();
      this.recent = this.recent.filter((t) => now - t < RATE_WINDOW_MS);
      if (this.recent.length >= RATE_LIMIT) return;
      const buttons = n.buttons ? n.buttons.split("\u2028").map((b) => b.trim()).filter(Boolean).slice(0, MAX_BUTTONS) : [];
      const shown = this.host.show({ title: n.title, body: n.body, buttons, urgency: n.urgency, occasion: n.occasion, focus: n.focus });
      if (!shown) return;
      this.recent.push(now);
      if (id) {
        this.open.delete(id);
        if (this.open.size >= MAX_TRACKED) this.open.delete(this.open.keys().next().value);
        this.open.set(id, { closeReport: n.closeReport });
      }
      const entry = id ? this.open.get(id) : void 0;
      void shown.then((outcome) => {
        const live = id && entry && this.open.get(id) === entry ? entry : void 0;
        if (live) this.open.delete(id);
        if (outcome.kind !== "closed" && n.focus) this.host.focus();
        if (!id || !live) return;
        if (outcome.kind === "button") this.host.reply(`\x1B]99;i=${id};${outcome.index}\x1B\\`);
        else if (outcome.kind === "activated" && n.report) this.host.reply(`\x1B]99;i=${id};\x1B\\`);
        if (live.closeReport) this.host.reply(`\x1B]99;i=${id}:p=close;\x1B\\`);
      });
    }
  };

  // src/engine/imageBridge.ts
  var ITERM_PREFIXES = ["1337;File=", "1337;MultipartFile=", "1337;FilePart=", "1337;FileEnd"];
  function classifyImageOsc(data) {
    let head = "";
    for (let i = 0; i < Math.min(data.length, 24); i++) head += String.fromCharCode(data[i]);
    if (ITERM_PREFIXES.some((p) => head.startsWith(p))) return "image";
    if (ITERM_PREFIXES.some((p) => p.startsWith(head))) return "incomplete";
    return "other";
  }
  function classifyDcs(data) {
    for (let i = 0; i < Math.min(data.length, 64); i++) {
      const b = data[i];
      if (b === 113) return "sixel";
      if (!(b >= 48 && b <= 57 || b === 59)) return "other";
    }
    return data.length >= 64 ? "other" : "incomplete";
  }
  function parseItermArgs(s) {
    const kv = /* @__PURE__ */ new Map();
    for (const part of s.split(";")) {
      const eq = part.indexOf("=");
      if (eq > 0) kv.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
    }
    return {
      inline: kv.get("inline") === "1",
      width: kv.get("width") ?? "auto",
      height: kv.get("height") ?? "auto",
      preserveAspectRatio: kv.get("preserveAspectRatio") !== "0"
    };
  }
  function dimension(spec, cell, total) {
    const m = /^(\d+(?:\.\d+)?)(px|%)?$/.exec(spec);
    if (!m) return void 0;
    const n = parseFloat(m[1]);
    if (!(n > 0)) return void 0;
    if (m[2] === "px") return n;
    if (m[2] === "%") return n / 100 * total;
    return n * cell;
  }
  function itermPlacement(args, imgW, imgH, g) {
    const termW = g.cols * g.cellWidth;
    const termH = g.rows * g.cellHeight;
    const w = dimension(args.width, g.cellWidth, termW);
    const h = dimension(args.height, g.cellHeight, termH);
    const cells = (px, cell) => Math.max(1, Math.ceil(px / cell - 0.01));
    if (w === void 0 && h === void 0) {
      return imgW > termW ? { cols: g.cols } : {};
    }
    if (!args.preserveAspectRatio) {
      return { cols: cells(w ?? imgW, g.cellWidth), rows: cells(h ?? imgH, g.cellHeight) };
    }
    if (w !== void 0 && h !== void 0) {
      const scale = Math.min(w / imgW, h / imgH);
      return { cols: cells(imgW * scale, g.cellWidth) };
    }
    return w !== void 0 ? { cols: cells(w, g.cellWidth) } : { rows: cells(h, g.cellHeight) };
  }
  var APC = "\x1B_G";
  var ST = "\x1B\\";
  var CHUNK = 4096;
  function b64(bytes) {
    return encodeBase64(bytes);
  }
  function chunked(keys, payload) {
    const data = b64(payload);
    let out = "";
    for (let off = 0; off < data.length || off === 0; off += CHUNK) {
      const piece = data.slice(off, off + CHUNK);
      const more = off + CHUNK < data.length ? 1 : 0;
      out += off === 0 ? `${APC}${keys},m=${more};${piece}${ST}` : `${APC}m=${more};${piece}${ST}`;
      if (!data.length) break;
    }
    return out;
  }
  function kittyCommands(img, id, place) {
    const [first, ...rest] = img.frames;
    const size = `f=32,o=z,s=${img.width},v=${img.height}`;
    let keys = `a=T,${size},i=${id},q=2,C=${place.moveCursor ? 0 : 1}`;
    if (place.cols) keys += `,c=${place.cols}`;
    if (place.rows) keys += `,r=${place.rows}`;
    let out = chunked(keys, first.zrgba);
    if (rest.length) {
      for (const f of rest) out += chunked(`a=f,i=${id},${size},z=${Math.max(1, f.delayMs)},q=2`, f.zrgba);
      out += `${APC}a=a,i=${id},r=1,z=${Math.max(1, first.delayMs)},q=2${ST}`;
      out += `${APC}a=a,i=${id},s=3,v=1,q=2${ST}`;
    }
    return out;
  }

  // src/engine/hostEngine.ts
  var OSC_START = 1 << 5;
  var DCS_START = 1 << 3;
  var CAN = 24;
  var SUB = 26;
  var MAX_IMAGE_SEQUENCE = 24 * 1024 * 1024;
  var SIXEL_DISPLAY_MODE = mode(80);
  var ESC = 27;
  var BEL = 7;
  var BACKSLASH = 92;
  var MAX_HELD_OSC = 1024 * 1024;
  var IMAGE_STORAGE_BYTES = 320 * 1024 * 1024;
  var BYTES_PER_LINE2 = 512;
  var HostEngine = class {
    constructor(vt2, opts, host2) {
      this.vt = vt2;
      this.host = host2;
      this.clipboardPolicy = opts.clipboard;
      this.imagesOn = opts.images !== false;
      const termOpts = {
        scrollbackLines: opts.scrollbackLines,
        scrollbackBytes: Math.max(1, opts.scrollbackLines) * BYTES_PER_LINE2,
        continuationMaxBytes: 64 * 1024,
        unknownMaxBytes: 64 * 1024,
        clipboardWriteMaxBytes: 8 * 1024 * 1024,
        kittyImageStorageLimit: opts.images === false ? 0 : IMAGE_STORAGE_BYTES,
        modeDefaults: GHOSTTY_MODE_DEFAULTS,
        colors: opts.colors,
        cursorStyle: opts.cursorStyle,
        cursorBlink: opts.cursorBlink,
        xtversion: opts.xtversion,
        answerback: opts.answerback,
        effects: this.effects()
      };
      this.term = opts.restore ? restoreSnapshot(vt2, opts.restore, termOpts) : Terminal.create(vt2, { cols: opts.cols, rows: opts.rows, ...termOpts });
    }
    term;
    pending = [];
    pendingBytes = 0;
    state = "idle";
    /** The next pending bytes are a DCS body that has not been classified yet. */
    atDcs = false;
    /** An image sequence being collected (its introducer was cancelled with CAN). */
    collecting;
    /** iTerm2 MultipartFile: arguments and the base64 parts received so far. */
    multipart;
    nextImageId = 1610612736;
    imagesOn = true;
    /** The next pending bytes are an OSC body that has not been classified yet. */
    atOsc = false;
    prefetched = null;
    metrics = { cellWidth: 9, cellHeight: 18 };
    clipboardPolicy;
    disposed = false;
    compressTimer;
    lastActivity;
    effects() {
      const h = this.host;
      return {
        writePty: (d) => h.writePty(d),
        bell: () => h.bell?.(),
        titleChanged: (t) => h.title?.(t),
        pwdChanged: (p) => h.pwd?.(p),
        size: () => ({ rows: this.term.rows, cols: this.term.cols, cellWidth: this.metrics.cellWidth, cellHeight: this.metrics.cellHeight }),
        colorScheme: () => h.colorScheme?.() ?? "dark",
        deviceAttributes: () => this.deviceAttributes(),
        clipboardWrite: (req) => {
          if (this.clipboardPolicy === "off" || req.location !== "standard") return { result: "DENIED" };
          if (!req.contents.length) return { result: "SUCCESS" };
          const text = req.contents.find((c) => c.mime.startsWith("text/plain")) ?? req.contents[0];
          h.clipboardWrite?.(new TextDecoder().decode(text.data));
          return { result: "SUCCESS" };
        },
        clipboardRead: (req) => this.answerClipboardRead(req),
        desktopNotification: (title, body) => h.notification?.(title, body),
        progressReport: (state2, pct) => h.progress?.(state2, pct),
        programStatus: (r) => h.programStatus?.(r),
        semanticPrompt: (ev) => h.semanticPrompt?.(ev),
        reset: () => h.reset?.(),
        unknownSequence: (s) => h.unknownSequence?.(s),
        // CSI 8 t: an editor tab cannot be sized by a program. Registered so
        // the request is consumed rather than reported as unknown.
        resizeWindow: () => void 0,
        onError: (e) => h.error?.(e)
      };
    }
    deviceAttributes() {
      const features = [22];
      if (this.imageBridgeOn) features.unshift(4);
      if (this.clipboardPolicy !== "off") features.push(52);
      return { conformance: 62, features, deviceType: 1, firmwareVersion: 10, romCartridge: 0, unitId: 0 };
    }
    answerClipboardRead(req) {
      if (req.location !== "standard") return { result: "UNSUPPORTED" };
      if (!req.mimes.length) return { result: "SUCCESS", available: ["text/plain"] };
      const text = this.prefetched;
      this.prefetched = null;
      if (this.clipboardPolicy !== "readWrite" && !req.granted) return { result: "DENIED" };
      if (text === null || text === void 0) return { result: text === null ? "BUSY" : "DENIED" };
      if (!req.mimes.some((m) => m.startsWith("text/plain"))) return { result: "SUCCESS", contents: [], available: ["text/plain"] };
      return { result: "SUCCESS", contents: [{ mime: "text/plain", data: new TextEncoder().encode(text) }], available: req.list ? ["text/plain"] : void 0 };
    }
    // ---- output ------------------------------------------------------------
    /** Output from the PTY. Processed now, or queued behind a clipboard fetch. */
    push(data) {
      if (this.disposed || !data.length) return;
      this.pending.push(data);
      this.pendingBytes += data.length;
      this.process();
    }
    /** Bytes received but not yet processed (held for a clipboard fetch). */
    get heldBytes() {
      return this.pendingBytes;
    }
    take(n) {
      const out = new Uint8Array(n);
      let off = 0;
      while (off < n) {
        const head = this.pending[0];
        const k = Math.min(head.length, n - off);
        out.set(head.subarray(0, k), off);
        off += k;
        if (k === head.length) this.pending.shift();
        else this.pending[0] = head.subarray(k);
      }
      this.pendingBytes -= n;
      return out;
    }
    /**
     * ConEmu OSC 9 commands that libghostty-vt parses but drops. The terminal
     * still consumes the sequence (as a no-op); this acts on it.
     */
    /** Kitty OSC 99 state: chunks being assembled, notifications on screen. */
    notifications = new KittyNotifications({
      show: (n) => this.host.showNotification?.(n),
      reply: (d) => {
        if (!this.disposed) this.host.writePty(new TextEncoder().encode(d));
      },
      focus: () => this.host.focusTerminal?.()
    });
    onConEmu(c) {
      switch (c.kind) {
        case "tabTitle":
          this.host.tabTitle?.(c.title);
          break;
        case "messageBox":
          this.host.messageBox?.(c.text);
          break;
        case "dropped":
          this.host.unknownSequence?.({ kind: "osc", content: c.content, truncated: false, terminator: c.terminator });
          break;
      }
    }
    joined() {
      if (this.pending.length === 1) return this.pending[0];
      const all = this.take(this.pendingBytes);
      this.pending = [all];
      this.pendingBytes = all.length;
      return all;
    }
    process() {
      if (this.state !== "idle") return;
      this.state = "processing";
      try {
        while (this.pendingBytes && !this.disposed) {
          if (this.collecting) {
            if (!this.collect()) return;
            if (this.state !== "processing") return;
            continue;
          }
          if (this.atOsc) {
            const data2 = this.joined();
            const image = this.imageBridgeOn ? classifyImageOsc(data2) : "other";
            const sizing = classifyTextSizing(data2);
            const decision = image === "image" || sizing === "textSizing" ? "collect" : classifyOsc(data2);
            const conEmu = classifyConEmu(data2);
            const kitty = classifyKittyNotification(data2);
            if ((decision === "incomplete" || image === "incomplete" || sizing === "incomplete" || conEmu === "incomplete" || kitty === "incomplete") && this.pendingBytes < MAX_HELD_OSC) return;
            this.atOsc = false;
            if (typeof conEmu === "object") this.onConEmu(conEmu);
            if (typeof kitty === "object") this.notifications.handle(kitty.body, kitty.terminator);
            if (decision === "collect") {
              this.startCollecting("osc");
              continue;
            }
            if (decision === "clipboardRead" && this.host.clipboardRead && this.clipboardPolicy === "readWrite") {
              this.state = "awaitingClipboard";
              this.host.clipboardRead().then(
                (text) => this.resume(text),
                () => this.resume(void 0)
              );
              return;
            }
          }
          if (this.atDcs) {
            const decision = this.imageBridgeOn ? classifyDcs(this.joined()) : "other";
            if (decision === "incomplete") return;
            this.atDcs = false;
            if (decision === "sixel") {
              this.startCollecting("dcs");
              continue;
            }
          }
          const data = this.joined();
          const stop = this.term.writeUntil(data, OSC_START | DCS_START);
          this.host.forward(this.take(stop ? stop.consumed : data.length), true);
          if (stop) {
            if (stop.kind === "osc") this.atOsc = true;
            else if (stop.kind === "dcs") this.atDcs = true;
          }
        }
      } catch (e) {
        this.host.error?.(e);
      } finally {
        if (this.state === "processing") this.state = "idle";
        this.scheduleCompression();
      }
      this.flushInjected();
    }
    get imageBridgeOn() {
      return this.imagesOn && !!this.host.decodeImage && this.vt.features.kittyGraphics;
    }
    // ---- sixel and iTerm2 images -----------------------------------------------------
    /**
     * Both engines have just seen the introducer (ESC ] or ESC P). CAN cancels
     * the string in both, so they are back at ground; the rest of the sequence
     * is collected here instead of being parsed, and acknowledged as it comes
     * so a large image cannot stall flow control.
     */
    startCollecting(kind) {
      const cancel = Uint8Array.of(CAN);
      this.term.write(cancel);
      this.host.forward(cancel, false);
      this.collecting = { kind, chunks: [], size: 0, tooBig: false };
    }
    /** Consumes collected bytes up to the terminator. Returns false while incomplete. */
    collect() {
      const c = this.collecting;
      const data = this.joined();
      let end = -1;
      let content = -1;
      let ok = true;
      for (let i = 0; i < data.length; i++) {
        const b = data[i];
        if (b === 7 && c.kind === "osc") {
          end = i + 1;
          content = i;
          break;
        }
        if (b === CAN || b === SUB) {
          end = i + 1;
          content = i;
          ok = false;
          break;
        }
        if (b === 27) {
          if (i + 1 >= data.length) {
            end = -2;
            content = i;
            break;
          }
          if (data[i + 1] === 92) {
            end = i + 2;
            content = i;
          } else {
            end = i;
            content = i;
            ok = false;
          }
          break;
        }
      }
      const take = end === -1 ? data.length : end === -2 ? content : end;
      const bytes = this.take(take);
      this.host.dropped?.(take);
      const body = end === -1 || end === -2 ? bytes : bytes.subarray(0, content);
      if (!c.tooBig) {
        c.size += body.length;
        if (c.size > MAX_IMAGE_SEQUENCE) c.tooBig = true;
        else c.chunks.push(body.slice());
      }
      if (end < 0) return false;
      this.collecting = void 0;
      if (!ok || c.tooBig) return true;
      const all = new Uint8Array(c.size);
      let off = 0;
      for (const ch of c.chunks) {
        all.set(ch, off);
        off += ch.length;
      }
      if (c.kind === "dcs") this.decode({ kind: "sixel", data: all, background: this.term.background ?? 0 }, "sixel");
      else {
        const text = new TextDecoder().decode(all);
        if (text.startsWith("66;")) this.textSizingFallback(text);
        else this.itermCommand(text);
      }
      return true;
    }
    /**
     * Kitty text sizing (OSC 66 ; metadata ; text): libghostty-vt has no
     * scaled text and drops the whole sequence, text included. Print the text
     * at normal size instead, as the protocol expects of terminals without it.
     */
    textSizingFallback(osc) {
      const semi = osc.indexOf(";", 3);
      if (semi < 0) return;
      const text = osc.slice(semi + 1).replace(/[\u0000-\u001f\u007f-\u009f]/g, "").slice(0, 4096);
      if (!text) return;
      const bytes = new TextEncoder().encode(text);
      this.term.write(bytes);
      this.host.forward(bytes, false);
    }
    itermCommand(text) {
      const body = text.slice("1337;".length);
      if (body.startsWith("File=")) {
        const colon = body.indexOf(":");
        if (colon < 0) return;
        this.itermImage(body.slice(5, colon), body.slice(colon + 1));
      } else if (body.startsWith("MultipartFile=")) {
        this.multipart = { args: body.slice("MultipartFile=".length), parts: [], size: 0 };
      } else if (body.startsWith("FilePart=") && this.multipart) {
        const part = body.slice("FilePart=".length);
        this.multipart.size += part.length;
        if (this.multipart.size > MAX_IMAGE_SEQUENCE) this.multipart = void 0;
        else this.multipart.parts.push(part);
      } else if (body.startsWith("FileEnd") && this.multipart) {
        const m = this.multipart;
        this.multipart = void 0;
        this.itermImage(m.args, m.parts.join(""));
      }
    }
    itermImage(argText, base64) {
      const args = parseItermArgs(argText);
      if (!args.inline) return;
      const data = decodeBase64(base64);
      if (!data.length) return;
      this.decode({ kind: "file", data }, args);
    }
    /** Pauses the stream until the sidecar has decoded the image, then places it. */
    decode(req, how) {
      const decodeImage = this.host.decodeImage;
      if (!decodeImage) return;
      this.state = "awaitingImage";
      decodeImage(req).then(
        (img) => this.placeImage(img, how),
        () => this.placeImage(void 0, how)
      );
    }
    placeImage(img, how) {
      if (this.disposed) return;
      this.state = "idle";
      if (img) {
        try {
          const id = this.nextImageId++;
          let seq;
          if (how === "sixel") {
            if (this.term.getMode(SIXEL_DISPLAY_MODE)) {
              seq = `\x1B7\x1B[H${kittyCommands(img, id, { moveCursor: false })}\x1B8`;
            } else {
              const rows = Math.max(1, Math.ceil(img.height / this.metrics.cellHeight));
              seq = kittyCommands(img, id, { moveCursor: false }) + "\n".repeat(rows);
            }
          } else {
            const place = itermPlacement(how, img.width, img.height, {
              cols: this.term.cols,
              rows: this.term.rows,
              cellWidth: this.metrics.cellWidth,
              cellHeight: this.metrics.cellHeight
            });
            seq = kittyCommands(img, id, { ...place, moveCursor: true });
          }
          const bytes = new TextEncoder().encode(seq);
          this.term.write(bytes);
          this.host.forward(bytes, false);
        } catch (e) {
          this.host.error?.(e);
        }
      }
      this.process();
    }
    injected = [];
    /**
     * Writes bytes of our own into the stream (notices, clear), so both engines
     * see them at the same point. They go in only between sequences: at ground,
     * with no output held back.
     */
    inject(data) {
      if (this.disposed) return;
      this.injected.push(typeof data === "string" ? new TextEncoder().encode(data) : data);
      this.flushInjected();
    }
    flushInjected() {
      if (this.state !== "idle" || this.atOsc || this.atDcs || this.collecting || this.pendingBytes || !this.injected.length) return;
      if (!this.term.atGround) return;
      for (const d of this.injected.splice(0)) {
        this.term.write(d);
        this.host.forward(d, false);
      }
    }
    /**
     * Clears the screen and scrollback but keeps the line the cursor is on, at
     * the top, like VS Code's "Clear". On the alternate screen it does nothing.
     */
    clear() {
      const t = this.term;
      if (t.altScreen) return;
      const y = t.cursorY;
      const x = t.cursorX;
      this.inject(`${y > 0 ? `\x1B[${y}S` : ""}\x1B[3J\x1B[1;${x + 1}H`);
    }
    resume(text) {
      if (this.disposed) return;
      this.state = "idle";
      const end = oscEnd(this.joined());
      if (end > 0) {
        this.prefetched = text;
        try {
          this.term.write(this.joined().subarray(0, end));
        } catch (e) {
          this.host.error?.(e);
        }
        this.prefetched = null;
        this.host.forward(this.take(end), true);
      }
      this.process();
    }
    // ---- state -------------------------------------------------------------
    resize(cols, rows, metrics) {
      if (metrics) this.metrics = metrics;
      this.term.resize(cols, rows, this.metrics.cellWidth, this.metrics.cellHeight);
    }
    setMetrics(m) {
      this.metrics = m;
    }
    setColors(c) {
      this.term.setColors(c);
    }
    setClipboardPolicy(p) {
      this.clipboardPolicy = p;
    }
    setImages(on) {
      this.imagesOn = on;
      this.term.setKittyImageLimit(on ? IMAGE_STORAGE_BYTES : 0);
    }
    setScrollback(lines) {
      this.term.setScrollback(Math.max(1, lines) * BYTES_PER_LINE2, lines);
    }
    setReplyStrings(xtversion, answerback) {
      this.term.setReplyStrings(xtversion, answerback);
    }
    /** A snapshot of everything processed so far, for a webview that attaches. */
    snapshot() {
      return this.term.snapshot();
    }
    paste(text, allowUnsafe) {
      return this.term.paste(text, { allowUnsafe });
    }
    /** Nothing in flight (no image decode, no held clipboard read): a snapshot now is consistent. */
    get settled() {
      return this.state === "idle" && !this.collecting;
    }
    get title() {
      return this.term.title;
    }
    get cursorAtPrompt() {
      return this.term.cursorAtPrompt;
    }
    /** The screen and scrollback as plain text. */
    text(maxLines) {
      const all = format(this.term, { unwrap: true });
      if (maxLines === void 0) return all;
      const lines = all.split("\n");
      return lines.slice(Math.max(0, lines.length - maxLines)).join("\n");
    }
    /** The visible screen as plain text. */
    screenText() {
      const rows = this.term.rows;
      const lines = format(this.term, { unwrap: false }).split("\n");
      return lines.slice(Math.max(0, lines.length - rows)).join("\n");
    }
    /** Output of the command whose output is at or above the cursor, if known. */
    lastCommandOutput() {
      for (let y = this.term.cursorY; y >= 0; y--) {
        const sel = selectOutput(this.term, "active", { x: 0, y });
        if (sel) return format(this.term, { selection: sel });
      }
      return void 0;
    }
    // ---- memory --------------------------------------------------------------
    scheduleCompression() {
      clearTimeout(this.compressTimer);
      this.compressTimer = setTimeout(() => this.compressStep(), 5e3);
      this.compressTimer.unref?.();
    }
    compressStep() {
      if (this.disposed) return;
      const activity = this.term.compressionActivity();
      if (activity === this.lastActivity) return;
      const r = this.term.compress();
      if (r === "pending") {
        setTimeout(() => this.compressStep(), 0);
        return;
      }
      this.lastActivity = this.term.compressionActivity();
    }
    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      clearTimeout(this.compressTimer);
      this.term.dispose();
    }
  };
  function oscEnd(data) {
    for (let i = 0; i < data.length; i++) {
      const b = data[i];
      if (b === BEL) return i + 1;
      if (b === 24 || b === 26) return i + 1;
      if (b === ESC) {
        if (i + 1 >= data.length) return 0;
        return data[i + 1] === BACKSLASH ? i + 2 : i;
      }
    }
    return 0;
  }
  function classifyKittyNotification(data) {
    const head = String.fromCharCode(...data.subarray(0, 3));
    if (head !== "99;") return "99;".startsWith(head) ? "incomplete" : "other";
    const end = oscEnd(data);
    if (!end) return "incomplete";
    const last = data[end - 1];
    if (last !== BEL && !(last === BACKSLASH && data[end - 2] === ESC)) return "other";
    return { body: utf8.decode(data.subarray(3, last === BEL ? end - 1 : end - 2)), terminator: last === BEL ? "bel" : "st" };
  }
  var utf8 = new TextDecoder();
  function classifyConEmu(data) {
    if (data.length < 2) return data.length === 0 || data[0] === 57 ? "incomplete" : "other";
    if (data[0] !== 57 || data[1] !== 59) return "other";
    const end = oscEnd(data);
    if (!end) return "incomplete";
    const last = data[end - 1];
    if (last !== BEL && !(last === BACKSLASH && data[end - 2] === ESC)) return "other";
    const terminator = last === BEL ? "bel" : "st";
    const content = data.slice(0, last === BEL ? end - 1 : end - 2);
    const s = String.fromCharCode(...content.subarray(2, 6));
    const text = (from) => utf8.decode(content.subarray(2 + from));
    const other = { kind: "dropped", content, terminator };
    switch (s[0]) {
      case "1":
        if (s[1] === ";") return other;
        if (s[1] === "0") {
          if (content.length === 4) return other;
          return s[2] === ";" && s[3] !== void 0 && "0123".includes(s[3]) ? other : "other";
        }
        if (s[1] === "1") return s[2] === ";" ? other : "other";
        return "other";
      // 9;12 prompt (libghostty-vt), or a notification
      case "2":
        return s[1] === ";" ? { kind: "messageBox", text: text(2) } : "other";
      case "3":
        if (s[1] !== ";") return "other";
        return { kind: "tabTitle", title: content.length === 4 ? void 0 : text(2) };
      case "5":
        return other;
      // wait for input
      case "6":
      case "7":
      case "8":
        return s[1] === ";" ? other : "other";
      default:
        return "other";
    }
  }
  function classifyTextSizing(data) {
    const head = String.fromCharCode(...data.subarray(0, 3));
    if (head === "66;") return "textSizing";
    return "66;".startsWith(head) ? "incomplete" : "other";
  }
  function classifyOsc(data) {
    const end = oscEnd(data);
    const body = end ? data.subarray(0, end) : data;
    let head = "";
    for (let i = 0; i < Math.min(body.length, 512); i++) {
      const b = body[i];
      if (b === BEL || b === ESC || b === 24 || b === 26) break;
      head += String.fromCharCode(b);
    }
    const maybe = (prefix) => prefix.startsWith(head) || head.startsWith(prefix);
    if (!maybe("52;") && !maybe("5522;")) return "other";
    if (!end) return "incomplete";
    if (head.startsWith("52;")) {
      const parts = head.split(";");
      return parts.length >= 3 && parts[2] === "?" ? "clipboardRead" : "other";
    }
    if (head.startsWith("5522;")) {
      const meta = head.slice(5).split(";")[0];
      return /(^|:)type=read(:|$)/.test(meta) ? "clipboardRead" : "other";
    }
    return "other";
  }

  // src/fileUri.ts
  function parseFileUri(uri) {
    if (!uri.startsWith("file://")) {
      return uri.startsWith("/") ? uri : void 0;
    }
    const afterScheme = uri.slice("file://".length);
    const slash = afterScheme.indexOf("/");
    if (slash < 0) return void 0;
    let path;
    try {
      path = decodeURIComponent(afterScheme.slice(slash));
    } catch {
      return void 0;
    }
    if (/^\/[A-Za-z]:[\\/]/.test(path)) path = path.slice(1);
    return path;
  }

  // src/shared/paste.ts
  function isMultiline(text) {
    const t = text.replace(/\r?\n$/, "");
    return /[\r\n]/.test(t);
  }

  // src/shared/messages.ts
  var MAX_TEXT2 = 8 * 1024 * 1024;
  function str(v, max = MAX_TEXT2) {
    return typeof v === "string" && v.length <= max;
  }
  function int(v, min, max) {
    return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
  }
  function rgb(v) {
    return int(v, 0, 16777215);
  }
  function parseWebviewMessage(m) {
    if (typeof m !== "object" || m === null) return void 0;
    const o = m;
    switch (o.type) {
      case "ready":
      case "bell":
      case "reattach":
      case "clear":
        return { type: o.type };
      case "input":
        return str(o.data) ? { type: "input", data: o.data, binary: o.binary === true } : void 0;
      case "resize":
        return int(o.cols, 1, 2e3) && int(o.rows, 1, 1e3) && int(o.cellWidth, 1, 1e3) && int(o.cellHeight, 1, 1e3) ? { type: "resize", cols: o.cols, rows: o.rows, cellWidth: o.cellWidth, cellHeight: o.cellHeight } : void 0;
      case "ack":
        return int(o.bytes, 0, 4294967295) ? { type: "ack", bytes: o.bytes } : void 0;
      case "copy":
        return str(o.text) ? { type: "copy", text: o.text } : void 0;
      case "paste":
        if (o.text === void 0) return { type: "paste" };
        return str(o.text) ? { type: "paste", text: o.text } : void 0;
      case "openLink":
        return (o.kind === "url" || o.kind === "file") && str(o.text, 8192) ? { type: "openLink", kind: o.kind, text: o.text } : void 0;
      case "focusChanged":
        return typeof o.focused === "boolean" ? { type: "focusChanged", focused: o.focused } : void 0;
      case "theme":
        return rgb(o.foreground) && rgb(o.background) && rgb(o.cursor) && Array.isArray(o.palette) && o.palette.length === 16 && o.palette.every(rgb) ? { type: "theme", foreground: o.foreground, background: o.background, cursor: o.cursor, palette: o.palette } : void 0;
      case "fontMissing":
        return str(o.fontFamily, 1e3) ? { type: "fontMissing", fontFamily: o.fontFamily } : void 0;
      case "log":
        return (o.level === "info" || o.level === "warn" || o.level === "error") && str(o.message, 1e4) ? { type: "log", level: o.level, message: o.message } : void 0;
      default:
        return void 0;
    }
  }

  // src/core/config.ts
  var BUNDLED_FONT = "'IosevkaTerm Nerd Font Mono', monospace";
  var BUNDLED_FAMILIES = ["IosevkaTerm Nerd Font Mono", "JetBrainsMono Nerd Font Mono"];
  function buildWebviewConfig(read, platform) {
    const reader = (section2) => ({
      get: (key2, fallback) => read(section2, key2) ?? fallback
    });
    const t = reader("terminal.integrated");
    const g = reader("codeGty");
    const editor = reader("editor");
    const sendKeys = t.get("sendKeybindingsToShell", false);
    const cursor = t.get("cursorStyle", "block");
    const gtyFont = g.get("fontFamily");
    const fontFamily = gtyFont === null ? t.get("fontFamily") || editor.get("fontFamily") || BUNDLED_FONT : gtyFont?.trim() || BUNDLED_FONT;
    const rightClickDefault = platform === "windows" ? "copyPaste" : platform === "mac" ? "selectWord" : "default";
    const weight = (v, fallback) => typeof v === "number" ? String(v) : typeof v === "string" && /^(normal|bold|[1-9]00)$/.test(v) ? v : fallback;
    return {
      fontFamily,
      fontSize: g.get("fontSize") || t.get("fontSize") || editor.get("fontSize") || 14,
      lineHeight: clamp(t.get("lineHeight", 1), 1, 3),
      letterSpacing: clamp(t.get("letterSpacing", 0), -5, 20),
      fontWeight: weight(t.get("fontWeight"), "normal"),
      fontWeightBold: weight(t.get("fontWeightBold"), "bold"),
      cursorStyle: cursor === "line" ? "bar" : cursor === "underline" ? "underline" : "block",
      cursorBlink: t.get("cursorBlinking", false),
      cursorWidth: clamp(t.get("cursorWidth", 1), 1, 10),
      scrollback: clamp(t.get("scrollback", 1e3), 0, 1e6),
      drawBoldTextInBrightColors: t.get("drawBoldTextInBrightColors", true),
      minimumContrastRatio: clamp(t.get("minimumContrastRatio", 4.5), 1, 21),
      customGlyphs: t.get("customGlyphs", true),
      wordSeparators: t.get("wordSeparators", " ()[]{}',\"`\u2500\u2018\u2019\u201C\u201D|"),
      kittyKeyboard: g.get("kittyKeyboard", true),
      images: g.get("images", true),
      copyOnSelection: t.get("copyOnSelection", false),
      rightClickBehavior: t.get("rightClickBehavior") ?? rightClickDefault,
      macOptionIsMeta: t.get("macOptionIsMeta", false),
      enableBell: t.get("enableBell", false) || t.get("enableVisualBell", false),
      passThroughKeys: [...defaultPassThrough(platform, sendKeys), ...g.get("passThroughKeys", [])],
      fullScreenPassThroughKeys: g.get("keysToFullScreenPrograms", true) ? [...fullScreenPassThrough(platform), ...g.get("passThroughKeys", [])] : void 0,
      shellKeys: g.get("shellKeys", []),
      sendKeybindingsToShell: sendKeys,
      allowChords: t.get("allowChords", true),
      linkModifier: editor.get("multiCursorModifier") === "ctrlCmd" ? "alt" : "ctrlCmd",
      colors: g.get("colors", {}),
      platform,
      accessibility: editor.get("accessibilitySupport") === "on"
    };
  }
  function clamp(v, lo, hi) {
    return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo;
  }

  // src/core/session.ts
  var warnedFonts = /* @__PURE__ */ new Set();
  var encoder = new TextEncoder();
  function sanitize(s, max = 200) {
    return s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "").slice(0, max);
  }
  var TerminalSession = class {
    constructor(host2, view, number, options, restored) {
      this.host = host2;
      this.number = number;
      this.options = options;
      this.restored = restored;
      this.platform = host2.platform;
      this.cwd = options.cwd;
      this.renamed = options.name;
      this.bindView(view);
    }
    sidecarClient;
    sessionId = 0;
    spawned = false;
    spawning = false;
    webviewReady = false;
    /** The webview's mirror has been attached (snapshot or fresh) and receives output. */
    attached = false;
    /** Bytes forwarded to the current webview and not acknowledged yet. */
    inflight = 0;
    exited = false;
    killedByUser = false;
    vt;
    engine;
    cols = 80;
    rows = 24;
    sequenceTitle;
    /** Set by ConEmu OSC 9;3; wins over the window title (OSC 0/2) until reset. */
    tabTitle;
    processName;
    busy;
    shellPid;
    pendingResize;
    disposables = [];
    pidWaiters = [];
    processWaiters = [];
    progress;
    /** OSC 7501 records by id. */
    status = /* @__PURE__ */ new Map();
    lastExitCode;
    sawPrompt = false;
    cwd;
    renamed;
    platform;
    view;
    // ---- view wiring -------------------------------------------------------
    /** Shows the session in this view (a new tab, or the same tab reopened). */
    bindView(view) {
      for (const d of this.disposables) d.dispose();
      this.disposables = [];
      this.detachWebview();
      this.view = view;
      this.webviewReady = false;
      this.updateTitle();
      this.disposables.push(
        view.onMessage((m) => void this.onMessage(m)),
        view.onViewState((e) => {
          if (e.active) {
            this.host.onSessionFocused(this);
            this.post({ type: "focus" });
            this.clearSeenStatus();
          }
          if (!e.visible && !this.setting("retainContextWhenHidden", true)) {
            this.webviewReady = false;
            this.detachWebview();
          }
        }),
        view.onDispose(() => void this.onPanelDisposed())
      );
    }
    setting(key2, fallback) {
      return this.platform.setting(key2, fallback);
    }
    get title() {
      const base = this.renamed || this.tabTitle || this.sequenceTitle || this.busy && this.processName || `Ghostty ${this.number}`;
      const p = this.progress;
      if (!p || p.state === "remove") return base;
      const badge = p.state === "error" ? "\u2715" : p.state === "pause" ? "\u23F8" : p.percent >= 0 ? `${p.percent}%` : "\u2026";
      return `[${badge}] ${base}`;
    }
    get isExited() {
      return this.exited;
    }
    get isBusy() {
      return this.busy === true;
    }
    get foregroundName() {
      return this.processName;
    }
    /** Whether the shell is at a prompt (needs shell integration). */
    get atPrompt() {
      return this.engine?.cursorAtPrompt ?? false;
    }
    processId() {
      if (this.spawned || this.exited) return Promise.resolve(this.shellPid);
      return new Promise((resolve) => this.pidWaiters.push(resolve));
    }
    // ---- host -> webview ---------------------------------------------------
    post(msg) {
      if (!this.webviewReady && msg.type !== "init") return;
      this.view.post(msg);
    }
    pushConfig() {
      this.post({ type: "config", config: this.platform.webviewConfig() });
      const e = this.engine;
      if (!e) return;
      e.setClipboardPolicy(this.clipboardPolicy());
      e.setScrollback(this.platform.webviewConfig().scrollback);
      e.setImages(this.setting("images", true));
      e.setReplyStrings(this.xtversion(), this.setting("answerback", ""));
    }
    /** Acknowledges what the webview will never acknowledge, and stops forwarding to it. */
    detachWebview() {
      if (this.inflight && this.spawned) this.sidecarClient?.ack(this.sessionId, this.inflight);
      this.inflight = 0;
      this.attached = false;
    }
    /** Starts the webview's mirror: from a snapshot when the host engine already has state. */
    attachWebview() {
      this.detachWebview();
      const e = this.engine;
      let snapshot;
      if (e) {
        try {
          snapshot = e.snapshot();
        } catch (err) {
          this.host.log.error(`Snapshot failed: ${err.message}`);
        }
      }
      this.post({ type: "attach", snapshot, cols: this.cols, rows: this.rows });
      this.attached = true;
    }
    // ---- webview -> host ---------------------------------------------------
    async onMessage(raw) {
      const msg = parseWebviewMessage(raw);
      if (!msg) {
        this.host.log.warn("Dropped invalid webview message");
        return;
      }
      try {
        await this.handle(msg);
      } catch (e) {
        this.host.log.error(`Error handling ${msg.type}: ${e.message}`);
      }
    }
    async handle(msg) {
      switch (msg.type) {
        case "ready": {
          const recreated = this.spawned;
          this.webviewReady = true;
          this.post({ type: "init", config: this.platform.webviewConfig(), restored: this.restored && !recreated });
          this.persist();
          if (this.engine) this.attachWebview();
          if (this.view.active) this.post({ type: "focus" });
          break;
        }
        case "resize":
          this.engine?.setMetrics({ cellWidth: msg.cellWidth, cellHeight: msg.cellHeight });
          this.metrics = { cellWidth: msg.cellWidth, cellHeight: msg.cellHeight };
          await this.onResize(msg.cols, msg.rows);
          break;
        case "input":
          if (this.exited) {
            this.view.dispose();
            return;
          }
          if (this.spawned) this.sidecarClient?.input(this.sessionId, msg.binary ? Uint8Array.from(msg.data, (c) => c.charCodeAt(0) & 255) : msg.data);
          break;
        case "ack": {
          const n = Math.min(msg.bytes, this.inflight);
          this.inflight -= n;
          if (n && this.spawned) this.sidecarClient?.ack(this.sessionId, n);
          break;
        }
        case "copy":
          await this.platform.clipboard.writeText(msg.text);
          break;
        case "paste":
          await this.paste(msg.text ?? await this.platform.clipboard.readText());
          break;
        case "openLink":
          await this.platform.openLink(msg.kind, msg.text, this.cwd);
          break;
        case "bell":
          break;
        case "focusChanged":
          if (msg.focused) {
            this.host.onSessionFocused(this);
            this.clearSeenStatus();
          }
          break;
        case "theme":
          this.theme = { foreground: msg.foreground, background: msg.background, cursor: msg.cursor, palette: msg.palette };
          this.engine?.setColors(this.theme);
          break;
        case "clear":
          this.engine?.clear();
          break;
        case "reattach":
          if (this.engine) this.attachWebview();
          break;
        case "fontMissing":
          this.warnFontMissing(msg.fontFamily);
          break;
        case "log":
          this.host.log[msg.level](`[webview ${this.number}] ${msg.message}`);
          break;
      }
    }
    /** The page could draw none of the configured fonts and uses a generic one. */
    warnFontMissing(fontFamily) {
      if (warnedFonts.has(fontFamily)) return;
      warnedFonts.add(fontFamily);
      const bundled = BUNDLED_FAMILIES.map((f) => `'${f}'`).join(" and ");
      void this.platform.showMessage(
        "warning",
        `None of the terminal's fonts (${fontFamily}) is available where the terminal is shown, so it uses a generic monospace font. In a browser (code-server, or gty's browser mode), only fonts installed on the machine running the browser can be used, and some browsers hide fonts you installed yourself. The bundled fonts, ${bundled}, work everywhere: set codeGty.fontFamily to one of them.`,
        {}
      );
    }
    metrics = { cellWidth: 9, cellHeight: 18 };
    /** The text area in pixels, as programs read it from the PTY (TIOCGWINSZ). */
    pixels(cols = this.cols, rows = this.rows) {
      const px = (n) => Math.min(65535, Math.max(0, Math.round(n)));
      return { width: px(cols * this.metrics.cellWidth), height: px(rows * this.metrics.cellHeight) };
    }
    theme;
    async onResize(cols, rows) {
      if (this.spawned && this.engine) {
        if (cols === this.cols && rows === this.rows) {
          this.engine.resize(cols, rows, this.metrics);
          const p2 = this.pixels();
          this.sidecarClient?.resize(this.sessionId, cols, rows, p2.width, p2.height);
          return;
        }
        this.cols = cols;
        this.rows = rows;
        this.engine.resize(cols, rows, this.metrics);
        const p = this.pixels();
        this.sidecarClient?.resize(this.sessionId, cols, rows, p.width, p.height);
        this.post({ type: "resized", cols, rows });
        return;
      }
      if (this.exited) return;
      if (this.spawning) {
        this.pendingResize = { cols, rows };
        return;
      }
      this.spawning = true;
      try {
        if (this.options.claim) await this.claimOrSpawn(cols, rows);
        else await this.spawn(cols, rows);
      } finally {
        this.spawning = false;
      }
    }
    /**
     * Reattaches to a session the sidecar daemon kept (after a reload, or from
     * another window). Its state comes back as a snapshot; if the session is
     * gone, a new shell starts instead.
     */
    async claimOrSpawn(cols, rows) {
      const id = this.options.claim;
      this.options.claim = void 0;
      let client;
      try {
        client = await this.host.sidecar();
      } catch (e) {
        this.failed(`Could not start the terminal: ${e.message}`);
        return;
      }
      this.claiming = { output: [] };
      const got = client.persistent ? await client.claim(id, this) : void 0;
      const early2 = this.claiming;
      this.claiming = void 0;
      if (!got) {
        this.host.log.info(`Session ${id} is gone; starting a new shell`);
        await this.spawn(cols, rows);
        return;
      }
      this.sidecarClient = client;
      this.sessionId = id;
      try {
        this.engine = this.createEngine(got.cols, got.rows, got.exact ? got.data : void 0);
      } catch (e) {
        this.host.log.error(`Session ${id}: snapshot restore failed: ${e.message}`);
        this.engine = this.createEngine(got.cols, got.rows);
      }
      if (!got.exact && got.data.length) this.engine.term.write(got.data);
      for (const d of early2.output) this.engine.push(d);
      this.cols = got.cols;
      this.rows = got.rows;
      this.engine.setMetrics(this.metrics);
      this.shellPid = got.pid ?? void 0;
      this.cwd = got.meta?.cwd ?? this.cwd;
      this.renamed = this.renamed ?? got.meta?.name;
      this.sequenceTitle = this.engine.title.trim() || void 0;
      this.spawned = true;
      this.resolvePid();
      this.host.log.info(`Session ${id}: reattached (${got.exact ? "exact snapshot" : "recent output only"}${got.exited ? ", exited" : ""})`);
      this.updateTitle();
      if (this.webviewReady) this.attachWebview();
      this.persist();
      const want = this.pendingResize ?? { cols, rows };
      this.pendingResize = void 0;
      if (early2.exit) this.onExit(early2.exit);
      else if (want.cols !== this.cols || want.rows !== this.rows) await this.onResize(want.cols, want.rows);
    }
    // ---- checkpoints (daemon mode) -------------------------------------------------
    /** PTY bytes the engine has consumed since this window got the session. */
    consumed = 0;
    checkpointTimer;
    lastCheckpoint = 0;
    /** Another window has this session now. */
    movedAway = false;
    claiming;
    /**
     * Sends the engine's state to the sidecar after output settles (and at
     * least every 30 s while it does not), so the session can be restored
     * exactly if this window goes away.
     */
    scheduleCheckpoint() {
      if (!this.sidecarClient?.persistent || this.exited) return;
      clearTimeout(this.checkpointTimer);
      const due = Math.max(0, Math.min(1e3, this.lastCheckpoint + 3e4 - Date.now()));
      this.checkpointTimer = setTimeout(() => this.checkpointNow(), due);
    }
    /** The sidecar session id (stable across reloads in daemon mode). */
    get id() {
      return this.sessionId;
    }
    /** Saves the state for the next window (called when this one shuts down). */
    checkpointNow() {
      const e = this.engine;
      if (!e || !this.spawned || this.exited || !this.sidecarClient) return;
      if (!e.settled) {
        this.scheduleCheckpoint();
        return;
      }
      try {
        const meta = { title: this.title, cwd: this.cwd, name: this.renamed, scrollback: this.platform.webviewConfig().scrollback, workspace: this.platform.workspaceName };
        this.sidecarClient.checkpoint(this.sessionId, this.consumed, meta, e.snapshot());
        this.lastCheckpoint = Date.now();
      } catch (err) {
        this.host.log.warn(`Session ${this.sessionId}: checkpoint failed: ${err.message}`);
      }
    }
    /** Another window claimed this session (daemon mode). */
    onDetached() {
      if (this.exited) return;
      this.exited = true;
      this.movedAway = true;
      clearTimeout(this.checkpointTimer);
      this.endProgress();
      const message = "This terminal was opened in another window. Press any key to close the tab.";
      this.engine?.inject(`\r
\x1B[2m${message}\x1B[0m\r
`);
      this.post({ type: "exit", message });
    }
    xtversion() {
      return `code-gty ${this.host.extensionVersion} (libghostty-vt ${this.vt?.version ?? "?"})`;
    }
    clipboardPolicy() {
      const v = this.setting("osc52", "write");
      return v === "off" || v === "readWrite" ? v : "write";
    }
    createEngine(cols, rows, restore) {
      const cfg = this.platform.webviewConfig();
      this.vt = loadVtSync(this.host.vtModule(), { log: (l) => this.host.log.info(`[vt ${this.number}] ${l}`) });
      const opts = {
        cols,
        rows,
        scrollbackLines: cfg.scrollback,
        colors: this.theme ?? {},
        cursorStyle: cfg.cursorStyle,
        cursorBlink: cfg.cursorBlink,
        xtversion: this.xtversion(),
        answerback: this.setting("answerback", ""),
        clipboard: this.clipboardPolicy(),
        images: cfg.images,
        restore
      };
      const engine = new HostEngine(this.vt, opts, {
        writePty: (d) => {
          if (this.spawned && !this.exited) this.sidecarClient?.input(this.sessionId, d);
        },
        forward: (d, fromPty) => this.forward(d, fromPty),
        // Sixel and iTerm2 images: decoded in the sidecar, drawn as Kitty graphics.
        decodeImage: (req) => this.sidecarClient && !this.exited ? this.sidecarClient.decode(this.sessionId, req) : Promise.resolve(void 0),
        dropped: (n) => {
          if (this.spawned && n) this.sidecarClient?.ack(this.sessionId, n);
          this.consumed += n;
          this.scheduleCheckpoint();
        },
        title: (t) => {
          this.sequenceTitle = sanitize(t).trim() || void 0;
          this.updateTitle();
        },
        pwd: (p) => {
          const cwd = parseFileUri(p) ?? (p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p) ? p : void 0);
          if (cwd) {
            this.cwd = cwd;
            this.persist();
          }
        },
        clipboardWrite: (text) => void this.platform.clipboard.writeText(text),
        clipboardRead: async () => this.platform.clipboard.readText(),
        notification: (title, body) => this.notify(title, body),
        tabTitle: (t) => {
          this.tabTitle = t === void 0 ? void 0 : sanitize(t).trim() || void 0;
          this.updateTitle();
        },
        messageBox: (text) => this.messageBox(text),
        showNotification: (n) => this.showKittyNotification(n),
        focusTerminal: () => this.view.reveal(),
        progress: (state2, pct) => this.onProgress(state2, pct),
        programStatus: (r) => this.onProgramStatus(r),
        semanticPrompt: (ev) => this.onSemanticPrompt(ev),
        reset: () => {
          this.sequenceTitle = void 0;
          this.tabTitle = void 0;
          this.status.clear();
          this.host.onStatusChanged(this);
          this.updateTitle();
        },
        unknownSequence: (seq) => this.host.onSequence(this, seq),
        colorScheme: () => this.platform.colorScheme(),
        error: (e) => this.host.log.error(`[engine ${this.number}] ${e.stack ?? e}`)
      });
      this.host.log.info(`Session ${this.number}: libghostty-vt ${this.vt.version}, features ${JSON.stringify(this.vt.features)}`);
      return engine;
    }
    async spawn(cols, rows) {
      let client;
      let plan;
      try {
        client = await this.host.sidecar();
        plan = this.host.planLaunch(this.cwd, this.options);
        this.engine = this.createEngine(cols, rows);
      } catch (e) {
        this.failed(`Could not start the terminal: ${e.message}`);
        return;
      }
      this.cols = cols;
      this.rows = rows;
      this.engine.setMetrics(this.metrics);
      this.engine.resize(cols, rows, this.metrics);
      this.sidecarClient = client;
      this.sessionId = client.allocateId();
      this.cwd = plan.cwd;
      this.host.log.info(`Session ${this.sessionId}: ${plan.shell.command} ${JSON.stringify(plan.shell.args)} in ${plan.cwd} (shell integration ${plan.shellIntegration ? "on" : "off"})`);
      if (this.webviewReady) this.attachWebview();
      if (this.restored) this.notice("Session restarted after reload");
      client.spawnSession(
        this.sessionId,
        {
          command: plan.shell.command,
          args: plan.shell.args,
          env: plan.env,
          cwd: plan.cwd,
          cols,
          rows,
          ...this.pixels(cols, rows),
          window: this.setting("flowControlWindow", 262144),
          replayLimit: this.setting("replayBufferSize", 2 * 1024 * 1024)
        },
        this
      );
      this.spawned = true;
      this.persist();
      if (this.pendingResize) {
        const r = this.pendingResize;
        this.pendingResize = void 0;
        await this.onResize(r.cols, r.rows);
      }
    }
    failed(message) {
      this.exited = true;
      this.host.log.error(message);
      this.post({ type: "exit", message });
      this.resolvePid();
    }
    /** A dim line written into the stream of both engines. */
    notice(text) {
      this.engine?.inject(`\x1B[2m\u2500\u2500\u2500\u2500 ${text} \u2500\u2500\u2500\u2500\x1B[0m\r
`);
    }
    // ---- sidecar -> host ---------------------------------------------------
    onSpawned(pid) {
      this.shellPid = pid ?? void 0;
      this.resolvePid();
    }
    onOutput(data) {
      if (this.claiming) this.claiming.output.push(data);
      else if (this.engine) this.engine.push(data);
      else this.sidecarClient?.ack(this.sessionId, data.length);
    }
    onReplay(data) {
      void data;
    }
    forward(data, fromPty) {
      if (fromPty) {
        this.consumed += data.length;
        this.scheduleCheckpoint();
      }
      const canDraw = this.webviewReady && this.attached && (this.view.visible || this.setting("retainContextWhenHidden", true));
      if (!canDraw) {
        if (fromPty && this.spawned) this.sidecarClient?.ack(this.sessionId, data.length);
        if (this.attached && !this.view.visible) this.detachWebview();
        return;
      }
      if (fromPty) this.inflight += data.length;
      this.view.post({ type: "output", data, ack: fromPty });
    }
    onExit(exit) {
      if (this.claiming) {
        this.claiming.exit = exit;
        return;
      }
      if (this.exited) return;
      this.exited = true;
      this.resolvePid();
      this.endProgress();
      if (exit.code === 0 && !this.killedByUser) {
        this.view.dispose();
        return;
      }
      const why = exit.signal ? `was terminated by signal ${exit.signal}` : exit.code === null ? "stopped" : `exited with code ${exit.code}`;
      const message = `The terminal process ${why}. Press any key to close the tab.`;
      if (this.engine) this.engine.inject(`\r
\x1B[2m${message}\x1B[0m\r
`);
      this.post({ type: "exit", message });
    }
    onError(message) {
      this.host.log.error(`Session ${this.sessionId}: ${message}`);
      if (!this.spawned || /stopped/.test(message)) this.notice(message);
    }
    onProcessInfo(info) {
      this.processName = info.name ?? void 0;
      if (info.busy !== null) this.busy = info.busy;
      this.updateTitle();
      for (const w of this.processWaiters.splice(0)) w();
    }
    // ---- effects -----------------------------------------------------------
    onSemanticPrompt(ev) {
      if (ev.kind === "outputStart" && this.platform.os === "windows") this.busy = true;
      if (ev.kind === "commandEnd") {
        this.lastExitCode = ev.exitCode;
        if (this.platform.os === "windows") this.busy = false;
      }
      if (ev.kind === "promptStart") {
        this.sawPrompt = true;
        if (this.platform.os === "windows") this.busy = false;
        let changed = false;
        for (const [id, r] of this.status) {
          if (r.state === "working" || r.state === "blocked" || r.state === "idle") {
            this.status.delete(id);
            changed = true;
          }
        }
        if (changed) this.host.onStatusChanged(this);
      }
    }
    wantsNotification() {
      const mode2 = this.setting("notifications", "unfocused");
      if (mode2 === "off") return false;
      if (mode2 === "always") return true;
      return !(this.view.active && this.platform.windowFocused());
    }
    notify(title, body) {
      if (!this.wantsNotification()) return;
      const text = [sanitize(title), sanitize(body, 500)].filter(Boolean).join(": ");
      if (!text) return;
      void this.platform.showMessage("info", `${this.title}: ${text}`, {}, { title: "Show Terminal" }).then((c) => {
        if (c) this.view.reveal();
      });
    }
    /**
     * ConEmu's message box, as a VS Code message. Shown even when the tab has
     * focus (the program asked for it explicitly), but not when notifications
     * are off.
     */
    messageBox(text) {
      if (this.setting("notifications", "unfocused") === "off") return;
      const body = sanitize(text, 500);
      if (!body) return;
      void this.platform.showMessage("info", `${this.title}: ${body}`, {}, { title: "Show Terminal" }).then((c) => {
        if (c) this.view.reveal();
      });
    }
    /**
     * Kitty OSC 99. Shown when both the program's occasion and
     * `codeGty.notifications` allow it. VS Code has no click on the message
     * itself, so Show Terminal stands for activating it.
     */
    showKittyNotification(n) {
      if (!this.wantsNotification()) return void 0;
      const focused = this.view.active && this.platform.windowFocused();
      if (n.occasion === "unfocused" && focused) return void 0;
      if (n.occasion === "invisible" && this.view.visible && this.platform.windowFocused()) return void 0;
      const text = [sanitize(n.title), sanitize(n.body, 500)].filter(Boolean).join(": ");
      if (!text) return void 0;
      const items = n.buttons.map((b, i) => ({ title: sanitize(b, 40), index: i + 1 })).filter((b) => b.title);
      items.push({ title: "Show Terminal", index: 0 });
      const message = `${this.title}: ${text}`;
      return this.platform.showMessage(n.urgency === "critical" ? "warning" : "info", message, {}, ...items).then((choice) => {
        if (!choice) return { kind: "closed" };
        return choice.index === 0 ? { kind: "activated" } : { kind: "button", index: choice.index };
      });
    }
    onProgress(state2, percent) {
      if (!this.setting("progress", true)) return;
      if (state2 === "remove") {
        this.endProgress();
        return;
      }
      const message = state2 === "error" ? "failed" : state2 === "pause" ? "paused" : percent >= 0 ? `${percent}%` : "";
      if (!this.progress) {
        const p = this.platform.progress(this.title);
        this.progress = { state: state2, percent, done: () => p.done(), report: (m) => p.report(m) };
      }
      this.progress.state = state2;
      this.progress.percent = percent;
      this.progress.report(message);
      this.updateTitle();
    }
    endProgress() {
      if (!this.progress) return;
      this.progress.done();
      this.progress = void 0;
      this.updateTitle();
    }
    onProgramStatus(r) {
      if (r.state === "clear") {
        for (const id of [...this.status.keys()]) if (!r.id || id === r.id || id.startsWith(`${r.id}/`)) this.status.delete(id);
      } else {
        this.status.set(r.id, { ...r, app: sanitize(r.app, 64), title: sanitize(r.title), message: sanitize(r.message, 300), updated: Date.now() });
        if (this.status.size > 256) {
          const oldest = [...this.status.entries()].sort((a, b) => a[1].updated - b[1].updated)[0];
          this.status.delete(oldest[0]);
        }
        if ((r.state === "blocked" || r.state === "done" || r.state === "error") && this.wantsNotification()) {
          const what = r.state === "blocked" ? "needs you" : r.state === "done" ? "finished" : "failed";
          this.notify(`${r.app || "A program"} ${what}`, r.message);
        }
      }
      this.host.onStatusChanged(this);
    }
    /** `done` and `error` records are kept until the user has seen the terminal. */
    clearSeenStatus() {
      let changed = false;
      for (const [id, r] of this.status) {
        if (r.state === "done" || r.state === "error") {
          this.status.delete(id);
          changed = true;
        }
      }
      if (changed) this.host.onStatusChanged(this);
    }
    /** Called when VS Code's colour theme changes: programs that asked (mode 2031) get a report. */
    colorSchemeChanged(dark) {
      const e = this.engine;
      if (!e || !this.spawned || this.exited) return;
      if (e.term.getMode(Modes.REPORT_COLOR_SCHEME)) this.sidecarClient?.input(this.sessionId, `\x1B[?997;${dark ? 1 : 2}n`);
    }
    // ---- actions -----------------------------------------------------------
    /** Pastes through the host engine, which applies bracketed paste and Kitty paste events. */
    async paste(text) {
      const e = this.engine;
      if (!text || !e || !this.spawned || this.exited) return;
      const warn = this.platform.terminalSetting("enableMultiLinePasteWarning", "auto");
      const confirm = async () => {
        const lines = text.split(/\r?\n/).length;
        const choice = await this.platform.showMessage(
          "warning",
          lines > 1 ? `Paste ${lines} lines into the terminal?` : "The text could run commands in the terminal. Paste it?",
          { modal: true },
          { title: "Paste" }
        );
        return choice?.title === "Paste";
      };
      if (warn === "never" || warn === false) {
        e.paste(text, true);
      } else if ((warn === "always" || warn === true) && isMultiline(text)) {
        if (await confirm()) e.paste(text, true);
      } else if (e.paste(text, false) === "rejected") {
        if (await confirm()) e.paste(text, true);
      }
      this.post({ type: "focus" });
    }
    sendText(text, addNewLine = true) {
      if (!this.spawned || this.exited) return;
      this.sidecarClient?.input(this.sessionId, encoder.encode(addNewLine ? `${text}\r` : text));
    }
    clear() {
      this.engine?.clear();
    }
    /** Recent output as plain text, from the host engine. */
    recentOutput(lines = 500) {
      return Promise.resolve(this.engine?.text(lines) ?? "");
    }
    screenText() {
      return this.engine?.screenText() ?? "";
    }
    lastCommandOutput() {
      return this.engine?.lastCommandOutput();
    }
    rename(name2) {
      this.renamed = name2 || void 0;
      this.updateTitle();
      this.persist();
    }
    /** Asks the sidecar for the current foreground process (fresh, not polled). */
    refreshProcess() {
      if (!this.spawned || this.exited || this.platform.os === "windows") return Promise.resolve();
      return new Promise((resolve) => {
        const timer = setTimeout(resolve, 500);
        this.processWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
        this.sidecarClient?.queryProcess(this.sessionId);
      });
    }
    kill() {
      this.killedByUser = true;
      if (this.spawned && !this.exited) this.sidecarClient?.kill(this.sessionId);
      this.exited = true;
      this.endProgress();
      this.resolvePid();
    }
    updateTitle() {
      this.view.title = this.title;
    }
    persist() {
      const state2 = {
        cwd: this.cwd,
        title: this.title,
        renamed: this.renamed,
        // Lets the restored tab reclaim its session after a reload.
        sessionId: this.spawned && this.sidecarClient?.persistent && !this.exited ? this.sessionId : void 0
      };
      this.post({ type: "persist", state: state2 });
    }
    resolvePid() {
      for (const w of this.pidWaiters.splice(0)) w(this.shellPid);
    }
    disposeEngine() {
      this.engine?.dispose();
      this.engine = void 0;
    }
    async onPanelDisposed() {
      for (const d of this.disposables) d.dispose();
      this.disposables = [];
      this.webviewReady = false;
      this.detachWebview();
      clearTimeout(this.checkpointTimer);
      if (this.sidecarClient?.persistent && !this.exited && this.spawned) {
        await new Promise((r) => setTimeout(r, 250));
        if (this.host.shuttingDown) {
          this.checkpointNow();
          this.sidecarClient.forget(this.sessionId);
          this.disposeEngine();
          this.host.onSessionClosed(this);
          return;
        }
      }
      if (!this.exited && this.spawned) {
        await this.refreshProcess();
        const confirm = this.platform.terminalSetting("confirmOnKill", "editor");
        const ask = confirm === "always" || confirm === "editor";
        const running = this.busy === true || this.busy === void 0 && this.sawPrompt && !(this.engine?.cursorAtPrompt ?? true);
        if (ask && running) {
          const what = this.processName ? `"${this.processName}"` : "A process";
          const choice = await this.platform.showMessage("warning", `${what} is still running in ${this.title}. Terminate it?`, { modal: true }, { title: "Terminate" }, { title: "Keep Running" });
          if (choice?.title !== "Terminate") {
            this.host.reopen(this);
            return;
          }
        }
        this.kill();
      } else if (this.exited && this.spawned && !this.movedAway && this.sidecarClient?.persistent) {
        this.sidecarClient.kill(this.sessionId);
      }
      this.disposeEngine();
      this.status.clear();
      this.host.onSessionClosed(this);
      this.host.onStatusChanged(this);
    }
  };

  // src/protocol.ts
  var PROTOCOL_VERSION = 2;
  var MAX_FRAME = 16 * 1024 * 1024;
  var Kind = {
    HELLO: 1,
    SPAWN: 2,
    INPUT: 3,
    RESIZE: 4,
    OUTPUT: 5,
    ACK: 6,
    KILL: 7,
    EXIT: 8,
    ATTACH: 9,
    REPLAY: 10,
    ERROR: 11,
    SPAWNED: 12,
    QUERY_PROCESS: 13,
    PROCESS_INFO: 14,
    /** Decode an image file or sixel (host to sidecar); see sidecar/src/decode.rs. */
    DECODE: 15,
    /** Reply to DECODE (sidecar to host). */
    DECODED: 16,
    /** Daemon mode: first frame on a connection, carrying the token. */
    AUTH: 17,
    /** List the sessions the sidecar holds; answered with SESSIONS. */
    LIST: 18,
    SESSIONS: 19,
    /** Take a session over; answered with CLAIMED (or ERROR). */
    CLAIM: 20,
    CLAIMED: 21,
    /** The session was claimed by another window. */
    DETACHED: 22,
    /** Engine state at an output position, for restoring the session later. */
    CHECKPOINT: 23
  };
  var encoder2 = new TextEncoder();
  var decoder2 = new TextDecoder();
  function encodeFrame(kind, session, payload = new Uint8Array(0)) {
    const out = new Uint8Array(9 + payload.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, 5 + payload.length, true);
    view.setUint8(4, kind);
    view.setUint32(5, session, true);
    out.set(payload, 9);
    return out;
  }
  function encodeJson(kind, session, value) {
    return encodeFrame(kind, session, encoder2.encode(JSON.stringify(value)));
  }
  function encodeAck(session, bytes) {
    const payload = new Uint8Array(4);
    new DataView(payload.buffer).setUint32(0, bytes >>> 0, true);
    return encodeFrame(Kind.ACK, session, payload);
  }
  function decodeJson(frame) {
    return JSON.parse(decoder2.decode(frame.payload));
  }
  var FrameDecoder = class {
    chunks = [];
    buffered = 0;
    push(chunk) {
      this.chunks.push(chunk);
      this.buffered += chunk.length;
      const frames = [];
      for (; ; ) {
        if (this.buffered < 4) break;
        const head = this.peek(4);
        const len = new DataView(head.buffer, head.byteOffset, 4).getUint32(0, true);
        if (len < 5 || len > MAX_FRAME) {
          throw new Error(`bad frame length ${len}`);
        }
        if (this.buffered < 4 + len) break;
        const body = this.take(4 + len).subarray(4);
        const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
        frames.push({ kind: view.getUint8(0), session: view.getUint32(1, true), payload: body.subarray(5) });
      }
      return frames;
    }
    peek(n) {
      const first = this.chunks[0];
      if (first.length >= n) return first.subarray(0, n);
      return this.concat(n, false);
    }
    take(n) {
      const first = this.chunks[0];
      if (first.length === n) {
        this.chunks.shift();
        this.buffered -= n;
        return first;
      }
      if (first.length > n) {
        this.chunks[0] = first.subarray(n);
        this.buffered -= n;
        return first.slice(0, n);
      }
      return this.concat(n, true);
    }
    concat(n, consume) {
      const out = new Uint8Array(n);
      let off = 0;
      let i = 0;
      while (off < n) {
        const c = this.chunks[i];
        const need = n - off;
        if (c.length <= need) {
          out.set(c, off);
          off += c.length;
          i++;
        } else {
          out.set(c.subarray(0, need), off);
          off += need;
          if (consume) this.chunks[i] = c.subarray(need);
        }
      }
      if (consume) {
        this.chunks.splice(0, i);
        this.buffered -= n;
      }
      return out;
    }
  };

  // src/core/sidecarClient.ts
  var encoder3 = new TextEncoder();
  var SidecarClient = class {
    constructor(connector, options = {}) {
      this.connector = connector;
      this.options = options;
      this.hello = new Promise((resolve, reject) => {
        this.resolveHello = resolve;
        this.rejectHello = reject;
      });
      this.hello.catch(() => void 0);
    }
    transport;
    lists = [];
    claims = /* @__PURE__ */ new Map();
    decoder = new FrameDecoder();
    listeners = /* @__PURE__ */ new Map();
    dead = false;
    hello;
    resolveHello;
    rejectHello;
    stderrTail = "";
    nextDecode = 1;
    decodes = /* @__PURE__ */ new Map();
    /** Whether sessions outlive this client (daemon mode). */
    get persistent() {
      return this.connector.persistent;
    }
    /** Connects and resolves with the sidecar's hello frame. */
    start(timeoutMs = 1e4) {
      if (this.transport || this.starting) return this.hello;
      this.starting = true;
      const timer = setTimeout(() => this.die("sidecar did not say hello in time"), timeoutMs);
      void this.hello.finally(() => clearTimeout(timer)).catch(() => void 0);
      const events = {
        data: (chunk) => this.onData(chunk),
        closed: (reason) => this.die(reason),
        log: (text) => {
          this.stderrTail = (this.stderrTail + text).slice(-4e3);
          for (const line2 of text.split(/\r?\n/)) if (line2) this.options.log?.(line2);
        }
      };
      Promise.resolve().then(() => this.connector.connect(events)).then(
        (t) => {
          if (this.dead) t.close();
          else this.transport = t;
        },
        (e) => this.die(e.message)
      );
      return this.hello;
    }
    get isDead() {
      return this.dead;
    }
    starting = false;
    /** A new session id. Random, because several windows share a daemon. */
    allocateId() {
      const r = new Uint32Array(1);
      globalThis.crypto.getRandomValues(r);
      return r[0] % 2147483646 + 1;
    }
    spawnSession(id, req, listener) {
      this.listeners.set(id, listener);
      this.send(encodeJson(Kind.SPAWN, id, req));
    }
    input(id, data) {
      const bytes = typeof data === "string" ? encoder3.encode(data) : data;
      const max = 1024 * 1024;
      for (let off = 0; off < bytes.length; off += max) {
        this.send(encodeFrame(Kind.INPUT, id, bytes.subarray(off, off + max)));
      }
    }
    /** `width` and `height` are the text area in pixels (0 when unknown), for TIOCGWINSZ. */
    resize(id, cols, rows, width = 0, height = 0) {
      this.send(encodeJson(Kind.RESIZE, id, { cols, rows, width, height }));
    }
    ack(id, bytes) {
      if (bytes > 0) this.send(encodeAck(id, bytes));
    }
    attach(id) {
      this.send(encodeFrame(Kind.ATTACH, id));
    }
    /**
     * Decodes an image in the sidecar (its own thread, with size limits).
     * Resolves undefined on any failure or after `timeoutMs`.
     */
    decode(session, req, timeoutMs = 15e3) {
      if (this.dead || req.data.length + 64 > MAX_FRAME) return Promise.resolve(void 0);
      const id = this.nextDecode++;
      const head = new Uint8Array(10);
      const dv = new DataView(head.buffer);
      dv.setUint32(0, id, true);
      head[4] = req.kind === "sixel" ? 1 : 0;
      head[5] = req.transparent ? 1 : 0;
      const bg = req.background ?? 0;
      head.set([bg >> 16 & 255, bg >> 8 & 255, bg & 255, 255], 6);
      const payload = new Uint8Array(head.length + req.data.length);
      payload.set(head);
      payload.set(req.data, head.length);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.decodes.delete(id);
          resolve(void 0);
        }, timeoutMs);
        this.decodes.set(id, { resolve, timer });
        this.send(encodeFrame(Kind.DECODE, session, payload));
      });
    }
    onDecoded(p) {
      const dv = new DataView(p.buffer, p.byteOffset, p.byteLength);
      if (p.length < 5) return;
      const pending = this.decodes.get(dv.getUint32(0, true));
      if (!pending) return;
      this.decodes.delete(dv.getUint32(0, true));
      clearTimeout(pending.timer);
      if (p[4] !== 0 || p.length < 17) {
        this.options.log?.(`image decode failed: ${new TextDecoder().decode(p.subarray(5))}`);
        pending.resolve(void 0);
        return;
      }
      const width = dv.getUint32(5, true);
      const height = dv.getUint32(9, true);
      const n = dv.getUint32(13, true);
      const frames = [];
      let off = 17;
      for (let i = 0; i < n && off + 8 <= p.length; i++) {
        const delayMs = dv.getUint32(off, true);
        const len = dv.getUint32(off + 4, true);
        frames.push({ delayMs, zrgba: p.slice(off + 8, off + 8 + len) });
        off += 8 + len;
      }
      pending.resolve(frames.length ? { width, height, frames } : void 0);
    }
    /** Every session the sidecar holds. */
    list(timeoutMs = 5e3) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve([]), timeoutMs);
        this.lists.push((l) => {
          clearTimeout(timer);
          resolve(l);
        });
        this.send(encodeFrame(Kind.LIST, 0));
      });
    }
    /**
     * Takes a session over (from no one, or from another window). Its output
     * then comes to `listener`. Resolves undefined if there is no such session.
     */
    claim(id, listener, timeoutMs = 15e3) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.claims.delete(id);
          resolve(void 0);
        }, timeoutMs);
        this.claims.set(id, {
          listener,
          resolve: (c) => {
            clearTimeout(timer);
            resolve(c);
          }
        });
        this.send(encodeFrame(Kind.CLAIM, id));
      });
    }
    /**
     * The engine state at `position` bytes of output since this client got the
     * session, so the session can be restored exactly if this window goes away.
     */
    checkpoint(id, position, meta, snapshot) {
      const m = encoder3.encode(JSON.stringify(meta));
      const payload = new Uint8Array(12 + m.length + snapshot.length);
      const dv = new DataView(payload.buffer);
      dv.setBigUint64(0, BigInt(position), true);
      dv.setUint32(8, m.length, true);
      payload.set(m, 12);
      payload.set(snapshot, 12 + m.length);
      if (payload.length + 16 <= MAX_FRAME) this.send(encodeFrame(Kind.CHECKPOINT, id, payload));
    }
    /** Stops receiving a session's output without ending it (daemon mode). */
    forget(id) {
      this.listeners.delete(id);
    }
    queryProcess(id) {
      this.send(encodeFrame(Kind.QUERY_PROCESS, id));
    }
    kill(id) {
      this.send(encodeFrame(Kind.KILL, id));
      this.listeners.delete(id);
    }
    dispose() {
      if (!this.transport || this.dead) {
        this.dead = true;
        return;
      }
      this.dead = true;
      this.transport.close();
    }
    send(bytes) {
      if (!this.dead) this.transport?.send(bytes);
    }
    onData(chunk) {
      let frames;
      try {
        frames = this.decoder.push(chunk);
      } catch (e) {
        this.die(`protocol error: ${e.message}`);
        this.transport?.destroy();
        return;
      }
      for (const f of frames) this.dispatch(f);
    }
    dispatch(f) {
      if (f.kind === Kind.HELLO) {
        const hello = decodeJson(f);
        if (hello.protocol !== PROTOCOL_VERSION) {
          this.rejectHello(new Error(`sidecar speaks protocol ${hello.protocol}, expected ${PROTOCOL_VERSION}`));
          this.dispose();
          return;
        }
        this.resolveHello(hello);
        return;
      }
      if (f.kind === Kind.DECODED) {
        this.onDecoded(f.payload);
        return;
      }
      if (f.kind === Kind.SESSIONS) {
        this.lists.shift()?.(decodeJson(f));
        return;
      }
      const claim = this.claims.get(f.session);
      if (claim && (f.kind === Kind.CLAIMED || f.kind === Kind.ERROR)) {
        this.claims.delete(f.session);
        if (f.kind === Kind.ERROR) {
          claim.resolve(void 0);
          return;
        }
        const dv = new DataView(f.payload.buffer, f.payload.byteOffset, f.payload.byteLength);
        const len = dv.getUint32(0, true);
        const head = JSON.parse(new TextDecoder().decode(f.payload.subarray(4, 4 + len)));
        this.listeners.set(f.session, claim.listener);
        claim.resolve({ ...head, data: f.payload.slice(4 + len) });
        return;
      }
      const l = this.listeners.get(f.session);
      if (!l) {
        if (f.kind === Kind.ERROR) this.options.log?.(`sidecar error (session ${f.session}): ${decodeJson(f).message}`);
        return;
      }
      switch (f.kind) {
        case Kind.SPAWNED:
          l.onSpawned?.(decodeJson(f).pid);
          break;
        case Kind.OUTPUT:
          l.onOutput(f.payload);
          break;
        case Kind.REPLAY:
          l.onReplay(f.payload.subarray(1), f.payload[0] === 1);
          break;
        case Kind.EXIT:
          l.onExit(decodeJson(f));
          break;
        case Kind.ERROR:
          l.onError(decodeJson(f).message);
          break;
        case Kind.PROCESS_INFO:
          l.onProcessInfo?.(decodeJson(f));
          break;
        case Kind.DETACHED:
          this.listeners.delete(f.session);
          l.onDetached?.(decodeJson(f).reason);
          break;
        default:
          this.options.log?.(`unexpected frame kind ${f.kind}`);
      }
    }
    die(reason) {
      if (this.dead && !this.transport) return;
      const wasDead = this.dead;
      this.dead = true;
      const detail = this.stderrTail.trim() ? `${reason}
${this.stderrTail.trim()}` : reason;
      this.rejectHello(new Error(detail));
      if (wasDead) return;
      for (const [, l] of this.listeners) {
        l.onError(`The terminal backend stopped: ${reason}`);
        l.onExit({ code: null, signal: null });
      }
      this.listeners.clear();
      for (const [, d] of this.decodes) {
        clearTimeout(d.timer);
        d.resolve(void 0);
      }
      this.decodes.clear();
      for (const [, c] of this.claims) c.resolve(void 0);
      this.claims.clear();
      for (const l of this.lists.splice(0)) l([]);
      this.options.onDied?.(detail);
    }
  };

  // src/env.ts
  function resolveVariables(value, ctx) {
    return value.replace(/\$\{([^}]+)\}/g, (match, name2) => {
      if (name2.startsWith("env:")) return lookup2(ctx.env, name2.slice(4), ctx.win ?? false) ?? "";
      switch (name2) {
        case "workspaceFolder":
          return ctx.workspaceFolder ?? match;
        case "workspaceFolderBasename":
          return ctx.workspaceFolder ? basename(ctx.workspaceFolder) : match;
        case "userHome":
          return ctx.userHome;
        case "cwd":
          return ctx.cwd ?? match;
        case "pathSeparator":
        case "/":
          return ctx.pathSeparator;
        default:
          return match;
      }
    });
  }
  function basename(p) {
    const parts = p.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] ?? p;
  }
  var STRIP_EXACT = /* @__PURE__ */ new Set([
    "ELECTRON_RUN_AS_NODE",
    "ELECTRON_NO_ATTACH_CONSOLE",
    "ELECTRON_ENABLE_STACK_DUMPING",
    "ELECTRON_ENABLE_LOGGING",
    "APPLICATION_INSIGHTS_NO_DIAGNOSTIC_CHANNEL",
    "GOOGLE_API_KEY",
    "CHROME_CRASHPAD_PIPE_NAME"
  ]);
  var KEEP_VSCODE = [/^VSCODE_IPC_HOOK_CLI$/, /^VSCODE_GIT_/, /^VSCODE_SHELL_LOGIN$/];
  function sanitizeHostEnv(env) {
    const out = {};
    for (const [k, v] of Object.entries(env)) {
      if (v === void 0) continue;
      if (STRIP_EXACT.has(k)) continue;
      if (k.startsWith("VSCODE_") && !KEEP_VSCODE.some((re) => re.test(k))) continue;
      out[k] = v;
    }
    return out;
  }
  var MINIMAL_KEYS = ["HOME", "USER", "LOGNAME", "SHELL", "PATH", "TMPDIR", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "SSH_AUTH_SOCK", "VSCODE_IPC_HOOK_CLI"];
  function buildEnvironment(input) {
    const win = input.platform === "win32";
    const sanitized = sanitizeHostEnv(input.hostEnv);
    let env;
    if (!win && !input.inheritEnv) {
      env = {};
      for (const k of MINIMAL_KEYS) if (sanitized[k] !== void 0) env[k] = sanitized[k];
    } else {
      env = sanitized;
    }
    set(env, "TERM", input.term, win);
    set(env, "COLORTERM", "truecolor", win);
    set(env, "TERM_PROGRAM", "vscode", win);
    set(env, "TERM_PROGRAM_VERSION", input.vscodeVersion, win);
    set(env, "CODE_GTY", "1", win);
    if (!win && shouldSetLocale(env, input.detectLocale)) {
      set(env, "LANG", localeFor(input.uiLanguage), win);
    }
    for (const patch of input.patches) applyPatch(env, patch, input.vars, win);
    return env;
  }
  function shouldSetLocale(env, mode2) {
    if (mode2 === "off") return false;
    if (mode2 === "on") return true;
    return !env.LANG && !env.LC_ALL && !env.LC_CTYPE;
  }
  function localeFor(language) {
    const [lang, region] = language.split(/[-_]/);
    const l = (lang || "en").toLowerCase();
    const r = region ? region.toUpperCase() : l === "en" ? "US" : l.toUpperCase();
    return `${l}_${r}.UTF-8`;
  }
  function applyPatch(env, patch, vars, win) {
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) {
        remove(env, k, win);
      } else if (typeof v === "string") {
        set(env, k, resolveVariables(v, { ...vars, env, win }), win);
      }
    }
  }
  function keyFor(env, key2, win) {
    if (!win) return key2;
    const lower = key2.toLowerCase();
    return Object.keys(env).find((k) => k.toLowerCase() === lower) ?? key2;
  }
  function lookup2(env, key2, win) {
    const exact = env[key2];
    if (exact !== void 0 || !win) return exact;
    const lower = key2.toLowerCase();
    const k = Object.keys(env).find((x) => x.toLowerCase() === lower);
    return k === void 0 ? void 0 : env[k];
  }
  function set(env, key2, value, win) {
    env[keyFor(env, key2, win)] = value;
  }
  function remove(env, key2, win) {
    delete env[keyFor(env, key2, win)];
  }

  // native/path.ts
  function make(sep2) {
    const split = sep2 === "/" ? /\/+/ : /[\\/]+/;
    return {
      sep: sep2,
      join: (...parts) => parts.filter((p) => p !== "").join(sep2).replace(sep2 === "/" ? /\/+/g : /[\\/]+/g, sep2),
      basename: (p) => p.split(split).filter(Boolean).pop() ?? "",
      dirname: (p) => {
        const parts = p.split(split);
        parts.pop();
        return parts.join(sep2) || (p.startsWith(sep2) ? sep2 : ".");
      },
      isAbsolute: (p) => sep2 === "/" ? p.startsWith("/") : /^([A-Za-z]:)?[\\/]/.test(p)
    };
  }
  var posix = make("/");
  var win32 = make("\\");
  var native = globalThis.navigator?.platform?.startsWith("Win") ? win32 : posix;
  var { sep, join, basename: basename2, dirname, isAbsolute } = native;

  // src/shellIntegration.ts
  function shellKind(command) {
    const base = (command.split(/[\\/]/).pop() ?? "").toLowerCase().replace(/\.exe$/, "");
    if (base === "bash") return "bash";
    if (base === "zsh") return "zsh";
    if (base === "fish") return "fish";
    if (base === "pwsh" || base === "powershell") return "pwsh";
    return void 0;
  }
  var LOGIN = /* @__PURE__ */ new Set(["-l", "--login"]);
  var BASH_OK = /* @__PURE__ */ new Set(["-l", "--login", "-i"]);
  var PWSH_OK = /* @__PURE__ */ new Set(["-l", "-login", "-nologo", "-noprofile"]);
  function injectShellIntegration(command, args, scriptsDir, env, platform) {
    const kind = shellKind(command);
    const p = platform === "win32" ? win32 : posix;
    switch (kind) {
      case "bash": {
        if (platform === "win32") return void 0;
        if (!args.every((a) => BASH_OK.has(a))) return void 0;
        const login = args.some((a) => LOGIN.has(a));
        return {
          args: ["--init-file", p.join(scriptsDir, "bash", "gty.bash")],
          env: { GTY_SHELL_INTEGRATION: "1", ...login ? { GTY_BASH_LOGIN: "1" } : {} }
        };
      }
      case "zsh": {
        if (!args.every((a) => a === "-l" || a === "--login" || a === "-i")) return void 0;
        const userZdotdir = env.ZDOTDIR ?? env.HOME ?? "";
        return {
          args: args.includes("-i") ? args : [...args, "-i"],
          env: { GTY_SHELL_INTEGRATION: "1", ZDOTDIR: p.join(scriptsDir, "zsh"), GTY_USER_ZDOTDIR: userZdotdir }
        };
      }
      case "fish":
        return {
          args: [...args, "--init-command", `source ${quoteFish(p.join(scriptsDir, "fish", "gty.fish"))}`],
          env: { GTY_SHELL_INTEGRATION: "1" }
        };
      case "pwsh": {
        if (!args.every((a) => PWSH_OK.has(a.toLowerCase()))) return void 0;
        const script = p.join(scriptsDir, "pwsh", "gty.ps1");
        const kept = args.filter((a) => a.toLowerCase() !== "-l" && a.toLowerCase() !== "-login");
        const loginArg = args.some((a) => ["-l", "-login"].includes(a.toLowerCase())) && command.toLowerCase().includes("pwsh") ? ["-Login"] : [];
        return {
          args: [...loginArg, ...kept, "-NoExit", "-Command", `. '${script.replace(/'/g, "''")}'`],
          env: { GTY_SHELL_INTEGRATION: "1" }
        };
      }
      default:
        return void 0;
    }
  }
  function quoteFish(s) {
    return `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  }

  // native/launch.ts
  function planLaunch(boot2, cwd, opts) {
    const s = (key2) => boot2.settings[key2];
    const osKey = boot2.os === "mac" ? "osx" : boot2.os;
    let shell = { command: opts.shellPath ?? boot2.shell, args: opts.shellArgs ?? [] };
    const dir = cwd || boot2.home;
    const env = buildEnvironment({
      hostEnv: boot2.env,
      platform: boot2.nodePlatform,
      inheritEnv: s("terminal.integrated.inheritEnv") ?? true,
      term: s("codeGty.term") ?? "xterm-256color",
      vscodeVersion: boot2.version,
      detectLocale: s("terminal.integrated.detectLocale") ?? "auto",
      uiLanguage: navigator.language.split("-")[0] || "en",
      patches: [s(`terminal.integrated.env.${osKey}`) ?? {}, s("codeGty.env") ?? {}, opts.env ?? {}],
      vars: { workspaceFolder: void 0, userHome: boot2.home, pathSeparator: boot2.os === "windows" ? "\\" : "/", cwd: dir }
    });
    env.TERM_PROGRAM = "code-gty";
    env.TERM_PROGRAM_VERSION = boot2.version;
    let shellIntegration = false;
    if ((s("terminal.integrated.shellIntegration.enabled") ?? true) && !opts.shellPath) {
      const inj = injectShellIntegration(shell.command, shell.args, boot2.shellIntegrationDir, env, boot2.nodePlatform);
      if (inj) {
        shell = { ...shell, args: inj.args };
        Object.assign(env, inj.env);
        shellIntegration = true;
      }
    }
    return { shell, env, cwd: dir, shellIntegration };
  }

  // native/ui.ts
  var host;
  function toastHost() {
    if (!host) {
      host = document.createElement("div");
      host.className = "gty-toasts";
      document.body.appendChild(host);
    }
    return host;
  }
  function showMessage(level, text, modal, items) {
    return new Promise((resolve) => {
      const box = document.createElement("div");
      box.className = `gty-message gty-${level}${modal ? " gty-modal" : ""}`;
      box.setAttribute("role", modal ? "alertdialog" : "status");
      const p = document.createElement("div");
      p.className = "gty-message-text";
      p.textContent = text;
      box.appendChild(p);
      const buttons = document.createElement("div");
      buttons.className = "gty-message-buttons";
      let overlay;
      const finish2 = (v) => {
        clearTimeout(timer);
        box.remove();
        overlay?.remove();
        document.removeEventListener("keydown", onKey, true);
        resolve(v);
      };
      for (const item of items) {
        const b = document.createElement("button");
        b.textContent = item.title;
        b.onclick = () => finish2(item);
        buttons.appendChild(b);
      }
      const close = document.createElement("button");
      close.className = "gty-message-close";
      close.textContent = modal ? "Cancel" : "\xD7";
      close.title = modal ? "Cancel" : "Dismiss";
      close.onclick = () => finish2(void 0);
      buttons.appendChild(close);
      box.appendChild(buttons);
      const onKey = (e) => {
        if (modal && e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          finish2(void 0);
        }
      };
      let timer;
      if (modal) {
        overlay = document.createElement("div");
        overlay.className = "gty-overlay";
        overlay.appendChild(box);
        document.body.appendChild(overlay);
        document.addEventListener("keydown", onKey, true);
        buttons.querySelector("button")?.focus();
      } else {
        toastHost().appendChild(box);
        if (!items.length) timer = setTimeout(() => finish2(void 0), 1e4);
      }
    });
  }

  // native/platform.ts
  function nativePlatform(boot2) {
    const read = (section2, key2) => boot2.settings[`${section2}.${key2}`];
    const log2 = (level) => (message) => {
      console[level](message);
      send({ type: "log", level, message });
    };
    return {
      os: boot2.os,
      setting: (key2, fallback) => read("codeGty", key2) ?? fallback,
      terminalSetting: (key2, fallback) => read("terminal.integrated", key2) ?? fallback,
      webviewConfig: () => buildWebviewConfig(read, boot2.os),
      workspaceName: void 0,
      log: { info: log2("info"), warn: log2("warn"), error: log2("error") },
      clipboard: {
        readText: async () => await request({ type: "clipboardRead" }) ?? "",
        writeText: async (text) => send({ type: "clipboardWrite", text })
      },
      windowFocused: () => document.hasFocus(),
      colorScheme: () => matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark",
      showMessage: (level, text, options, ...items) => {
        if (!options.modal && !document.hasFocus()) send({ type: "notify", title: "Ghostty", body: text });
        return showMessage(level, text, !!options.modal, items);
      },
      // The tab title already shows progress; the window has no status bar.
      progress: () => ({ report: () => void 0, done: () => void 0 }),
      openLink: async (kind, text) => {
        if (kind === "url" && /^https?:\/\//i.test(text)) send({ type: "open", url: text });
      }
    };
  }

  // native/view.ts
  var WindowView = class {
    titleText = "";
    disposeHandlers = /* @__PURE__ */ new Set();
    get active() {
      return document.hasFocus();
    }
    get visible() {
      return document.visibilityState === "visible";
    }
    get title() {
      return this.titleText;
    }
    set title(t) {
      if (t === this.titleText) return;
      this.titleText = t;
      document.title = t || "Ghostty";
      send({ type: "title", title: t });
    }
    post(msg) {
      postToPage(msg);
    }
    reveal() {
      window.focus();
      postToPage({ type: "focus" });
    }
    /** Closing the window's only tab: the host decides whether the app ends. */
    dispose() {
      const handlers = [...this.disposeHandlers];
      this.disposeHandlers.clear();
      for (const fn of handlers) fn();
    }
    onMessage(fn) {
      return onPageMessage(fn);
    }
    onViewState(fn) {
      const update = () => fn({ active: this.active, visible: this.visible });
      window.addEventListener("focus", update);
      window.addEventListener("blur", update);
      document.addEventListener("visibilitychange", update);
      return {
        dispose: () => {
          window.removeEventListener("focus", update);
          window.removeEventListener("blur", update);
          document.removeEventListener("visibilitychange", update);
        }
      };
    }
    onDispose(fn) {
      this.disposeHandlers.add(fn);
      return { dispose: () => this.disposeHandlers.delete(fn) };
    }
  };

  // native/ws.ts
  function wsConnector(url) {
    return {
      persistent: true,
      connect(events) {
        return new Promise((resolve, reject) => {
          const ws = new WebSocket(url);
          ws.binaryType = "arraybuffer";
          let open = false;
          ws.onopen = () => {
            open = true;
            resolve({
              send: (bytes) => {
                if (ws.readyState === WebSocket.OPEN) ws.send(bytes);
              },
              close: () => ws.close(),
              destroy: () => ws.close()
            });
          };
          ws.onmessage = (ev) => events.data(new Uint8Array(ev.data));
          ws.onerror = () => {
            if (!open) reject(new Error("could not reach the sidecar bridge"));
          };
          ws.onclose = (ev) => events.closed(`sidecar bridge closed (${ev.code})`);
        });
      }
    };
  }

  // native/host.ts
  var NativeHost = class {
    constructor(module) {
      this.module = module;
    }
    platform = nativePlatform(boot);
    extensionVersion = boot.version;
    log = this.platform.log;
    shuttingDown = false;
    client;
    sessions = /* @__PURE__ */ new Set();
    async sidecar() {
      if (this.client && !this.client.isDead) return this.client;
      const client = new SidecarClient(wsConnector(boot.ws), {
        log: (line2) => this.log.info(line2),
        onDied: (reason) => this.log.error(`Sidecar connection lost: ${reason}`)
      });
      const hello = await client.start();
      this.log.info(`Sidecar daemon: pid ${hello.pid}, build ${hello.build}, ${hello.os}`);
      this.client = client;
      return client;
    }
    vtModule() {
      return this.module;
    }
    planLaunch(cwd, opts) {
      return planLaunch(boot, cwd, opts);
    }
    open(view) {
      const claim = (boot.mode === "browser" ? savedState()?.sessionId : void 0) ?? boot.attach ?? void 0;
      const s = new TerminalSession(this, view, this.sessions.size + 1, claim ? { claim } : {}, !!claim);
      this.sessions.add(s);
      return s;
    }
    onSessionFocused() {
    }
    onSequence() {
    }
    onStatusChanged() {
    }
    onSessionClosed(s) {
      this.sessions.delete(s);
      if (!this.sessions.size) {
        send({ type: "quit" });
        if (boot.mode === "browser") {
          setTimeout(() => window.close(), 100);
          setTimeout(() => {
            document.title = "Ghostty (ended)";
            document.body.textContent = "The shell has ended. You can close this window.";
          }, 600);
        }
      }
    }
    /** "Keep Running" after closing: the window stays, with the same session. */
    reopen(s) {
      s.bindView(s.view);
      s.pushConfig();
    }
  };
  async function startApp() {
    await loadBoot();
    connect();
    const wasm = document.body.dataset.wasm;
    const module = await WebAssembly.compileStreaming(fetch(wasm)).catch(async () => WebAssembly.compile(await (await fetch(wasm)).arrayBuffer()));
    const host2 = new NativeHost(module);
    const view = new WindowView();
    host2.open(view);
    onClose(() => view.dispose());
  }

  // native/app.ts
  void startApp().catch((e) => {
    document.body.textContent = `code-gty could not start: ${e.message}`;
  });
})();
//# sourceMappingURL=app.js.map
