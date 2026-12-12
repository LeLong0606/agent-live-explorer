import { createHighlighterCore, type HighlighterCore } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';

import langBash from 'shiki/langs/bash.mjs';
import langCss from 'shiki/langs/css.mjs';
import langGo from 'shiki/langs/go.mjs';
import langHtml from 'shiki/langs/html.mjs';
import langJs from 'shiki/langs/javascript.mjs';
import langJson from 'shiki/langs/json.mjs';
import langJsx from 'shiki/langs/jsx.mjs';
import langMd from 'shiki/langs/markdown.mjs';
import langPs1 from 'shiki/langs/powershell.mjs';
import langPy from 'shiki/langs/python.mjs';
import langRust from 'shiki/langs/rust.mjs';
import langSql from 'shiki/langs/sql.mjs';
import langTs from 'shiki/langs/typescript.mjs';
import langTsx from 'shiki/langs/tsx.mjs';
import langYaml from 'shiki/langs/yaml.mjs';

import themeDark from 'shiki/themes/github-dark-default.mjs';
import themeLight from 'shiki/themes/github-light-default.mjs';

export type HighlightToken = {
  content: string;
  color?: string;
};

let highlighterPromise: Promise<HighlighterCore> | null = null;

const SUPPORTED_LANGS = new Set([
  'typescript',
  'tsx',
  'javascript',
  'jsx',
  'json',
  'css',
  'html',
  'markdown',
  'python',
  'go',
  'rust',
  'yaml',
  'bash',
  'powershell',
  'sql',
]);

export function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighterCore({
      themes: [themeDark, themeLight],
      langs: [
        langTs,
        langTsx,
        langJs,
        langJsx,
        langJson,
        langCss,
        langHtml,
        langMd,
        langPy,
        langGo,
        langRust,
        langYaml,
        langBash,
        langPs1,
        langSql,
      ],
      engine: createJavaScriptRegexEngine(),
    });
  }
  return highlighterPromise;
}

export async function highlightCodeLines(
  code: string,
  language: string,
  colorScheme: 'dark' | 'light'
): Promise<HighlightToken[][] | null> {
  if (!SUPPORTED_LANGS.has(language)) return null;
  try {
    const hl = await getHighlighter();
    const theme = colorScheme === 'light' ? 'github-light-default' : 'github-dark-default';
    const tokensResult = hl.codeToTokens(code, {
      lang: language,
      theme,
    });
    return tokensResult.tokens.map((lineTokens) =>
      lineTokens.map((tok) => ({
        content: tok.content,
        color: tok.color,
      }))
    );
  } catch {
    return null;
  }
}
