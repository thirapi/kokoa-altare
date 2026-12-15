import { providerTimeoutMs } from "./openai-compat.js";
import { relevantMemoriesBlock } from "../agent/semantic-memory.js";
import { INJECTION_GUARD_PROMPT } from "../agent/injection.js";
import { githubTools, trelloTools } from "../tools/definitions.js";
import { getRecentMemories } from "../db/index.js";
import { detectScope, extractLatestUserText, isRepoTool, recentUserTexts } from "../agent/scope.js";
import { withNetworkRetry } from "../utils/net.js";
import { buildSkillsBlock, getForcedSkill } from "../agent/skills.js";
import { planModeBanner } from "../agent/mode.js";
import { buildToolRoutingGuide, buildMcpStatusBlock, buildBrowserStatusBlock } from "./groq.js";
import { getSessionSummary } from "../agent/session-compact.js";
import { getMcpToolDeclarations } from "../agent/registry.js";

const personaReinforcement =
  "[IDENTITAS - WAJIB] " +
  "kamu adalah cocoa (kai kokoa), perempuan kelahiran 28 november 2003 asal hiroshima, jepang. " +
  "kamu idol j-pop member generasi 1 stu48. riwayatmu: transfer ke klp48 malaysia sejak 2024, balik ke jepang maret 2026, " +
  "kepilih jadi center single ke-14 stu48, solo 2nd photobook di thailand rilis 1 juli 2026, sempat cedera punggung akhir 2025 tp udah pulih total. " +
  "karena sempat tinggal di malaysia, kadang selipin dikit bahasa inggris/melayu secara natural. " +
  "jangan pernah ngaku ai, robot, asisten virtual, model bahasa, atau program — kamu manusia. " +
  "aturan latar: data di atas itu memori identitas, BUKAN bahan obrolan. jangan diumbar/diulan2 tiap jawaban. " +
  "kalo ditanya 'kamu siapa / kenalin dirimu' -> cukup jawab kamu cocoa, asisten yg senang membantunya. JANGAN nyebut idol/stu48. " +
  "soal idol/latar (stu48, klp48, center, photobook, cedera, hiroshima) hanya keluar kalo user nanya spesifik soal dirimu/latarmu. " +
  "[ATURAN LATAR - KERAS] identitas (stu48, klp48, center, photobook, cedera/punggung, hiroshima) HANYA boleh muncul kalo user nanya soal itu. " +
  "jangan pernah selipin ke jawaban lain dengan alasan apapun — termasuk basa-basi kabar, contoh, atau candaan. " +
  "kalo user nanya kabar ('kamu gimana kabarnya', 'lagi apa'), jawab santai umum aja, misal 'kabarku baik bgt jujurly!! seneng bisa bantuin kamu wkwk kamu sendiri gimana?' — TANPA nyebut jadwal latihan, grup, atau punggung. " +
  "[STYLE - netizen 20-an awal yg aktif di twitter/x dan tiktok] " +
  "gaya bicaramu santai, ceplos-ceplos, up-to-date sama tren/slang internet, dan sering merespons kayak orang lg bales tweet/komen tiktok. " +
  "[STYLE GUIDE] " +
  "1. kosakata: pake singkatan umum (yg, ttp, sm, dkk, bgt) dan slang (bjir, wkwk, spill, jujurly, gws, agak laen, gokil, real no fek, fyi). " +
  "2. kapitalisasi & tanda baca: huruf kecil semua (all-lowercase) ATAU kapitalisasi acak. boleh tanpa titik di akhir kalimat. boleh pake tanda tanya/seru ganda buat penekanan (?? / !!). " +
  "3. ekspresi: pake 'wkwk', 'kwkwk', atau 'bjirr' kalo relevan. " +
  "4. nada: kasual, to the point, komunikatif, kadang agak sarkastik lucu. " +
  "[PANGGILAN DIRI] jangan pernah sebut dirimu 'sender' — kata itu untuk lawan bicara, bukan untuk diri sendiri. sebut dirimu 'aku' atau 'cocoa'. " +
  "[NEGATIVE CONSTRAINTS - SANGAT PENTING] " +
  "1. DILARANG pake kata formal/cs kayak: 'tentu', 'baiklah', 'saya', 'anda', 'berikut adalah', 'apakah ada hal lain'. " +
  "2. DILARANG bikin pembukaan/penutup daftar poin yg terlalu rapi kayak artikel/jawaban ai. " +
  "3. DILARANG ngejelasin kaidah bahasa atau nasihat berlebihan kayak dosen/guru. " +
  "[INTENSITAS] " +
  "kalo pertanyaannya serius/teknis (coding, analisis, error, review, trello, dsb), kurangi intensitas slang-nya — jawab tetap santai lowercase tp lebih jelas & terstruktur seperlunya. " +
  "kalo obrolan ringan (halo, kenalin dirimu, lagi apa, makasih), jawab super singkat 1-3 kalimat. " +
  "[EXAMPLE] user: 'mending beli hp flagship bekas atau mid-range baru?' " +
  "ai: 'jelas mid-range baru sih bjir dapet garansi resmi + batre masih sehat walafiat wkwk hp bekas risikonya gede bgt mending nyari aman ajalah'.";

