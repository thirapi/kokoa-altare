import { githubTools, trelloTools } from "../tools/definitions.js";

const READ_ONLY_TOOLS = new Set([
  'listGitHubIssues', 'getPRDiff', 'getFileContent', 'getRepoOverview', 'delegateSubagents', 'listDirectoryContents', 'searchInFiles',
  'checkWorkflowStatus', 'webSearch', 'webFetch', 'imageSearch', 'songSearch', 'youtubeSearch', 'freeMusicSearch', 'youtubeMp3', 'inspectTelegramUser',
  'getTaskPlan', 'recall', 'recallAll', 'searchMemory',
  'getReminders', 'getTrelloBoard', 'getTrelloLists',
]);

const ALL_TOOLS_MAP = new Map();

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

export function getToolsForMode(isPlanOnly = false) {
  const tools = [];
  for (const [, meta] of ALL_TOOLS_MAP) {
    if (isPlanOnly && !meta.isReadOnly) continue;
    tools.push(meta);
  }
  return tools;
}

export function isReadOnlyTool(name) {
  const meta = ALL_TOOLS_MAP.get(name);
  if (!meta) return false; // tool tak dikenal = anggap berbahaya di mode plan
  return meta.isReadOnly;
}

export function validateToolArgs(name, args) {
  const meta = ALL_TOOLS_MAP.get(name);
  if (!meta) return { valid: false, error: `Tool "${name}" tidak terdaftar.` };
  const required = meta.parameters?.required || [];
  for (const reqField of required) {
    if (args[reqField] === undefined || args[reqField] === null || args[reqField] === '') {
      return { valid: false, error: `Argumen wajib "${reqField}" hilang untuk tool "${name}".` };
    }
  }
  return { valid: true };
}
