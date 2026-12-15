/**
 * Linear-time glob matcher for index and diagnostic exclude settings.
 * Avoids regex catastrophic backtracking (ReDoS) on user-configured wildcards.
 */
export type GlobMatcher = (path: string) => boolean;

type GlobAtom =
  | { kind: 'anyPath' }
  | { kind: 'anyPathPrefix' }
  | { kind: 'anySeg' }
  | { kind: 'oneSeg' }
  | { kind: 'lit'; text: string }
  | { kind: 'alt'; options: string[] };

function parseGlobAtoms(pattern: string): GlobAtom[] {
  const norm = pattern.replace(/\\/g, '/').toLowerCase();
  const atoms: GlobAtom[] = [];
  let lit = '';
  const flushLit = () => {
    if (lit) {
      atoms.push({ kind: 'lit', text: lit });
      lit = '';
    }
  };
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === '*') {
      flushLit();
      if (norm[i + 1] === '*') {
        while (norm[i + 1] === '*') i++;
        if (norm[i + 1] === '/') {
          i++;
          const prev = atoms[atoms.length - 1];
          if (prev?.kind !== 'anyPathPrefix' && prev?.kind !== 'anyPath') {
            atoms.push({ kind: 'anyPathPrefix' });
          }
        } else {
          const prev = atoms[atoms.length - 1];
          if (prev?.kind !== 'anyPath') {
            atoms.push({ kind: 'anyPath' });
          }
        }
      } else {
        const prev = atoms[atoms.length - 1];
        if (prev?.kind !== 'anySeg' && prev?.kind !== 'anyPath') {
          atoms.push({ kind: 'anySeg' });
        }
      }
    } else if (ch === '?') {
      flushLit();
      atoms.push({ kind: 'oneSeg' });
    } else if (ch === '{') {
      const close = norm.indexOf('}', i + 1);
      if (close > i) {
        flushLit();
        atoms.push({ kind: 'alt', options: norm.slice(i + 1, close).split(',') });
        i = close;
      } else {
        lit += '{';
      }
    } else {
      lit += ch;
    }
  }
  flushLit();
  return atoms;
}

/** Compiles a glob pattern into a ReDoS-free O(N * M) matcher function. */
export function compileGlob(pattern: string): GlobMatcher {
  const atoms = parseGlobAtoms(pattern);
  return (rawPath: string): boolean => {
    const path = rawPath.replace(/\\/g, '/').toLowerCase();
    const n = path.length;
    let cur = new Uint8Array(n + 1);
    let next = new Uint8Array(n + 1);
    cur[0] = 1;

    for (const atom of atoms) {
      next.fill(0);
      if (atom.kind === 'anyPath') {
        let active = 0;
        for (let i = 0; i <= n; i++) {
          if (cur[i]) active = 1;
          if (active) next[i] = 1;
        }
      } else if (atom.kind === 'anyPathPrefix') {
        let saw = 0;
        for (let i = 0; i <= n; i++) {
          if (cur[i]) {
            next[i] = 1;
            saw = 1;
          }
          if (saw && i > 0 && path.charCodeAt(i - 1) === 47 /* / */) {
            next[i] = 1;
          }
        }
      } else if (atom.kind === 'anySeg') {
        let active = 0;
        for (let i = 0; i <= n; i++) {
          if (cur[i]) active = 1;
          if (active) next[i] = 1;
          if (i < n && path.charCodeAt(i) === 47 /* / */) active = 0;
        }
      } else if (atom.kind === 'oneSeg') {
        for (let i = 0; i < n; i++) {
          if (cur[i] && path.charCodeAt(i) !== 47 /* / */) next[i + 1] = 1;
        }
      } else if (atom.kind === 'lit') {
        const len = atom.text.length;
        for (let i = 0; i + len <= n; i++) {
          if (cur[i] && path.startsWith(atom.text, i)) next[i + len] = 1;
        }
      } else {
        for (let i = 0; i <= n; i++) {
          if (!cur[i]) continue;
          for (const opt of atom.options) {
            if (i + opt.length <= n && path.startsWith(opt, i)) next[i + opt.length] = 1;
          }
        }
      }
      const tmp = cur;
      cur = next;
      next = tmp;
    }
    return cur[n] === 1;
  };
}

/** Legacy RegExp compiler with collapsed wildcards; prefer `compileGlob` for untrusted patterns. */
export function globToRegExp(pattern: string): RegExp {
  const atoms = parseGlobAtoms(pattern);
  let re = '^';
  for (const atom of atoms) {
    if (atom.kind === 'anyPath') re += '.*';
    else if (atom.kind === 'anyPathPrefix') re += '(?:.*/)?';
    else if (atom.kind === 'anySeg') re += '[^/]*';
    else if (atom.kind === 'oneSeg') re += '[^/]';
    else if (atom.kind === 'lit') re += atom.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    else re += `(?:${atom.options.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`;
  }
  re += '$';
  return new RegExp(re, 'i');
}

export function matchesAny(path: string, patterns: readonly (RegExp | GlobMatcher)[]): boolean {
  const norm = path.replace(/\\/g, '/');
  return patterns.some((p) => (typeof p === 'function' ? p(norm) : p.test(norm)));
}
