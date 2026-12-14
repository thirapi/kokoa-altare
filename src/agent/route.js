// Sapaan / basa-basi pendek — dipakai untuk memilih model ringan & menunda indikator proses.
const SMALL_TALK = /^(h+a+i+|h+a+l+o+|hel+o+|hi+|hey+|yo+|p+a+g+i+|siang|sore|mal[ae]m|met (pagi|siang|sore|malam)|makasih|terima kasih|thanks?|thx|tq|ok(e|ay)? makasih|(wk){2,}w?|(ha){2,}h?|(he){2,}h?|gws|selamat (pagi|siang|sore|malam))\b[\s!.?~]*\S{0,20}$/i;

export function isSmallTalk(text) {
  return SMALL_TALK.test(String(text || "").trim());
}
