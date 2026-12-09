'use strict';
// STT single-letter glitch retry (2026-12-05). Owner: "Ja mach so" to "Wenn die Spracherkennung Einzelbuchstaben
// liefert, transkribiert die App das Audio einmal neu, statt das Video scheitern zu lassen."
//
// The voiceover transcription (provider ai33pro = OpenSpeaker, Scribe v2 upstream) now and then returns one entry per
// LETTER for a stretch of the audio ("n E i n Z u f a l ..."). The app's per-clip check (b1e) only looks at time
// coverage, so the clip passes; later the script coverage check counts those minutes as unspoken (81-84 % < 85 %),
// fails the tts step and regenerates the whole voiceover on every retry (cases 26.11., 01.12., 05.12. twice).
// The app's own alignment repair re-transcribes with skipAi33pro (next STT provider) and that came back clean.
//
// This wraps the bundle's per-clip transcription (nHt in 2026.11.27.14; stt-glitch-retry-install.py finds it by
// fingerprint). When a clip comes back with a glitch window (a 60-s window with >= 250 entries of which >= 50 % are a
// single character), the clip is transcribed once more with skipAi33pro. The new transcript replaces the old one only
// when it has words and no glitch window; otherwise the app goes on with its own result, exactly as before.
// Character-based languages (Japanese, Chinese, Thai ...) are skipped: one character per entry is normal there.
// Knob /data/runtime/vf-stt-glitch-retry.json {enabled, windowSec, minEntries, minSingleShare}, read per clip.
const fs = require('node:fs');

const VERSION = 1;
const KNOB = '/data/runtime/vf-stt-glitch-retry.json';
// maxOverallSingleShare 1 = off: real glitched clips reach 0.89 single characters overall (scan of 2,110 stored clips,
// 05.12.), so character-based languages are left out by language name instead.
const DEFAULTS = Object.freeze({ enabled: true, windowSec: 60, minEntries: 250, minSingleShare: 0.5, maxOverallSingleShare: 1 });
const CHAR_LANGUAGE = /^(ja|jp|zh|cmn|yue|th|lo|km|my|bo)([-_].*)?$|japan|chinese|mandarin|cantonese|thai|lao|khmer|burmese|myanmar|tibetan/i;

function readKnob(file = KNOB) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) };
  } catch {
    return { ...DEFAULTS };
  }
}

function isCharLanguage(language) {
  return CHAR_LANGUAGE.test(String(language ?? '').trim());
}

function tokenOf(word) {
  return String(word?.word ?? word?.text ?? '');
}

// Letters and digits only; punctuation, symbols and spaces do not count.
function letters(token) {
  return String(token).normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, '');
}

function newStats() {
  return { clips: 0, checked: 0, skippedLanguage: 0, detected: 0, retried: 0, replaced: 0, kept: 0, retryFailed: 0, errors: 0, last: null };
}

// Glitch windows of one transcript: buckets of windowSec by word start time.
function detect(result, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const words = Array.isArray(result?.words) ? result.words : [];
  const buckets = new Map();
  let total = 0;
  let single = 0;
  for (const w of words) {
    const l = letters(tokenOf(w));
    if (!l) continue;
    const start = Number(w?.start ?? w?.start_time);
    if (!Number.isFinite(start)) continue;
    const key = Math.floor(Math.max(0, start) / o.windowSec);
    const b = buckets.get(key) || { entries: 0, single: 0 };
    b.entries += 1;
    total += 1;
    if ([...l].length === 1) {
      b.single += 1;
      single += 1;
    }
    buckets.set(key, b);
  }
  const overall = total > 0 ? single / total : 0;
  const windows = [];
  for (const [key, b] of [...buckets.entries()].sort((a, c) => a[0] - c[0])) {
    if (b.entries >= o.minEntries && b.single / b.entries >= o.minSingleShare) {
      windows.push({ startSec: key * o.windowSec, entries: b.entries, single: b.single });
    }
  }
  // Optional guard (knob): a transcript that is almost all single characters may be a character-based script.
  const glitch = windows.length > 0 && overall <= o.maxOverallSingleShare;
  return { glitch, windows, entries: total, single, singleShare: Math.round(overall * 1000) / 1000 };
}

function usable(result) {
  return !!result && Array.isArray(result.words) && result.words.some(w => letters(tokenOf(w)) && Number(w?.end) > Number(w?.start));
}

// original: the bundle's per-clip transcription, async ({providers, clip, language, jobId, skipAi33pro, ...}).
function wrapClipTranscribe(original, { stats = newStats(), log = () => {}, knob = readKnob } = {}) {
  if (typeof original !== 'function') throw new Error('stt glitch retry: original is not a function');
  if (original.__vfSttGlitchRetry) return original;
  async function sttGlitchRetry(args) {
    const result = await original.apply(this, arguments);
    try {
      stats.clips += 1;
      const cfg = knob();
      if (!cfg.enabled || !args || args.skipAi33pro) return result;
      if (isCharLanguage(args.language)) {
        stats.skippedLanguage += 1;
        return result;
      }
      stats.checked += 1;
      const first = detect(result, cfg);
      if (!first.glitch) return result;
      stats.detected += 1;
      const where = first.windows.map(w => `${Math.round(w.startSec)}s:${w.single}/${w.entries}`).join(' ');
      const clipNo = Number(args.clip?.index ?? 0) + 1;
      const offset = Number(args.clip?.startTime ?? 0);
      const base = { jobId: args.jobId ?? null, clip: clipNo, clipStartSec: offset, windows: where, singleShare: first.singleShare };
      stats.last = { at: new Date().toISOString(), ...base, outcome: 'retrying' };
      log('warn', base, 'stt: transcript came back as single letters - transcribing this clip once more with the next provider');
      let second;
      try {
        stats.retried += 1;
        second = await original.call(this, { ...args, skipAi33pro: true });
      } catch (err) {
        stats.retryFailed += 1;
        stats.last = { ...stats.last, outcome: 'retry failed', error: String(err?.message || err).slice(0, 200) };
        log('warn', { ...base, error: String(err?.message || err).slice(0, 200) }, 'stt: single-letter retry failed - keeping the first transcript');
        return result;
      }
      const again = detect(second, cfg);
      if (!usable(second) || again.glitch) {
        stats.kept += 1;
        stats.last = { ...stats.last, outcome: 'kept first', secondSingleShare: again.singleShare, secondEntries: again.entries };
        log('warn', { ...base, secondSingleShare: again.singleShare }, 'stt: single-letter retry was not better - keeping the first transcript');
        return result;
      }
      stats.replaced += 1;
      stats.last = { ...stats.last, outcome: 'replaced', secondSingleShare: again.singleShare, secondEntries: again.entries, firstEntries: first.entries };
      log('info', { ...base, firstEntries: first.entries, secondEntries: again.entries }, 'stt: single-letter clip re-transcribed - using the new transcript');
      return second;
    } catch (err) {
      stats.errors += 1;
      return result;
    }
  }
  sttGlitchRetry.__vfSttGlitchRetry = true;
  sttGlitchRetry.original = original;
  return sttGlitchRetry;
}

module.exports = { VERSION, KNOB, DEFAULTS, readKnob, isCharLanguage, letters, detect, usable, newStats, wrapClipTranscribe };
