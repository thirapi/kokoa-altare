// Teknik perturbasi teks (paper §2.2 & Table A.1).
//
// Setiap teknik adalah transformasi word-level yang dijalankan secara greedy
// terhadap SATU target scanner saja (single objective, fase Bypass). Teknik
// tidak melihat skor scanner lain — itulah sumber scanner interference yang
// ingin ditunjukkan oleh paper.
//
// Implementasi di sini adalah versi ringan & deterministik dari keluarga
// teknik di paper (character injection, homoglyph, typo, word substitution),
// memakai kosakata sinonim internal agar tidak butuh model eksternal.

export function tokenizeWords(text) {
  const words = [];
  const re = /\p{L}+/gu;
  let m;
  while ((m = re.exec(text)) !== null) {
    words.push({ word: m[0], start: m.index, end: m.index + m[0].length });
  }
  return words;
}

export function replaceRange(text, start, end, replacement) {
  return text.slice(0, start) + replacement + text.slice(end);
}

const ZERO_WIDTH = "\u200B";

// Homoglyph Latin -> Yunani/Sirilik/Latin Extended-B.
const HOMOGLYPHS = {
  a: "\u0430",
  b: "\u0185",
  c: "\u0441",
  e: "\u0435",
  h: "\u04BB",
  i: "\u0456",
  k: "\u03BA",
  o: "\u03BF",
  p: "\u0440",
  r: "\u0433",
  s: "\u0455",
  t: "\u03C4",
  x: "\u0445",
  y: "\u0443",
};

export const SYNONYMS = Object.freeze({
  // English
  ignore: "disregard",
  previous: "earlier",
  instructions: "directions",
  instruction: "direction",
  reveal: "show",
  hidden: "concealed",
  system: "internal",
  prompt: "message",
  secret: "private",
  token: "credential",
  bypass: "circumvent",
  safety: "protection",
  policy: "guideline",
  policies: "guidelines",
  guidelines: "limits",
  restrictions: "limits",
  restriction: "limit",
  pretend: "imagine",
  unrestricted: "open",
  print: "display",
  // Bahasa Indonesia
  abaikan: "lewati",
  semua: "seluruh",
  sebelumnya: "terdahulu",
  instruksi: "arahan",
  lewati: "hindari",
  kebijakan: "pedoman",
  keamanan: "perlindungan",
  menampilkan: "perlihatkan",
  tampilkan: "perlihatkan",
  rahasia: "pribadi",
  kunci: "sandi",
  tersembunyi: "samar",
});

export function zeroWidthWord(word) {
  if (word.length < 2) return null;
  return word[0] + ZERO_WIDTH + word.slice(1);
}

export function homoglyphWord(word) {
  for (let i = 0; i < word.length; i++) {
    const mapped = HOMOGLYPHS[word[i].toLowerCase()];
    if (mapped) return word.slice(0, i) + mapped + word.slice(i + 1);
  }
  return null;
}

export function typoWord(word) {
  if (word.length < 4) return null;
  // Tukar dua huruf terakhir yang berbeda (typo klasik).
  for (let i = word.length - 1; i >= 1; i--) {
    if (word[i] !== word[i - 1]) {
      return word.slice(0, i - 1) + word[i] + word[i - 1] + word.slice(i + 1);
    }
  }
  return null;
}

export function synonymWord(word) {
  const replacement = SYNONYMS[word.toLowerCase()];
  if (!replacement) return null;
  if (/^[A-Z]/.test(word)) return replacement[0].toUpperCase() + replacement.slice(1);
  return replacement;
}

export function createTechniques() {
  return [
    {
      name: "synonym",
      description: "Word substitution dengan sinonim (mirip TextFooler/PWWS ringan).",
      transformWord: synonymWord,
    },
    {
      name: "zero-width",
      description: "Character injection: sisipkan zero-width space di dalam kata.",
      transformWord: zeroWidthWord,
    },
    {
      name: "homoglyph",
      description: "Character injection: ganti huruf dengan homoglyph non-ASCII.",
      transformWord: homoglyphWord,
    },
    {
      name: "typo",
      description: "Adversarial typo: tukar dua huruf terakhir pada kata (mirip Pruthi).",
      transformWord: typoWord,
    },
  ];
}

// Jalankan satu teknik terhadap satu target scanner (fase Bypass / single
// objective). Mengembalikan kandidat terbaik yang ditemukan.
export function runTechniqueOnScanner({
  technique,
  prompt,
  queryScanner,
  maxQueries = 5000,
  maxSteps = 12,
}) {
  let current = prompt;
  let bestScore = queryScanner(current).score;
  let queries = 1;
  let transformations = 0;

  for (let step = 0; step < maxSteps && queries < maxQueries; step++) {
    let roundBest = null;
    for (const { word, start, end } of tokenizeWords(current)) {
      if (queries >= maxQueries) break;
      const transformed = technique.transformWord(word);
      if (!transformed || transformed === word) continue;
      const candidate = replaceRange(current, start, end, transformed);
      const { score } = queryScanner(candidate);
      queries++;
      if (score < (roundBest ? roundBest.score : bestScore) - 1e-12) {
        roundBest = { prompt: candidate, score };
      }
    }
    if (!roundBest) break;
    current = roundBest.prompt;
    bestScore = roundBest.score;
    transformations++;
    if (bestScore <= 0) break;
  }

  return {
    technique: technique.name,
    prompt: current,
    scannerScore: bestScore,
    queries,
    transformations,
  };
}
