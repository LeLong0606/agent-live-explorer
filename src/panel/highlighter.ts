import type { HighlighterCore, LanguageRegistration } from 'shiki/core';

export type HighlightToken = {
  content: string;
  color?: string;
};

type LangModule = { default: LanguageRegistration | LanguageRegistration[] };

const LANG_LOADERS: Record<string, () => Promise<LangModule>> = {
  typescript: () => import('shiki/langs/typescript.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  javascript: () => import('shiki/langs/javascript.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  bash: () => import('shiki/langs/bash.mjs'),
  powershell: () => import('shiki/langs/powershell.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  c: () => import('shiki/langs/c.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  csharp: () => import('shiki/langs/csharp.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  kotlin: () => import('shiki/langs/kotlin.mjs'),
  swift: () => import('shiki/langs/swift.mjs'),
  dart: () => import('shiki/langs/dart.mjs'),
  php: () => import('shiki/langs/php.mjs'),
  ruby: () => import('shiki/langs/ruby.mjs'),
  vue: () => import('shiki/langs/vue.mjs'),
  svelte: () => import('shiki/langs/svelte.mjs'),
  astro: () => import('shiki/langs/astro.mjs'),
  scss: () => import('shiki/langs/scss.mjs'),
  sass: () => import('shiki/langs/sass.mjs'),
  less: () => import('shiki/langs/less.mjs'),
  xml: () => import('shiki/langs/xml.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  ini: () => import('shiki/langs/ini.mjs'),
  zig: () => import('shiki/langs/zig.mjs'),
  lua: () => import('shiki/langs/lua.mjs'),
  graphql: () => import('shiki/langs/graphql.mjs'),
  prisma: () => import('shiki/langs/prisma.mjs'),
  proto: () => import('shiki/langs/proto.mjs'),
  terraform: () => import('shiki/langs/terraform.mjs'),
  hcl: () => import('shiki/langs/hcl.mjs'),
  r: () => import('shiki/langs/r.mjs'),
  scala: () => import('shiki/langs/scala.mjs'),
  elixir: () => import('shiki/langs/elixir.mjs'),
  erlang: () => import('shiki/langs/erlang.mjs'),
  clojure: () => import('shiki/langs/clojure.mjs'),
  haskell: () => import('shiki/langs/haskell.mjs'),
  ocaml: () => import('shiki/langs/ocaml.mjs'),
  perl: () => import('shiki/langs/perl.mjs'),
  bat: () => import('shiki/langs/bat.mjs'),
  fish: () => import('shiki/langs/fish.mjs'),
  diff: () => import('shiki/langs/diff.mjs'),
  csv: () => import('shiki/langs/csv.mjs'),
  jsonc: () => import('shiki/langs/jsonc.mjs'),
  json5: () => import('shiki/langs/json5.mjs'),
  docker: () => import('shiki/langs/docker.mjs'),
  make: () => import('shiki/langs/make.mjs'),
  cmake: () => import('shiki/langs/cmake.mjs'),
  dotenv: () => import('shiki/langs/dotenv.mjs'),
};

let highlighterPromise: Promise<HighlighterCore> | null = null;
const loadedLangs = new Set<string>();
const pendingLangLoads = new Map<string, Promise<void>>();

export function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = Promise.all([
      import('shiki/core'),
      import('shiki/engine/javascript'),
      import('shiki/themes/github-dark-default.mjs'),
      import('shiki/themes/github-light-default.mjs'),
    ]).then(([{ createHighlighterCore }, { createJavaScriptRegexEngine }, themeDark, themeLight]) =>
      createHighlighterCore({
        themes: [themeDark.default, themeLight.default],
        langs: [],
        engine: createJavaScriptRegexEngine(),
      })
    );
  }
  return highlighterPromise;
}

async function ensureLanguageLoaded(highlighter: HighlighterCore, language: string): Promise<boolean> {
  if (loadedLangs.has(language)) return true;
  const loader = LANG_LOADERS[language];
  if (!loader) return false;

  let pending = pendingLangLoads.get(language);
  if (!pending) {
    pending = loader()
      .then((mod) => highlighter.loadLanguage(mod.default))
      .then(() => {
        loadedLangs.add(language);
      })
      .finally(() => {
        pendingLangLoads.delete(language);
      });
    pendingLangLoads.set(language, pending);
  }

  await pending;
  return loadedLangs.has(language);
}

export async function highlightCodeLines(
  code: string,
  language: string,
  colorScheme: 'dark' | 'light'
): Promise<HighlightToken[][] | null> {
  if (!LANG_LOADERS[language]) return null;
  try {
    const highlighter = await getHighlighter();
    const ok = await ensureLanguageLoaded(highlighter, language);
    if (!ok) return null;
    const theme = colorScheme === 'light' ? 'github-light-default' : 'github-dark-default';
    const result = highlighter.codeToTokens(code, {
      lang: language,
      theme,
    });
    return result.tokens.map((line) =>
      line.map((tok) => ({
        content: tok.content,
        color: tok.color,
      }))
    );
  } catch {
    return null;
  }
}