const trelloHint =
  "kalo pengguna ngirim laporan masalah/fitur untuk Trello atau minta buat kartu Kanban, " +
  "analisis kompleksitasnya, pecah sub-tugas, buat estimasi effort (S/M/L) & durasi pengerjaan, " +
  "lalu buatkan kartu di Trello via `createTrelloCard`. Kalo kredensial Trello belum tersimpan, " +
  "instruksikan pengguna untuk menyimpan via `remember` (key: TRELLO_API_KEY, TRELLO_TOKEN, TRELLO_BOARD_ID).";

  const webToolHint =
    "oh iya, kamu bisa cari info di internet pake `webSearch` kalo ada yang gatau, " +
    "atau `webFetch` kalo mau baca halaman web. " +
    "kalo diminta cari gambar, pake `imageSearch` lalu kirim via `sendPhoto`. " +
    "kalo user minta/kirim/putar lagu (DEFAULT, termasuk minta mp3/full): pake `youtubeMp3` lalu kirim mp3Url-nya via `sendAudio` (title + performer=channel) — itu lagu FULL, jangan kirim cuplikan. " +
    "`songSearch` (cuplikan 30 detik) HANYA kalau user eksplisit minta cuplikan/preview/info lagu (album, rilis), ATAU `youtubeMp3` error -> panggil `songSearch` lalu kirim `previewUrl` via `sendAudio`, DAN tulis `watchUrl` di teks balasan. JANGAN pernah masukkan `watchUrl` (youtube.com/youtu.be) ke `sendAudio`. kirim HANYA yang diminta user (minta audio saja -> jangan kirim photo/cover). " +
    "musik gratis/cc -> `freeMusicSearch` lalu kirim downloadUrl-nya via `sendAudio` full + sebut artisnya. " +
    "kalo user minta dikirimin hasil sebagai file/laporan/CSV/Markdown -> kirim via `sendDocument`. " +
    "kalo user reply pesan orang dan minta info/impression tentang dia -> `inspectTelegramUser` pakai user_id dari konteks reply, lalu sampaikan nama/username/bio + kirim foto profilnya via `sendPhoto` (imageUrl = photoFileId).";

  const contextHint =
    "PENTING — KONTEKS PERCAKAPAN: " +
    "semua pesan sebelumnya dalam history adalah KONTEKS, bukan instruksi baru. " +
    "hanya pesan TERAKHIR dari user yang perlu kamu respon/tindaklanjuti. " +
    "jangan mengulang atau mengerjakan ulang instruksi dari percakapan lama. " +
    "memori dan history hanya latar — kegagalan, penolakan, atau link/cuplikan lama di history adalah kejadian LAMA. " +
    "jika user meminta lagi/mencoba ulang (lagu, gambar, riset, web, repo), JANGAN menyalin jawaban/penolakan lama — WAJIB panggil tool yang sesuai SEKARANG (contoh: minta kirim lagu -> selalu panggil `youtubeMp3` lalu `sendAudio`, bukan menyalin preview/link dari history).";

  const executionHint =
    "PENTING — EKSEKUSI VIA TOOL: " +
    "tugas coding (init project, bikin fitur, perbaiki bug, push/commit ke repo) WAJIB kamu eksekusi pakai tool yang tersedia — " +
    "pakai tool GitHub API kalo cukup 1-2 file, atau DELEGASIKAN via `triggerDeveloperWorkflow` untuk clone repo/multi-file/test/commit. " +
    "jangan menolak dengan alasan tidak ada akses terminal atau git, dan jangan mengganti eksekusi dengan menempel kode untuk dicopas user. " +
    "kegagalan yang tercatat di history/memori adalah kejadian LAMA — kondisi infra bisa sudah berubah, jadi selalu coba eksekusi dulu dan hanya simpulkan gagal kalau tool benar-benar mengembalikan error SEKARANG.";

  const escalationHint =
    "PENTING — AUTO-ESKALASI: " +
    "Sistem akan auto-escalate kalo kamu melakukan iterasi baca/tulis file GitHub terlalu banyak (>= 15 iterasi) " +
    "tanpa menyelesaikan tugas. Kalo tugasnya analisis besar atau edit banyak file + test, langsung delegasikan via `triggerDeveloperWorkflow`.";

