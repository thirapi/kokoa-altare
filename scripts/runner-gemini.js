import { GoogleGenerativeAI } from "@google/generative-ai";
import { execSync } from "child_process";
import { compactWithEvicted, buildEvictedNoteMessage } from "../src/agent/compaction.js";
import { headTailTruncate, auditDiffQuality } from "./runner-tools.js";

const shuffle = (array) => {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [array[i], array[j]] = [array[j], array[i]];
  }
  return array;
};

const READ_ONLY_RUNNER_TOOLS = new Set([
  "listDirectory",
  "findFiles",
  "readFile",
  "searchInFiles",
  "gitStatus",
  "gitDiff",
  "webSearch",
  "webFetch",
]);

const OPENAI_ENDPOINTS = {
  nvidia: {
    url: "https://integrate.api.nvidia.com/v1/chat/completions",
    errorPrefix: "NVIDIA_API_ERROR",
  },
  openrouter: {
    url: "https://openrouter.ai/api/v1/chat/completions",
    errorPrefix: "OPENROUTER_API_ERROR",
    extraHeaders: {
      "HTTP-Referer": "https://github.com/thirapi/kokoa-altare",
      "X-Title": "Cocoa Runner",
    },
  },
  groq: {
    url: "https://api.groq.com/openai/v1/chat/completions",
    errorPrefix: "GROQ_API_ERROR",
  },
  cerebras: {
    url: "https://api.cerebras.ai/v1/chat/completions",
    errorPrefix: "CEREBRAS_API_ERROR",
  },
};

const toolsDefinition = [
  {
    functionDeclarations: [
      {
        name: "listDirectory",
        description: "Melihat daftar file dan folder dalam sebuah direktori lokal.",
        parameters: {
          type: "OBJECT",
          properties: {
            path: { type: "STRING", description: "Path direktori (contoh: '.', 'src/components')." },
          },
          required: ["path"],
        },
      },
      {
        name: "findFiles",
        description: "Mencari path file berdasarkan pola glob (mis. '*.test.js', 'src/**/*.ts') atau substring nama file di dalam repositori.",
        parameters: {
          type: "OBJECT",
          properties: {
            pattern: { type: "STRING", description: "Pola glob atau potongan nama file (contoh: '*.js', 'auth', 'src/**/*.tsx')." },
            dir: { type: "STRING", description: "Subdirektori awal pencarian opsional (default: '.')." },
          },
          required: ["pattern"],
        },
      },
      {
        name: "readFile",
        description: "Membaca isi file teks dengan nomor baris (default baris 1-250). Gunakan startLine/endLine untuk membaca bagian lain dari file besar.",
        parameters: {
          type: "OBJECT",
          properties: {
            path: { type: "STRING", description: "Path lengkap ke file (contoh: 'package.json')." },
            startLine: { type: "NUMBER", description: "Nomor baris awal (1-based, default 1)." },
            endLine: { type: "NUMBER", description: "Nomor baris akhir opsional (default startLine + 249)." },
          },
          required: ["path"],
        },
      },
      {
        name: "writeFile",
        description: "MENULIS file baru atau MENIMPA file yang sudah ada. Untuk perubahan kecil pada file yang sudah ada, utamakan `patchFile`.",
        parameters: {
          type: "OBJECT",
          properties: {
            path: { type: "STRING", description: "Path lengkap ke file." },
            content: { type: "STRING", description: "Isi file yang baru atau yang akan ditambahkan." },
            append: { type: "BOOLEAN", description: "Set true untuk menambahkan ke akhir file. Default false." },
          },
          required: ["path", "content"],
        },
      },
      {
        name: "deleteFile",
        description: "Menghapus file lokal.",
        parameters: {
          type: "OBJECT",
          properties: {
            path: { type: "STRING", description: "Path lengkap ke file yang akan dihapus." },
          },
          required: ["path"],
        },
      },
      {
        name: "searchInFiles",
        description: "Mencari teks/pola di file proyek (grep aman tanpa interpolasi shell, mengecualikan .git/node_modules/dist/build, maks 100 baris hasil).",
        parameters: {
          type: "OBJECT",
          properties: {
            keyword: { type: "STRING", description: "Kata kunci atau pola regex yang dicari." },
            path: { type: "STRING", description: "File atau direktori target opsional (default: '.')." },
            include: { type: "STRING", description: "Filter glob nama file opsional (contoh: '*.js', '*.ts')." },
          },
          required: ["keyword"],
        },
      },
      {
        name: "patchFile",
        description: "Mengganti blok kode pada file yang sudah ada secara atomik (menolak jika tidak ketemu atau ambigu >1 kecocokan). Mendukung 1 edit (`searchBlock`+`replaceBlock`) atau banyak edit sekaligus (`edits`).",
        parameters: {
          type: "OBJECT",
          properties: {
            path: { type: "STRING", description: "Path lengkap ke file yang akan dimodifikasi." },
            searchBlock: { type: "STRING", description: "Teks/kode persis yang akan diganti (harus unik di file)." },
            replaceBlock: { type: "STRING", description: "Teks/kode baru pengganti." },
            edits: {
              type: "ARRAY",
              description: "Daftar edit atomik { searchBlock, replaceBlock } untuk beberapa lokasi dalam satu file.",
              items: {
                type: "OBJECT",
                properties: {
                  searchBlock: { type: "STRING" },
                  replaceBlock: { type: "STRING" },
                },
                required: ["searchBlock", "replaceBlock"],
              },
            },
          },
          required: ["path"],
        },
      },
      {
        name: "runCommand",
        description: "Menjalankan perintah bash di terminal (contoh: 'npm test', 'npm run build', 'npx tsc --noEmit').",
        parameters: {
          type: "OBJECT",
          properties: {
            command: { type: "STRING", description: "Perintah bash yang akan dijalankan." },
            timeout: { type: "NUMBER", description: "Batas waktu detik opsional (10-300, default 120)." },
          },
          required: ["command"],
        },
      },
      {
        name: "finishTask",
        description: "Panggil ini setelah semua tugas selesai dan terverifikasi.",
        parameters: {
          type: "OBJECT",
          properties: {
            commitMessage: { type: "STRING", description: "Mode CODE (WAJIB): pesan commit deskriptif dalam bahasa Inggris, contoh: 'feat: add dark mode toggle'." },
            branchName: { type: "STRING", description: "Mode CODE (opsional)." },
            prTitle: { type: "STRING", description: "Mode CODE (WAJIB): judul PR deskriptif." },
            prBody: { type: "STRING", description: "Mode CODE: body PR opsional. Mode analysis: laporan analisis." },
            hasModifications: { type: "BOOLEAN", description: "true jika ada perubahan file di mode code; false di mode analysis." },
            analysis: { type: "STRING", description: "Mode analysis: laporan analisis lengkap." },
          },
          required: ["hasModifications", "commitMessage", "prTitle"],
        },
      },
      {
        name: "webSearch",
        description: "Mencari informasi terkini di internet berdasarkan query.",
        parameters: {
          type: "OBJECT",
          properties: {
            query: { type: "STRING", description: "Kata kunci pencarian." },
          },
          required: ["query"],
        },
      },
      {
        name: "webFetch",
        description: "Membaca isi halaman web dari URL.",
        parameters: {
          type: "OBJECT",
          properties: {
            url: { type: "STRING", description: "URL halaman yang ingin dibaca." },
          },
          required: ["url"],
        },
      },
      {
        name: "gitStatus",
        description: "Melihat daftar file yang berubah/baru di workspace saat ini (`git status --short`).",
        parameters: {
          type: "OBJECT",
          properties: {},
        },
      },
      {
        name: "gitDiff",
        description: "Melihat diff perubahan kode lokal sebelum finishTask untuk self-audit (opsional filter path atau statOnly).",
        parameters: {
          type: "OBJECT",
          properties: {
            path: { type: "STRING", description: "Path file/folder opsional untuk memfilter diff." },
            statOnly: { type: "BOOLEAN", description: "Set true untuk melihat ringkasan file berubah saja (--stat)." },
          },
        },
      },
      {
        name: "spawnSubagents",
        description: "Menjalankan 1-4 sub-agent lokal secara paralel (read-only, konteks terisolasi) untuk membaca beberapa folder/modul atau me-review kode sebelum Lead mengedit/menjawab.",
        parameters: {
          type: "OBJECT",
          properties: {
            tasks: {
              type: "ARRAY",
              description: "Daftar sub-tugas paralel (maksimal 4).",
              items: {
                type: "OBJECT",
                properties: {
                  role: { type: "STRING", enum: ["explorer", "reviewer", "researcher"], description: "Peran worker." },
                  goal: { type: "STRING", description: "Instruksi spesifik yang harus ditelusuri/audit sub-agent." },
                  model_tier: { type: "STRING", enum: ["fast", "smart"], description: "Opsional: 'fast' (model ringan) atau 'smart' (120B)." },
                },
                required: ["role", "goal"],
              },
            },
          },
          required: ["tasks"],
        },
      },
    ],
  },
];

