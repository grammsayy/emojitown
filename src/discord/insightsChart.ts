import { createCanvas } from '@napi-rs/canvas';
import type { Heatmap } from '../domain/insights/analyze.js';
import { loadFonts } from './rankCard.js';

// The peak-hours heatmap: weekdays down, hours across, darker = busier.
// Colours are readable on Discord's light and dark themes.

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const TITLE: Record<Heatmap['metric'], string> = {
  messages: 'Messages per hour',
  members: 'Members chatting per hour',
  voice: 'Voice minutes per hour',
};

export function renderHeatmap(h: Heatmap): Buffer {
  loadFonts(); // bundled fonts, so it looks the same on hosts without system fonts
  const cell = 34;
  const left = 70;
  const top = 70;
  const W = left + cell * 24 + 30;
  const H = top + cell * 7 + 70;
  const c = createCanvas(W, H);
  const g = c.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, W, H);
  const max = Math.max(0.0001, ...h.cells.flat());
  g.fillStyle = '#1e1f22';
  g.font = 'bold 24px "Card Sans"';
  g.fillText(`${TITLE[h.metric]} (${h.zone})`, left, 38);
  g.font = '14px "Card Sans"';
  for (let hr = 0; hr < 24; hr += 2) g.fillText(String(hr).padStart(2, '0'), left + hr * cell + 6, top - 8);
  h.cells.forEach((row, d) => {
    g.fillStyle = '#1e1f22';
    g.font = 'bold 16px "Card Sans"';
    g.fillText(DAYS[d]!, 16, top + d * cell + cell / 2 + 6);
    row.forEach((v, hr) => {
      const t = v / max;
      // From pale blue to deep blue.
      const r = Math.round(232 - t * (232 - 24));
      const gg = Math.round(240 - t * (240 - 90));
      const b = Math.round(250 - t * (250 - 180));
      g.fillStyle = v > 0 ? `rgb(${r},${gg},${b})` : '#f2f3f5';
      g.fillRect(left + hr * cell + 1, top + d * cell + 1, cell - 2, cell - 2);
    });
  });
  g.fillStyle = '#5c5f66';
  g.font = '14px "Card Sans"';
  g.fillText(`Darker = busier. Busiest slot ≈ ${max >= 10 ? Math.round(max) : max.toFixed(1)} on average. Hours are the start of each hour.`, left, top + cell * 7 + 34);
  return c.toBuffer('image/png');
}