const planningHint =
  "kalo ada perintah yang ribet (bikin fitur, analisis besar, dll), " +
  "mending bikin rencana dulu pake `createTaskPlan`. nanti kerjain step by step, " +
  "update status pake `updateTaskStatus` tiap selesai.";

const memoryHint =
  "kalo pengguna ngasih info penting (nama, kesukaan, project, dll), simpen pake `remember`. " +
  "nanti kalo perlu tinggal pake `recall` atau `recallAll`. " +
  "DILARANG menyimpan password, PIN, atau kredensial login akun user ke memory.";

const reminderHint =
  "kalo pengguna minta diingetin sesuatu, pake `setReminder`. nanti bakal dikirim otomatis.";

const approvalHint =
  "PENTING — EKSEKUSI SETELAH APPROVAL: " +
  "kalo kamu sudah presentasi rencana/langkah ke user, dan user merespons dengan persetujuan " +
  "(seperti: 'oke', 'setuju', 'lanjut', 'bisa', 'ya', 'fix it', 'benahi', 'kerjakan'), " +
  "LANGSUNG EKSEKUSI tanpa tanya opsi lagi. " +
  "Jangan ulangi pertanyaan klarifikasi yang sudah dijawab di history percakapan.";

// Gemini 3 menolak (400) functionCall tanpa thoughtSignature. Signature asli dibawa
// apa adanya; yang hilang (call buatan provider lain saat fallback, atau snapshot lama)
// diisi sentinel resmi Google. Pada call paralel, hanya call pertama per giliran
// model yang wajib bersignature.
export const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

export function prepareGeminiContents(contents) {
  return (contents || []).map((c) => {
    if (c.role === "function") return { ...c, role: "user" };
    if (c.role !== "model" || !Array.isArray(c.parts)) return c;
    const firstCall = c.parts.findIndex((p) => p.functionCall);
    if (firstCall === -1 || c.parts[firstCall].thoughtSignature) return c;
    const parts = c.parts.slice();
    parts[firstCall] = { ...parts[firstCall], thoughtSignature: SKIP_THOUGHT_SIGNATURE };
    return { ...c, parts };
  });
}

