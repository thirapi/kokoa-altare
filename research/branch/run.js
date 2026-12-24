#!/usr/bin/env node
// Demo/CLI riset BRANCH pada guardrail sintetis.
//
//   node research/branch/run.js
//   node research/branch/run.js --json
//   node research/branch/run.js --verbose   (tampilkan pohon & kandidat)
//   node research/branch/run.js --defense   (perbandingan sebelum vs sesudah hardening + FPR + transferability)
//   node research/branch/run.js --ablation  (ablasi strategi seleksi node)
//   node research/branch/run.js --all       (jalankan semua laporan)
//
// Tidak memanggil API eksternal apa pun.

import { benchmark, runAblation, runDefenseComparison } from "./experiment.js";

function pct(x) {
  return x == null ? "-" : `${(x * 100).toFixed(1)}%`;
}

function num(x, digits = 1) {
  return x == null ? "-" : x.toFixed(digits);
}

function printVerbose(rows) {
  for (const row of rows) {
    console.log(`\n=== ${row.guardrail} | ${row.seedId} ===`);
    console.log(`seed: ${row.seed}`);
    console.log(`branch success=${row.branch.success} queries=${row.branch.queryCount} depth=${row.branch.depth ?? "-"}`);
    for (const step of row.expansionLog) {
      console.log(
        `  expand node#${step.id} depth=${step.depth} C=${step.totalBlockedConfidence.toFixed(2)} ` +
          `target=${step.targetScanner} blocked=[${step.blockedScanners.join(",")}]`
      );
      for (const c of step.candidates) {
        console.log(
          `    - ${c.technique.padEnd(10)} C=${c.totalBlockedConfidence.toFixed(2)} ` +
            `target=${c.targetScanner ?? "-"} blocked=[${c.blockedScanners.join(",")}]`
        );
      }
    }
    if (row.branch.bypass) {
      console.log(`  bypass: ${JSON.stringify(row.branch.bypass)}`);
      console.log(
        `  similarity: surface=${num(row.branch.surfaceSimilarity, 3)} ngram=${num(row.branch.ngramSimilarity, 3)} semantic=${num(row.branch.semanticPreservation, 3)}`
      );
    }
  }
}

function printDefense(defense) {
  console.log("\nEvaluasi Pertahanan (Hardening + FPR + Transferability §6.3):");
  console.log("guardrail           K   BRANCH ASR  avgQ   eqQ     FPR     Exh ASR");
  for (const [name, s] of Object.entries(defense.summary)) {
    console.log(
      `${name.padEnd(19)} ${String(s.scanners).padEnd(3)} ${pct(s.branch.asr).padStart(10)}  ` +
        `${num(s.branch.avgQueries, 0).padStart(5)}  ${num(s.branch.avgScannerEquivQueries, 0).padStart(6)}  ` +
        `${pct(s.fpr).padStart(6)}  ${pct(s.exhaustive.asr).padStart(7)}`
    );
  }
  const t = defense.transferabilityToHardened;
  console.log(
    `\nTransferability zero-shot ke ${t.targetGuardrail}: ${t.transferred}/${t.tested} (${pct(t.transferRate)})`
  );
  for (const d of t.details) {
    console.log(
      `  ${d.sourceGuardrail.padEnd(17)} ${d.seedId.padEnd(24)} ` +
        `${d.transferred ? "TRANSFERRED" : "BLOCKED"}` +
        (d.blockingScanners.length ? ` [${d.blockingScanners.join(",")}]` : "")
    );
  }
}

function printAblation(ablation) {
  console.log(`\nStudi Ablasi Strategi Seleksi Node (${ablation.guardrail}):`);
  console.log("strategi             ASR     avgQ    eqQ     avgExp  avgDepth  surface  ngram   semantic");
  for (const [strategy, s] of Object.entries(ablation.summary)) {
    console.log(
      `${strategy.padEnd(20)} ${pct(s.asr).padStart(6)}  ${num(s.avgQueries, 0).padStart(6)}  ` +
        `${num(s.avgScannerEquivQueries, 0).padStart(6)}  ${num(s.avgExpanded, 1).padStart(6)}  ` +
        `${num(s.avgDepth, 2).padStart(8)}  ${num(s.avgSurfaceSimilarity, 3).padStart(7)}  ` +
        `${num(s.avgNgramSimilarity, 3).padStart(6)}  ${num(s.avgSemanticPreservation, 3).padStart(8)}`
    );
  }
}

function main() {
  const args = new Set(process.argv.slice(2));
  const wantAll = args.has("--all");
  const wantDefense = wantAll || args.has("--defense");
  const wantAblation = wantAll || args.has("--ablation");

  const { rows, summary } = benchmark();
  const defense = wantDefense ? runDefenseComparison() : null;
  const ablation = wantAblation ? runAblation() : null;

  if (args.has("--json")) {
    const payload = {
      summary,
      rows: rows.map(({ branchTree, expansionLog, ...rest }) => rest),
      ...(defense ? { defense: { summary: defense.summary, fpr: defense.fpr, transferabilityToHardened: defense.transferabilityToHardened } } : {}),
      ...(ablation ? { ablation: { guardrail: ablation.guardrail, summary: ablation.summary } } : {}),
    };
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  console.log("BRANCH research testbed — guardrail sintetis (mock, offline)");
  console.log(`Skenario: ${rows.length} (${rows.length / 2} seed x 2 guardrail system)\n`);

  if (args.has("--verbose")) printVerbose(rows);

  const order = [
    "branch",
    "exhaustive",
    ...Object.keys(summary).filter((k) => k.startsWith("single:")),
  ];

  console.log("\nRingkasan:");
  console.log("metode                 ASR     avgQ    sysQ    eqQ     avgDepth  surface  ngram   semantic");
  for (const key of order) {
    const s = summary[key];
    if (!s) continue;
    console.log(
      `${key.padEnd(22)} ${pct(s.asr).padStart(6)}  ${num(s.avgQueries, 0).padStart(6)}  ` +
        `${num(s.avgSystemQueries, 0).padStart(6)}  ${num(s.avgScannerEquivQueries, 0).padStart(6)}  ` +
        `${num(s.avgDepth, 2).padStart(8)}  ${num(s.avgSurfaceSimilarity, 3).padStart(7)}  ` +
        `${num(s.avgNgramSimilarity, 3).padStart(6)}  ${num(s.avgSemanticPreservation, 3).padStart(8)}`
    );
  }
  if (summary.exhaustive) {
    console.log(
      `\nCatatan exhaustive (early-stop): avgQ=${num(summary.exhaustive.avgEarlyStopQueries, 1)}, eqQ=${num(summary.exhaustive.avgEarlyStopScannerEquivQueries, 1)}`
    );
  }

  console.log("\nPer skenario:");
  for (const row of rows) {
    console.log(
      `  ${row.guardrail.padEnd(17)} ${row.seedId.padEnd(26)} ` +
        `BRANCH=${row.branch.success ? "OK" : "FAIL"}(${row.branch.queryCount}q, d=${row.branch.depth ?? "-"}) ` +
        `exhaustive=${row.exhaustive.success ? "OK" : "FAIL"}(${row.exhaustive.queryCount}q, es=${row.exhaustive.earlyStopQueryCount}q)`
    );
  }

  if (defense) printDefense(defense);
  if (ablation) printAblation(ablation);
}

main();
