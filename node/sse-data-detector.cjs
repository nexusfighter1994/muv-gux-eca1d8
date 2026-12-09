'use strict';
// Allocation-free "does this chunk carry data?" check for LLM streams (2026-11-30).
//
// What happened: the API main thread spent about a quarter of its time in garbage collection (one full
// collection every 7 s, event loop two seconds behind on average; on 30.11. 15:04:50Z the main loop was blocked
// for 89.6 s and docker reported unhealthy). A 28-s allocation sample showed 157 MB of new memory per second,
// 44 % of it from one small function: the check the stream reader runs on every chunk of every LLM answer to see
// whether the chunk carries real "data:" content (only that resets the reader's idle timeout). The app's version
// walks the chunk with a string iterator (a new one-character string per character) and builds the field name
// by string concatenation.
//
// What this does: the same state machine on character codes, without creating a single string. The result for
// every chunk, and the state carried from chunk to chunk, are identical (tests compare it with the app's own
// code on random streams). If creating it fails for any reason, the app's function is used.

const VERSION = 1;
const DATA = [100, 97, 116, 97, 58]; // "data:"

// ECMAScript \s: TAB LF VT FF CR, space, NBSP, U+1680, U+2000-U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, BOM.
function isSpace(code) {
  if (code > 32 && code < 127) return false;
  if (code === 32 || (code >= 9 && code <= 13)) return true;
  if (code < 160) return false;
  return code === 160 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029
    || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
}

function createDataDetector() {
  let matched = 0; // characters of "data:" matched so far on the current line
  let state = 0;   // 0 = reading the field name, 1 = inside a data field, 2 = another field or a comment
  return function chunkHasData(chunk) {
    const text = typeof chunk === 'string' ? chunk : String(chunk || '');
    let seen = false;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code === 10 || code === 13) { matched = 0; state = 0; continue; }
      if (state === 1) { if (!seen && !isSpace(code)) seen = true; continue; }
      if (state === 0) {
        if (code === DATA[matched]) { matched += 1; if (matched === 5) state = 1; } else state = 2;
      }
    }
    return seen;
  };
}

// Wraps the app's factory: every new stream gets the fast detector; the app's own one if that ever fails.
function wrapFactory(original, stats = null) {
  if (typeof original !== 'function') throw new TypeError('detector factory expected');
  if (original.__vfSseDataDetector) return original;
  const st = stats || { version: VERSION, created: 0, fallbacks: 0 };
  const wrapped = function createFastDetector() {
    try { const detector = createDataDetector(); st.created += 1; return detector; } catch { st.fallbacks += 1; return original(); }
  };
  wrapped.__vfSseDataDetector = true;
  wrapped.__vfOriginal = original;
  wrapped.stats = st;
  return wrapped;
}

module.exports = { VERSION, isSpace, createDataDetector, wrapFactory };