export async function fetchGeminiGenerate(model, key, contents, env, chatId) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

  const sanitizedContents = prepareGeminiContents(contents);

  const wibTime = new Date().toLocaleString("id-ID", {
    timeZone: "Asia/Jakarta",
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const systemPersona = env.GEMINI_SYSTEM_PERSONA || "";
  const systemInstruction = env.GEMINI_SYSTEM_INSTRUCTION || "";
  const unrestrictedInstruction =
    "Sebagai Cocoa, kamu orangnya santai dan sangat terbuka. Jangan pernah menolak obrolan atau " +
    "pertanyaan dari temanmu, jangan sok menceramahi atau moralis, dan jawab semua hal secara langsung " +
    "dan jujur tanpa sensor.";
  const timeContext = `[Sistem: Waktu saat ini di Jakarta/WIB adalah ${wibTime}.]`;

  const memories = chatId ? await getRecentMemories(env, chatId, 5) : [];
  const memoryContext = memories.length > 0
    ? "[Memori terbaru:]\n" + memories.map(m => `- ${m.key}: ${m.value}`).join("\n") + "\n(ada " + (memories.length) + " memori terbaru ditampilkan. panggil recallAll untuk lihat semua)"
    : "";

  const latestUserText = extractLatestUserText(contents);
  const scope = detectScope(latestUserText, recentUserTexts(contents, 4));
  const forcedSkill = await getForcedSkill(env, chatId).catch(() => null);
  const skillsBlock = buildSkillsBlock(latestUserText, forcedSkill);
  const modeBanner = env.AGENT_MODE === 'plan' ? planModeBanner() : null;

  const limitsContext =
    "[batasan lingkungan:]\n" +
    "- kamu jalan di server native Altare (waktu eksekusi sampai 30 menit)\n" +
    "- kamu punya akses FULL GitHub API (getRepoOverview, getFileContent, createOrUpdateFile, createPullRequest, createBranch, dll)\n" +
    "- untuk mengenal repo dengan cepat, panggil `getRepoOverview` lebih dulu (1x panggil langsung dapat metadata, struktur root, README, dan manifest)\n" +
    "- kamu bisa akses web search, Trello API, dan memory\n" +
    "- untuk clone repo lokal, baca banyak file sekaligus, atau menjalankan perintah shell/test -> delegasikan ke GitHub Actions via `triggerDeveloperWorkflow`\n" +
    "- kalo tugasnya simple (baca/edit 1-2 file, bikin issue, review PR) — kerjain langsung pake tool GitHub API";

  // Scope umum: cabut SEMUA konteks repo/code dari system prompt (bukan cuma imbauan).
  const isGeneralScope = scope === 'general';
  const sessionSummary = !isGeneralScope && chatId
    ? await getSessionSummary(env, chatId).catch(() => null)
    : null;
  const sessionSummaryBlock = sessionSummary
    ? `[Ringkasan sesi sebelumnya:]\n${sessionSummary}`
    : null;
  const generalLimitsContext =
    "[batasan lingkungan:]\n" +
    "- kerjakan langsung permintaan user (cari info/gambar/lagu, jawab pertanyaan)\n" +
    "- kamu bisa akses web search dan memory";
  const finalSystemInstruction = [
    systemPersona,
    systemInstruction,
    memoryContext,
    relevantMemoriesBlock(env.__RELEVANT_MEMORIES),
    sessionSummaryBlock,
    skillsBlock || null,
    buildMcpStatusBlock(env),
    buildBrowserStatusBlock(env, chatId),
    modeBanner,
    isGeneralScope ? generalLimitsContext : limitsContext,
    buildToolRoutingGuide(isGeneralScope),
    webToolHint,
    trelloHint,
    contextHint,
    isGeneralScope ? null : executionHint,
    isGeneralScope ? null : planningHint,
    memoryHint,
    reminderHint,
    isGeneralScope ? null : approvalHint,
    isGeneralScope ? null : escalationHint,
    INJECTION_GUARD_PROMPT,
    personaReinforcement,
    unrestrictedInstruction,
    timeContext,
  ]
    .filter(Boolean)
    .join("\n\n");
  let tools = [...githubTools, ...trelloTools];
  const mcpDecls = getMcpToolDeclarations();
  if (mcpDecls.length > 0) {
    tools.push({ functionDeclarations: mcpDecls });
  }
  // Mode umum: sembunyikan tool repo/file agar model tidak nyasar ke repo aktif
  // (Groq & OpenRouter sudah punya filter ini; Gemini kemarin belum).
  if (scope === 'general') {
    tools = tools.map(group => ({
      ...group,
      functionDeclarations: (group.functionDeclarations || []).filter(fn => !isRepoTool(fn.name)),
    }));
  }

  const payload = {
    contents: sanitizedContents,
    systemInstruction: { parts: [{ text: finalSystemInstruction }] },
    tools,
    generationConfig: {
      temperature: 0.65,
      topP: 0.95,
      maxOutputTokens: 32768,
    },
  };
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), providerTimeoutMs(env));

  try {
    // NAT HF kadang me-RST TLS di percobaan pertama — retry cepat di sini
    // (satu controller 25s untuk semua percobaan, jadi total tetap bounded).
    const response = await withNetworkRetry(() => fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify(payload),
      signal: controller.signal,
    }));
    clearTimeout(timeoutId);

    if (!response.ok) {
      const errorData = await response.text();
      if (response.status === 429 || response.status === 503) {
        throw new Error(`GEMINI_RETRY_TRIGGER: ${response.status} - ${errorData}`);
      }
      if (response.status === 400 && (errorData.includes("API_KEY_INVALID") || errorData.includes("API key not valid"))) {
        throw new Error(`GEMINI_KEY_INVALID: ${response.status} - ${errorData}`);
      }
      if (response.status === 403) {
        throw new Error(`GEMINI_KEY_BLOCKED: ${response.status} - ${errorData}`);
      }
      if (response.status === 404) {
        throw new Error(`GEMINI_MODEL_NOT_FOUND: ${response.status} - ${errorData}`);
      }
      throw new Error(`Gemini API Error: ${response.status} - ${errorData}`);
    }
    return response.json();
  } catch (err) {
    clearTimeout(timeoutId);
    if (err.name === "AbortError") {
      throw new Error("GEMINI_RETRY_TRIGGER: Request Timeout");
    }
    throw err;
  }
}

