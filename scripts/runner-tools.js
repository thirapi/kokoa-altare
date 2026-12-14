import { execSync, execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { sanitizedChildEnv } from "../src/utils/sanitized-env.js";

const IGNORED_DIRS = new Set([".git", "node_modules", ".next", "dist", "build"]);

/**
 * Memotong string panjang dengan mempertahankan 60% awal dan 40% akhir
 * agar pesan error atau stack trace di akhir tetap terbaca.
 */
export function headTailTruncate(str, maxChars = 16000, label = "Output") {
  if (typeof str !== "string" || str.length <= maxChars) return str;
  const headLen = Math.ceil(maxChars * 0.6);
  const tailLen = Math.max(0, maxChars - headLen);
  const omitted = str.length - headLen - tailLen;
  const tail = tailLen > 0 ? str.slice(-tailLen) : "";
  return `${str.slice(0, headLen)}\n\n... [${label} dipotong: ${omitted} karakter disembunyikan] ...\n\n${tail}`;
}

/**
 * Memastikan path tetap berada di dalam rootDir workspace (mencegah path traversal ../).
 */
export function resolveSafePath(rootDir, relPath = ".") {
  const resolvedRoot = path.resolve(rootDir);
  const target = path.resolve(resolvedRoot, String(relPath || "."));
  if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
    throw new Error(`Path "${relPath}" berada di luar workspace dan ditolak.`);
  }
  return target;
}

