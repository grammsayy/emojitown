// Answer matching and emoji checks for Townle.

/**
 * Normalizes a guess or answer: lowercase, no accents or punctuation, single
 * spaces, and no leading "the", "a" or "an".
 */
export function normalizeAnswer(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/['’‘`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:the|a|an) /, '');
}

/** Spaces ignored too, so "ice cream" matches "icecream" and "well-known" matches "well known". */
const compact = (text: string) => normalizeAnswer(text).replace(/ /g, '');

/** True when `guess` matches the answer or one of its aliases. */
export function isCorrect(guess: string, answer: string, aliases: readonly string[] = []): boolean {
  const g = compact(guess);
  if (!g) return false;
  return [answer, ...aliases].some((a) => compact(a) === g);
}

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

/** The visible characters of a string (an emoji with skin tone or ZWJ parts counts as one), spaces dropped. */
export function graphemes(text: string): string[] {
  return [...segmenter.segment(text)].map((s) => s.segment).filter((g) => g.trim() !== '');
}

const PICTO = /\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣/u;
const EMOJI_PART = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}‍️⃣\u{E0020}-\u{E007F}#*0-9]$/u;

/** True for one Unicode emoji (including flags, keycaps, skin tones and ZWJ sequences). Custom Discord emoji are not Unicode. */
export function isEmoji(grapheme: string): boolean {
  if (!PICTO.test(grapheme)) return false;
  for (const ch of grapheme) if (!EMOJI_PART.test(ch)) return false;
  return true;
}

/** An emoji without its "show as emoji" marker, so ❄ and ❄️ compare equal. */
export function emojiKey(emoji: string): string {
  return emoji.replace(/️/g, '');
}
