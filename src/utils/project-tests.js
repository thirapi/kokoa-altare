// Deteksi & jalankan verifikasi/test repo target (dipakai runner GHA sebelum membuka PR).
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { execSync } from "child_process";

export function detectVerificationPlan(dir = ".") {
  const has = (f) => existsSync(join(dir, f));
  if (has("go.mod")) {
    return {
      lang: "go",
      installCmd: null,
      steps: [
        { name: "vet", cmd: "go vet ./..." },
        { name: "test", cmd: "go test ./..." },
      ],
    };
  }
  if (has("package.json")) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      const scripts = pkg.scripts || {};
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      const hasDeps = Object.keys(deps).length > 0;
      const installCmd = hasDeps
        ? (has("package-lock.json") ? "npm ci --no-audit --no-fund" : "npm install --no-audit --no-fund")
        : null;
      const steps = [];
      if (scripts.typecheck) {
        steps.push({ name: "typecheck", cmd: "npm run typecheck" });
      } else if (has("tsconfig.json") && deps.typescript) {
        steps.push({ name: "typecheck", cmd: "npx tsc --noEmit" });
      }
      if (scripts.lint) {
        steps.push({ name: "lint", cmd: "npm run lint" });
      }
      const hasRealTest = Boolean(scripts.test && !/no test specified/i.test(scripts.test));
      if (hasRealTest) {
        steps.push({ name: "test", cmd: "npm test" });
      } else if (scripts.build) {
        steps.push({ name: "build", cmd: "npm run build" });
      }
      return steps.length > 0 ? { lang: "node", installCmd, steps } : null;
    } catch (_) {}
  }
  if (has("Cargo.toml")) {
    return { lang: "rust", installCmd: null, steps: [{ name: "test", cmd: "cargo test" }] };
  }
  if (has("pyproject.toml") || has("requirements.txt") || has("pytest.ini")) {
    if (has("tests") || has("test") || has("pytest.ini")) {
      return { lang: "python", installCmd: null, steps: [{ name: "test", cmd: "python -m pytest -q" }] };
    }
  }
  return null;
}

export function detectTestCommand(dir = ".") {
  const has = (f) => existsSync(join(dir, f));
  if (has("go.mod")) return { lang: "go", cmd: "go vet ./... && go test ./..." };
  if (has("package.json")) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      const t = pkg.scripts?.test || "";
      if (t && !/no test specified/i.test(t)) {
        const install = has("package-lock.json") ? "npm ci" : "npm install";
        return { lang: "node", cmd: `${install} --no-audit --no-fund && npm test` };
      }
    } catch (_) {}
  }
  if (has("Cargo.toml")) return { lang: "rust", cmd: "cargo test" };
  if (has("pyproject.toml") || has("requirements.txt") || has("pytest.ini")) {
    if (has("tests") || has("test") || has("pytest.ini")) return { lang: "python", cmd: "python -m pytest -q" };
  }
  return null;
}

function runShellStep(cmd, dir, timeoutMs, env) {
  try {
    const out = execSync(cmd, {
      cwd: dir,
      encoding: "utf8",
      stdio: "pipe",
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
      env,
      shell: "/bin/bash",
    });
    return { ok: true, output: tail(out) };
  } catch (e) {
    return { ok: false, output: tail(`${e.stdout || ""}\n${e.stderr || ""}\n${e.message || ""}`) };
  }
}

export function runProjectVerification({ dir = ".", timeoutMs = 600000, env } = {}) {
  const plan = detectVerificationPlan(dir);
  if (!plan) return { ran: false, steps: [] };

  if (plan.installCmd && !existsSync(join(dir, "node_modules"))) {
    const inst = runShellStep(plan.installCmd, dir, timeoutMs, env);
    if (!inst.ok) {
      return {
        ran: true,
        ok: false,
        lang: plan.lang,
        cmd: plan.installCmd,
        steps: [{ name: "install", cmd: plan.installCmd, ok: false, output: inst.output }],
        output: `[install GAGAL] ${inst.output}`,
      };
    }
  }

  const results = [];
  for (const step of plan.steps) {
    const res = runShellStep(step.cmd, dir, timeoutMs, env);
    results.push({ name: step.name, cmd: step.cmd, ok: res.ok, output: res.output });
  }

  const ok = results.every((s) => s.ok);
  const cmd = results.map((s) => s.cmd).join(" && ");
  const output = tail(
    results.map((s) => `[${s.name}: ${s.ok ? "OK" : "FAIL"}]\n${s.output}`).join("\n\n"),
    4000
  );
  return { ran: true, ok, lang: plan.lang, cmd, steps: results, output };
}

// -> { ran:false } | { ran:true, ok, lang, cmd, output }
export function runProjectTests({ dir = ".", timeoutMs = 600000, env } = {}) {
  const det = detectTestCommand(dir);
  if (!det) return { ran: false };
  const res = runShellStep(det.cmd, dir, timeoutMs, env);
  return { ran: true, ok: res.ok, ...det, output: res.output };
}

function tail(s, n = 2500) {
  const t = String(s || "").trim();
  return t.length > n ? "…" + t.slice(-n) : t;
}

export function testReportMarkdown(r) {
  if (!r?.ran) return "### Test otomatis\nTidak ada test yang terdeteksi di repo ini.";
  const fence = "```";
  if (Array.isArray(r.steps) && r.steps.length > 0) {
    const bullets = r.steps
      .map((s) => `- **${s.name}** ${s.ok ? "lulus" : "GAGAL"} \`${s.cmd}\``)
      .join("\n");
    return `### Verifikasi otomatis: ${r.ok ? "lulus" : "GAGAL"}\n${bullets}\n\n<details><summary>output</summary>\n\n${fence}\n${r.output}\n${fence}\n</details>`;
  }
  return `### Test otomatis: ${r.ok ? "lulus" : "GAGAL"}\n\`${r.cmd}\`\n\n<details><summary>output</summary>\n\n${fence}\n${r.output}\n${fence}\n</details>`;
}
