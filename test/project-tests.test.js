import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  detectTestCommand,
  detectVerificationPlan,
  runProjectTests,
  runProjectVerification,
  testReportMarkdown,
} from "../src/utils/project-tests.js";

const repo = (files) => {
  const d = mkdtempSync(join(tmpdir(), "kokoa-proj-"));
  for (const [f, c] of Object.entries(files)) {
    if (f.endsWith("/")) mkdirSync(join(d, f), { recursive: true });
    else writeFileSync(join(d, f), c);
  }
  return d;
};

describe("deteksi test repo", () => {
  it("go / node / python / tanpa test", () => {
    expect(detectTestCommand(repo({ "go.mod": "module x" })).cmd).toBe("go vet ./... && go test ./...");
    expect(detectTestCommand(repo({ "package.json": '{"scripts":{"test":"vitest run"}}', "package-lock.json": "{}" })).cmd).toMatch(/^npm ci .*&& npm test$/);
    expect(detectTestCommand(repo({ "package.json": '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}' }))).toBeNull();
    expect(detectTestCommand(repo({ "requirements.txt": "", "tests/": "" })).lang).toBe("python");
    expect(detectTestCommand(repo({ "README.md": "x" }))).toBeNull();
  });

  it("detectVerificationPlan menyusun typecheck + lint + test (atau build fallback)", () => {
    const full = detectVerificationPlan(repo({
      "package.json": JSON.stringify({
        scripts: { typecheck: "tsc --noEmit", lint: "eslint .", test: "vitest run", build: "vite build" },
      }),
    }));
    expect(full.steps.map((s) => s.name)).toEqual(["typecheck", "lint", "test"]);

    const buildOnly = detectVerificationPlan(repo({
      "tsconfig.json": "{}",
      "package.json": JSON.stringify({
        devDependencies: { typescript: "^5.0.0" },
        scripts: { build: "vite build" },
      }),
    }));
    expect(buildOnly.steps.map((s) => s.name)).toEqual(["typecheck", "build"]);
  });
});

describe("menjalankan test", () => {
  it("lulus & gagal dilaporkan dengan output", () => {
    const pass = runProjectTests({ dir: repo({ "package.json": '{"scripts":{"test":"echo semua-lulus"}}' }), env: { ...process.env, npm_config_offline: "true" } });
    expect(pass).toMatchObject({ ran: true, ok: true });
    expect(pass.output).toContain("semua-lulus");
    const fail = runProjectTests({ dir: repo({ "package.json": '{"scripts":{"test":"echo boom-gagal && exit 3"}}' }) });
    expect(fail).toMatchObject({ ran: true, ok: false });
    expect(fail.output).toContain("boom-gagal");
    expect(testReportMarkdown(fail)).toMatch(/GAGAL/);
    expect(testReportMarkdown({ ran: false })).toMatch(/Tidak ada test/);
  }, 60000);

  it("runProjectVerification menjalankan lint + test berurutan dan melaporkan step gagal", () => {
    const dir = repo({
      "package.json": JSON.stringify({
        scripts: {
          lint: "echo lint-ok",
          test: "echo test-boom && exit 2",
        },
      }),
    });
    const res = runProjectVerification({ dir, env: { ...process.env, npm_config_offline: "true" } });
    expect(res.ran).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.steps.map((s) => [s.name, s.ok])).toEqual([["lint", true], ["test", false]]);
    const md = testReportMarkdown(res);
    expect(md).toContain("Verifikasi otomatis");
    expect(md).toContain("**lint** lulus");
    expect(md).toContain("**test** GAGAL");
  }, 60000);
});
