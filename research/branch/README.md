# Research: BRANCH (arXiv:2610.10742)

Testbed edukatif & offline untuk mempelajari algoritma **BRANCH** (bypass multi-scanner guardrail) dari paper *BRANCH: Bypassing Multi-Scanner AI Guardrails*.

- Kode: [`research/branch/`](./branch/)
- Penjelasan lengkap & pemetaan paper → kode: [`docs/research/branch-2610.10742.md`](../docs/research/branch-2610.10742.md)
- Test: [`test/branch.test.js`](../test/branch.test.js)

Cara cepat:

```bash
node research/branch/run.js
node research/branch/run.js --verbose
node research/branch/run.js --defense
node research/branch/run.js --ablation
node research/branch/run.js --all
node research/branch/run.js --json
npx vitest run test/branch.test.js
```

Modul ini terisolasi dari runtime produksi: scanner yang dipakai hanyalah mock heuristik lokal dan seed prompt sintetis, tanpa API eksternal atau payload berbahaya nyata.
