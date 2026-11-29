export interface ProjectDirFinding {
  lineIndex: number;
  originalLine: string;
  fixedLine: string;
  reason: string;
}

export function yamlSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

const DELIMITER = /^---[ \t]*$/;
const PROJECT_DIR_KEY = /^([ ]*)(?:projectDir|'projectDir'|"projectDir")[ \t]*:/;

export function detectBrokenProjectDir(rawText: string, headerLineLimit?: number): ProjectDirFinding | null {
  if (headerLineLimit !== undefined && !rawText.split(/\r?\n/, headerLineLimit).some((line) => PROJECT_DIR_KEY.test(line))) {
    return null;
  }
  const lines = rawText.split(/\r?\n/);
  if (!DELIMITER.test(lines[0].replace(/^\uFEFF/, ''))) return null;
  const end = lines.findIndex((line, index) => index > 0 && DELIMITER.test(line));
  if (end < 0) return null;

  // Ignore nested mappings and block scalar content. An indented root is legal.
  const content = lines.slice(1, end);
  let rootIndent = Infinity;
  for (const line of content) {
    if (!/^\s*(?:#|$)/.test(line)) rootIndent = Math.min(rootIndent, line.length - line.trimStart().length);
  }
  const keys = content.flatMap((line, index) => {
    const key = PROJECT_DIR_KEY.exec(line);
    return key?.[1].length === rootIndent ? [{ lineIndex: index + 1, prefix: key[0] }] : [];
  });
  if (keys.length !== 1) return null;

  const { lineIndex, prefix } = keys[0];
  if (headerLineLimit !== undefined && lineIndex >= headerLineLimit) return null;
  const originalLine = lines[lineIndex];
  const scalar = /^([ \t]+)"([^"\r\n]+)"([ \t]*)$/.exec(originalLine.slice(prefix.length));
  if (!scalar || !scalar[2].includes('\\')) return null;
  // "C:\\Users\\x" is correct YAML for C:\Users\x. Only lone backslashes are a problem.
  if (!scalar[2].replace(/\\\\/g, '').includes('\\')) return null;

  return {
    lineIndex,
    originalLine,
    fixedLine: `${prefix}${scalar[1]}${yamlSingleQuote(scalar[2])}${scalar[3]}`,
    reason: 'YAML treats backslashes as escapes inside double quotes.',
  };
}

/** Revalidate the confirmed edit against the current note before replacing a line. */
export function applyProjectDirFix(rawText: string, finding: ProjectDirFinding): string {
  const current = detectBrokenProjectDir(rawText);
  if (current?.lineIndex !== finding.lineIndex || current.originalLine !== finding.originalLine
      || current.fixedLine !== finding.fixedLine) return rawText;

  const parts = rawText.split(/(\r?\n)/);
  parts[finding.lineIndex * 2] = finding.fixedLine;
  return parts.join('');
}
