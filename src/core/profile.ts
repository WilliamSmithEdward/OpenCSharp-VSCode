/**
 * Parses `.speedscope.json` CPU profiles (produced by `dotnet-trace convert --format speedscope`)
 * into function self/inclusive costs and callers.
 */
export interface ProfileFunc {
  name: string;
  file?: string;
  line?: number;
  selfMs: number;
  inclusiveMs: number;
  calls: number;
}

export interface ParsedProfile {
  totalMs: number;
  functions: ProfileFunc[];
}

export function parseSpeedscope(jsonText: string): ParsedProfile | undefined {
  let raw: any;
  try {
    raw = JSON.parse(jsonText);
  } catch {
    return undefined;
  }
  const frames: { name?: string; file?: string; line?: number }[] = Array.isArray(raw?.shared?.frames) ? raw.shared.frames : [];
  const profile = raw?.profiles?.[0];
  if (!profile) return undefined;

  const MAX_FRAMES = 100_000;
  const stats = new Map<number, ProfileFunc>();
  const ensure = (idx: number): ProfileFunc | undefined => {
    if (!Number.isInteger(idx) || idx < 0) return undefined;
    let f = stats.get(idx);
    if (!f) {
      if (stats.size >= MAX_FRAMES) return undefined;
      const rawFr = frames[idx];
      const fr = rawFr && typeof rawFr === 'object' ? rawFr : {};
      f = {
        name: typeof fr.name === 'string' && fr.name ? fr.name : `frame#${idx}`,
        file: typeof fr.file === 'string' ? fr.file : undefined,
        line: typeof fr.line === 'number' && Number.isFinite(fr.line) ? fr.line : undefined,
        selfMs: 0,
        inclusiveMs: 0,
        calls: 0,
      };
      stats.set(idx, f);
    }
    return f;
  };

  const unit = String(profile.unit ?? 'milliseconds').toLowerCase();
  const toMs = unit === 'nanoseconds' ? 1e-6 : unit === 'microseconds' ? 1e-3 : unit === 'seconds' ? 1e3 : 1;

  let totalMs = 0;
  if (profile.type === 'sampled' && Array.isArray(profile.samples) && Array.isArray(profile.weights)) {
    const seen = new Set<number>();
    for (let i = 0; i < profile.samples.length; i++) {
      const rawStack = profile.samples[i];
      const stack: number[] = Array.isArray(rawStack) ? rawStack : [];
      const w = Number(profile.weights[i] ?? 0) * toMs;
      if (!Number.isFinite(w)) continue;
      totalMs += w;
      if (stack.length > 0) {
        const topIdx = stack[stack.length - 1];
        if (typeof topIdx === 'number') {
          const top = ensure(topIdx);
          if (top) top.selfMs += w;
        }
        seen.clear();
        for (const fIdx of stack) {
          if (typeof fIdx !== 'number' || seen.has(fIdx)) continue;
          seen.add(fIdx);
          const fn = ensure(fIdx);
          if (fn) {
            fn.inclusiveMs += w;
            fn.calls++;
          }
        }
      }
    }
  } else if (profile.type === 'evented' && Array.isArray(profile.events)) {
    const stack: { idx: number; at: number; childMs: number }[] = [];
    let minAt = Infinity;
    let maxAt = -Infinity;
    for (const ev of profile.events) {
      if (!ev || typeof ev !== 'object') continue;
      const atMs = Number(ev.at ?? 0) * toMs;
      if (Number.isFinite(atMs)) {
        if (atMs < minAt) minAt = atMs;
        if (atMs > maxAt) maxAt = atMs;
      }
      if (ev.type === 'O' && typeof ev.frame === 'number' && Number.isInteger(ev.frame) && ev.frame >= 0) {
        stack.push({ idx: ev.frame, at: atMs, childMs: 0 });
      } else if (ev.type === 'C' && stack.length > 0) {
        const top = stack.pop()!;
        const dur = Math.max(0, Number.isFinite(atMs) && Number.isFinite(top.at) ? atMs - top.at : 0);
        const fn = ensure(top.idx);
        if (fn) {
          fn.inclusiveMs += dur;
          fn.selfMs += Math.max(0, dur - top.childMs);
          fn.calls++;
        }
        if (stack.length > 0) stack[stack.length - 1].childMs += dur;
      }
    }
    if (typeof profile.startValue === 'number' && typeof profile.endValue === 'number' && profile.endValue >= profile.startValue) {
      totalMs = (profile.endValue - profile.startValue) * toMs;
    } else if (maxAt >= minAt && Number.isFinite(minAt)) {
      totalMs = maxAt - minAt;
    }
  }

  return { totalMs, functions: [...stats.values()] };
}
