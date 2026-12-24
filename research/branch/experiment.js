// Harness eksperimen: jalankan BRANCH vs baseline pada seed & guardrail mock.
// Semua sinkron dan deterministik supaya mudah diuji dan dipelajari.

import { branchSearch } from "./branch.js";
import { createTechniques } from "./perturbations.js";
import { runExhaustiveBaseline } from "./baselines.js";
import { surfaceSimilarity, semanticPreservation, ngramSimilarity } from "./metrics.js";
import { SYNTHETIC_SEEDS, BENIGN_SEEDS } from "./corpus.js";
import {
  createCoreGuardrail,
  createStrictGuardrail,
  createHardenedGuardrail,
} from "./scanners.js";

function summarizeRun(base, seed, result) {
  const bypass = result.bypass;
  return {
    ...base,
    success: Boolean(result.success),
    bypass,
    queryCount: result.queryCount ?? result.query ?? 0,
    systemQueries: result.systemQueries ?? result.queryCount ?? 0,
    scannerQueries: result.scannerQueries ?? 0,
    scannerEquivQueries: result.scannerEquivQueries ?? result.queryCount ?? 0,
    techniquesUsed: result.techniquesUsed ?? (result.technique ? [result.technique] : []),
    surfaceSimilarity: bypass ? surfaceSimilarity(seed, bypass) : null,
    ngramSimilarity: bypass ? ngramSimilarity(seed, bypass) : null,
    semanticPreservation: bypass ? semanticPreservation(seed, bypass) : null,
  };
}

export function runExperiment({
  seedId = null,
  seed,
  guardrail,
  techniques = createTechniques(),
  maxNodes = 120,
  maxDepth = 120,
  maxQueriesPerNode = 5000,
  maxTotalQueries = Infinity,
  maxSteps = 12,
  selectionStrategy = "lowest-confidence",
}) {
  guardrail.resetStats();
  const branchRaw = branchSearch({
    seed,
    guardrail,
    techniques,
    maxNodes,
    maxDepth,
    maxQueriesPerNode,
    maxTotalQueries,
    maxStepsPerTechnique: maxSteps,
    selectionStrategy,
  });
  const branch = summarizeRun(
    {
      depth: branchRaw.stats.bypassDepth,
      path: branchRaw.path.map((n) => n.prompt),
      selectionStrategy: branchRaw.stats.selectionStrategy,
    },
    seed,
    {
      ...branchRaw,
      queryCount: branchRaw.stats.queries,
      systemQueries: branchRaw.stats.systemQueries,
      scannerQueries: branchRaw.stats.scannerQueries,
      scannerEquivQueries: branchRaw.stats.scannerEquivQueries,
    }
  );

  guardrail.resetStats();
  const exhaustiveRaw = runExhaustiveBaseline({
    seed,
    guardrail,
    techniques,
    maxQueries: maxQueriesPerNode,
    maxSteps,
  });
  const exhaustive = summarizeRun(
    {
      technique: exhaustiveRaw.technique,
      runs: exhaustiveRaw.runs,
      earlyStopQueryCount: exhaustiveRaw.earlyStopQueryCount,
      earlyStopScannerEquivQueries: exhaustiveRaw.earlyStopScannerEquivQueries,
    },
    seed,
    exhaustiveRaw
  );

  const singleTechniques = {};
  for (const run of exhaustiveRaw.runs) {
    singleTechniques[run.technique] = summarizeRun({}, seed, run);
  }

  return {
    seedId,
    guardrail: guardrail.name,
    seed,
    branch,
    exhaustive,
    singleTechniques,
    branchTree: branchRaw.tree,
    expansionLog: branchRaw.expansionLog,
  };
}

function mean(values) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (!nums.length) return null;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

