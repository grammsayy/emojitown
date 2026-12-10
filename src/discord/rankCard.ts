import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createCanvas, GlobalFonts, loadImage, type SKRSContext2D } from '@napi-rs/canvas';
import type { CardStyle } from '../domain/xp.js';

// Rank cards: a PNG with the member's avatar, level, progress and ranks.
// Fonts ship with the bot (assets/fonts, DejaVu) so cards look the same on
// any host, even one without system fonts.

const FONT_FAMILY: Record<CardStyle['font'], string> = { sans: 'Card Sans', serif: 'Card Serif', mono: 'Card Mono' };
let fontsLoaded = false;

export function loadFonts(): void {
  if (fontsLoaded) return;
  fontsLoaded = true;
  // src/discord → ../../assets; dist/src/discord → ../../../assets
  const dir = ['../../assets/fonts/', '../../../assets/fonts/'].map((p) => fileURLToPath(new URL(p, import.meta.url))).find((d) => existsSync(d));
  if (!dir) return console.warn('rank cards: assets/fonts not found; using system fonts');
  const files: [string, string][] = [
    ['DejaVuSans.ttf', FONT_FAMILY.sans],
    ['DejaVuSans-Bold.ttf', FONT_FAMILY.sans],
    ['DejaVuSerif.ttf', FONT_FAMILY.serif],
    ['DejaVuSerif-Bold.ttf', FONT_FAMILY.serif],
    ['DejaVuSansMono.ttf', FONT_FAMILY.mono],
    ['DejaVuSansMono-Bold.ttf', FONT_FAMILY.mono],
  ];
  for (const [file, family] of files) GlobalFonts.registerFromPath(dir + file, family);
}

export interface CardData {
  name: string;
  avatarUrl: string | null;
  level: number;
  into: number;
  needed: number;
  total: number;
  lifetimeRank: number | null;
  weeklyRank: number | null;
  multiplier: number;
  levelRole: string | null;
  /** A short highlight, e.g. "🔥 2× booster" (drawn without emoji). */
  badge: string | null;
  theme: 'light' | 'dark';
  style: CardStyle;
  brand: string;
}

const THEMES = {
  dark: { bg: '#23272f', panel: 'rgba(0,0,0,0.35)', text: '#ffffff', muted: '#b5bac1', track: '#3a3f4a' },
  light: { bg: '#f4f5f7', panel: 'rgba(255,255,255,0.7)', text: '#1e1f22', muted: '#5c5f66', track: '#dcdfe4' },
};

const cache = new Map<string, Buffer>();
const CACHE_MAX = 200;

/** Cached by everything on the card, so a card is redrawn only after something on it changes. */
export async function renderRankCard(d: CardData): Promise<Buffer> {
  const key = JSON.stringify(d);
  const hit = cache.get(key);
  if (hit) return hit;
  const png = await draw(d);
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(key, png);
  return png;
}

export function clearRankCardCache(): void {
  cache.clear();
}

async function image(url: string | null) {
  if (!url) return null;
  try {
    return await loadImage(url);
  } catch {
    return null;
  }
}

function roundRect(c: SKRSContext2D, x: number, y: number, w: number, h: number, r: number) {
  c.beginPath();
  c.roundRect(x, y, w, h, r);
}

function fit(c: SKRSContext2D, text: string, max: number): string {
  if (c.measureText(text).width <= max) return text;
  let t = text;
  while (t.length > 1 && c.measureText(`${t}…`).width > max) t = t.slice(0, -1);
  return `${t}…`;
}

/** Drops emoji and other symbols the bundled fonts can't draw. */
const plain = (s: string) => s.replace(/[\p{Extended_Pictographic}‍️]/gu, '').trim();

