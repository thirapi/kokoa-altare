import { basename } from "node:path";
import { bufferToBase64 } from "../utils/array.js";

const TEXT_EXTENSIONS = new Set([
  ".txt", ".md", ".csv", ".tsv", ".json", ".js", ".mjs", ".cjs",
  ".ts", ".tsx", ".jsx", ".py", ".go", ".rs", ".java", ".sql",
  ".yaml", ".yml", ".toml", ".xml", ".html", ".css", ".sh",
  ".log", ".diff", ".patch", ".ini", ".env.example",
]);

const TEXT_DOC_MAX_BYTES = 512 * 1024;
const PDF_DOC_MAX_BYTES = 10 * 1024 * 1024;
const TEXT_DOC_MAX_CHARS = 30000;

export function isTextDocument(fileName = "", mimeType = "") {
  const mime = String(mimeType || "").toLowerCase().trim();
  if (mime.startsWith("text/") || mime === "application/json" || mime === "application/xml") {
    return true;
  }
  const lower = String(fileName || "").toLowerCase().trim();
  for (const ext of TEXT_EXTENSIONS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

export async function downloadTelegramFile(token, fileId, { maxBytes = PDF_DOC_MAX_BYTES, timeoutMs = 15000 } = {}) {
  const getFileUrl = `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`;
  const fileRes = await fetch(getFileUrl, { signal: AbortSignal.timeout(5000) });
  const fileData = await fileRes.json();
  if (!fileData.ok || !fileData.result?.file_path) {
    throw new Error("gagal mengambil metadata file dari Telegram");
  }
  if (Number(fileData.result.file_size || 0) > maxBytes) {
    throw new Error(`ukuran file (${Math.ceil(fileData.result.file_size / 1024)} KB) melebihi batas`);
  }

  const downloadUrl = `https://api.telegram.org/file/bot${token}/${fileData.result.file_path}`;
  const mediaRes = await fetch(downloadUrl, { signal: AbortSignal.timeout(timeoutMs) });
  if (!mediaRes.ok) {
    throw new Error(`gagal mengunduh file dari Telegram (HTTP ${mediaRes.status})`);
  }
  const declared = Number(mediaRes.headers.get("content-length") || 0);
  if (declared > maxBytes) {
    throw new Error(`ukuran file (${Math.ceil(declared / 1024)} KB) melebihi batas`);
  }
  const buffer = await mediaRes.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    throw new Error(`ukuran file (${Math.ceil(buffer.byteLength / 1024)} KB) melebihi batas`);
  }
  return { buffer, filePath: fileData.result.file_path, size: buffer.byteLength };
}

export async function prepareMediaPart(token, fileId, mimeType) {
  try {
    const { buffer } = await downloadTelegramFile(token, fileId, { maxBytes: 20 * 1024 * 1024, timeoutMs: 10000 });
    return {
      inline_data: {
        mime_type: mimeType,
        data: bufferToBase64(buffer),
      },
    };
  } catch (err) {
    console.error("prepareMediaPart gagal:", err?.message || err);
    return null;
  }
}

export async function transcribeAudioGroq(apiKey, buffer, mimeType = "audio/ogg") {
  const key = String(apiKey || "").split(",")[0].trim();
  if (!key || !buffer) return null;
  const form = new FormData();
  form.append("file", new Blob([buffer], { type: mimeType || "audio/ogg" }), "voice.ogg");
  form.append("model", "whisper-large-v3-turbo");
  form.append("response_format", "json");

  const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}` },
    body: form,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => ({}));
  const text = String(data?.text || "").trim();
  return text || null;
}

export async function prepareVoiceInput(token, fileId, env = {}) {
  try {
    const { buffer } = await downloadTelegramFile(token, fileId, { maxBytes: 20 * 1024 * 1024, timeoutMs: 15000 });
    if (env?.GROQ_API_KEY) {
      const transcript = await transcribeAudioGroq(env.GROQ_API_KEY, buffer, "audio/ogg").catch(() => null);
      if (transcript) return { kind: "text", transcript };
    }
    return {
      kind: "media",
      mediaPart: {
        inline_data: {
          mime_type: "audio/ogg",
          data: bufferToBase64(buffer),
        },
      },
    };
  } catch (err) {
    console.error("prepareVoiceInput gagal:", err?.message || err);
    return null;
  }
}

export async function prepareDocumentInput(token, doc) {
  if (!doc?.file_id) {
    return { kind: "unsupported", fileName: "file", reason: "file_id dokumen kosong." };
  }
  const fileName = basename(String(doc.file_name || "dokumen")).replace(/[^\p{L}\p{N}._ -]+/gu, "_").slice(0, 120) || "dokumen";
  const mimeType = String(doc.mime_type || "").toLowerCase().trim();

  if (isTextDocument(fileName, mimeType)) {
    if (Number(doc.file_size || 0) > TEXT_DOC_MAX_BYTES) {
      return { kind: "unsupported", fileName, reason: `file teks melebihi batas 512 KB (${Math.ceil(doc.file_size / 1024)} KB).` };
    }
    try {
      const { buffer } = await downloadTelegramFile(token, doc.file_id, { maxBytes: TEXT_DOC_MAX_BYTES, timeoutMs: 15000 });
      const raw = new TextDecoder("utf-8", { fatal: false }).decode(buffer);
      const truncated = raw.length > TEXT_DOC_MAX_CHARS;
      const textContent = truncated
        ? `${raw.slice(0, TEXT_DOC_MAX_CHARS)}\n\n... [dipotong, total ${raw.length} karakter]`
        : raw;
      return { kind: "text", fileName, mimeType: mimeType || "text/plain", textContent, truncated };
    } catch (err) {
      return { kind: "unsupported", fileName, reason: err?.message || "gagal membaca file teks." };
    }
  }

  if (mimeType === "application/pdf" || /\.pdf$/i.test(fileName)) {
    if (Number(doc.file_size || 0) > PDF_DOC_MAX_BYTES) {
      return { kind: "unsupported", fileName, reason: `file PDF melebihi batas 10 MB.` };
    }
    try {
      const { buffer } = await downloadTelegramFile(token, doc.file_id, { maxBytes: PDF_DOC_MAX_BYTES, timeoutMs: 20000 });
      return {
        kind: "media",
        fileName,
        mimeType: "application/pdf",
        mediaPart: {
          inline_data: {
            mime_type: "application/pdf",
            data: bufferToBase64(buffer),
          },
        },
      };
    } catch (err) {
      return { kind: "unsupported", fileName, reason: err?.message || "gagal membaca PDF." };
    }
  }

  return {
    kind: "unsupported",
    fileName,
    reason: `format "${fileName}" belum didukung (saat ini mendukung file teks/kode/CSV/JSON/Markdown maks 512 KB & PDF maks 10 MB).`,
  };
}
