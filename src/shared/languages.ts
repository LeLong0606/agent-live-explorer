const EXT_TO_LANG: Readonly<Record<string, string>> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'jsx',
  '.json': 'json',
  '.jsonc': 'jsonc',
  '.json5': 'json5',
  '.css': 'css',
  '.scss': 'scss',
  '.sass': 'sass',
  '.less': 'less',
  '.html': 'html',
  '.htm': 'html',
  '.md': 'markdown',
  '.mdx': 'markdown',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.fish': 'fish',
  '.ps1': 'powershell',
  '.bat': 'bat',
  '.cmd': 'bat',
  '.sql': 'sql',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.hpp': 'cpp',
  '.cs': 'csharp',
  '.java': 'java',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.swift': 'swift',
  '.dart': 'dart',
  '.php': 'php',
  '.rb': 'ruby',
  '.vue': 'vue',
  '.svelte': 'svelte',
  '.astro': 'astro',
  '.xml': 'xml',
  '.svg': 'xml',
  '.toml': 'toml',
  '.ini': 'ini',
  '.cfg': 'ini',
  '.zig': 'zig',
  '.lua': 'lua',
  '.graphql': 'graphql',
  '.gql': 'graphql',
  '.prisma': 'prisma',
  '.proto': 'proto',
  '.tf': 'terraform',
  '.hcl': 'hcl',
  '.r': 'r',
  '.scala': 'scala',
  '.ex': 'elixir',
  '.exs': 'elixir',
  '.erl': 'erlang',
  '.clj': 'clojure',
  '.hs': 'haskell',
  '.ml': 'ocaml',
  '.pl': 'perl',
  '.diff': 'diff',
  '.patch': 'diff',
  '.csv': 'csv',
};

const NAME_TO_LANG: Readonly<Record<string, string>> = {
  dockerfile: 'docker',
  makefile: 'make',
  'cmakelists.txt': 'cmake',
  '.gitignore': 'ini',
  '.dockerignore': 'ini',
  '.env': 'dotenv',
};

/** Languages (Shiki ids) that the detector can return, excluding 'text'. */
export const SUPPORTED_LANGUAGES: readonly string[] = Array.from(
  new Set([...Object.values(EXT_TO_LANG), ...Object.values(NAME_TO_LANG)])
);

export function detectLanguage(relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase();
  const byName = NAME_TO_LANG[base];
  if (byName) return byName;
  if (base.startsWith('.env.')) return 'dotenv';
  const dot = base.lastIndexOf('.');
  if (dot < 0) return 'text';
  return EXT_TO_LANG[base.slice(dot)] ?? 'text';
}
