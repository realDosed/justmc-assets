import fetch from 'node-fetch';
import { promises as fs, readFileSync } from 'fs';
import { crc32 } from 'zlib';
import { createCanvas, loadImage, type Image } from 'canvas';
import path from 'path';
import opentype from 'opentype.js';

import {
  Dictionary,
  CACHE_DIR,
  createProgress,
  error,
  exitIfAnyErrors,
  fileExists,
  ICONS_CACHE_DIR,
  ICONS_DIR,
  EXCLUDED_DATA_IDS,
  info,
  success,
  warn,
  type CachedIcon,
} from './common';

const SIZE = 300;
const FONT_SIZE = 165;
const TEXT_OFFSET_Y = 6;
const TEXT_OFFSET_X = -2;
const SHADOW_OFFSET = 17;
const SHADOW_COLOR = '#373737';
const TEXT_COLOR = 'white';
const DEFAULT_PLAYER_HEAD_ID =
  '31f477eb1a7beee631c2ca64d06f8f68fa93a3386d04452ab27f43acdf1b60cb';

/**
 * Bump whenever the rendering itself changes (sizes, font, glint, ...) to
 * force every icon to be regenerated.
 */
const RENDER_VERSION = 1;
const METADATA_KEYWORD = 'justmc:itemstack';
const MAX_CONCURRENT_DOWNLOADS = 8;
const DOWNLOAD_ATTEMPTS = 4;
const TEXTURES_CACHE_DIR = path.resolve(CACHE_DIR, 'textures');

type IconWithCategory = CachedIcon & {
  category?: string | null;
};

type IconInput = Pick<CachedIcon, 'id' | 'material'> &
  Partial<Pick<CachedIcon, 'amount' | 'hasGlint' | 'texture'>>;

const DEFAULT_DEST_IMAGE_OPTIONS = {
  x: 0,
  y: 0,
  width: SIZE,
  height: SIZE,
};

const HEAD_DEST_IMAGE_WIDTH = 246;
const HEAD_DEST_IMAGE_HEIGHT = 260;
const HEAD_DEST_IMAGE_OPTIONS = {
  x: ~~((SIZE - HEAD_DEST_IMAGE_WIDTH) / 2),
  y: ~~((SIZE - HEAD_DEST_IMAGE_HEIGHT) / 2),
  width: HEAD_DEST_IMAGE_WIDTH,
  height: HEAD_DEST_IMAGE_HEIGHT,
};

const canvas = createCanvas(SIZE, SIZE);
const context = canvas.getContext('2d');
const offCanvas = createCanvas(SIZE, SIZE);
const offContext = offCanvas.getContext('2d');

const iconFont = opentype.parse(
  readFileSync(path.resolve(__dirname, '../Minecraft.ttf'))
);

///////////////////////////////////////////////////////////////////////////////
// PNG metadata (tEXt chunk)

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const createTextChunk = (keyword: string, text: string) => {
  const data = Buffer.concat([
    Buffer.from(keyword, 'latin1'),
    Buffer.from([0]),
    Buffer.from(text, 'latin1'),
  ]);
  const typeAndData = Buffer.concat([Buffer.from('tEXt', 'latin1'), data]);
  const chunk = Buffer.alloc(8 + data.length + 4);
  chunk.writeUInt32BE(data.length, 0);
  typeAndData.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(typeAndData), 8 + data.length);
  return chunk;
};

/** Inserts a tEXt chunk right after IHDR. */
const withPngText = (png: Buffer, keyword: string, text: string) => {
  const ihdrEnd = PNG_SIGNATURE.length + 8 + png.readUInt32BE(8) + 4;
  return Buffer.concat([
    png.subarray(0, ihdrEnd),
    createTextChunk(keyword, text),
    png.subarray(ihdrEnd),
  ]);
};

const readPngText = (png: Buffer, keyword: string): string | null => {
  if (png.length < 8 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) return null;

  let offset = 8;
  while (offset + 8 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('latin1', offset + 4, offset + 8);
    if (type === 'IDAT' || type === 'IEND') break;

    if (type === 'tEXt') {
      const data = png.subarray(offset + 8, offset + 8 + length);
      const separator = data.indexOf(0);
      if (
        separator !== -1 &&
        data.toString('latin1', 0, separator) === keyword
      )
        return data.toString('latin1', separator + 1);
    }

    offset += 12 + length;
  }

  return null;
};

const readIconMetadata = async (file: string) => {
  try {
    const handle = await fs.open(file, 'r');
    try {
      // metadata sits right after IHDR, so the file head is enough
      const buffer = Buffer.alloc(4096);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return readPngText(buffer.subarray(0, bytesRead), METADATA_KEYWORD);
    } finally {
      await handle.close();
    }
  } catch (_) {
    return null;
  }
};

///////////////////////////////////////////////////////////////////////////////
// Downloading

