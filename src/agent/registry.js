import { githubTools, trelloTools } from "../tools/definitions.js";

const READ_ONLY_TOOLS = new Set([
  'listGitHubIssues', 'getPRDiff', 'getPRComments', 'getFileContent', 'getRepoOverview', 'delegateSubagents', 'listDirectoryContents', 'searchInFiles',
  'checkWorkflowStatus', 'webSearch', 'webFetch', 'imageSearch', 'songSearch', 'youtubeSearch', 'freeMusicSearch', 'youtubeMp3', 'inspectTelegramUser',
  'getTaskPlan', 'recall', 'recallAll', 'searchMemory',
  'getReminders', 'getTrelloBoard', 'getTrelloLists', 'listMcpServers', 'listRoutines',
  'browserStatus', 'browserListTabs', 'browserReadPage', 'browserScreenshot', 'browserScroll',
]);

const ALL_TOOLS_MAP = new Map();
const MCP_TOOLS_MAP = new Map();

function toGeminiSchema(schema) {
  if (!schema || typeof schema !== "object") return { type: "OBJECT", properties: {} };
  const out = { ...schema };
  if (out.type) {
    const rawType = Array.isArray(out.type) ? (out.type.find((t) => t !== "null") || out.type[0] || "STRING") : out.type;
    out.type = String(rawType).toUpperCase();
  }
  if (out.properties && typeof out.properties === "object") {
    const props = {};
    for (const [k, v] of Object.entries(out.properties)) {
      props[k] = toGeminiSchema(v);
    }
    out.properties = props;
  }
  if (out.items) {
    out.items = toGeminiSchema(out.items);
  }
  return out;
}

function registerGroup(group) {
  for (const fn of group.functionDeclarations || []) {
    ALL_TOOLS_MAP.set(fn.name, {
      name: fn.name,
      description: fn.description,
      parameters: fn.parameters,
      isReadOnly: READ_ONLY_TOOLS.has(fn.name),
    });
  }
}

[githubTools, trelloTools].forEach(groupList => {
  for (const group of groupList) {
    registerGroup(group);
  }
});

export function registerMcpTools(tools = []) {
  MCP_TOOLS_MAP.clear();
  for (const t of tools) {
    if (!t?.name) continue;
    MCP_TOOLS_MAP.set(t.name, {
      name: t.name,
      description: t.description || t.name,
      parameters: toGeminiSchema(t.parameters),
      isReadOnly: Boolean(t.isReadOnly),
    });
  }
}

export function getMcpToolDeclarations() {
  return [...MCP_TOOLS_MAP.values()].map(({ name, description, parameters }) => ({
    name,
    description,
    parameters,
  }));
}

export function getToolsForMode(isPlanOnly = false) {
  const tools = [];
  for (const [, meta] of [...ALL_TOOLS_MAP, ...MCP_TOOLS_MAP]) {
    if (isPlanOnly && !meta.isReadOnly) continue;
    tools.push(meta);
  }
  return tools;
}

export function isReadOnlyTool(name) {
  const meta = ALL_TOOLS_MAP.get(name) || MCP_TOOLS_MAP.get(name);
  if (!meta) return false; // tool tak dikenal = anggap berbahaya di mode plan
  return meta.isReadOnly;
}

export function validateToolArgs(name, args) {
  const meta = ALL_TOOLS_MAP.get(name) || MCP_TOOLS_MAP.get(name);
  if (!meta) return { valid: false, error: `Tool "${name}" tidak terdaftar.` };
  const required = meta.parameters?.required || [];
  for (const reqField of required) {
    if (args[reqField] === undefined || args[reqField] === null || args[reqField] === '') {
      return { valid: false, error: `Argumen wajib "${reqField}" hilang untuk tool "${name}".` };
    }
  }
  return { valid: true };
}