async function draw(d: CardData): Promise<Buffer> {
  loadFonts();
  const W = 934;
  const H = 282;
  const t = THEMES[d.theme];
  const font = FONT_FAMILY[d.style.font] ?? FONT_FAMILY.sans;
  const canvas = createCanvas(W, H);
  const c = canvas.getContext('2d');

  roundRect(c, 0, 0, W, H, 24);
  c.save();
  c.clip();
  c.fillStyle = d.style.background ?? t.bg;
  c.fillRect(0, 0, W, H);
  const bg = await image(d.style.backgroundUrl);
  if (bg) {
    const scale = Math.max(W / bg.width, H / bg.height);
    c.drawImage(bg, (W - bg.width * scale) / 2, (H - bg.height * scale) / 2, bg.width * scale, bg.height * scale);
  }
  c.fillStyle = t.panel;
  roundRect(c, 20, 20, W - 40, H - 40, 18);
  c.fill();

  // Avatar
  const ax = 50;
  const ay = 51;
  const size = 180;
  const avatar = await image(d.avatarUrl);
  c.save();
  c.beginPath();
  c.arc(ax + size / 2, ay + size / 2, size / 2, 0, Math.PI * 2);
  c.clip();
  if (avatar) c.drawImage(avatar, ax, ay, size, size);
  else {
    c.fillStyle = d.style.accent;
    c.fillRect(ax, ay, size, size);
    c.fillStyle = '#ffffff';
    c.font = `bold 80px "${font}"`;
    c.textAlign = 'center';
    c.fillText(plain(d.name).slice(0, 1).toUpperCase() || '?', ax + size / 2, ay + size / 2 + 28);
    c.textAlign = 'left';
  }
  c.restore();
  c.strokeStyle = d.style.accent;
  c.lineWidth = 6;
  c.beginPath();
  c.arc(ax + size / 2, ay + size / 2, size / 2 + 3, 0, Math.PI * 2);
  c.stroke();

  const x = 270;
  const right = W - 50;
  // Level, top right
  c.textAlign = 'right';
  c.fillStyle = d.style.accent;
  c.font = `bold 56px "${font}"`;
  c.fillText(String(d.level), right, 100);
  const levelWidth = c.measureText(String(d.level)).width;
  c.fillStyle = t.muted;
  c.font = `24px "${font}"`;
  c.fillText('LEVEL', right - levelWidth - 12, 100);
  const levelBlock = levelWidth + 12 + c.measureText('LEVEL').width;

  // Name
  c.textAlign = 'left';
  c.fillStyle = t.text;
  c.font = `bold 38px "${font}"`;
  c.fillText(fit(c, plain(d.name) || 'Member', right - levelBlock - x - 24), x, 98);

  // Ranks and extras
  c.font = `22px "${font}"`;
  c.fillStyle = t.muted;
  const ranks = [`Rank #${d.lifetimeRank ?? '-'}`, `This week #${d.weeklyRank ?? '-'}`, d.multiplier !== 1 ? `x${d.multiplier} XP` : null].filter(Boolean).join('   ·   ');
  c.fillText(fit(c, ranks, right - x), x, 134);

  // Progress bar
  const by = 180;
  const bw = right - x;
  const bh = 34;
  c.fillStyle = t.track;
  roundRect(c, x, by, bw, bh, bh / 2);
  c.fill();
  const ratio = d.needed > 0 ? Math.max(0, Math.min(1, d.into / d.needed)) : 0;
  if (ratio > 0) {
    c.fillStyle = d.style.accent;
    roundRect(c, x, by, Math.max(bh, bw * ratio), bh, bh / 2);
    c.fill();
  }
  c.font = `bold 20px "${font}"`;
  c.fillStyle = t.text;
  c.textAlign = 'right';
  c.fillText(`${d.into.toLocaleString('en-US')} / ${d.needed.toLocaleString('en-US')} XP`, right, by - 10);
  c.textAlign = 'left';
  c.fillStyle = t.muted;
  c.fillText(`${d.total.toLocaleString('en-US')} XP total`, x, by - 10);

  // Bottom line: level role, badge, branding
  c.font = `20px "${font}"`;
  const bottom = [d.levelRole ? `Role: ${plain(d.levelRole)}` : null, d.badge ? plain(d.badge) : null].filter(Boolean).join('   ·   ');
  c.fillStyle = t.muted;
  if (bottom) c.fillText(fit(c, bottom, bw - 150), x, 246);
  const logo = await image(d.style.logoUrl);
  if (logo) {
    const lh = 36;
    const lw = (logo.width / logo.height) * lh;
    c.drawImage(logo, right - lw, 220, lw, lh);
  } else {
    c.textAlign = 'right';
    c.font = `bold 20px "${font}"`;
    c.fillStyle = d.style.accent;
    c.fillText(plain(d.brand), right, 246);
  }
  c.restore();
  return canvas.toBuffer('image/png');
}
