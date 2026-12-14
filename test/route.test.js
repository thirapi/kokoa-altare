import { describe, it, expect } from "vitest";
import { isSmallTalk } from "../src/agent/route.js";
import { hasRepoSignal, detectScope } from "../src/agent/scope.js";

describe("scope helpers", () => {
  it("hasRepoSignal", () => {
    expect(hasRepoSignal("ada error di kode ini")).toBe(true);
    expect(hasRepoSignal("push ke thirapi/htmx")).toBe(true);
    expect(hasRepoSignal("siang/malam enaknya makan apa")).toBe(false);
    expect(hasRepoSignal("")).toBe(false);
    expect(hasRepoSignal(null)).toBe(false);
  });

  it("detectScope tetap konsisten", () => {
    expect(detectScope("buat issue baru di github")).toBe("repo");
    expect(detectScope("buatkan fitur dark mode di website react")).toBe("repo");
    expect(detectScope("refactor middleware api backend")).toBe("repo");
    expect(detectScope("oke")).toBe("continue");
    expect(detectScope("kok masih gak bisa sih", ["fix bug repo"])).toBe("continue");
    expect(detectScope("ceritain sejarah kota hiroshima dong")).toBe("general");
    expect(detectScope("tolong rangkum halaman https://example.com/release-notes")).toBe("general");
  });
});

describe("isSmallTalk", () => {
  it.each(["hai", "haii!", "halo", "hallo cocoa", "pagi", "makasih ya", "thanks", "wkwkwk", "selamat malam"])(
    "%s -> true", (t) => expect(isSmallTalk(t)).toBe(true));

  it("tidak salah tangkap kalimat tugas", () => {
    expect(isSmallTalk("halo tolong cek bug di repo thirapi/x sekarang ya")).toBe(false);
    expect(isSmallTalk("hiroshima itu di mana")).toBe(false);
  });
});