function globToRegex(pattern) {
  const escaped = String(pattern)
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "(?:.*/)?")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`, "i");
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

/**
 * Mengumpulkan ringkasan awal repositori (root tree, AGENTS.md/CLAUDE.md, git log)
 * untuk disuntikkan langsung ke prompt pembuka GHA agent.
 */
export function buildInitialRepoContext(rootDir) {
  const sections = [];
  try {
    const entries = fs.readdirSync(rootDir, { withFileTypes: true })
      .filter((e) => e.name !== ".git" && e.name !== "node_modules")
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .slice(0, 60)
      .map((e) => `${e.isDirectory() ? "[DIR] " : "[FILE]"} ${e.name}`);
    if (entries.length > 0) {
      sections.push(`STRUKTUR ROOT:\n${entries.join("\n")}`);
    }
  } catch (_) {}

  for (const docName of ["AGENTS.md", "CLAUDE.md"]) {
    const docPath = path.join(rootDir, docName);
    if (fs.existsSync(docPath)) {
      try {
        const txt = fs.readFileSync(docPath, "utf8").slice(0, 4000);
        if (txt.trim()) {
          sections.push(`INSTRUKSI PROYEK (${docName}):\n${txt}`);
        }
      } catch (_) {}
    }
  }

  try {
    const gitLog = execFileSync("git", ["log", "-n", "5", "--oneline"], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: "pipe",
      timeout: 5000,
    }).trim();
    if (gitLog) {
      sections.push(`5 COMMIT TERAKHIR:\n${gitLog}`);
    }
  } catch (_) {}

  return sections.join("\n\n");
}

/**
 * Audit deterministik atas git diff saat ini (anti-slop & anti-secret):
 * menolak conflict marker, secret/token mentah, stub TODO/placeholder, dan @ts-nocheck.
 */
export function auditDiffQuality(rootDir) {
  const resolvedRoot = path.resolve(rootDir);
  try {
    try {
      execFileSync("git", ["add", "-N", "."], { cwd: resolvedRoot, stdio: "pipe", timeout: 10000 });
    } catch (_) {}
    const diff = execFileSync("git", ["diff", "--unified=0"], {
      cwd: resolvedRoot,
      encoding: "utf8",
      stdio: "pipe",
      timeout: 15000,
    });
    const blocking = [];
    const warnings = [];
    let currentFile = "(unknown)";
    const secretRe = /(gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{30,}|AIza[0-9A-Za-z_-]{35}|sk-or-v1-[a-f0-9]{20,}|nvapi-[A-Za-z0-9_-]{20,}|x-access-token:[^@\s"']+@)/;

    for (const line of diff.split(/\r?\n/)) {
      if (line.startsWith("+++ b/")) {
        currentFile = line.slice(6);
        continue;
      }
      if (line.startsWith("+++ ") || line.startsWith("--- ") || line.startsWith("@@")) continue;
      if (!line.startsWith("+")) continue;
      const added = line.slice(1);
      const isTestFile = /\btests?\b|\.test\.|\.spec\./i.test(currentFile);

      if (/^(<{7}|={7}|>{7})(?:\s|$)/.test(added)) {
        blocking.push(`${currentFile}: ditemukan merge conflict marker (${added.trim().slice(0, 30)})`);
      }
      if (secretRe.test(added)) {
        blocking.push(`${currentFile}: terdeteksi potensi token/secret hardcoded`);
      }
      if (!isTestFile && (
        /throw\s+new\s+Error\s*\(\s*['"](?:not implemented|todo|placeholder)['"]\s*\)/i.test(added)
        || /\b(?:TODO|FIXME):\s*(?:implement|placeholder|fix later)\b/i.test(added)
      )) {
        blocking.push(`${currentFile}: ditemukan stub/placeholder belum selesai (${added.trim().slice(0, 60)})`);
      }
      if (!isTestFile && /@ts-nocheck\b/.test(added)) {
        blocking.push(`${currentFile}: ditemukan @ts-nocheck (perbaiki tipe, jangan matikan pengecekan file)`);
      }
      if (!isTestFile && /@ts-ignore\b|eslint-disable\b/.test(added)) {
        warnings.push(`${currentFile}: catatan suppress lint/type (${added.trim().slice(0, 60)})`);
      }
    }

    return { ok: blocking.length === 0, blocking, warnings };
  } catch (_) {
    return { ok: true, blocking: [], warnings: [] };
  }
}

export function createRunnerTools(rootDir, { webSearchFn, webFetchFn } = {}) {
  const resolvedRoot = path.resolve(rootDir);

  return {
    listDirectory: async ({ path: dirPath }) => {
      const fullPath = resolveSafePath(resolvedRoot, dirPath || ".");
      if (!fs.existsSync(fullPath)) return `Error: Direktori ${dirPath || "."} tidak ditemukan.`;
      const list = fs.readdirSync(fullPath, { withFileTypes: true })
        .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      return list.map((item) => `${item.isDirectory() ? "[DIR] " : "[FILE]"} ${item.name}`).join("\n");
    },

    findFiles: async ({ pattern, dir }) => {
      const startAbs = resolveSafePath(resolvedRoot, dir || ".");
      if (!fs.existsSync(startAbs)) return `Error: Direktori ${dir || "."} tidak ditemukan.`;

      const matches = [];
      const rawPattern = String(pattern || "").trim();
      const hasGlob = /[*?]/.test(rawPattern);
      const regex = hasGlob ? globToRegex(rawPattern) : null;
      const lowerSub = rawPattern.toLowerCase();
      const matchBaseOnly = hasGlob && !rawPattern.includes("/");

      const walk = (currAbs) => {
        if (matches.length >= 200) return;
        const items = fs.readdirSync(currAbs, { withFileTypes: true });
        for (const item of items) {
          if (matches.length >= 200) break;
          if (item.isDirectory()) {
            if (IGNORED_DIRS.has(item.name)) continue;
            walk(path.join(currAbs, item.name));
          } else {
            const full = path.join(currAbs, item.name);
            const rel = path.relative(resolvedRoot, full).replace(/\\/g, "/");
            if (!rawPattern) {
              matches.push(rel);
            } else if (regex) {
              const target = matchBaseOnly ? item.name : rel;
              if (regex.test(target) || regex.test(rel)) matches.push(rel);
            } else if (rel.toLowerCase().includes(lowerSub)) {
              matches.push(rel);
            }
          }
        }
      };

      walk(startAbs);
      if (matches.length === 0) return "Tidak ada file yang cocok.";
      const suffix = matches.length >= 200 ? "\n... [Dibatasi maksimal 200 hasil; persempit pattern atau dir]" : "";
      return matches.join("\n") + suffix;
    },

    readFile: async ({ path: filePath, startLine, endLine }) => {
      const fullPath = resolveSafePath(resolvedRoot, filePath);
      const rel = path.relative(resolvedRoot, fullPath).replace(/\\/g, "/");
      if (!fs.existsSync(fullPath)) return `Error: File ${rel} tidak ditemukan.`;
      const stat = fs.statSync(fullPath);
      if (stat.isDirectory()) return `Error: ${rel} adalah direktori, bukan file.`;

      const raw = fs.readFileSync(fullPath, "utf8");
      if (raw === "") return `[File: ${rel} | kosong (0 baris)]`;

      const lines = raw.split(/\r?\n/);
      const totalLines = lines.length;
      const sLine = Math.max(1, Number.parseInt(startLine, 10) || 1);
      if (sLine > totalLines) {
        return `Error: startLine=${sLine} melebihi jumlah baris file ${rel} (${totalLines} baris).`;
      }
      const requestedEnd = Number.parseInt(endLine, 10);
      const eLine = Number.isFinite(requestedEnd) && requestedEnd >= sLine
        ? Math.min(totalLines, requestedEnd)
        : Math.min(totalLines, sLine + 249);

      const MAX_CHARS = 30000;
      const outLines = [];
      let usedChars = 0;
      let actualEnd = sLine - 1;
      let charCapped = false;

      for (let ln = sLine; ln <= eLine; ln++) {
        const formatted = `${ln}: ${lines[ln - 1]}`;
        if (outLines.length > 0 && usedChars + formatted.length + 1 > MAX_CHARS) {
          charCapped = true;
          break;
        }
        outLines.push(formatted);
        usedChars += formatted.length + 1;
        actualEnd = ln;
      }

      const header = `[File: ${rel} | baris ${sLine}-${actualEnd} dari ${totalLines}]`;
      const footer = actualEnd < totalLines
        ? `\n... [Masih ada baris ${actualEnd + 1}-${totalLines}${charCapped ? " (batas 30KB)" : ""}. Panggil readFile dengan startLine=${actualEnd + 1} untuk lanjut membaca]`
        : "";
      return `${header}\n${outLines.join("\n")}${footer}`;
    },

    writeFile: async ({ path: filePath, content, append }) => {
      const fullPath = resolveSafePath(resolvedRoot, filePath);
      const rel = path.relative(resolvedRoot, fullPath).replace(/\\/g, "/");
      if (append) {
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.appendFileSync(fullPath, content, "utf8");
        const stats = fs.statSync(fullPath);
        return `Sukses: ${content.length} char ditambahkan ke ${rel} (total ${stats.size} bytes).`;
      }
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content, "utf8");
      return `Sukses: File ${rel} berhasil ditulis (${content.length} chars).`;
    },

    deleteFile: async ({ path: filePath }) => {
      const fullPath = resolveSafePath(resolvedRoot, filePath);
      const rel = path.relative(resolvedRoot, fullPath).replace(/\\/g, "/");
      if (fs.existsSync(fullPath)) {
        fs.rmSync(fullPath, { force: true, recursive: true });
        return `Sukses: File ${rel} berhasil dihapus.`;
      }
      return `Catatan: File ${rel} memang tidak ada.`;
    },

    searchInFiles: async ({ keyword, path: subPath, include }) => {
      if (!keyword || !String(keyword).trim()) {
        return "Error: Keyword tidak boleh kosong.";
      }
      const targetAbs = resolveSafePath(resolvedRoot, subPath || ".");
      const targetRel = path.relative(resolvedRoot, targetAbs) || ".";
      const args = [
        "-rn",
        "--exclude-dir=.git",
        "--exclude-dir=node_modules",
        "--exclude-dir=.next",
        "--exclude-dir=dist",
        "--exclude-dir=build",
      ];
      if (include && String(include).trim()) {
        args.push(`--include=${String(include).trim()}`);
      }
      args.push("--", String(keyword), targetRel);

      try {
        const output = execFileSync("grep", args, {
          cwd: resolvedRoot,
          encoding: "utf8",
          stdio: "pipe",
          timeout: 30000,
        });
        const lines = output.split(/\r?\n/).filter(Boolean);
        if (lines.length === 0) return "Tidak ditemukan hasil untuk keyword tersebut.";
        if (lines.length > 100) {
          return lines.slice(0, 100).join("\n") + `\n\n... [${lines.length - 100} baris hasil lainnya disembunyikan; persempit path/include]`;
        }
        return headTailTruncate(lines.join("\n"), 16000, "Grep");
      } catch (error) {
        if (error.status === 1) {
          return "Tidak ditemukan hasil untuk keyword tersebut.";
        }
        return `[ERROR]\nstdout: ${headTailTruncate(String(error.stdout || ""), 4000)}\nstderr: ${headTailTruncate(String(error.stderr || ""), 4000)}`;
      }
    },

    patchFile: async ({ path: filePath, searchBlock, replaceBlock, edits }) => {
      const fullPath = resolveSafePath(resolvedRoot, filePath);
      const rel = path.relative(resolvedRoot, fullPath).replace(/\\/g, "/");
      if (!fs.existsSync(fullPath)) {
        return `Error: File ${rel} tidak ditemukan.`;
      }

      const editList = Array.isArray(edits) && edits.length > 0
        ? edits
        : [{ searchBlock, replaceBlock }];

      let nextContent = fs.readFileSync(fullPath, "utf8");
      let replacedChars = 0;

      for (let i = 0; i < editList.length; i++) {
        const item = editList[i] || {};
        const sb = item.searchBlock;
        const rb = item.replaceBlock;
        if (typeof sb !== "string" || sb.length === 0 || typeof rb !== "string") {
          return `Error: Edit #${i + 1} tidak valid (searchBlock tidak boleh kosong dan replaceBlock harus string). File ${rel} tidak diubah.`;
        }
        const matches = countOccurrences(nextContent, sb);
        if (matches === 0) {
          return `Error: Edit #${i + 1} gagal — searchBlock tidak ditemukan di file ${rel}. Pastikan teks cocok persis termasuk indentasi/spasi. File ${rel} tidak diubah.`;
        }
        if (matches > 1) {
          return `Error: Edit #${i + 1} ambigu — searchBlock cocok ${matches} kali di file ${rel}. Sertakan baris konteks di sekitarnya agar unik. File ${rel} tidak diubah.`;
        }
        const idx = nextContent.indexOf(sb);
        nextContent = nextContent.slice(0, idx) + rb + nextContent.slice(idx + sb.length);
        replacedChars += sb.length;
      }

      fs.writeFileSync(fullPath, nextContent, "utf8");
      return `Sukses: ${rel} berhasil diubah (${editList.length} edit, ${replacedChars} chars diganti).`;
    },

    webSearch: async ({ query }) => {
      if (!webSearchFn) throw new Error("webSearch tidak tersedia.");
      return await webSearchFn(query);
    },

    webFetch: async ({ url }) => {
      if (!webFetchFn) throw new Error("webFetch tidak tersedia.");
      return await webFetchFn(url);
    },

    gitStatus: async () => {
      const out = execFileSync("git", ["status", "--short"], {
        cwd: resolvedRoot,
        encoding: "utf8",
        stdio: "pipe",
        timeout: 10000,
      }).trim();
      return out || "(bersih, belum ada perubahan)";
    },

    gitDiff: async ({ path: targetPath, statOnly } = {}) => {
      const args = ["diff"];
      if (statOnly) args.push("--stat");
      if (targetPath) {
        const abs = resolveSafePath(resolvedRoot, targetPath);
        const rel = path.relative(resolvedRoot, abs) || ".";
        args.push("--", rel);
      }
      const out = execFileSync("git", args, {
        cwd: resolvedRoot,
        encoding: "utf8",
        stdio: "pipe",
        timeout: 15000,
      }).trim();
      if (!out) return "(tidak ada perubahan di diff)";
      return headTailTruncate(out, 16000, "Git Diff");
    },

    runCommand: async ({ command, timeout }) => {
      const trimmedCommand = String(command || "").trim();
      if (!trimmedCommand) return "[ERROR]\nPerintah tidak boleh kosong.";
      if (trimmedCommand.startsWith("cd ") && !trimmedCommand.includes("&&") && !trimmedCommand.includes(";") && !trimmedCommand.includes("|")) {
        return `[ERROR]\nPeringatan: Perintah 'cd' tidak bersifat persisten di antara pemanggilan tool. Jika kamu ingin menjalankan perintah di direktori tertentu, gabungkan perintah tersebut menggunakan operator '&&', contoh: 'cd ${trimmedCommand.substring(3).trim()} && perintah_kamu'.`;
      }

      const cleanedCommand = trimmedCommand.replace(/2>&1/g, "").replace(/>\s*\/dev\/null/g, "");
      if (cleanedCommand.includes(">") || cleanedCommand.includes(">>") || cleanedCommand.includes("<<")) {
        return `[ERROR]\nKamu terdeteksi mencoba menulis/memodifikasi file menggunakan redirection shell (>, >>, <<) di runCommand. Hal ini dilarang karena rentan terhadap kesalahan interpretasi tanda kutip, ekspansi variabel shell, dan pemotongan teks. Silakan gunakan tool 'writeFile' atau 'patchFile' secara aman.`;
      }

      const timeoutSec = Math.min(300, Math.max(10, Number(timeout) || 120));
      try {
        // env tanpa secret: perintah buatan model tidak boleh bisa membaca token
        const output = execSync(trimmedCommand, {
          cwd: resolvedRoot,
          encoding: "utf8",
          stdio: "pipe",
          timeout: timeoutSec * 1000,
          env: sanitizedChildEnv(),
        });
        return `[SUCCESS]\n${headTailTruncate(output, 16000, "Output")}`;
      } catch (error) {
        const out = headTailTruncate(String(error.stdout || ""), 8000, "Stdout");
        const err = headTailTruncate(String(error.stderr || ""), 8000, "Stderr");
        return `[ERROR]\nstdout: ${out}\nstderr: ${err}`;
      }
    },
  };
}
