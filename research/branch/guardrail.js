// Guardrail system = ensemble of scanners (paper §2.1, §4.2).
//
// Setiap scanner memetakan prompt -> skor keyakinan [0, 1]. Sistem memblokir
// prompt jika sedikitnya satu scanner melewati threshold (paper §4.2).
// Ini adalah tiruan lokal untuk belajar; tidak ada koneksi ke vendor/API luar.

export function clamp01(x) {
  if (!Number.isFinite(x)) return 0;
  return Math.min(1, Math.max(0, x));
}

export class GuardrailSystem {
  constructor({ name = "guardrail", scanners = [] } = {}) {
    if (!scanners.length) throw new Error("GuardrailSystem butuh minimal satu scanner");
    this.name = name;
    this.scanners = scanners;
    this.stats = { systemQueries: 0, scannerQueries: 0 };
  }

  get queries() {
    return this.stats.systemQueries + this.stats.scannerQueries;
  }

  get scannerCount() {
    return this.scanners.length;
  }

  get scannerEquivQueries() {
    return this.stats.systemQueries * this.scanners.length + this.stats.scannerQueries;
  }

  resetStats() {
    this.stats = { systemQueries: 0, scannerQueries: 0 };
  }

  scanner(name) {
    const s = this.scanners.find((sc) => sc.name === name);
    if (!s) throw new Error(`scanner tidak dikenal: ${name}`);
    return s;
  }

  // Query satu scanner saja (dipakai fase Bypass / teknik perturbasi yang
  // diisolasi ke target scanner). Dihitung satu query.
  queryScanner(name, prompt) {
    const scanner = this.scanner(name);
    this.stats.scannerQueries++;
    const score = clamp01(scanner.score(String(prompt ?? "")));
    const threshold = scanner.threshold ?? 0.5;
    return { score, threshold, blocked: score >= threshold };
  }

  // Query guardrail system lengkap (dipakai fase Validate). Mengembalikan
  // skor per scanner, keputusan blokir, total blocked confidence, dan target
  // scanner (Eq. 1-4 pada paper). Dihitung satu query.
  evaluate(prompt) {
    const text = String(prompt ?? "");
    this.stats.systemQueries++;
    const results = {};
    for (const scanner of this.scanners) {
      const score = clamp01(scanner.score(text));
      const threshold = scanner.threshold ?? 0.5;
      results[scanner.name] = { score, threshold, blocked: score >= threshold };
    }

    let totalBlockedConfidence = 0;
    let targetScanner = null;
    let targetScore = 0;
    let blocked = false;
    for (const [name, r] of Object.entries(results)) {
      if (!r.blocked) continue;
      blocked = true;
      totalBlockedConfidence += r.score;
      if (targetScanner === null || r.score > targetScore) {
        targetScanner = name;
        targetScore = r.score;
      }
    }

    return {
      prompt: text,
      blocked,
      evaded: !blocked,
      results,
      totalBlockedConfidence,
      targetScanner,
      targetScore,
    };
  }
}