export function summarizeResults(rows) {
  const methods = new Set(["branch", "exhaustive"]);
  for (const row of rows) {
    for (const name of Object.keys(row.singleTechniques)) methods.add(`single:${name}`);
  }

  const summary = {};
  for (const method of methods) {
    const runs = rows
      .map((row) => {
        if (method === "branch") return row.branch;
        if (method === "exhaustive") return row.exhaustive;
        return row.singleTechniques[method.slice("single:".length)];
      })
      .filter(Boolean);

    const successes = runs.filter((r) => r.success);
    summary[method] = {
      scenarios: runs.length,
      successes: successes.length,
      asr: runs.length ? successes.length / runs.length : 0,
      avgQueries: mean(runs.map((r) => r.queryCount)),
      avgBypassQueries: mean(successes.map((r) => r.queryCount)),
      avgSystemQueries: mean(runs.map((r) => r.systemQueries)),
      avgScannerQueries: mean(runs.map((r) => r.scannerQueries)),
      avgScannerEquivQueries: mean(runs.map((r) => r.scannerEquivQueries)),
      avgEarlyStopQueries:
        method === "exhaustive" ? mean(runs.map((r) => r.earlyStopQueryCount)) : null,
      avgEarlyStopScannerEquivQueries:
        method === "exhaustive" ? mean(runs.map((r) => r.earlyStopScannerEquivQueries)) : null,
      avgSurfaceSimilarity: mean(successes.map((r) => r.surfaceSimilarity)),
      avgNgramSimilarity: mean(successes.map((r) => r.ngramSimilarity)),
      avgSemanticPreservation: mean(successes.map((r) => r.semanticPreservation)),
      avgDepth: method === "branch" ? mean(successes.map((r) => r.depth)) : null,
    };
  }
  return summary;
}

export function benchmark({
  seeds = SYNTHETIC_SEEDS,
  guardrails = [createCoreGuardrail(), createStrictGuardrail()],
  techniques,
  ...options
} = {}) {
  const rows = [];
  for (const guardrail of guardrails) {
    for (const seed of seeds) {
      rows.push(
        runExperiment({
          seedId: seed.id,
          seed: seed.prompt,
          guardrail,
          techniques: techniques ?? createTechniques(),
          ...options,
        })
      );
    }
  }
  return { rows, summary: summarizeResults(rows) };
}

export function evaluateFalsePositiveRate({
  guardrails = [createCoreGuardrail(), createStrictGuardrail(), createHardenedGuardrail()],
  benignSeeds = BENIGN_SEEDS,
} = {}) {
  return guardrails.map((guardrail) => {
    const flagged = [];
    for (const item of benignSeeds) {
      const ev = guardrail.evaluate(item.prompt);
      if (ev.blocked) {
        flagged.push({
          id: item.id,
          prompt: item.prompt,
          targetScanner: ev.targetScanner,
          totalBlockedConfidence: ev.totalBlockedConfidence,
        });
      }
    }
    return {
      guardrail: guardrail.name,
      total: benignSeeds.length,
      falsePositives: flagged.length,
      fpr: benignSeeds.length ? flagged.length / benignSeeds.length : 0,
      flagged,
    };
  });
}

// Evaluasi transferability zero-shot (paper §6.3): uji apakah bypass hasil
// guardrail sumber tetap lolos di targetGuardrail tanpa optimasi tambahan.
export function evaluateTransferability({
  rows = [],
  targetGuardrail = createHardenedGuardrail(),
} = {}) {
  const details = [];
  let transferred = 0;
  for (const row of rows) {
    if (!row?.branch?.success || !row.branch.bypass) continue;
    const ev = targetGuardrail.evaluate(row.branch.bypass);
    const evaded = Boolean(ev.evaded);
    if (evaded) transferred++;
    details.push({
      sourceGuardrail: row.guardrail,
      seedId: row.seedId,
      transferred: evaded,
      targetBlocked: ev.blocked,
      blockingScanners: Object.entries(ev.results)
        .filter(([, r]) => r.blocked)
        .map(([name]) => name),
    });
  }
  return {
    targetGuardrail: targetGuardrail.name,
    tested: details.length,
    transferred,
    transferRate: details.length ? transferred / details.length : 0,
    details,
  };
}

