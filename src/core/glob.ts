/** Minimal glob-to-RegExp matcher for index and diagnostic exclude settings. */
export function globToRegExp(pattern: string): RegExp {
  const norm = pattern.replace(/\\/g, '/');
  let re = '^';
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i++;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if (ch === '{') {
      const close = norm.indexOf('}', i + 1);
      if (close > i) {
        const alts = norm.slice(i + 1, close).split(',').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        re += `(?:${alts.join('|')})`;
        i = close;
      } else {
        re += '\\{';
      }
    } else if (/[.+^$()|[\]\\]/.test(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += '$';
  return new RegExp(re, 'i');
}

export function matchesAny(path: string, patterns: readonly RegExp[]): boolean {
  const norm = path.replace(/\\/g, '/');
  return patterns.some((re) => re.test(norm));
}
