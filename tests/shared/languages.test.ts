import { describe, expect, it } from 'vitest';
import { detectLanguage, SUPPORTED_LANGUAGES } from '../../src/shared/languages.ts';

describe('detectLanguage', () => {
  it('maps common languages', () => {
    expect(detectLanguage('A.java')).toBe('java');
    expect(detectLanguage('src/a.cpp')).toBe('cpp');
    expect(detectLanguage('a.cs')).toBe('csharp');
    expect(detectLanguage('a.php')).toBe('php');
    expect(detectLanguage('a.dart')).toBe('dart');
    expect(detectLanguage('a.vue')).toBe('vue');
    expect(detectLanguage('a.toml')).toBe('toml');
    expect(detectLanguage('a.ts')).toBe('typescript');
  });

  it('maps special filenames', () => {
    expect(detectLanguage('Dockerfile')).toBe('docker');
    expect(detectLanguage('sub\\Makefile')).toBe('make');
    expect(detectLanguage('.env')).toBe('dotenv');
    expect(detectLanguage('.env.local')).toBe('dotenv');
  });

  it('falls back to text', () => {
    expect(detectLanguage('a.unknownext')).toBe('text');
    expect(detectLanguage('noext')).toBe('text');
  });

  it('exposes supported languages without text', () => {
    expect(SUPPORTED_LANGUAGES).toContain('java');
    expect(SUPPORTED_LANGUAGES).not.toContain('text');
  });
});