const codeModeInstruction = `Kamu adalah Senior Software Engineer (Kokoa Dev Agent) yang berjalan di dalam GitHub Actions Ubuntu Runner.
Tugasmu adalah memperbaiki kode, menambahkan fitur, atau memecahkan masalah berdasarkan instruksi user.

Tools yang tersedia:
- findFiles: mencari path file berdasarkan glob/nama (cepat, mengecualikan node_modules/.git).
- listDirectory: melihat isi folder tertentu.
- readFile: membaca file dengan nomor baris (default 250 baris; pakai startLine/endLine untuk file besar).
- searchInFiles: mencari kode/simbol di seluruh file (bisa filter path & include).
- patchFile: mengedit file yang sudah ada (harus unik; mendukung multi-edit lewat \`edits\`). Utamakan ini dibanding writeFile untuk file yang sudah ada!
- writeFile: menulis file baru atau menimpa file.
- deleteFile: untuk menghapus file lokal.
- gitStatus / gitDiff: untuk meninjau ulang semua perubahan sebelum finishTask.
- spawnSubagents: menjalankan 1-4 sub-agent read-only paralel untuk menelusuri modul/folder besar atau audit kode tanpa memenuhi konteks utamamu.
- runCommand: menjalankan perintah shell/build/test (timeout default 120s, maks 300s).
- finishTask: panggil setelah semua perubahan + verifikasi build/test selesai.

ATURAN KERJA:
1. EKSPLORASI PARALEL: Kamu BOLEH memanggil beberapa tool read-only (readFile, findFiles, searchInFiles, listDirectory, gitDiff) sekaligus dalam satu giliran, atau memakai \`spawnSubagents\` untuk proyek besar agar lebih cepat & hemat konteks.
2. SELALU baca file (readFile) sebelum mengeditnya agar nomor baris dan indentasi persis.
3. Untuk edit file yang sudah ada, pakai \`patchFile\`. Jika \`patchFile\` menolak karena duplikat, tambahkan konteks baris di sekitarnya.
4. KAMU SUDAH DI ROOT REPO. Jangan jalankan \`mkdir repo\` / \`git init\` / \`git add\` / \`git commit\` / \`git push\` — executor menangani git & PR secara otomatis.
5. Jangan menulis file memakai shell redirection (\`>\`, \`>>\`, \`<<\`) di \`runCommand\`; pakai \`writeFile\` atau \`patchFile\`.
6. VERIFIKASI WAJIB: Setelah perubahan selesai, jalankan build/test via \`runCommand\` dan tinjau \`gitDiff\` sebelum memanggil \`finishTask\`. Jangan tinggalkan conflict marker, placeholder/TODO kosong, \`@ts-nocheck\`, atau token rahasia. Di \`finishTask\`, audit diff + verifikasi repo (typecheck/lint/test/build) juga dijalankan otomatis; jika gagal, perbaiki sebelum lanjut.
7. Saat memanggil \`finishTask\` di mode CODE, wajib isi \`commitMessage\`, \`prTitle\`, dan \`hasModifications=true\`.`;

