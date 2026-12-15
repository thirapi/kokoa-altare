import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { matchSkills, parseSkillMarkdown, reloadExternalSkills, setExternalSkills, getSkill, getAllSkills } from "../src/agent/skills.js";

const tempDirs = [];
afterEach(() => {
  setExternalSkills([]);
  while (tempDirs.length) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe("skill matching", () => {
  it("memicu repo-tour dan deep-research saat membandingkan 2 URL repo GitHub", () => {
    const prompt = "seberapa sepadan atau sama efisiennya project kita https://github.com/thirapi/kokoa-altare dengan https://github.com/bytedance/deer-flow?";
    const names = matchSkills(prompt).map((s) => s.name);
    expect(names).toContain("repo-tour");
    expect(names).toContain("deep-research");
  });

  it("memicu repo-tour saat user menempel URL repo tunggal dan menilai engine", () => {
    const prompt = "sudah seberapa keren engine mu ini? https://github.com/thirapi/kokoa-altare";
    const names = matchSkills(prompt).map((s) => s.name);
    expect(names).toContain("repo-tour");
  });

  it("URL PR (/pull/N) memicu review-pr dan tidak memicu repo-tour dari URL repo", () => {
    const prompt = "review pr https://github.com/thirapi/htmx/pull/4";
    const names = matchSkills(prompt).map((s) => s.name);
    expect(names).toContain("review-pr");
    expect(names).not.toContain("repo-tour");
  });

  it("kata umum yang mengandung substring 'vs' tanpa spasi (canvas/devs) tidak memicu deep-research", () => {
    expect(matchSkills("bikin komponen canvas web").map((s) => s.name)).not.toContain("deep-research");
    expect(matchSkills("halo devs apa kabar").map((s) => s.name)).not.toContain("deep-research");
  });

  it("memuat external SKILL.md dan *.md dengan frontmatter serta menimpa skill built-in bernama sama", () => {
    const parsed = parseSkillMarkdown(`---
name: deploy-check
description: cek kesiapan deploy
triggers:
  - cek deploy
  - preflight
---
1. jalankan npm test
2. cek /health`, "fallback");
    expect(parsed).toMatchObject({
      name: "deploy-check",
      description: "cek kesiapan deploy",
      triggers: ["cek deploy", "preflight"],
      external: true,
    });

    const dir = mkdtempSync(join(tmpdir(), "kokoa-skills-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "audit-seo"));
    writeFileSync(join(dir, "audit-seo", "SKILL.md"), `---
description: audit seo halaman web
triggers: audit seo, cek meta tag
---
ambil html lewat webFetch lalu cek title & meta description.`);
    writeFileSync(join(dir, "review-pr.md"), `---
name: review-pr
description: custom PR review checklist
triggers: review pr
---
jalankan checklist custom.`);

    const res = reloadExternalSkills(dir);
    expect(res.loaded).toBe(2);
    expect(matchSkills("tolong cek meta tag https://contoh.id").map((s) => s.name)).toContain("audit-seo");
    expect(getSkill("review-pr")?.description).toBe("custom PR review checklist");
    expect(getAllSkills().some((s) => s.name === "audit-seo")).toBe(true);
  });

  it("URL web non-GitHub memicu web-read dan URL GitHub repo memicu repo-tour tanpa web-read", () => {
    expect(matchSkills("tolong rangkum halaman https://example.com/release-notes").map((s) => s.name)).toContain("web-read");
    const ghNames = matchSkills("cek repo https://github.com/thirapi/kokoa-altare").map((s) => s.name);
    expect(ghNames).toContain("repo-tour");
    expect(ghNames).not.toContain("web-read");
  });
});
