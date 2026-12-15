import { describe, it, expect } from "vitest";
import { matchSkills } from "../src/agent/skills.js";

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
});
