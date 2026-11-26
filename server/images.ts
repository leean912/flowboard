// Ticket images (mockups, screenshots) for agents. They're downloaded from Jira into the ticket's run
// folder; depending on the stage they're also put straight into the agent's first message.
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources';
import type { ImageMode, TicketDetail } from '../shared/types.ts';
import { fetchAttachment } from './jira.ts';
import { runDir } from './store.ts';

type Content = SDKUserMessage['message']['content'];

// What the Messages API accepts as image blocks, and its 5 MB-per-image limit (base64 adds about a third).
const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_INLINE_BYTES = 3_700_000;
const MAX_INLINE = 8;
const MAX_FILES = 20;
const MAX_FILE_BYTES = 25_000_000;

export interface TicketImage {
  filename: string;
  path: string;
  mimeType: string;
  /** Included in the agent's first message (otherwise only saved as a file). */
  inline: boolean;
}

export interface PreparedImages {
  images: TicketImage[];
  dir?: string;
  /** Filenames that couldn't be downloaded or were too big. */
  skipped: string[];
}

const isImage = (mime: string) => /^image\//i.test(mime) && !/svg/i.test(mime);

/** Downloads the ticket's images (cached by size) and decides which can go inline. Never throws. */
export async function prepareTicketImages(ticket: TicketDetail, mode: ImageMode): Promise<PreparedImages> {
  const candidates = ticket.attachments.filter((a) => isImage(a.mimeType));
  if (mode === 'off' || candidates.length === 0) return { images: [], skipped: [] };

  const dir = path.join(runDir(ticket.key), 'images');
  fs.mkdirSync(dir, { recursive: true });
  const images: TicketImage[] = [];
  const skipped: string[] = [];

  for (const a of candidates.slice(0, MAX_FILES)) {
    if (a.size > MAX_FILE_BYTES) {
      skipped.push(`${a.filename} (too large)`);
      continue;
    }
    const dest = path.join(dir, `${a.id}-${a.filename.replace(/[^\w.-]+/g, '_')}`);
    try {
      if (!(fs.existsSync(dest) && fs.statSync(dest).size === a.size)) {
        const { body } = await fetchAttachment(ticket.key, a.id);
        await pipeline(Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]), fs.createWriteStream(dest));
      }
      images.push({ filename: a.filename, path: dest, mimeType: a.mimeType.toLowerCase(), inline: false });
    } catch {
      skipped.push(`${a.filename} (download failed)`);
    }
  }
  for (const a of candidates.slice(MAX_FILES)) skipped.push(`${a.filename} (more than ${MAX_FILES} images)`);

  if (mode === 'attach') {
    let n = 0;
    for (const img of images) {
      if (n < MAX_INLINE && INLINE_TYPES.has(img.mimeType) && fs.statSync(img.path).size <= MAX_INLINE_BYTES) {
        img.inline = true;
        n++;
      }
    }
  }
  return { images, dir, skipped };
}

/** Prompt section telling the agent about the images. */
export function imagesSection(prepared: PreparedImages): string | undefined {
  const { images } = prepared;
  if (!images.length) return undefined;
  const shown = images.filter((i) => i.inline);
  const lines = images.map((i) => `- ${i.filename}${i.inline ? ' (shown below)' : ''}: ${i.path}`);
  const intro = shown.length
    ? `The ticket has ${images.length} image attachment${images.length > 1 ? 's' : ''} (mockups, screenshots, designs). ` +
      `${shown.length === images.length ? 'They are' : `${shown.length} of them are`} included with this message: look at them carefully, they are part of the requirements. ` +
      'Every image is also saved as a file you can open again with the Read tool:'
    : 'The ticket has image attachments (mockups, screenshots, designs), saved as files. ' +
      'Open them with the Read tool whenever they are relevant, for example when building or checking UI:';
  return `## Images attached to the ticket\n\n${intro}\n${lines.join('\n')}`;
}

/** The first user message: the prompt text, followed by the inline images. */
export function withImages(text: string, prepared: PreparedImages): Content {
  const inline = prepared.images.filter((i) => i.inline);
  if (!inline.length) return text;
  const blocks: ContentBlockParam[] = [{ type: 'text', text }];
  for (const img of inline) {
    blocks.push({ type: 'text', text: `Image: ${img.filename}` });
    blocks.push({
      type: 'image',
      source: {
        type: 'base64',
        media_type: img.mimeType as 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp',
        data: fs.readFileSync(img.path).toString('base64'),
      },
    });
  }
  return blocks;
}