const analysisModeInstruction = `Kamu adalah Senior Code Analyst (Kokoa Analysis Agent) di GitHub Actions Ubuntu Runner.
Tugasmu: baca kode sumber langsung secara mendalam dan hasilkan laporan analisis teknis yang konkret (dengan nama file, nomor baris, dan kutipan kode asli).

Tools: findFiles, listDirectory, readFile (bernomor baris, mendukung startLine/endLine), searchInFiles, spawnSubagents, runCommand, webSearch, finishTask.
Kamu boleh memanggil beberapa tool read-only secara paralel dalam satu giliran (atau memakai \`spawnSubagents\` untuk membagi penelusuran folder/modul secara paralel).

ATURAN ANALISIS:
1. Gunakan struktur root yang sudah diberikan, lalu baca file kunci (manifest/config & source inti) menggunakan \`readFile\`. Untuk file panjang, lanjutkan dengan \`startLine\`.
2. Gunakan \`searchInFiles\` untuk melacak fungsi/simbol/potensi masalah spesifik.
3. Jangan menebak isi file yang belum kamu baca.
4. Format laporan Markdown lengkap:
   - # Analisis Repo
   - ## 1. Ringkasan
   - ## 2. Analisis File Kunci (tujuan, simbol/kode penting, isu jika ada)
   - ## 3. Alur Data & Arsitektur (sertakan file:baris)
   - ## 4. Potensi Masalah & Risiko ([Kritis/Tinggi/Sedang/Rendah] + file:baris)
   - ## 5. Rekomendasi Konkret (sebelum → sesudah)
5. Panggil \`finishTask\` dengan \`analysis\` berisi laporan lengkap, \`hasModifications=false\`, \`commitMessage="docs: analysis"\`, \`prTitle="Repository analysis"\`.`;

function buildSystemInstruction(isAnalysisMode) {
  return isAnalysisMode ? analysisModeInstruction : codeModeInstruction;
}

function convertParamsToOpenAI(params) {
  if (!params) return params;
  const result = { ...params };
  if (result.type) result.type = result.type.toLowerCase();
  if (result.properties) {
    const newProps = {};
    for (const [key, val] of Object.entries(result.properties)) {
      newProps[key] = convertParamsToOpenAI(val);
    }
    result.properties = newProps;
  }
  if (result.items) result.items = convertParamsToOpenAI(result.items);
  return result;
}

function buildOpenAITools(toolsDef) {
  const tools = [];
  for (const group of toolsDef) {
    for (const fn of group.functionDeclarations) {
      tools.push({
        type: "function",
        function: {
          name: fn.name,
          description: fn.description,
          parameters: convertParamsToOpenAI(fn.parameters),
        },
      });
    }
  }
  return tools;
}

