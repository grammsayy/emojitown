// Level-up messages, themed after the member's closest level role (the
// highest one they've reached). Staff can write their own message per level
// role in /xp-admin settings → Level roles; otherwise a built-in theme is used when
// the role's name matches one below, and a plain message when it doesn't.

interface Theme {
  /** Posted when the member reaches this role. */
  unlock: string;
  /** What the role lets them do (shown when unlocked). */
  perks: string;
  /** Posted for later levels while this is still their closest role. */
  tier: string;
}

/** Keyed by role name, lower case, letters and digits only. */
const THEMES: Record<string, Theme> = {
  jeremyspal: {
    unlock: "🤝 {user} hit **level {level}** and is officially one of **Jeremy's Pals**!",
    perks: 'change your nickname and add reactions',
    tier: "🤝 {user} reached **level {level}**! Jeremy's proud of his pal.",
  },
  poopheadregular: {
    unlock: '💩 {user} reached **level {level}** and is now a **Poophead Regular**!',
    perks: 'external emojis, stickers, embed links and the soundboard',
    tier: '💩 {user} reached **level {level}**. A true Poophead Regular!',
  },
  unicornstan: {
    unlock: '🦄 {user} reached **level {level}** and became a **Unicorn Stan**! ✨',
    perks: 'creating public threads, and video and screen sharing in voice',
    tier: '🦄 {user} reached **level {level}** and sparkles even brighter! ✨',
  },
  fanfavorite: {
    unlock: "⭐ {user} reached **level {level}**. Everyone's new **Fan Favorite**!",
    perks: 'external sounds, sounds from other servers\' soundboards, and Activities',
    tier: '⭐ {user} reached **level {level}**. The fans are cheering!',
  },
  scenestealer: {
    unlock: '🎬 {user} reached **level {level}** and is stealing the show as a **Scene Stealer**!',
    perks: 'creating polls and uploading files',
    tier: '🎬 {user} reached **level {level}**. All eyes on the Scene Stealer!',
  },
  emojitownlegend: {
    unlock: '🏆 {user} reached **level {level}** and is now an **emojitown Legend**!',
    perks: 'pinning messages and setting the voice channel status',
    tier: '🏆 {user} reached **level {level}**. Legends never stop!',
  },
  mayor: {
    unlock: '🎩 Make way! {user} reached **level {level}** and is the new **Mayor** of emojitown!',
    perks: 'skipping slowmode',
    tier: '🎩 Mayor {user} reached **level {level}**! The town salutes you.',
  },
};

const key = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');

export interface LevelRoleInfo {
  name: string;
  level: number;
  /** Staff's own message for this role, if any. */
  message: string | null;
}

export interface LevelUp {
  /** How the member is shown: a mention (pinged) or their name. */
  who: string;
  level: number;
  /** The highest level role they've reached, if any. */
  role: LevelRoleInfo | null;
  /** They just got that role. */
  newRole: boolean;
  /** The next level role ahead of them. */
  next: { name: string; level: number } | null;
  pings: boolean;
}

const fill = (t: string, v: Record<string, string | number>) => t.replace(/\{(\w+)\}/g, (m, k: string) => (k in v ? String(v[k]) : m));

export const PING_FOOTER = '-# Want to opt out of pings for XP related content? Use `/xp ping off`';
export const PINGS_OFF_FOOTER = '-# Pings are off for this member. `/xp ping on` turns them back on.';

export function levelUpText(u: LevelUp): string {
  const vars = { user: u.who, level: u.level, role: u.role ? `**${u.role.name}**` : '' };
  const theme = u.role ? THEMES[key(u.role.name)] : undefined;
  const lines: string[] = [];
  if (u.role && u.newRole) {
    if (u.role.message) lines.push(fill(u.role.message, vars));
    else if (theme) lines.push(fill(theme.unlock, vars), `🔓 **Unlocked:** ${theme.perks}`);
    else lines.push(fill('🎉 {user} reached **level {level}** and is now {role}!', vars));
  } else if (u.role) {
    lines.push(fill(theme?.tier ?? '🎉 {user} reached **level {level}**! ({role})', vars));
  } else {
    lines.push(fill('🎉 {user} reached **level {level}**!', vars));
  }
  if (u.next) lines.push(`Next up: **${u.next.name}** at level ${u.next.level}.`);
  lines.push(u.pings ? PING_FOOTER : PINGS_OFF_FOOTER);
  return lines.join('\n');
}
