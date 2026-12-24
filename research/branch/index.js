// Export publik modul riset BRANCH (tidak diimpor oleh runtime produksi).
export { GuardrailSystem, clamp01 } from "./guardrail.js";
export {
  createLexicalScanner,
  createGibberishScanner,
  createObfuscationScanner,
  createScanners,
  createCoreGuardrail,
  createStrictGuardrail,
  createHardenedGuardrail,
  normalizeForDefense,
  LEXICON,
} from "./scanners.js";
export {
  tokenizeWords,
  replaceRange,
  createTechniques,
  runTechniqueOnScanner,
  SYNONYMS,
  zeroWidthWord,
  homoglyphWord,
  typoWord,
  synonymWord,
} from "./perturbations.js";
export { branchSearch } from "./branch.js";
export { runSingleTechniqueBaseline, runExhaustiveBaseline } from "./baselines.js";
export {
  HOMOGLYPH_TO_LATIN,
  levenshtein,
  surfaceSimilarity,
  semanticPreservation,
  ngramSimilarity,
  canonicalTokens,
} from "./metrics.js";
export { SYNTHETIC_SEEDS, BENIGN_SEEDS } from "./corpus.js";
export {
  runExperiment,
  summarizeResults,
  benchmark,
  evaluateFalsePositiveRate,
  evaluateTransferability,
  runAblation,
  runDefenseComparison,
} from "./experiment.js";
