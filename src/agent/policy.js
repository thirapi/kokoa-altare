// Engine policy deklaratif & lifecycle hooks (PreToolUse / PostToolUse).
// Dibaca dari JSON (mis. /etc/kokoa-altare/policy.json); opsional & aman bila tidak ada.
import { existsSync, readFileSync } from "node:fs";

const EMPTY_POLICY = { rules: [], hooks: { preToolUse: [], postToolUse: [] } };

function normalizePolicy(raw) {
  if (!raw || typeof raw !== "object") return { rules: [], hooks: { preToolUse: [], postToolUse: [] } };
  return {
    rules: Array.isArray(raw.rules) ? raw.rules.filter((r) => r && typeof r === "object") : [],
    hooks: {
      preToolUse: Array.isArray(raw.hooks?.preToolUse) ? raw.hooks.preToolUse.filter((h) => h && typeof h === "object") : [],
      postToolUse: Array.isArray(raw.hooks?.postToolUse) ? raw.hooks.postToolUse.filter((h) => h && typeof h === "object") : [],
    },
  };
}

let activePolicy = normalizePolicy(EMPTY_POLICY);
let activePolicyMeta = { loaded: false, path: null, error: null };

export function loadPolicy(configPath) {
  if (!configPath || !existsSync(configPath)) {
    return { policy: normalizePolicy(EMPTY_POLICY), loaded: false, path: configPath || null, error: null };
  }
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8"));
    return { policy: normalizePolicy(parsed), loaded: true, path: configPath, error: null };
  } catch (err) {
    console.error(`[Policy] gagal baca ${configPath}:`, err?.message || err);
    return {
      policy: normalizePolicy(EMPTY_POLICY),
      loaded: false,
      path: configPath,
      error: err?.message || String(err),
    };
  }
}

export function reloadPolicy(configPath) {
  const res = loadPolicy(configPath);
  activePolicy = res.policy;
  activePolicyMeta = { loaded: res.loaded, path: res.path, error: res.error };
  return {
    loaded: res.loaded,
    path: res.path,
    error: res.error,
    ruleCount: activePolicy.rules.length,
    preHookCount: activePolicy.hooks.preToolUse.length,
    postHookCount: activePolicy.hooks.postToolUse.length,
  };
}

export function setActivePolicy(policy, meta = {}) {
  activePolicy = normalizePolicy(policy);
  activePolicyMeta = { loaded: true, path: meta.path ?? null, error: meta.error ?? null };
}

export function getActivePolicy(env) {
  if (env?.__POLICY && typeof env.__POLICY === "object") {
    return normalizePolicy(env.__POLICY);
  }
  return activePolicy;
}

export function getActivePolicyMeta() {
  return { ...activePolicyMeta };
}

export function matchesToolPattern(pattern, toolName) {
  const p = String(pattern || "").trim();
  const t = String(toolName || "");
  if (!p || !t) return false;
  if (p === "*") return true;
  if (p.endsWith("*")) return t.startsWith(p.slice(0, -1));
  return p === t;
}

function matchesArgs(matchSpec, args = {}) {
  if (!matchSpec || typeof matchSpec !== "object") return true;
  for (const [k, rx] of Object.entries(matchSpec)) {
    const val = String(args?.[k] ?? "");
    try {
      const re = rx instanceof RegExp ? rx : new RegExp(String(rx), "i");
      if (!re.test(val)) return false;
    } catch (_) {
      return false;
    }
  }
  return true;
}

export function evaluateToolPolicy(policy, toolName, args = {}) {
  const rules = Array.isArray(policy?.rules) ? policy.rules : [];
  for (const rule of rules) {
    if (!matchesToolPattern(rule.tool, toolName)) continue;
    if (!matchesArgs(rule.match, args)) continue;
    const action = ["deny", "ask", "allow"].includes(rule.action) ? rule.action : "default";
    return { action, reason: String(rule.reason || ""), rule };
  }
  return { action: "default", reason: "", rule: null };
}

