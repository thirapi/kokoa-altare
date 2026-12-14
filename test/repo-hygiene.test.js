// Penjaga regresi level repo: secret tidak boleh kembali ter-hardcode,
// workflow GHA & CI tetap aman, dan kode serverless tidak muncul kembali.
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (["node_modules", ".git", ".wrangler", ".data", "test", "dist"].includes(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(js|jsx|mjs|json|jsonc|ya?ml|toml)$/.test(name) || name === "Dockerfile") out.push(p);
  }
  return out;
}

describe("repo hygiene", () => {
  const files = walk(".").filter((f) => !f.endsWith("package-lock.json"));

  it("key Gemini lewat header, tidak di URL; log tidak mencetak potongan key", () => {
    const src = files.filter((f) => f.startsWith("src/") || f.startsWith("server/"));
    const inUrl = src.filter((f) => /generativelanguage\.googleapis\.com[^`"']*[?&]key=/.test(readFileSync(f, "utf8")));
    expect(inUrl).toEqual([]);
    const keyLog = src.filter((f) => /console\.(log|warn|error)\([^)]*key\.slice/i.test(readFileSync(f, "utf8"))
      || /\[Key: \$\{keyShort\}/.test(readFileSync(f, "utf8")));
    expect(keyLog).toEqual([]);
  });

  it("tidak ada secret runner yang ter-hardcode", () => {
    const offenders = files.filter((f) => readFileSync(f, "utf8").includes("kokoa-runner-secret"));
    expect(offenders).toEqual([]);
  });

  it("tidak ada token Telegram/GitHub/Gemini mentah di kode", () => {
    const patterns = [/\b\d{8,10}:AA[A-Za-z0-9_-]{30,}\b/, /\bghp_[A-Za-z0-9]{30,}\b/, /\bgithub_pat_[A-Za-z0-9_]{40,}\b/, /\bAIza[0-9A-Za-z_-]{35}\b/];
    const offenders = files.filter((f) => {
      const s = readFileSync(f, "utf8");
      return patterns.some((p) => p.test(s));
    });
    expect(offenders).toEqual([]);
  });

  it("workflow kokoa-dev punya timeout, concurrency, notifikasi gagal, dan RUNNER_SECRET", () => {
    const y = readFileSync(".github/workflows/kokoa-dev.yml", "utf8");
    expect(y).toMatch(/timeout-minutes:\s*\d+/);
    expect(y).toMatch(/concurrency:/);
    expect(y).toMatch(/if:\s*failure\(\)/);
    expect(y).toMatch(/RUNNER_SECRET:\s*\$\{\{\s*secrets\.RUNNER_SECRET\s*\}\}/);
  });

  it("CI workflow menjalankan npm test", () => {
    const y = readFileSync(".github/workflows/deploy.yml", "utf8");
    expect(y).toMatch(/npm test/);
    expect(y).not.toMatch(/wrangler/);
  });

  it("konfigurasi native valid dan tidak ada dependensi wrangler", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    expect(pkg.devDependencies?.wrangler).toBeUndefined();
    expect(pkg.dependencies?.wrangler).toBeUndefined();
    const cfg = JSON.parse(readFileSync("config.json", "utf8"));
    expect(cfg.AI_PROVIDERS).toBeTruthy();
    expect(cfg.AI_PROVIDERS).not.toContain("workersai");
    expect(cfg.GEMINI_SYSTEM_PERSONA).toMatch(/cocoa/);
    expect(cfg.ALTARE_GATEWAY_URL).toBeUndefined();
  });

  it("src/ dan server/ bersih dari referensi runtime serverless lama", () => {
    const code = files.filter((f) => f.startsWith("src/") || f.startsWith("server/"));
    const forbidden = /\b(HF_SPACES_URL|VERCEL_AGENT_URL|ALTARE_GATEWAY_URL|ALTARE_AGENT_URL|IS_SPACES|VECTORIZE)\b/;
    const offenders = code.filter((f) => forbidden.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });
});
