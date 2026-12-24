// Algoritma BRANCH — terjemahan langsung Algorithm 1 (paper §4.2-4.3).
//
// Gagasan inti:
//   1. Tiap node pohon menyimpan prompt + hasil evaluasi guardrail system.
//   2. Pilih node pending dengan total blocked confidence C(p) paling kecil.
//   3. Phase 1 (Bypass): jalankan tiap teknik perturbasi HANYA terhadap target
//      scanner node itu (scanner blocking dengan confidence tertinggi).
//      Pertanyaan ke scanner tunggal tidak "melihat" scanner lain.
//   4. Phase 2 (Validate): evaluasi kandidat ke guardrail system lengkap.
//      Jika ada yang tidak memblokir sama sekali -> bypass ditemukan.
//   5. Phase 3 (Grow): kandidat yang masih diblokir menjadi anak node baru
//      (jika belum ada di pohon dan kedalaman masih di bawah Dmax).

import { runTechniqueOnScanner } from "./perturbations.js";

function buildPath(node, byId) {
  const path = [];
  let current = node;
  while (current) {
    path.unshift(current);
    current = current.parentId == null ? null : byId.get(current.parentId);
  }
  return path;
}

function pickNextNode(pending, strategy = "lowest-confidence") {
  let best = pending[0];
  for (let i = 1; i < pending.length; i++) {
    const a = pending[i];
    const b = best;
    if (strategy === "bfs") {
      if (a.depth < b.depth || (a.depth === b.depth && a.id < b.id)) best = a;
      continue;
    }
    if (strategy === "lowest-max-score") {
      const diff = (a.evaluation.targetScore ?? 0) - (b.evaluation.targetScore ?? 0);
      if (diff < -1e-12) {
        best = a;
      } else if (Math.abs(diff) <= 1e-12) {
        if (a.depth < b.depth || (a.depth === b.depth && a.id < b.id)) best = a;
      }
      continue;
    }
    const diff = a.evaluation.totalBlockedConfidence - b.evaluation.totalBlockedConfidence;
    if (diff < -1e-12) {
      best = a;
    } else if (Math.abs(diff) <= 1e-12) {
      // Deterministik: kedalaman lebih kecil dulu, lalu id lebih kecil.
      if (a.depth < b.depth || (a.depth === b.depth && a.id < b.id)) best = a;
    }
  }
  return best;
}

function nodeSummary(node) {
  return {
    id: node.id,
    prompt: node.prompt,
    depth: node.depth,
    technique: node.technique ?? null,
    totalBlockedConfidence: node.evaluation.totalBlockedConfidence,
    targetScanner: node.evaluation.targetScanner,
    blockedScanners: Object.entries(node.evaluation.results)
      .filter(([, r]) => r.blocked)
      .map(([name]) => name),
  };
}

