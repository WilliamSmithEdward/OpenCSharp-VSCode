/**
 * Compact 256-bit per-file Bloom filter over identifier words.
 * Lets workspace-wide reference search skip files that cannot mention a symbol in O(1).
 */
import { isUnicodeWhitespace } from './lexer';

const WORDS = 8; // 8 * 32 = 256 bits

function hashPair(word: string): [number, number] {
  let h1 = 2166136261;
  let h2 = 5381;
  for (let i = 0; i < word.length; i++) {
    const c = word.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 16777619);
    h2 = ((h2 << 5) + h2) ^ c;
  }
  return [(h1 >>> 0) & 255, (h2 >>> 0) & 255];
}

export function wordFilter(src: string): Uint32Array {
  const bits = new Uint32Array(WORDS);
  const len = src.length;
  let i = 0;
  while (i < len) {
    const c = src.charCodeAt(i);
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || (c >= 128 && !isUnicodeWhitespace(c))) {
      let h1 = 2166136261 ^ c;
      h1 = Math.imul(h1, 16777619);
      let h2 = ((5381 << 5) + 5381) ^ c;
      i++;
      while (i < len) {
        const k = src.charCodeAt(i);
        if ((k >= 65 && k <= 90) || (k >= 97 && k <= 122) || (k >= 48 && k <= 57) || k === 95 || (k >= 128 && !isUnicodeWhitespace(k))) {
          h1 ^= k;
          h1 = Math.imul(h1, 16777619);
          h2 = ((h2 << 5) + h2) ^ k;
          i++;
        } else {
          break;
        }
      }
      const b1 = (h1 >>> 0) & 255;
      const b2 = (h2 >>> 0) & 255;
      bits[b1 >>> 5] |= 1 << (b1 & 31);
      bits[b2 >>> 5] |= 1 << (b2 & 31);
    } else {
      i++;
    }
  }
  return bits;
}

export function mayMention(filter: Uint32Array, word: string): boolean {
  const [b1, b2] = hashPair(word);
  return ((filter[b1 >>> 5] & (1 << (b1 & 31))) !== 0) && ((filter[b2 >>> 5] & (1 << (b2 & 31))) !== 0);
}
