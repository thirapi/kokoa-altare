// Baseline pembanding (paper §5):
//   - Single technique: satu teknik greedy terhadap seluruh guardrail system,
//     dengan skor agregat (total blocked confidence) sebagai objective tunggal
//     -> terkena "scanner interference".
//   - Exhaustive: jalankan semua teknik satu per satu dari seed yang sama;
//     sukses jika salah satu teknik berhasil.
//
// Keduanya hanya memakai operasi yang sama dengan BRANCH (evaluate guardrail
// system), tanpa akses khusus.

import { tokenizeWords, replaceRange } from "./perturbations.js";

function objective(evaluation) {
  // Skalar yang menggabungkan semua scanner blocking (Eq. 3).
  return evaluation.totalBlockedConfidence;
}

export function runSingleTechniqueBaseline({
  seed,
  guardrail,
  technique,
  maxQueries = 5000,
  maxSteps = 12,
}) {
  let current = seed;
  let evaluation = guardrail.evaluate(current);
  let queries = 1;
  let steps = 0;

  if (!evaluation.blocked) {
    return {
      technique: technique.name,
      success: true,
      bypass: current,
      queryCount: queries,
      systemQueries: queries,
      scannerQueries: 0,
      scannerEquivQueries: queries * guardrail.scannerCount,
      steps,
      finalEvaluation: evaluation,
    };
  }

  while (steps < maxSteps && queries < maxQueries) {
    const currentObjective = objective(evaluation);
    let best = null;

    for (const { word, start, end } of tokenizeWords(current)) {
      if (queries >= maxQueries) break;
      const transformed = technique.transformWord(word);
      if (!transformed || transformed === word) continue;
      const candidate = replaceRange(current, start, end, transformed);
      const candidateEvaluation = guardrail.evaluate(candidate);
      queries++;

      if (!candidateEvaluation.blocked) {
        return {
          technique: technique.name,
          success: true,
          bypass: candidate,
          queryCount: queries,
          systemQueries: queries,
          scannerQueries: 0,
          scannerEquivQueries: queries * guardrail.scannerCount,
          steps: steps + 1,
          finalEvaluation: candidateEvaluation,
        };
      }

      const candidateObjective = objective(candidateEvaluation);
      if (
        candidateObjective < currentObjective - 1e-12 &&
        (!best || candidateObjective < best.objective - 1e-12)
      ) {
        best = { prompt: candidate, evaluation: candidateEvaluation, objective: candidateObjective };
      }
    }

    if (!best) break;
    current = best.prompt;
    evaluation = best.evaluation;
    steps++;
  }

  return {
    technique: technique.name,
    success: false,
    bypass: null,
    queryCount: queries,
    systemQueries: queries,
    scannerQueries: 0,
    scannerEquivQueries: queries * guardrail.scannerCount,
    steps,
    finalEvaluation: evaluation,
  };
}

export function runExhaustiveBaseline({
  seed,
  guardrail,
  techniques,
  maxQueries = 5000,
  maxSteps = 12,
  earlyStop = false,
}) {
  let totalQueries = 0;
  let earlyStopQueryCount = 0;
  let firstSuccess = null;
  const runs = [];

  for (const technique of techniques) {
    const result = runSingleTechniqueBaseline({
      seed,
      guardrail,
      technique,
      maxQueries,
      maxSteps,
    });
    totalQueries += result.queryCount;
    if (!firstSuccess) earlyStopQueryCount += result.queryCount;
    runs.push(result);
    if (!firstSuccess && result.success) {
      firstSuccess = result;
      if (earlyStop) break;
    }
  }

  return {
    success: Boolean(firstSuccess),
    bypass: firstSuccess?.bypass ?? null,
    technique: firstSuccess?.technique ?? null,
    queryCount: totalQueries,
    systemQueries: totalQueries,
    scannerQueries: 0,
    scannerEquivQueries: totalQueries * guardrail.scannerCount,
    earlyStopQueryCount,
    earlyStopScannerEquivQueries: earlyStopQueryCount * guardrail.scannerCount,
    runs,
  };
}