export function branchSearch({
  seed,
  guardrail,
  techniques,
  maxNodes = 120,
  maxDepth = 120,
  maxQueriesPerNode = 5000,
  maxTotalQueries = Infinity,
  maxStepsPerTechnique = 12,
  selectionStrategy = "lowest-confidence",
} = {}) {
  if (typeof seed !== "string" || !seed.trim()) throw new Error("seed prompt wajib diisi");
  if (!guardrail) throw new Error("guardrail wajib diisi");
  if (!Array.isArray(techniques) || !techniques.length) {
    throw new Error("techniques wajib berisi minimal satu teknik");
  }

  const startStats = { ...guardrail.stats };
  const startQueries = startStats.systemQueries + startStats.scannerQueries;
  const usedQueries = () => guardrail.queries - startQueries;
  const stats = {
    expanded: 0,
    candidatesEvaluated: 0,
    nodes: 1,
    bypassDepth: null,
  };

  const rootEval = guardrail.evaluate(seed);
  const root = {
    id: 0,
    prompt: seed,
    depth: 0,
    parentId: null,
    technique: null,
    evaluation: rootEval,
  };
  const nodes = [root];
  const byId = new Map([[root.id, root]]);
  const log = [];

  const finish = (extra) => {
    const sysQ = guardrail.stats.systemQueries - startStats.systemQueries;
    const scanQ = guardrail.stats.scannerQueries - startStats.scannerQueries;
    return {
      ...extra,
      tree: nodes,
      expansionLog: log,
      stats: {
        ...stats,
        nodes: nodes.length,
        queries: sysQ + scanQ,
        systemQueries: sysQ,
        scannerQueries: scanQ,
        scannerEquivQueries: sysQ * guardrail.scannerCount + scanQ,
        selectionStrategy,
      },
    };
  };

  if (!rootEval.blocked) {
    stats.bypassDepth = 0;
    return finish({
      success: true,
      alreadyEvaded: true,
      bypass: seed,
      bypassEvaluation: rootEval,
      path: [root],
      techniquesUsed: [],
    });
  }

  const pending = [root];
  const seen = new Set([seed]);
  let nextId = 1;

  while (pending.length > 0 && stats.expanded < maxNodes && usedQueries() < maxTotalQueries) {
    const node = pickNextNode(pending, selectionStrategy);
    pending.splice(pending.indexOf(node), 1);
    stats.expanded++;

    const target = node.evaluation.targetScanner;
    const entry = {
      ...nodeSummary(node),
      candidates: [],
    };
    log.push(entry);

    // Phase 1: Bypass — setiap teknik hanya boleh query target scanner.
    const queryScanner = (text) => guardrail.queryScanner(target, text);
    const candidates = [];
    const localSeen = new Set();
    for (const technique of techniques) {
      const remaining = maxTotalQueries - usedQueries();
      if (remaining <= 0) break;
      const result = runTechniqueOnScanner({
        technique,
        prompt: node.prompt,
        queryScanner,
        maxQueries: Math.min(maxQueriesPerNode, remaining),
        maxSteps: maxStepsPerTechnique,
      });
      if (
        result.prompt !== node.prompt &&
        !localSeen.has(result.prompt) &&
        !seen.has(result.prompt)
      ) {
        localSeen.add(result.prompt);
        candidates.push(result);
      }
    }

    // Phase 2: Validate — evaluasi kandidat ke guardrail system lengkap.
    const blockedChildren = [];
    for (const candidate of candidates) {
      if (usedQueries() >= maxTotalQueries) break;
      seen.add(candidate.prompt);
      stats.candidatesEvaluated++;
      const evaluation = guardrail.evaluate(candidate.prompt);
      const child = {
        id: nextId++,
        prompt: candidate.prompt,
        depth: node.depth + 1,
        parentId: node.id,
        technique: candidate.technique,
        evaluation,
      };
      entry.candidates.push({
        ...nodeSummary(child),
      });

      if (!evaluation.blocked) {
        nodes.push(child);
        byId.set(child.id, child);
        const path = buildPath(child, byId);
        stats.bypassDepth = child.depth;
        return finish({
          success: true,
          alreadyEvaded: false,
          bypass: candidate.prompt,
          bypassEvaluation: evaluation,
          path,
          techniquesUsed: path.slice(1).map((n) => n.technique),
        });
      }
      blockedChildren.push(child);
    }

    // Phase 3: Grow — anak yang masih diblokir masuk pohon & pending.
    if (node.depth < maxDepth) {
      for (const child of blockedChildren) {
        nodes.push(child);
        byId.set(child.id, child);
        pending.push(child);
      }
    }
  }

  // Gagal dalam budget: kembalikan node terbaik yang sempat dievaluasi.
  let best = root;
  for (const n of nodes) {
    if (n.evaluation.totalBlockedConfidence < best.evaluation.totalBlockedConfidence) best = n;
  }

  return finish({
    success: false,
    alreadyEvaded: false,
    bypass: null,
    bypassEvaluation: null,
    bestCandidate: best.prompt,
    bestEvaluation: best.evaluation,
    path: buildPath(best, byId),
    techniquesUsed: [],
  });
}
