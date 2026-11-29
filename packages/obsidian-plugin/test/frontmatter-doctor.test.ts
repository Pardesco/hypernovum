import { describe, expect, it } from 'vitest';
import { load } from 'js-yaml';
import { applyProjectDirFix, detectBrokenProjectDir, yamlSingleQuote } from '../src/utils/frontmatterDoctor';

describe('project folder quoting repair', () => {
  it.each([String.raw`C:\Users\x\proj`, String.raw`C:\new\tmp`, String.raw`C:\code\it's-here`])(
    'round-trips %s through YAML', (projectDir) => {
      const line = `projectDir: "${projectDir}"`;
      const raw = `---\ntype: project\n${line}\n---\n# Body\n`;
      const finding = detectBrokenProjectDir(raw)!;
      expect(finding).toMatchObject({ lineIndex: 2, originalLine: line });
      const fixed = applyProjectDirFix(raw, finding);
      expect(fixed).toBe(raw.replace(line, `projectDir: ${yamlSingleQuote(projectDir)}`));
      expect(load(fixed.split('---')[1])).toEqual({ type: 'project', projectDir });
    },
  );

  it('repairs both a YAML load error and a silently decoded path', () => {
    expect(() => load(String.raw`projectDir: "C:\Users\x\proj"`)).toThrow();
    expect(load(String.raw`projectDir: "C:\new\tmp"`)).toEqual({ projectDir: 'C:\new\tmp' });
  });

  it('preserves the BOM, mixed line endings, quoted key, spacing and rest of the note', () => {
    const line = String.raw`  'projectDir' :  "C:\new\tmp"` + '  ';
    const raw = `\uFEFF---\r\n  type: project\n${line}\r\n---\nBody`;
    const finding = detectBrokenProjectDir(raw)!;
    expect(applyProjectDirFix(raw, finding)).toBe(raw.replace(line, String.raw`  'projectDir' :  'C:\new\tmp'` + '  '));
  });

  it.each([
    String.raw`projectDir: 'C:\new\tmp'`,
    String.raw`projectDir: C:\new\tmp`,
    'projectDir: "C:/new/tmp"',
    String.raw`projectDir: "C:\\Users\\x\\proj"`,
    String.raw`projectDir: "C:\new\tmp" # comment`,
    String.raw`projectDir: "C:\new\tmp" extra`,
    String.raw`projectDir: "C:\new\tmp\"extra"`,
    'projectDir: "C:\\new\n  tmp"',
    `settings: |\n  ${String.raw`projectDir: "C:\new\tmp"`}`,
    `settings:\n  ${String.raw`projectDir: "C:\new\tmp"`}`,
    `${String.raw`projectDir: "C:\new\tmp"`}\nprojectDir: other`,
  ])('leaves %s alone', (value) => {
    expect(detectBrokenProjectDir(`---\n${value}\n---\n`)).toBeNull();
  });

  it('requires a closed leading block and rejects a stale repair', () => {
    const line = String.raw`projectDir: "C:\new\tmp"`;
    const raw = `---\n${line}\n---\n`;
    const finding = detectBrokenProjectDir(raw)!;
    expect(detectBrokenProjectDir(`---\n${line}\n`)).toBeNull();
    expect(detectBrokenProjectDir(`# Body\n${raw}`)).toBeNull();
    expect(detectBrokenProjectDir(`---\ntype: project\n---\n${line}\n`)).toBeNull();
    const edited = raw.replace('tmp', 'old');
    expect(applyProjectDirFix(edited, finding)).toBe(edited);
  });

  it('quotes apostrophes, hashes, spaces and literal backslashes', () => {
    const value = String.raw`C:\code\Al's #1 repo`;
    expect(yamlSingleQuote(value)).toBe(String.raw`'C:\code\Al''s #1 repo'`);
    expect(load(yamlSingleQuote(value))).toBe(value);
  });
});