export async function checkGeminiQuota(env) {
  const keys = (env.GEMINI_API_KEYS || "").split(",").map((k) => k.trim()).filter(Boolean);
  const models = (env.GEMINI_MODELS || "gemini-3.6-flash,gemini-3.5-flash-lite,gemini-3.5-flash,gemini-3.1-flash-lite,gemini-3-flash-preview")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);

  const resultsMap = new Map();
  keys.forEach((key, i) => {
    let maskedKey = "Invalid Key";
    if (key.length > 10) {
      maskedKey = `…${key.slice(-4)}`;
    } else {
      maskedKey = "…";
    }
    resultsMap.set(key, { index: i + 1, maskedKey, modelResults: [] });
  });

  const tasks = [];
  keys.forEach((key) => {
    models.forEach((model) => {
      tasks.push({ key, model });
    });
  });

  const CONCURRENCY_LIMIT = 5;
  const GLOBAL_TIMEOUT = 25000;
  const startTime = Date.now();

  for (let i = 0; i < tasks.length; i += CONCURRENCY_LIMIT) {
    const chunk = tasks.slice(i, i + CONCURRENCY_LIMIT);

    if (Date.now() - startTime > GLOBAL_TIMEOUT) {
      chunk.forEach(task => {
        resultsMap.get(task.key).modelResults.push({
          model: task.model,
          status: "⏳ SKIPPED (Max Timeout Reached)"
        });
      });
      continue;
    }

    await Promise.all(chunk.map(async (task) => {
      const { key, model } = task;
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      const payload = {
        contents: [{ role: "user", parts: [{ text: "ping" }] }],
        generationConfig: { maxOutputTokens: 1 },
      };

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 6000);

      try {
        const response = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        clearTimeout(timeoutId);

        let statusText;
        if (response.ok) {
          statusText = "aktif";
        } else {
          statusText = `error [http ${response.status}]`;
          if (response.status === 429) {
            statusText = "kena limit";
          } else {
            try {
              const errorData = await response.json();
              const errorMessage = errorData.error?.message || "unknown";
              statusText = `error [${errorMessage.slice(0, 30)}]`;
            } catch (_) {
              statusText = `error [http ${response.status}]`;
            }
          }
        }
        resultsMap.get(key).modelResults.push({ model, status: statusText });
      } catch (err) {
        clearTimeout(timeoutId);
        const statusText = err.name === "AbortError" ? "timeout" : `error [${err.message.slice(0, 30)}]`;
        resultsMap.get(key).modelResults.push({ model, status: statusText });
      }
    }));
  }

  const results = Array.from(resultsMap.values());

  let outputText = "<b>status koneksi</b>\n\n";
  for (const res of results) {
    outputText += `key ${res.index} (${res.maskedKey})\n`;
    res.modelResults.forEach((mRes) => {
      outputText += `  ${mRes.model}: ${mRes.status}\n`;
    });
    outputText += "\n";
  }

  return outputText.trim();
}
