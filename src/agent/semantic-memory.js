// Memori semantik lokal (placeholder bersih setelah melepas Cloudflare Vectorize/Workers AI).
// Menyediakan API stabil untuk executor, prompt builder, dan siap diisi FTS5/vektor SQLite lokal.

export function semanticMemoryAvailable() {
  return false;
}

// ID stabil per (chat, key) -> siap dipakai untuk index vektor lokal.
export async function memoryVectorId(chatId, key) {
  const data = new TextEncoder().encode(`${chatId}:${key}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function indexMemory() {
  return false;
}

export async function forgetMemoryVector() {}

export async function searchMemories() {
  return [];
}

export function relevantMemoriesBlock(list) {
  if (!Array.isArray(list) || list.length === 0) return "";
  return "[memori yang relevan dengan pesan ini:]\n" + list.map((m) => `- ${m.key}: ${m.value}`).join("\n");
}