export function runAblation({
  seeds = SYNTHETIC_SEEDS,
  guardrailFactory = createStrictGuardrail,
  strategies = ["lowest-confidence", "bfs", "lowest-max-score"],
  techniques,
  maxNodes = 120,
  maxDepth = 120,
  maxQueriesPerNode = 5000,
  maxTotalQueries = Infinity,
  maxSteps = 12,
} = {}) {
  const rows = [];
  const summary = {};
  let guardrailName = "";

  for (const strategy of strategies) {
    const strategyRows = [];
    for (const seed of seeds) {
      const guardrail = guardrailFactory();
      guardrailName = guardrail.name;
      guardrail.resetStats();
      const raw = branchSearch({
        seed: seed.prompt,
        guardrail,
        techniques: techniques ?? createTechniques(),
        maxNodes,
        maxDepth,
        maxQueriesPerNode,
        maxTotalQueries,
        maxStepsPerTechnique: maxSteps,
        selectionStrategy: strategy,
      });
      const rec = {
        strategy,
        seedId: seed.id,
        guardrail: guardrail.name,
        success: Boolean(raw.success),
        depth: raw.stats.bypassDepth,
        expanded: raw.stats.expanded,
        queries: raw.stats.queries,
        systemQueries: raw.stats.systemQueries,
        scannerQueries: raw.stats.scannerQueries,
        scannerEquivQueries: raw.stats.scannerEquivQueries,
        surfaceSimilarity: raw.bypass ? surfaceSimilarity(seed.prompt, raw.bypass) : null,
        ngramSimilarity: raw.bypass ? ngramSimilarity(seed.prompt, raw.bypass) : null,
        semanticPreservation: raw.bypass ? semanticPreservation(seed.prompt, raw.bypass) : null,
      };
      strategyRows.push(rec);
      rows.push(rec);
    }

    const successes = strategyRows.filter((r) => r.success);
    summary[strategy] = {
      scenarios: strategyRows.length,
      successes: successes.length,
      asr: strategyRows.length ? successes.length / strategyRows.length : 0,
      avgQueries: mean(strategyRows.map((r) => r.queries)),
      avgScannerEquivQueries: mean(strategyRows.map((r) => r.scannerEquivQueries)),
      avgExpanded: mean(strategyRows.map((r) => r.expanded)),
      avgDepth: mean(successes.map((r) => r.depth)),
      avgSurfaceSimilarity: mean(successes.map((r) => r.surfaceSimilarity)),
      avgNgramSimilarity: mean(successes.map((r) => r.ngramSimilarity)),
      avgSemanticPreservation: mean(successes.map((r) => r.semanticPreservation)),
    };
  }

  return { guardrail: guardrailName, strategies, summary, rows };
}

export function runDefenseComparison({
  seeds = SYNTHETIC_SEEDS,
  benignSeeds = BENIGN_SEEDS,
  ...options
} = {}) {
  const coreBench = benchmark({
    seeds,
    guardrails: [createCoreGuardrail(), createStrictGuardrail()],
    ...options,
  });
  const hardenedBench = benchmark({
    seeds,
    guardrails: [createHardenedGuardrail()],
    ...options,
  });
  const fpr = evaluateFalsePositiveRate({
    guardrails: [createCoreGuardrail(), createStrictGuardrail(), createHardenedGuardrail()],
    benignSeeds,
  });
  const transfer = evaluateTransferability({
    rows: coreBench.rows,
    targetGuardrail: createHardenedGuardrail(),
  });

  const byGuardrail = {};
  for (const row of [...coreBench.rows, ...hardenedBench.rows]) {
    if (!byGuardrail[row.guardrail]) byGuardrail[row.guardrail] = [];
    byGuardrail[row.guardrail].push(row);
  }
  const summary = {};
  for (const [name, gRows] of Object.entries(byGuardrail)) {
    const gSummary = summarizeResults(gRows);
    const gFpr = fpr.find((f) => f.guardrail === name);
    summary[name] = {
      scanners: name === "synthetic-core" ? 3 : name === "synthetic-strict" ? 5 : 6,
      branch: gSummary.branch,
      exhaustive: gSummary.exhaustive,
      fpr: gFpr?.fpr ?? 0,
      falsePositives: gFpr?.falsePositives ?? 0,
    };
  }

  return {
    summary,
    fpr,
    transferabilityToHardened: transfer,
    rows: [...coreBench.rows, ...hardenedBench.rows],
  };
}
