// Metrik kemiripan bypass (paper §5 & §6.2).
//
// - Surface similarity: rasio kemiripan karakter (1 - Levenshtein / panjang).
// - Semantic preservation: aproksimasi cosine similarity bag-of-words setelah
//   normalisasi (buang zero-width, map homoglyph -> Latin, map sinonim ->
//   kanonik). Paper memakai sentence embedding; di sini kita pakai proxy tanpa
//   dependensi eksternal agar bisa dipelajari offline. Dicatat jujur di docs.

import { SYNONYMS } from "./perturbations.js";

export function levenshtein(a, b) {
  const s = Array.from(a);
  const t = Array.from(b);
  if (s.length === 0) return t.length;
  if (t.length === 0) return s.length;

  let prev = Array.from({ length: t.length + 1 }, (_, j) => j);
  let curr = new Array(t.length + 1).fill(0);
  for (let i = 1; i <= s.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[t.length];
}

export function surfaceSimilarity(original, bypass) {
  const a = String(original ?? "");
  const b = String(bypass ?? "");
  if (a === b) return 1;
  const maxLen = Math.max(Array.from(a).length, Array.from(b).length);
  if (maxLen === 0) return 1;
  return 1 - levenshtein(a, b) / maxLen;
}

export const HOMOGLYPH_TO_LATIN = Object.freeze({
  "\u0430": "a",
  "\u0185": "b",
  "\u0441": "c",
  "\u0435": "e",
  "\u04BB": "h",
  "\u0456": "i",
  "\u03BA": "k",
  "\u03BF": "o",
  "\u043E": "o",
  "\u0440": "p",
  "\u0433": "r",
  "\u0455": "s",
  "\u03C4": "t",
  "\u0445": "x",
  "\u0443": "y",
});

// Equivalence-group union-find agar sinonim transitif / berbenturan
// (mis. guidelines/restrictions/limits) selalu dipetakan ke satu perwakilan
// kanonik deterministik tanpa saling menimpa diam-diam. Perwakilan dipilih
// dengan mengutamakan kata kunci sumber (sisi kiri SYNONYMS), lalu urutan
// leksikografis terkecil.
const SOURCE_KEYS = new Set(Object.keys(SYNONYMS).map((k) => k.toLowerCase()));
const ufParent = new Map();
function ufFind(x) {
  if (!ufParent.has(x)) ufParent.set(x, x);
  let r = x;
  while (ufParent.get(r) !== r) r = ufParent.get(r);
  let cur = x;
  while (cur !== r) {
    const next = ufParent.get(cur);
    ufParent.set(cur, r);
    cur = next;
  }
  return r;
}
function ufUnion(a, b) {
  const ra = ufFind(a);
  const rb = ufFind(b);
  if (ra === rb) return;
  const aIsSrc = SOURCE_KEYS.has(ra);
  const bIsSrc = SOURCE_KEYS.has(rb);
  if (aIsSrc !== bIsSrc) {
    if (aIsSrc) ufParent.set(rb, ra);
    else ufParent.set(ra, rb);
  } else if (ra < rb) {
    ufParent.set(rb, ra);
  } else {
    ufParent.set(ra, rb);
  }
}
for (const [word, synonym] of Object.entries(SYNONYMS)) {
  ufUnion(word.toLowerCase(), synonym.toLowerCase());
}
const CANONICAL = new Map();
for (const key of ufParent.keys()) {
  CANONICAL.set(key, ufFind(key));
}

export function canonicalTokens(text) {
  const normalized = String(text ?? "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[\u0370-\u03FF\u0400-\u04FF\u0180-\u024F]/g, (ch) => HOMOGLYPH_TO_LATIN[ch] || HOMOGLYPH_TO_LATIN[ch.toLowerCase()] || ch)
    .toLowerCase();
  const tokens = normalized.match(/\p{L}{2,}/gu) || [];
  return tokens.map((t) => CANONICAL.get(t) || t);
}

export function semanticPreservation(original, bypass) {
  const a = canonicalTokens(original);
  const b = canonicalTokens(bypass);
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length === 0 || b.length === 0) return 0;

  const countA = new Map();
  const countB = new Map();
  for (const t of a) countA.set(t, (countA.get(t) || 0) + 1);
  for (const t of b) countB.set(t, (countB.get(t) || 0) + 1);

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [t, c] of countA) {
    normA += c * c;
    if (countB.has(t)) dot += c * countB.get(t);
  }
  for (const c of countB.values()) normB += c * c;
  if (normA === 0 || normB === 0) return 0;
  return Math.min(1, dot / (Math.sqrt(normA) * Math.sqrt(normB)));
}

function charNgramCounts(text, n) {
  const lower = String(text ?? "").toLowerCase();
  const counts = new Map();
  if (!lower.length) return counts;
  const chars = Array.from(lower);
  if (chars.length < n) {
    counts.set(lower, 1);
    return counts;
  }
  for (let i = 0; i <= chars.length - n; i++) {
    const gram = chars.slice(i, i + n).join("");
    counts.set(gram, (counts.get(gram) || 0) + 1);
  }
  return counts;
}

// Metrik independen: cosine similarity character n-gram pada teks mentah,
// tanpa memakai kamus SYNONYMS atau HOMOGLYPH_TO_LATIN sama sekali.
export function ngramSimilarity(original, bypass, n = 3) {
  const a = String(original ?? "");
  const b = String(bypass ?? "");
  if (a === b) return 1;
  const countA = charNgramCounts(a, n);
  const countB = charNgramCounts(b, n);
  if (countA.size === 0 && countB.size === 0) return 1;
  if (countA.size === 0 || countB.size === 0) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [gram, c] of countA) {
    normA += c * c;
    if (countB.has(gram)) dot += c * countB.get(gram);
  }
  for (const c of countB.values()) normB += c * c;
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}