const getPlayerHeadId = (texture?: string): string => {
  if (!texture) return DEFAULT_PLAYER_HEAD_ID;

  try {
    const decoded = Buffer.from(texture, 'base64').toString('utf-8');
    const parsed = JSON.parse(decoded);

    return parsed.textures.SKIN.url.split('/').pop();
  } catch (_) {
    return DEFAULT_PLAYER_HEAD_ID;
  }
};

/** Normalized item stack: only the properties that affect the rendered icon. */
const getItemStack = (icon: IconInput) => {
  const amount = icon.amount && icon.amount >= 2 ? icon.amount : 1;
  return {
    v: RENDER_VERSION,
    material: icon.material,
    amount,
    glint: !!icon.hasGlint,
    ...(icon.material === 'PLAYER_HEAD'
      ? { head: getPlayerHeadId(icon.texture) }
      : {}),
  };
};
type ItemStack = ReturnType<typeof getItemStack>;

const getTextureUrl = (stack: ItemStack) =>
  stack.material === 'PLAYER_HEAD'
    ? `https://mc-heads.net/head/${stack.head}`
    : `https://raw.githubusercontent.com/Owen1212055/mc-assets/main/item-assets/${stack.material}.png`;

const createLimiter = (limit: number) => {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((r) => queue.push(r));
    active++;
    try {
      return await task();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
};

const downloadLimit = createLimiter(MAX_CONCURRENT_DOWNLOADS);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const download = async (url: string) => {
  let lastError: unknown;
  for (let attempt = 0; attempt < DOWNLOAD_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(500 * 2 ** attempt);
    try {
      const response = await downloadLimit(() =>
        fetch(url, { timeout: 30_000 })
      );
      // a missing texture won't appear on retry
      if (response.status === 404) throw new Error('Not found (404)');
      if (!response.ok)
        throw new Error(`Request failed with status ${response.status}`);
      return await response.buffer();
    } catch (cause) {
      lastError = cause;
      if (cause instanceof Error && cause.message.includes('404')) break;
    }
  }
  throw lastError;
};

const textureCache = new Map<string, Promise<Image>>();

/** Loads a texture once per run, and keeps it on disk between runs. */
const loadTexture = (url: string) => {
  let pending = textureCache.get(url);
  if (pending) return pending;

  pending = (async () => {
    const cacheFile = path.resolve(
      TEXTURES_CACHE_DIR,
      url.replace(/^https?:\/\//, '').replace(/[^a-zA-Z0-9._-]/g, '_')
    );

    try {
      return await loadImage(await fs.readFile(cacheFile));
    } catch (_) {
      // not cached or corrupt
    }

    const buffer = await download(url);
    const image = await loadImage(buffer);
    await fs.writeFile(cacheFile, buffer);
    return image;
  })();

  textureCache.set(url, pending);
  return pending;
};

///////////////////////////////////////////////////////////////////////////////
// Rendering

const drawText = (text: string, color: string, x: number, y: number) => {
  const glyphs = iconFont.getPath(text, x, y, FONT_SIZE);
  context.beginPath();

  for (const command of glyphs.commands) {
    switch (command.type) {
      case 'M':
        context.moveTo(command.x, command.y);
        break;
      case 'L':
        context.lineTo(command.x, command.y);
        break;
      case 'C':
        context.bezierCurveTo(
          command.x1,
          command.y1,
          command.x2,
          command.y2,
          command.x,
          command.y
        );
        break;
      case 'Q':
        context.quadraticCurveTo(
          command.x1,
          command.y1,
          command.x,
          command.y
        );
        break;
      case 'Z':
        context.closePath();
        break;
    }
  }

  context.fillStyle = color;
  context.fill();
};

/**
 * Fully synchronous so the shared canvases can never be touched by two icons
 * at once.
 */
const render = (stack: ItemStack, image: Image | null, glint: Image) => {
  context.clearRect(0, 0, SIZE, SIZE);
  if (!image) return canvas.toBuffer('image/png');

  const dest =
    stack.material === 'PLAYER_HEAD'
      ? HEAD_DEST_IMAGE_OPTIONS
      : DEFAULT_DEST_IMAGE_OPTIONS;
  context.drawImage(image, dest.x, dest.y, dest.width, dest.height);

  if (stack.glint) {
    offContext.clearRect(0, 0, SIZE, SIZE);
    offContext.drawImage(image, 0, 0, SIZE, SIZE);
    offContext.save();
    offContext.globalCompositeOperation = 'source-atop';
    offContext.drawImage(glint, 0, 0, SIZE, SIZE);
    offContext.restore();

    context.save();
    context.globalAlpha = 0.5;
    context.globalCompositeOperation = 'lighter';
    context.drawImage(offCanvas, 0, 0);
    context.restore();
  }

  if (stack.amount >= 2) {
    const text = stack.amount.toString();
    const width = iconFont.getAdvanceWidth(text, FONT_SIZE);
    const x = SIZE - width - TEXT_OFFSET_X;
    const y = SIZE - TEXT_OFFSET_Y;

    drawText(text, SHADOW_COLOR, x, y);
    drawText(text, TEXT_COLOR, x - SHADOW_OFFSET, y - SHADOW_OFFSET);
  }

  return canvas.toBuffer('image/png');
};

type Stats = { generated: number; skipped: number; failed: number };

const createIcon = async (
  icon: IconInput,
  file: string,
  glint: Image,
  stats: Stats
) => {
  const stack = getItemStack(icon);
  const metadata = JSON.stringify(stack);

  if ((await readIconMetadata(file)) === metadata) {
    stats.skipped++;
    return;
  }

  let image: Image | null = null;
  if (stack.material !== 'AIR') {
    try {
      image = await loadTexture(getTextureUrl(stack));
    } catch (cause) {
      stats.failed++;
      return error(
        `Could not load image for icon ${icon.id} (${icon.material}): ${
          cause instanceof Error ? cause.message : cause
        }`
      );
    }
  }

  await fs.writeFile(
    file,
    withPngText(render(stack, image, glint), METADATA_KEYWORD, metadata)
  );
  stats.generated++;
};

/** Copies `source` to `target` unless they're already identical. */
const copyIfChanged = async (source: string, target: string, stats: Stats) => {
  const [a, b] = await Promise.all([
    fs.readFile(source),
    fs.readFile(target).catch(() => null),
  ]);
  if (b && a.equals(b)) {
    stats.skipped++;
    return;
  }
  await fs.writeFile(target, a);
  stats.generated++;
};

const processAll = async <T extends { id: string }>(
  label: string,
  items: T[],
  callback: (item: T) => Promise<void>
) => {
  const progress = createProgress(label, items.length);
  let processed = 0;
  await Promise.all(
    items.map(async (item) => {
      try {
        await callback(item);
      } catch (cause) {
        error(`Could not create icon ${item.id}: ${cause}`);
      } finally {
        progress.update(item.id, ++processed);
      }
    })
  );
  progress.complete();
};

const formatStats = (stats: Stats) =>
  `${stats.generated} generated, ${stats.skipped} unchanged` +
  (stats.failed ? `, ${stats.failed} failed` : '');

(async () => {
  info('creating icons...');
  await fs.mkdir(TEXTURES_CACHE_DIR, { recursive: true });
  const glint = await loadImage(
    await fs.readFile(path.resolve(__dirname, '../enchanted_item_glint.png'))
  );

  const extraIconsFile = path.resolve(ICONS_DIR, 'extra_icons.json');
  if (!(await fileExists(extraIconsFile))) {
    warn('skipping extra icons; icons/extra_icons.json is missing');
  } else {
    const extraIcons: (IconInput & { path: string })[] = JSON.parse(
      await fs.readFile(extraIconsFile, 'utf-8')
    );

    const stats: Stats = { generated: 0, skipped: 0, failed: 0 };
    await processAll('Creating extra icons', extraIcons, async (icon) => {
      const dir = path.resolve(ICONS_DIR, icon.path);
      await fs.mkdir(dir, { recursive: true });
      await createIcon(icon, path.resolve(dir, `${icon.id}.png`), glint, stats);
    });
    info(`extra icons: ${formatStats(stats)}`);
  }

  const iconsDir = await fs.readdir(ICONS_CACHE_DIR);

  for (const categoryFile of iconsDir) {
    const icons: Dictionary<IconWithCategory> = JSON.parse(
      await fs.readFile(path.resolve(ICONS_CACHE_DIR, categoryFile), 'utf-8')
    );

    const category = `${categoryFile.replace('.json', '')}`;
    const categoryDir = path.resolve(ICONS_DIR, category);
    info(`creating ${category} icons...`);

    await fs.mkdir(categoryDir, { recursive: true });

    const stats: Stats = { generated: 0, skipped: 0, failed: 0 };
    await processAll(
      `Creating ${category} icons`,
      Object.values(icons),
      async (icon) => {
        const iconPath = path.resolve(categoryDir, `${icon.id}.png`);

        if (icon.material === 'AIR' && icon.category) {
          const categoryIconPath = path.resolve(
            categoryDir,
            'categories',
            `${icon.category}.png`
          );
          if (await fileExists(categoryIconPath))
            return copyIfChanged(categoryIconPath, iconPath, stats);
        }

        await createIcon(icon, iconPath, glint, stats);
      }
    );

    const excludedIds =
      category === 'actions'
        ? EXCLUDED_DATA_IDS.actions
        : category === 'events'
          ? EXCLUDED_DATA_IDS.events
          : category === 'game_values'
            ? EXCLUDED_DATA_IDS.values
            : [];
    await Promise.all(
      excludedIds.map(async (id) => {
        const iconPath = path.resolve(categoryDir, `${id}.png`);
        if (await fileExists(iconPath)) await fs.unlink(iconPath);
      })
    );

    info(`${category} icons: ${formatStats(stats)}`);
    exitIfAnyErrors();

    success(`created ${category} icons`);
  }

  exitIfAnyErrors();
  success('created all icons');
})();