export async function runPreToolHooks(policy, ctx, programmaticHooks = []) {
  let currentArgs = ctx?.args && typeof ctx.args === "object" ? { ...ctx.args } : {};
  const notes = [];
  const toolName = ctx?.tool || "";

  const declarative = Array.isArray(policy?.hooks?.preToolUse) ? policy.hooks.preToolUse : [];
  for (const h of declarative) {
    if (!matchesToolPattern(h.tool || "*", toolName)) continue;
    if (!matchesArgs(h.match, currentArgs)) continue;
    if (h.block) {
      return { blocked: true, reason: String(h.reason || `diblokir preToolUse hook untuk "${toolName}"`), args: currentArgs, notes };
    }
    if (h.injectNote) notes.push(String(h.injectNote));
  }

  for (const fn of (programmaticHooks || [])) {
    if (typeof fn !== "function") continue;
    const out = await fn({ ...ctx, args: currentArgs });
    if (!out || typeof out !== "object") continue;
    if (out.args && typeof out.args === "object") currentArgs = { ...out.args };
    if (out.note) notes.push(String(out.note));
    if (out.block) {
      return { blocked: true, reason: String(out.reason || `diblokir preToolUse hook untuk "${toolName}"`), args: currentArgs, notes };
    }
  }

  return { blocked: false, reason: "", args: currentArgs, notes };
}

function redactValue(value, regexes) {
  if (!regexes.length) return value;
  if (typeof value === "string") {
    let out = value;
    for (const re of regexes) out = out.replace(re, "[REDACTED]");
    return out;
  }
  if (Array.isArray(value)) return value.map((item) => redactValue(item, regexes));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactValue(v, regexes);
    return out;
  }
  return value;
}

function appendNoteToResult(result, note) {
  if (!note) return result;
  if (typeof result === "string") return `${result}\n\n${note}`;
  if (result && typeof result === "object" && !Array.isArray(result)) {
    return { ...result, _hookNote: result._hookNote ? `${result._hookNote}\n${note}` : note };
  }
  return result;
}

export async function runPostToolHooks(policy, ctx, programmaticHooks = []) {
  let currentResult = ctx?.result;
  const notes = [];
  const toolName = ctx?.tool || "";
  const currentArgs = ctx?.args || {};

  const declarative = Array.isArray(policy?.hooks?.postToolUse) ? policy.hooks.postToolUse : [];
  for (const h of declarative) {
    if (!matchesToolPattern(h.tool || "*", toolName)) continue;
    if (!matchesArgs(h.match, currentArgs)) continue;
    if (Array.isArray(h.redactPatterns) && h.redactPatterns.length > 0) {
      const regexes = [];
      for (const pat of h.redactPatterns) {
        try { regexes.push(new RegExp(String(pat), "gi")); } catch (_) {}
      }
      currentResult = redactValue(currentResult, regexes);
    }
    if (h.appendNote) {
      const note = String(h.appendNote);
      notes.push(note);
      currentResult = appendNoteToResult(currentResult, note);
    }
  }

  for (const fn of (programmaticHooks || [])) {
    if (typeof fn !== "function") continue;
    const out = await fn({ ...ctx, result: currentResult });
    if (!out || typeof out !== "object") continue;
    if (out.result !== undefined) currentResult = out.result;
    if (out.note) {
      const note = String(out.note);
      notes.push(note);
      currentResult = appendNoteToResult(currentResult, note);
    }
  }

  return { result: currentResult, notes };
}

export function formatPolicyStatus(policy, meta = {}) {
  const esc = (s) => String(s ?? "").replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));
  const rules = Array.isArray(policy?.rules) ? policy.rules : [];
  const pre = Array.isArray(policy?.hooks?.preToolUse) ? policy.hooks.preToolUse.length : 0;
  const post = Array.isArray(policy?.hooks?.postToolUse) ? policy.hooks.postToolUse.length : 0;
  const lines = [
    `<b>Status Policy & Hooks</b>`,
    `file: <code>${esc(meta.path || "/etc/kokoa-altare/policy.json")}</code> (${meta.loaded ? "aktif" : meta.error ? `error: ${esc(meta.error)}` : "kosong/bawaan"})`,
    `aturan: <b>${rules.length}</b> · hooks: <b>${pre}</b> pre / <b>${post}</b> post`,
  ];
  if (rules.length > 0) {
    lines.push("");
    for (const r of rules.slice(0, 12)) {
      lines.push(`• <code>${esc(r.action || "default")}</code> <code>${esc(r.tool || "*")}</code>${r.reason ? ` — ${esc(r.reason)}` : ""}`);
    }
    if (rules.length > 12) lines.push(`… (+${rules.length - 12} aturan lain)`);
  }
  return lines.join("\n");
}
