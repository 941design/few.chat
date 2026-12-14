// @vitest-environment node
/**
 * Guard (bug modal-close-button-untranslated-label), a SOURCE SCAN: Chakra's raw `ModalCloseButton` carries an
 * English-only default accessible name ("Close"). Every modal must use the shared `LocalizedModalCloseButton`
 * (translated aria-label) instead, so new modals cannot regress. Also pins the shared label's en/de copy and the
 * emoji picker trigger's popup state.
 *
 * This suite reads source text, so it MUST be excluded from Stryker scratch includes.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCopy } from '@/src/lib/i18n';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHARED = 'src/components/LocalizedModalCloseButton.tsx';

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return walk(full);
    return /\.(ts|tsx)$/.test(e.name) ? [full] : [];
  });
}

function sourceFiles(): { rel: string; code: string }[] {
  return [...walk(path.join(APP, 'src')), ...walk(path.join(APP, 'pages'))].map((f) => ({
    rel: path.relative(APP, f).split(path.sep).join('/'),
    code: fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''),
  }));
}

describe('modal close button localisation', () => {
  it('no module except the shared component uses Chakra\'s raw ModalCloseButton', () => {
    const offenders = [...walk(path.join(APP, 'src')), ...walk(path.join(APP, 'pages'))]
      .map((f) => path.relative(APP, f).split(path.sep).join('/'))
      .filter((rel) => rel !== SHARED)
      .filter((rel) => {
        const code = fs.readFileSync(path.join(APP, rel), 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/^\s*\/\/.*$/gm, '');
        return /\bModalCloseButton\b/.test(code);
      });
    expect(offenders).toEqual([]);
  });

  it('the shared component exists and takes its label from copy', () => {
    const src = fs.readFileSync(path.join(APP, SHARED), 'utf8');
    expect(src).toContain('useCopy()');
    expect(src).toMatch(/aria-label=\{copy\.layout\.closeDialogLabel\}/);
  });

  it('the close label is translated: en Close, de differs', () => {
    const en = getCopy('en').layout.closeDialogLabel;
    const de = getCopy('de').layout.closeDialogLabel;
    expect(en).toBe('Close');
    expect(de).toBe('Schließen');
  });

  it('no hardcoded string-literal aria-label remains (icon-only controls must take translated names)', () => {
    // Allowlist: file -> reason. Empty: every accessible name must come from copy.
    const ALLOWED = new Map<string, string>();
    const offenders = sourceFiles().flatMap(({ rel, code }) => {
      if (ALLOWED.has(rel)) return [];
      return [...code.matchAll(/aria-label\s*=\s*(?:\{\s*)?(["'`])(?:(?!\1)[^$\n])*[A-Za-z](?:(?!\1)[^$\n])*\1/g)].map((m) => `${rel}: ${m[0]}`);
    });
    expect(offenders).toEqual([]);
  });

  it('every bare <CloseButton carries an aria-label', () => {
    const offenders = sourceFiles().flatMap(({ rel, code }) =>
      [...code.matchAll(/<CloseButton\b([\s\S]*?)\/>/g)]
        .filter((m) => !/aria-label=/.test(m[1]))
        .map(() => rel),
    );
    expect(offenders).toEqual([]);
  });

  it('the emoji picker trigger reports its popup state', () => {
    const src = fs.readFileSync(path.join(APP, 'src/components/chat/EmojiReactionPicker.tsx'), 'utf8');
    expect(src).toContain('aria-haspopup="dialog"');
    expect(src).toContain('aria-expanded={isOpen}');
  });
});
