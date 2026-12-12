import { AttachmentBuilder } from 'discord.js';
import { getImage, saveImage } from '../domain/images.js';
import { UserError } from '../domain/errors.js';
import type { Bot } from './runtime.js';

export interface ResolvedImage {
  /** What to put in an embed: an http(s) URL or `attachment://file`. */
  url: string;
  /** Present when the picture is stored by the bot and must be sent with the message. */
  file?: AttachmentBuilder;
}

/** Turns a stored `img:<id>` reference or URL into something an embed can show. */
export function resolveImage(bot: Bot, guildId: string, ref: string | undefined | null): ResolvedImage | null {
  if (!ref) return null;
  if (/^https?:\/\//.test(ref)) return { url: ref };
  const img = getImage(bot.ctx, guildId, ref);
  if (!img) return null;
  return { url: `attachment://${img.fileName}`, file: new AttachmentBuilder(img.data, { name: img.fileName }) };
}

const CDN_HOSTS = ['cdn.discordapp.com', 'media.discordapp.net'];

/** Downloads an image attached to a command and stores it. Returns its `img:<id>` reference. */
export async function storeAttachedImage(bot: Bot, guildId: string, url: string, size: number): Promise<string> {
  if (size > 8 * 1024 * 1024) throw new UserError('Pictures must be 8 MB or smaller.');
  const u = new URL(url);
  if (u.protocol !== 'https:' || !CDN_HOSTS.includes(u.hostname)) throw new UserError('Attach the picture directly to the command.');
  const res = await fetch(u, { signal: AbortSignal.timeout(15_000), redirect: 'error' });
  if (!res.ok) throw new UserError(`Could not download the picture (HTTP ${res.status}). Try attaching it again.`);
  const mime = (res.headers.get('content-type') ?? '').split(';')[0]!.trim();
  return saveImage(bot.ctx, guildId, new Uint8Array(await res.arrayBuffer()), mime);
}

/** True for a Discord attachment link (these expire after about a day). */
export function isDiscordAttachment(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    return CDN_HOSTS.includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Turns a Discord attachment link into a picture the bot keeps. Discord's
 * links expire, so the bot first asks Discord for a fresh link (which works
 * for expired ones too), downloads the picture and stores it. Returns the
 * `img:<id>` reference, or null if Discord no longer has the file.
 */
export async function keepDiscordImage(bot: Bot, guildId: string, url: string): Promise<string | null> {
  if (!isDiscordAttachment(url)) return null;
  const original = new URL(url);
  // media.discordapp.net is Discord's resizing proxy; the file itself lives on the CDN with the same path.
  const cdn = new URL(`https://cdn.discordapp.com${original.pathname}`);
  for (const k of ['ex', 'is', 'hm']) {
    const v = original.searchParams.get(k);
    if (v) cdn.searchParams.set(k, v);
  }
  let fresh = cdn.toString();
  try {
    const r = (await bot.client.rest.post('/attachments/refresh-urls', { body: { attachment_urls: [fresh] } })) as { refreshed_urls?: { original: string; refreshed: string }[] };
    fresh = r.refreshed_urls?.[0]?.refreshed ?? fresh;
  } catch (err) {
    console.warn('could not refresh a Discord attachment link', err);
  }
  try {
    return await storeAttachedImage(bot, guildId, fresh, 0);
  } catch (err) {
    console.warn('could not download a Discord attachment', err);
    return null;
  }
}