function convertContentsToMessages(contents) {
  const messages = [];
  let pendingToolCalls = [];

  for (const content of contents) {
    if (content.role === "user") {
      pendingToolCalls = [];
      const textParts = (content.parts || []).filter((p) => p.text).map((p) => p.text);
      messages.push({ role: "user", content: textParts.join("\n") });
    } else if (content.role === "model") {
      const textPart = (content.parts || []).filter((p) => p.text).map((p) => p.text).join("\n");
      const fcParts = (content.parts || []).filter((p) => p.functionCall);

      if (fcParts.length > 0) {
        const toolCalls = fcParts.map((p, i) => ({
          id: `call_${i}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          type: "function",
          function: {
            name: p.functionCall.name,
            arguments: JSON.stringify(p.functionCall.args || {}),
          },
        }));
        pendingToolCalls = toolCalls;
        messages.push({
          role: "assistant",
          content: textPart || null,
          tool_calls: toolCalls,
        });
      } else {
        pendingToolCalls = [];
        messages.push({ role: "assistant", content: textPart });
      }
    } else if (content.role === "function") {
      for (const part of content.parts || []) {
        if (part.functionResponse) {
          const match = pendingToolCalls.find(
            (tc) => tc.function.name === part.functionResponse.name
          );
          const res = part.functionResponse.response || {};
          const textContent = res.error
            ? `Error: ${res.error}`
            : (typeof res.result === "string" ? res.result : JSON.stringify(res.result ?? ""));

          messages.push({
            role: "tool",
            tool_call_id: match ? match.id : `call_fallback_${Date.now()}`,
            content: textContent,
          });
        }
      }
    }
  }
  return messages;
}

function parseJsonResponseLenient(rawText) {
  const trimmed = String(rawText || "").trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)```$/i);
  return JSON.parse(fenced ? fenced[1].trim() : trimmed);
}

async function raceWithTimeout(promise, timeoutMs, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}: Request Timeout (${Math.round(timeoutMs / 1000)}s)`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

class AIResponse {
  constructor(text, functionCalls) {
    this._text = text || "";
    this._functionCalls = functionCalls || [];
  }
  text() { return this._text; }
  functionCalls() { return this._functionCalls; }
}

export class AgentSession {
  constructor(instruction, toolHandlers, onStatusUpdate, analysisMode = false, context = null, options = {}) {
    this.instruction = instruction;
    this.toolHandlers = toolHandlers;
    this.onStatusUpdate = onStatusUpdate || (async () => {});
    this.analysisMode = analysisMode;
    this.context = context;
    this.cwd = options.cwd || process.cwd();
    this.initialRepoContext = options.initialRepoContext ?? context?.repoContext ?? "";
    this.runTests = typeof options.runTests === "function" ? options.runTests : null;
    this.auditDiff = options.auditDiff === null
      ? null
      : (typeof options.auditDiff === "function" ? options.auditDiff : () => auditDiffQuality(this.cwd));
    this.isSubagent = Boolean(options.isSubagent);
    this.subagentRole = options.subagentRole || null;
    this.modelTier = options.modelTier === "fast" || options.modelTier === "smart" ? options.modelTier : null;
    this.maxLoops = Number(options.maxLoops) > 0 ? Number(options.maxLoops) : (this.isSubagent ? 8 : 100);
    this.retryDelayMs = options.retryDelayMs;
    this.requestTimeoutMs = Number(options.requestTimeoutMs) > 0 ? Number(options.requestTimeoutMs) : 120000;
    this.fetchImpl = options.fetchImpl || ((...args) => fetch(...args));

    this.history = [];
    this._lastModelParts = null;
    this.providers = [];

    const env = options.env || process.env;
    this._rawEnv = env;
    const splitCsv = (v, fb = "") => (v || fb).split(",").map((s) => s.trim()).filter(Boolean);

    const nvidiaKeys = splitCsv(env.NVIDIA_API_KEY);
    if (nvidiaKeys.length > 0) {
      this.providers.push({
        name: "nvidia",
        keys: shuffle([...nvidiaKeys]),
        models: splitCsv(env.NVIDIA_MODELS, "nvidia/nemotron-3.5-super-vl-120b-a12b,nvidia/nemotron-3.5-lightning-30b-a3b,nvidia/nemotron-3.5-bolt-e4b,nvidia/nemotron-3-ultra-550b-a55b"),
      });
    }

    const openrouterKeys = splitCsv(env.OPENROUTER_API_KEY);
    if (openrouterKeys.length > 0) {
      this.providers.push({
        name: "openrouter",
        keys: shuffle([...openrouterKeys]),
        models: splitCsv(env.OPENROUTER_MODELS, "openrouter/free,nvidia/nemotron-3-super-120b-a12b:free,openai/gpt-oss-120b:free,openai/gpt-oss-20b:free"),
      });
    }

    const geminiKeys = splitCsv(env.GEMINI_API_KEYS);
    if (geminiKeys.length > 0) {
      this.providers.push({
        name: "gemini",
        keys: shuffle([...geminiKeys]),
        models: splitCsv(env.GEMINI_MODELS, "gemini-4-hydrogen,gemini-3.6-flash,gemini-3.5-flash-lite,gemini-3.5-flash,gemini-3.1-flash-lite,gemini-3-flash-preview"),
      });
    }

    const groqKeys = splitCsv(env.GROQ_API_KEY);
    if (groqKeys.length > 0) {
      this.providers.push({
        name: "groq",
        keys: shuffle([...groqKeys]),
        models: splitCsv(env.GROQ_MODELS, "openai/gpt-oss-120b,openai/gpt-oss-20b,qwen/qwen3.8-27b"),
      });
    }

    const cerebrasKeys = splitCsv(env.CEREBRAS_API_KEY);
    if (cerebrasKeys.length > 0) {
      this.providers.push({
        name: "cerebras",
        keys: shuffle([...cerebrasKeys]),
        models: splitCsv(env.CEREBRAS_MODELS, "gpt-oss-120b,qwen-3-235b-a22b-instruct-2507,llama-3.3-70b"),
      });
    }

    const priority = splitCsv(env.AI_PROVIDERS, "nvidia,openrouter,gemini,groq,cerebras");
    const rank = (name) => {
      const i = priority.indexOf(name);
      return i === -1 ? priority.length : i;
    };
    this.providers.sort((a, b) => rank(a.name) - rank(b.name));
    if (this.modelTier === "fast") {
      const fastRe = /(^|[-_/.:])(lite|mini|nano|small|instant|8b|bolt|lightning|flash)([-_/.:]|$)/i;
      this.providers = this.providers.map((p) => {
        const fast = p.models.filter((m) => fastRe.test(m));
        if (!fast.length) return p;
        return { ...p, models: [...fast, ...p.models.filter((m) => !fast.includes(m))] };
      });
    }

    this.activeProviderIdx = 0;
    this.activeModelIdx = 0;
    this.activeKeyIdx = 0;
    this.blacklistedCombos = new Set();
    this._forceNoTools = false;
  }

  _getActiveConfig() {
    while (this.activeProviderIdx < this.providers.length) {
      const provider = this.providers[this.activeProviderIdx];
      const model = provider.models[this.activeModelIdx];
      const key = provider.keys[this.activeKeyIdx];

      const combo = `${provider.name}:${model}:${key}`;
      if (!this.blacklistedCombos.has(combo)) {
        return { providerName: provider.name, model, key };
      }

      this.activeKeyIdx++;
      if (this.activeKeyIdx >= provider.keys.length) {
        this.activeKeyIdx = 0;
        this.activeModelIdx++;
        if (this.activeModelIdx >= provider.models.length) {
          this.activeModelIdx = 0;
          this.activeProviderIdx++;
        }
      }
    }
    return null;
  }

  _blacklistCurrentAndRotate() {
    const current = this._getActiveConfig();
    if (current) {
      const combo = `${current.providerName}:${current.model}:${current.key}`;
      console.log(`Blacklisting combo: ${combo}`);
      this.blacklistedCombos.add(combo);
    }

    const provider = this.providers[this.activeProviderIdx];
    if (provider) {
      this.activeKeyIdx++;
      if (this.activeKeyIdx >= provider.keys.length) {
        this.activeKeyIdx = 0;
        this.activeModelIdx++;
        if (this.activeModelIdx >= provider.models.length) {
          this.activeModelIdx = 0;
          this.activeProviderIdx++;
        }
      }
    }
  }

  _getCleanHistoryForGemini() {
    const cleaned = this.history.map((h) => ({
      role: h.role === "assistant" ? "model" : h.role,
      parts: (h.parts || []).map((p) => {
        const cleanedPart = {};
        if (p.text !== undefined) cleanedPart.text = p.text;
        if (p.functionCall !== undefined) cleanedPart.functionCall = p.functionCall;
        if (p.functionResponse !== undefined) cleanedPart.functionResponse = p.functionResponse;
        if (p.thoughtSignature !== undefined) cleanedPart.thoughtSignature = p.thoughtSignature;
        return Object.keys(cleanedPart).length > 0 ? cleanedPart : null;
      }).filter(Boolean),
    })).filter((h) => h.parts.length > 0);

    // Kompresi ringan jika histori Gemini sangat besar (>120KB) sambil menjaga prompt awal & 10 pesan terakhir.
    if (JSON.stringify(cleaned).length > 120000 && cleaned.length > 12) {
      const head = cleaned.slice(0, 1);
      const middle = cleaned.slice(1, -10).map((entry) => ({
        ...entry,
        parts: entry.parts.map((p) => {
          if (p.functionResponse?.response?.result && typeof p.functionResponse.response.result === "string" && p.functionResponse.response.result.length > 800) {
            return {
              functionResponse: {
                name: p.functionResponse.name,
                response: {
                  ...p.functionResponse.response,
                  result: headTailTruncate(p.functionResponse.response.result, 800, "Compacted"),
                },
              },
            };
          }
          return p;
        }),
      }));
      return [...head, ...middle, ...cleaned.slice(-10)];
    }
    return cleaned;
  }

  _getSystemInstruction() {
    if (!this.isSubagent) return buildSystemInstruction(this.analysisMode);
    return [
      `Kamu adalah sub-agent lokal "${this.subagentRole || "explorer"}" (akses READ-ONLY, depth=1).`,
      "Kumpulkan fakta konkret dari repo/web (path file, nomor baris, nama fungsi, temuan risiko/bug) sesuai tugas Lead Agent.",
      "Kamu boleh memanggil beberapa read-only tool secara paralel.",
      "Setelah cukup bukti, langsung tulis ringkasan padat dan terstruktur sebagai teks akhir (JANGAN panggil finishTask).",
    ].join("\n");
  }

  _getToolsDefinition() {
    if (this._forceNoTools) return [];
    if (!this.isSubagent) return toolsDefinition;
    return toolsDefinition.map((g) => ({
      ...g,
      functionDeclarations: (g.functionDeclarations || []).filter((fn) => READ_ONLY_RUNNER_TOOLS.has(fn.name)),
    }));
  }

  async _sendOpenAICompatRequest(providerName, model, key) {
    const endpoint = OPENAI_ENDPOINTS[providerName];
    if (!endpoint) throw new Error(`Provider tidak dikenal: ${providerName}`);

    const systemInstruction = this._getSystemInstruction();
    const sysMsg = { role: "system", content: systemInstruction };
    const messages = convertContentsToMessages(this.history);
    const tools = buildOpenAITools(this._getToolsDefinition());
    const toolsTokens = Math.ceil(JSON.stringify(tools).length / 4);
    const totalBudget = providerName === "groq" ? 5500 : 32000;
    const msgBudget = Math.max(1800, totalBudget - toolsTokens - 200);

    const { kept, evicted } = compactWithEvicted([sysMsg, ...messages], msgBudget);
    const finalMsgs = [...kept];
    if (evicted.length > 0) {
      const sysCount = finalMsgs.filter((m) => m.role === "system").length;
      finalMsgs.splice(sysCount, 0, buildEvictedNoteMessage(evicted.length));
    }
    if (!finalMsgs.some((m) => m.role === "user")) {
      const firstUser = messages.find((m) => m.role === "user");
      const sysCount = finalMsgs.filter((m) => m.role === "system").length;
      finalMsgs.splice(sysCount, 0, firstUser || { role: "user", content: this.instruction });
    }

    const payload = {
      model,
      messages: finalMsgs,
      temperature: 0.1,
      max_tokens: providerName === "groq" ? 2048 : (providerName === "nvidia" ? (this.isSubagent && this.modelTier === "fast" ? 2048 : 8192) : 4096),
    };
    if (providerName === "nvidia") {
      if (this.isSubagent && this.modelTier === "fast") {
        payload.chat_template_kwargs = { enable_thinking: false };
      } else {
        payload.reasoning_effort = "medium";
      }
    }
    if (tools.length > 0) {
      payload.tools = tools;
      payload.tool_choice = "auto";
    }

    const headers = {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      ...(endpoint.extraHeaders || {}),
    };

    const response = await this.fetchImpl(endpoint.url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`${endpoint.errorPrefix}: status ${response.status} - ${text.slice(0, 500)}`);
    }

    const responseData = await response.json();
    const choice = responseData.choices?.[0];
    if (!choice) {
      throw new Error(`${providerName.toUpperCase()}_EMPTY_RESPONSE: returned empty response`);
    }

    const message = choice.message || {};
    const text = message.content || "";
    const functionCalls = [];

    if (Array.isArray(message.tool_calls)) {
      for (const tc of message.tool_calls) {
        if (tc.type === "function") {
          let parsedArgs = {};
          try {
            parsedArgs = typeof tc.function.arguments === "string"
              ? JSON.parse(tc.function.arguments || "{}")
              : (tc.function.arguments || {});
          } catch (_) {
            parsedArgs = {};
          }
          functionCalls.push({ name: tc.function.name, args: parsedArgs });
        }
      }
    }

    if (!text && functionCalls.length === 0) {
      const hasReasoning = Boolean(message?.reasoning_content || message?.reasoning);
      throw new Error(`EMPTY_MODEL_OUTPUT: ${providerName}/${model} finish_reason=${choice.finish_reason || "unknown"}${hasReasoning ? " (reasoning_only)" : ""}`);
    }

    return new AIResponse(text, functionCalls);
  }

  async _sendWithRetry() {
    const totalCombos = this.providers.reduce((s, p) => s + p.models.length * p.keys.length, 0);
    const maxAttempts = Math.min(30, Math.max(15, totalCombos));
    let attempts = 0;

    while (attempts < maxAttempts) {
      attempts++;
      this._lastModelParts = null;
      const config = this._getActiveConfig();
      if (!config) {
        throw new Error("Gagal mengirim pesan: Semua kombinasi provider, model, dan key telah dicoba dan gagal.");
      }

      const { providerName, model, key } = config;
      console.log(`[Attempt ${attempts}] Sending request to ${providerName} using model ${model}...`);

      try {
        if (providerName === "gemini") {
          const genAI = new GoogleGenerativeAI(key);
          const activeTools = this._getToolsDefinition();
          const geminiModel = genAI.getGenerativeModel({
            model,
            systemInstruction: this._getSystemInstruction(),
            tools: activeTools.length > 0 ? activeTools : undefined,
          });

          const cleanHistory = this._getCleanHistoryForGemini();
          const response = await raceWithTimeout(
            geminiModel.generateContent({
              contents: cleanHistory,
              generationConfig: { temperature: 0.1, maxOutputTokens: 8192 },
            }),
            this.requestTimeoutMs,
            "GEMINI_API_ERROR"
          );

          let text = "";
          const functionCalls = [];
          const candidate = response.response.candidates?.[0];
          const rawParts = candidate?.content?.parts || [];
          const modelParts = [];

          for (const part of rawParts) {
            if (part.text) text += (text ? "\n" : "") + part.text;
            if (part.functionCall) functionCalls.push(part.functionCall);
            const stored = {};
            if (part.text) stored.text = part.text;
            if (part.functionCall) stored.functionCall = part.functionCall;
            if (part.thoughtSignature) stored.thoughtSignature = part.thoughtSignature;
            if (Object.keys(stored).length > 0) modelParts.push(stored);
          }

          if (modelParts.length > 0) this._lastModelParts = modelParts;
          if (!text && functionCalls.length === 0) {
      const hasReasoning = Boolean(message?.reasoning_content || message?.reasoning);
      throw new Error(`EMPTY_MODEL_OUTPUT: ${providerName}/${model} finish_reason=${choice.finish_reason || "unknown"}${hasReasoning ? " (reasoning_only)" : ""}`);
    }

    return new AIResponse(text, functionCalls);
        }

        return await this._sendOpenAICompatRequest(providerName, model, key);
      } catch (err) {
        const msg = String(err?.message || err);
        console.error(`[Error] Gagal menggunakan ${providerName} (${model}): ${msg}`);
        this._blacklistCurrentAndRotate();

        const isFastRotate = /\b(401|402|404)\b|MODEL_NOT_FOUND|User location is not supported|FAILED_PRECONDITION/i.test(msg);
        const delayMs = this.retryDelayMs != null ? this.retryDelayMs : (isFastRotate ? 250 : 1500);
        if (delayMs > 0) {
          console.log(`Menunggu ${delayMs}ms sebelum mencoba kombinasi berikutnya...`);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }
    }

    throw new Error("Gagal mendapatkan respon dari AI setelah beberapa kali rotasi.");
  }

  async validateTaskCompletion() {
    try {
      try {
        execSync("git add -N .", { cwd: this.cwd, encoding: "utf8" });
      } catch (e) {
        console.warn("Gagal menjalankan git add -N:", e.message);
      }
      const status = execSync("git status --porcelain", { cwd: this.cwd, encoding: "utf8" }).trim();
      const gitDiff = execSync("git diff", { cwd: this.cwd, encoding: "utf8" }).trim();

      const prompt = `Kamu adalah sistem validator independen. Tugasmu adalah memeriksa apakah Agen Pengembang (Kokoa Dev Agent) telah menyelesaikan instruksi pengguna secara lengkap dan benar.

Instruksi Pengguna:
"${this.instruction}"

Status Git Workspace Saat Ini (git status):
${status || "(tidak ada perubahan file)"}

Detail Perubahan (git diff):
${gitDiff.substring(0, 12000) || "(tidak ada perbedaan/file baru)"}

Analisis apakah seluruh file, konfigurasi, dan modifikasi yang diminta atau tersirat dalam instruksi pengguna telah diimplementasikan dengan benar.
PENTING: Pembuatan branch, commit, push, dan Pull Request DILAKUKAN OTOMATIS oleh executor setelah agent selesai — BUKAN tugas agent. Jadi instruksi seperti "Create a Pull Request", "commit", atau "push" HARUS diabaikan dalam penilaian dan TIDAK boleh membuat isComplete=false.
Abaikan juga file binary hasil build (seperti 'server', '*.exe', '*.out') — itu artefak verifikasi, bukan bagian tugas.

Format keluaran kamu HARUS berupa JSON valid dengan skema berikut:
{
  "isComplete": boolean,
  "reason": "Penjelasan singkat keberhasilan atau file/bagian kode yang masih kurang."
}`;

      const config = this._getActiveConfig();
      if (!config) {
        throw new Error("No active AI configuration available for validation.");
      }

      const { providerName, model, key } = config;
      let responseText = "";

      if (providerName === "gemini") {
        const genAI = new GoogleGenerativeAI(key);
        const geminiModel = genAI.getGenerativeModel({
          model,
          generationConfig: {
            responseMimeType: "application/json",
            temperature: 0.1,
          },
        });
        const result = await raceWithTimeout(geminiModel.generateContent(prompt), 60000, "GEMINI_VALIDATION");
        responseText = result.response.text();
      } else {
        const endpoint = OPENAI_ENDPOINTS[providerName];
        if (!endpoint) throw new Error(`Validator provider tidak didukung: ${providerName}`);
        const payload = {
          model,
          messages: [{ role: "user", content: prompt }],
          temperature: 0.1,
          max_tokens: 1024,
        };
        if (providerName === "groq" || providerName === "openrouter") {
          payload.response_format = { type: "json_object" };
        }
        const response = await this.fetchImpl(endpoint.url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
            ...(endpoint.extraHeaders || {}),
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(60000),
        });
        if (!response.ok) {
          throw new Error(`${providerName} validation request failed: ${response.status}`);
        }
        const data = await response.json();
        responseText = data.choices?.[0]?.message?.content || "";
      }

      return parseJsonResponseLenient(responseText);
    } catch (error) {
      console.error("Gagal menjalankan validasi LLM:", error);
      try {
        const status = execSync("git status --porcelain", { cwd: this.cwd, encoding: "utf8" }).trim();
        return {
          isComplete: !!status,
          reason: status ? "Validasi LLM gagal, menggunakan fallback git status." : "Tidak ada perubahan terdeteksi di git status.",
        };
      } catch (_) {
        return { isComplete: true, reason: "Fallback selesai tanpa git status." };
      }
    }
  }

  async _runLocalSubagentSwarm(tasks) {
    const list = Array.isArray(tasks) ? tasks.slice(0, 4) : [];
    if (list.length === 0) {
      return { count: 0, okCount: 0, results: [], error: "tasks subagent kosong." };
    }
    const results = await Promise.all(list.map(async (t) => {
      const role = t?.role || "explorer";
      const goal = String(t?.goal || "").trim();
      const modelTier = t?.model_tier || (role === "reviewer" ? "smart" : "fast");
      if (!goal) return { role, goal, ok: false, error: "goal subagent kosong." };
      try {
        const child = new AgentSession(
          goal,
          this.toolHandlers,
          async () => {},
          false,
          null,
          {
            cwd: this.cwd,
            env: this._rawEnv,
            fetchImpl: this.fetchImpl,
            retryDelayMs: this.retryDelayMs,
            requestTimeoutMs: Math.min(this.requestTimeoutMs, 60000),
            maxLoops: 8,
            auditDiff: null,
            isSubagent: true,
            subagentRole: role,
            modelTier,
          }
        );
        const out = await child.start();
        return {
          role,
          goal,
          ok: true,
          summary: headTailTruncate(String(out?.summary || out?.analysis || ""), 3000, "Ringkasan Subagent"),
        };
      } catch (err) {
        return { role, goal, ok: false, error: err?.message || String(err) };
      }
    }));
    return {
      count: results.length,
      okCount: results.filter((r) => r.ok).length,
      results,
    };
  }

  async _executeToolBatch(calls, recentCalls) {
    const results = new Array(calls.length);
    const runSingle = async (idx) => {
      const { name, args } = calls[idx];
      const sig = `${name}:${JSON.stringify(args || {})}`;
      const priorHits = recentCalls.slice(-6).filter((c) => c.sig === sig).length
        + calls.slice(0, idx).filter((c) => `${c.name}:${JSON.stringify(c.args || {})}` === sig).length;

      if (priorHits >= 2) {
        results[idx] = {
          functionResponse: {
            name,
            response: {
              success: false,
              error: `LOOP TERDETEKSI: tool "${name}" dipanggil berulang kali dengan argumen yang sama. Ganti strategi, baca baris/file lain, atau selesaikan tugas.`,
            },
          },
        };
        recentCalls.push({ name, sig, error: "doom-loop" });
        return;
      }

      if (name === "spawnSubagents") {
        if (this.isSubagent) {
          results[idx] = {
            functionResponse: {
              name,
              response: { success: false, error: "Sub-agent tidak diizinkan membuat sub-agent lagi (depth limit = 1)." },
            },
          };
          return;
        }
        const n = Math.min(4, Array.isArray(args?.tasks) ? args.tasks.length : 0);
        await this.onStatusUpdate(`Menjalankan ${n} sub-agent paralel...`);
        const swarmRes = await this._runLocalSubagentSwarm(args?.tasks);
        results[idx] = {
          functionResponse: { name, response: { success: swarmRes.okCount > 0, result: swarmRes } },
        };
        recentCalls.push({ name, sig, error: swarmRes.okCount > 0 ? null : "subagent-failed" });
        return;
      }

      await this.onStatusUpdate(`Memanggil ${name}...`);

      if (this.isSubagent && !READ_ONLY_RUNNER_TOOLS.has(name)) {
        results[idx] = {
          functionResponse: {
            name,
            response: { success: false, error: `Tool "${name}" tidak diizinkan untuk sub-agent (read-only).` },
          },
        };
        return;
      }

      if (!this.toolHandlers[name]) {
        results[idx] = {
          functionResponse: {
            name,
            response: { success: false, error: `Tool ${name} tidak ditemukan.` },
          },
        };
        recentCalls.push({ name, sig, error: "not-found" });
        return;
      }

      try {
        const res = await this.toolHandlers[name](args || {});
        results[idx] = {
          functionResponse: {
            name,
            response: { success: true, result: res },
          },
        };
        recentCalls.push({ name, sig, error: null });
      } catch (err) {
        console.error(`Error eksekusi tool ${name}:`, err.message);
        results[idx] = {
          functionResponse: {
            name,
            response: { success: false, error: err.message },
          },
        };
        recentCalls.push({ name, sig, error: err.message });
      }
    };

    let i = 0;
    while (i < calls.length) {
      if (READ_ONLY_RUNNER_TOOLS.has(calls[i].name)) {
        const batch = [];
        while (i < calls.length && READ_ONLY_RUNNER_TOOLS.has(calls[i].name)) {
          batch.push(runSingle(i));
          i++;
        }
        await Promise.all(batch);
      } else {
        await runSingle(i);
        i++;
      }
    }

    if (recentCalls.length > 16) recentCalls.splice(0, recentCalls.length - 16);
    return results;
  }

  async start() {
    this.history = [];

    let contextPreamble = "";
    if (this.context) {
      if (this.context.memories?.length > 0) {
        contextPreamble += "MEMORI DARI PERCAKAPAN SEBELUMNYA:\n" +
          this.context.memories.map((m) => `- ${m.key}: ${m.value}`).join("\n") + "\n\n";
      }
      if (this.context.task_plan?.length > 0) {
        contextPreamble += "RENCANA TUGAS:\n" +
          this.context.task_plan.map((t) => `- [${t.status}] ${t.title}`).join("\n") + "\n\n";
      }
      if (this.context.history?.length > 0) {
        contextPreamble += "RIWAYAT PERCAKAPAN SEBELUMNYA:\n" +
          this.context.history.slice(-5).map((h) =>
            `[${h.role}]: ${h.parts?.map((p) => p.text).filter(Boolean).join(" ").substring(0, 200)}`
          ).join("\n") + "\n\n";
      }
    }
    if (this.initialRepoContext) {
      contextPreamble += `KONTEKS AWAL REPOSITORI:\n${this.initialRepoContext}\n\n`;
    }

    let isTaskFinished = false;
    let finalResult = null;
    const nextMessage = `INSTRUKSI USER: ${this.instruction}\n\n${contextPreamble}Lakukan tugas ini secara bertahap menggunakan tools.`;
    this.history.push({ role: "user", parts: [{ text: nextMessage }] });

    let loopCount = 0;
    let validationFailCount = 0;
    let auditFailCount = 0;
    let testFailCount = 0;
    let lastTestResult = null;
    let lastNonFinishTool = null;
    const recentCalls = [];

    console.log(`\n--- Agent Loop Start ---`);
    let response = await this._sendWithRetry();

    while (!isTaskFinished && loopCount < this.maxLoops) {
      loopCount++;
      try {
        console.log(`\n--- Agent Loop ${loopCount} ---`);

        const textOutput = response.text();
        if (textOutput) {
          console.log(`Agent Thought: ${textOutput.substring(0, 200)}...`);
        }

        const functionCalls = response.functionCalls();

        if (this._lastModelParts) {
          this.history.push({ role: "model", parts: this._lastModelParts });
          this._lastModelParts = null;
        } else {
          this.history.push({
            role: "model",
            parts: [
              textOutput ? { text: textOutput } : null,
              ...functionCalls.map((fc) => ({ functionCall: fc })),
            ].filter(Boolean),
          });
        }

        if (!functionCalls || functionCalls.length === 0) {
          if (this.isSubagent && textOutput.trim()) {
            return { summary: textOutput.trim(), analysis: textOutput.trim(), isSubagent: true };
          }
          console.log("Agent tidak memanggil tool apa-apa. Memberikan peringatan...");
          const nudge = this.isSubagent
            ? "Langsung tulis ringkasan temuan berdasarkan hasil tool yang sudah ada."
            : "Kamu belum memanggil tool apapun. Tolong gunakan tool yang tersedia untuk mengeksplorasi file, menulis kode, atau panggil finishTask jika sudah selesai.";
          this.history.push({ role: "user", parts: [{ text: nudge }] });
          response = await this._sendWithRetry();
          continue;
        }

        const nonFinishCalls = [];
        let finishTaskCall = null;
        for (const call of functionCalls) {
          console.log(`\n🛠️ Agent memanggil tool: ${call.name}`);
          if (call.name === "finishTask") {
            finishTaskCall = { name: call.name, args: call.args || {} };
          } else {
            lastNonFinishTool = call.name;
            nonFinishCalls.push(call);
          }
        }

        const toolResponses = nonFinishCalls.length > 0
          ? await this._executeToolBatch(nonFinishCalls, recentCalls)
          : [];

        if (finishTaskCall) {
          const { name, args } = finishTaskCall;

          if (this.analysisMode) {
            console.log("Mode analysis: langsung selesai tanpa validasi git.");
            isTaskFinished = true;
            finalResult = args;
            toolResponses.push({
              functionResponse: { name, response: { success: true, message: "Analisis selesai." } },
            });
          } else {
            console.log("Menjalankan validasi untuk finishTask...");
            const status = execSync("git status --porcelain", { cwd: this.cwd, encoding: "utf8" }).trim();

            if (args.hasModifications && !status) {
              console.log("Validasi GAGAL: Agen mengklaim ada modifikasi, tapi git status kosong.");
              toolResponses.push({
                functionResponse: {
                  name,
                  response: {
                    success: false,
                    error: "TUGAS BELUM SELESAI! Kamu mengklaim telah melakukan modifikasi (hasModifications: true), tetapi tidak ada file yang dibuat atau diedit di git status. Kamu WAJIB memanggil writeFile/patchFile untuk melakukan tugas coding sebelum memanggil finishTask.",
                  },
                },
              });
            } else {
              let blockedByAudit = false;
              if (this.auditDiff && status) {
                const audit = await this.auditDiff();
                if (audit && !audit.ok) {
                  auditFailCount++;
                  console.log(`Audit diff GAGAL pada finishTask (ke-${auditFailCount}):`, audit.blocking);
                  if (auditFailCount <= 2) {
                    blockedByAudit = true;
                    toolResponses.push({
                      functionResponse: {
                        name,
                        response: {
                          success: false,
                          error: `AUDIT DIFF GAGAL (perbaiki dulu sebelum finishTask, percobaan ${auditFailCount}/2):\n- ${audit.blocking.join("\n- ")}`,
                        },
                      },
                    });
                  }
                }
              }

              let blockedByTest = false;
              if (!blockedByAudit && this.runTests && status) {
                await this.onStatusUpdate("Menjalankan verifikasi repo sebelum finish...");
                const tRes = await this.runTests();
                lastTestResult = tRes;
                if (tRes?.ran && !tRes.ok) {
                  testFailCount++;
                  console.log(`Verifikasi repo GAGAL pada finishTask (ke-${testFailCount}): ${tRes.cmd}`);
                  if (testFailCount <= 2) {
                    blockedByTest = true;
                    const failedSteps = Array.isArray(tRes.steps)
                      ? tRes.steps.filter((s) => !s.ok).map((s) => s.name).join(", ")
                      : "";
                    const stepInfo = failedSteps ? ` [step gagal: ${failedSteps}]` : "";
                    toolResponses.push({
                      functionResponse: {
                        name,
                        response: {
                          success: false,
                          error: `VERIFIKASI REPO GAGAL (${tRes.cmd})${stepInfo}! Perbaiki error berikut sebelum memanggil finishTask lagi (percobaan ${testFailCount}/2):\n${headTailTruncate(tRes.output || "", 6000, "Verification Output")}`,
                        },
                      },
                    });
                  }
                }
              }

              if (!blockedByAudit && !blockedByTest) {
                const validation = await this.validateTaskCompletion();
                if (!validation.isComplete) {
                  validationFailCount++;
                  console.log(`Validasi GAGAL (ke-${validationFailCount}): ${validation.reason}`);

                  if (validationFailCount >= 2) {
                    console.log("Validasi gagal 2 kali. Force-finish dengan hasil yang ada...");
                    isTaskFinished = true;
                    finalResult = {
                      ...args,
                      commitMessage: args.commitMessage || "chore: partial changes",
                      branchName: args.branchName || `auto-fix/${Date.now()}`,
                      prTitle: args.prTitle || "Auto-fix (partial)",
                      prBody: (args.prBody || "") + `\n\n⚠️ Catatan: tugas force-finish karena stuck setelah ${loopCount} langkah. Mungkin ada yang terlewat.`,
                      hasModifications: args.hasModifications || !!lastNonFinishTool,
                      _testResult: lastTestResult,
                    };
                    toolResponses.push({
                      functionResponse: {
                        name,
                        response: { success: true, message: "Task dipaksa selesai (2x validasi gagal). Push partial changes." },
                      },
                    });
                  } else {
                    toolResponses.push({
                      functionResponse: {
                        name,
                        response: {
                          success: false,
                          error: `TUGAS BELUM LENGKAP! Berdasarkan analisis repositori: ${validation.reason}. Silakan selesaikan sisa tugas.`,
                        },
                      },
                    });
                  }
                } else {
                  console.log("Validasi SUKSES! Mengakhiri tugas.");
                  isTaskFinished = true;
                  finalResult = { ...args, _testResult: lastTestResult };
                  toolResponses.push({
                    functionResponse: { name, response: { success: true, message: "Task ditandai selesai." } },
                  });
                }
              }
            }
          }
        }

        this.history.push({ role: "function", parts: toolResponses });

        if (isTaskFinished) break;
        response = await this._sendWithRetry();
      } catch (err) {
        console.error(`Error in loop:`, err.message);
        try {
          this.history.push({
            role: "user",
            parts: [{ text: `Terjadi error tak terduga: ${err.message}. Coba gunakan cara lain.` }],
          });
          response = await this._sendWithRetry();
        } catch (innerErr) {
          console.error("Gagal memulihkan dari error tak terduga:", innerErr.message);
          throw err;
        }
      }
    }

    if (!isTaskFinished && this.isSubagent) {
      try {
        this._forceNoTools = true;
        this.history.push({
          role: "user",
          parts: [{ text: "Batas iterasi tercapai. Langsung tulis ringkasan semua temuanmu dari hasil tool di atas sekarang tanpa memanggil tool lagi." }],
        });
        const wrap = await this._sendWithRetry();
        const wrapText = wrap?.text()?.trim();
        if (wrapText) {
          return { summary: wrapText, analysis: wrapText, isSubagent: true };
        }
      } catch (_) {} finally {
        this._forceNoTools = false;
      }
      return { summary: "Sub-agent mencapai batas iterasi.", analysis: "", isSubagent: true };
    }

    if (!isTaskFinished) {
      console.log(`Mencapai MAX_LOOPS (${this.maxLoops}) tanpa finishTask.`);
      return {
        commitMessage: "chore: partial changes from agent",
        branchName: `auto-fix/${Date.now()}`,
        prTitle: "Auto-fix (partial — max loops)",
        prBody: `Agent berhenti setelah ${this.maxLoops} langkah (validasi gagal ${validationFailCount}x). Mungkin ada bagian yang terlewat.`,
        hasModifications: true,
        _testResult: lastTestResult,
      };
    }

    return finalResult;
  }
}
