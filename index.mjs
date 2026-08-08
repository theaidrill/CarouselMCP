import * as z from 'zod/v4';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  HeadObjectCommand
} from '@aws-sdk/client-s3';

// ---------- Lambda / S3 configuration ----------
//
// Converted from a local MCP stdio server into a plain Lambda handler.
// Everything that used to read/write the local filesystem now reads/writes
// S3 instead:
//   - OUTPUT_BUCKET: where generated .png slides are uploaded. Defaults to
//     "my-custom-mcp" (your existing bucket) — override with the
//     OUTPUT_BUCKET env var if you ever want to point elsewhere.
//   - INPUT_BUCKET: where user-supplied input images (avatar/reference
//     image) would be read from. Defaults to OUTPUT_BUCKET if not set.
//     (Note: in this trimmed tool, referenceImagePath/avatarPhotoPath/theme
//     are no longer exposed as inputs at all — see the tool handler below —
//     so this only matters if you re-expose those fields later.)
//   - outputFolder is a S3 key PREFIX under which each topic gets its own
//     "folder" (S3 has no real folders — it's just "/"-separated keys,
//     created automatically the moment something is uploaded under them).
//     Defaults to "carousel-output".
const s3 = new S3Client({});
const OUTPUT_BUCKET = process.env.OUTPUT_BUCKET || 'my-custom-mcp';
const INPUT_BUCKET = process.env.INPUT_BUCKET || OUTPUT_BUCKET;

function extToMime(ext) {
  const e = (ext || '').toLowerCase();
  if (e === '.jpg' || e === '.jpeg') return 'image/jpeg';
  if (e === '.svg') return 'image/svg+xml';
  if (e === '.webp') return 'image/webp';
  if (e === '.gif') return 'image/gif';
  return 'image/png';
}

async function s3GetBuffer(bucket, key) {
  const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const bytes = await res.Body.transformToByteArray();
  return Buffer.from(bytes);
}

async function s3Exists(bucket, key) {
  if (!bucket || !key) return false;
  try {
    await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch {
    return false;
  }
}

async function s3PutBuffer(bucket, key, buffer, contentType) {
  await s3.send(new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: buffer,
    ContentType: contentType
  }));
  return { bucket, key, uri: `s3://${bucket}/${key}` };
}

// Resolves any of: null, a data: URI, an https:// URL, or an S3 key (relative
// to INPUT_BUCKET) into an in-memory data: URI. Kept for parity even though
// referenceImagePath/avatarPhotoPath are no longer exposed as tool inputs.
async function resolveImageRef(ref) {
  if (!ref) return null;
  if (ref.startsWith('data:')) return ref;
  if (/^https?:\/\//i.test(ref)) {
    const resp = await fetch(ref);
    if (!resp.ok) throw new Error(`Failed to fetch ${ref}: ${resp.status}`);
    const buf = Buffer.from(await resp.arrayBuffer());
    let ext = '';
    try { ext = path.extname(new URL(ref).pathname); } catch { /* ignore */ }
    return `data:${extToMime(ext)};base64,${buf.toString('base64')}`;
  }
  if (!INPUT_BUCKET) {
    throw new Error(`No INPUT_BUCKET (or OUTPUT_BUCKET) configured to resolve S3 key: ${ref}`);
  }
  const buf = await s3GetBuffer(INPUT_BUCKET, ref);
  return `data:${extToMime(path.extname(ref))};base64,${buf.toString('base64')}`;
}

async function imageRefExists(ref) {
  if (!ref) return false;
  if (ref.startsWith('data:')) return true;
  if (/^https?:\/\//i.test(ref)) {
    try {
      const resp = await fetch(ref, { method: 'HEAD' });
      return resp.ok;
    } catch {
      return false;
    }
  }
  return s3Exists(INPUT_BUCKET, ref);
}

// ---------- shared helpers ----------

const FONT = "'Noto Sans', sans-serif";
const EMOJI_FONT = "'Noto Color Emoji', 'Noto Emoji', sans-serif";
const HEADLINE_SIZE = 76; // bumped up, and slides now sit higher to cut the dead space below
const BODY_SIZE = 42;     // bumped up, and slides now sit higher to cut the dead space below

// Removes web-search citation artifacts the AI sometimes embeds directly in the text:
// markdown links like "[label](url)" (kept as just "label"), bare URLs, and any empty
// parentheses/brackets left behind after stripping — none of that belongs on a slide.
function stripCitations(text) {
  if (typeof text !== 'string') return text;
  return text
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1') // [label](url) -> label
    .replace(/\bhttps?:\/\/\S+/g, '')                        // any remaining bare URL
    .replace(/\(\s*\)/g, '')                                 // leftover empty ()
    .replace(/\[\s*\]/g, '')                                 // leftover empty []
    .replace(/\s{2,}/g, ' ')                                 // collapse extra spaces
    .trim();
}

function wrapText(text, maxChars) {
  const rawWords = text.split(/\s+/);
  const words = [];
  for (const w of rawWords) {
    if (w.length <= maxChars) {
      words.push(w);
    } else {
      for (let i = 0; i < w.length; i += maxChars) {
        words.push(w.slice(i, i + maxChars));
      }
    }
  }

  const lines = [];
  let current = '';
  for (const word of words) {
    if ((current + ' ' + word).trim().length > maxChars) {
      lines.push(current.trim());
      current = word;
    } else {
      current += ' ' + word;
    }
  }
  if (current.trim()) lines.push(current.trim());
  return lines;
}

function wrapWords(text, maxChars) {
  return wrapText(text, maxChars).map(line => line.split(/\s+/));
}

function normalizeWord(w) {
  return w.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function mixedHeadlineOnLight(text, emphasisWords, x, centerY, fontSize, maxChars, align = 'middle') {
  const highlightSet = new Set();
  for (const phrase of emphasisWords) {
    for (const w of phrase.split(/\s+/)) {
      const n = normalizeWord(w);
      if (n) highlightSet.add(n);
    }
  }

  const lines = wrapWords(text, maxChars);
  const lineHeight = fontSize * 1.22;
  const startY = centerY - ((lines.length - 1) * lineHeight) / 2;

  return lines.map((words, i) => {
    const y = startY + i * lineHeight;
    const tspans = words.map((w, wi) => {
      const isHi = highlightSet.has(normalizeWord(w));
      const fill = isHi ? 'url(#headlineGrad)' : '#101828';
      const withSpace = wi < words.length - 1 ? w + ' ' : w;
      return `<tspan fill="${fill}">${escapeXml(withSpace)}</tspan>`;
    }).join('');
    return `<text x="${x}" y="${y}" font-size="${fontSize}" font-weight="900" font-family="${FONT}" text-anchor="${align}" xml:space="preserve">${tspans}</text>`;
  }).join('\n');
}

// Top-anchored (not centered) mixed-color text block: plain words render in
// defaultColor, emphasis words render in the blue->purple headline gradient.
// Used for the dark-background hook slide's headline + subtext so both flow
// downward from a fixed start point instead of being vertically centered.
function renderMixedLinesTopAligned(text, emphasisWords, x, startY, fontSize, maxChars, opts = {}) {
  const { weight = 900, defaultColor = '#FFFFFF', lineHeightMultiplier = 1.22 } = opts;
  const highlightSet = new Set();
  for (const phrase of (emphasisWords || [])) {
    for (const w of phrase.split(/\s+/)) {
      const n = normalizeWord(w);
      if (n) highlightSet.add(n);
    }
  }

  const lines = wrapWords(text, maxChars);
  const lineHeight = fontSize * lineHeightMultiplier;
  let svg = '';
  lines.forEach((words, i) => {
    const y = startY + i * lineHeight;
    const tspans = words.map((w, wi) => {
      const isHi = highlightSet.has(normalizeWord(w));
      const fill = isHi ? 'url(#headlineGrad)' : defaultColor;
      const withSpace = wi < words.length - 1 ? w + ' ' : w;
      return `<tspan fill="${fill}">${escapeXml(withSpace)}</tspan>`;
    }).join('');
    svg += `<text x="${x}" y="${y}" font-size="${fontSize}" font-weight="${weight}" font-family="${FONT}" text-anchor="start" xml:space="preserve">${tspans}</text>\n`;
  });
  const bottomY = startY + (lines.length - 1) * lineHeight;
  return { svg, bottomY };
}

function escapeXml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function imageToDataUri(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.svg' ? 'image/svg+xml' : 'image/png';
  const data = fs.readFileSync(filePath);
  return `data:${mime};base64,${data.toString('base64')}`;
}

function sanitizeFolderName(topic) {
  const cleaned = topic
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  return cleaned || 'untitled-topic';
}

function normalizeForMatch(str) {
  return str.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function loadIconFiles(folder) {
  if (!folder || !fs.existsSync(folder)) return [];
  return fs.readdirSync(folder)
    .filter(f => /\.(png|jpg|jpeg|svg)$/i.test(f))
    .map(f => ({ key: normalizeForMatch(path.basename(f, path.extname(f))), filePath: path.join(folder, f) }))
    .filter(icon => icon.key.length > 0);
}

function findIconForText(text, iconFiles) {
  const normalized = normalizeForMatch(text);
  let best = null;
  for (const icon of iconFiles) {
    if (normalized.includes(icon.key) && (!best || icon.key.length > best.key.length)) {
      best = icon;
    }
  }
  return best;
}

function gradientDefs() {
  return `
  <defs>
    <linearGradient id="headlineGrad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#1FA2FF"/>
      <stop offset="50%" stop-color="#3B82F6"/>
      <stop offset="100%" stop-color="#A855F7"/>
    </linearGradient>
    <linearGradient id="ctaStrokeGrad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#1FA2FF"/>
      <stop offset="50%" stop-color="#3B82F6"/>
      <stop offset="100%" stop-color="#A855F7"/>
    </linearGradient>
    <linearGradient id="ctaFillGrad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#1FA2FF" stop-opacity="0.18"/>
      <stop offset="50%" stop-color="#3B82F6" stop-opacity="0.18"/>
      <stop offset="100%" stop-color="#A855F7" stop-opacity="0.18"/>
    </linearGradient>
    <filter id="duotoneBlue" x="-20%" y="-20%" width="140%" height="140%">
      <feColorMatrix type="matrix" values="
        0.299 0.587 0.114 0 0
        0.299 0.587 0.114 0 0
        0.299 0.587 0.114 0 0
        0     0     0     1 0"/>
      <feComponentTransfer>
        <feFuncR type="table" tableValues="0.043 0.40 0.122"/>
        <feFuncG type="table" tableValues="0.067 0.20 0.635"/>
        <feFuncB type="table" tableValues="0.125 0.55 1.0"/>
      </feComponentTransfer>
    </filter>
    <filter id="duotonePurple" x="-20%" y="-20%" width="140%" height="140%">
      <feComponentTransfer>
        <feFuncR type="gamma" amplitude="1" exponent="2.4" offset="0"/>
        <feFuncG type="gamma" amplitude="1" exponent="2.4" offset="0"/>
        <feFuncB type="gamma" amplitude="1" exponent="2.4" offset="0"/>
      </feComponentTransfer>
      <feColorMatrix type="matrix" values="
        0.299 0.587 0.114 0 0
        0.299 0.587 0.114 0 0
        0.299 0.587 0.114 0 0
        0     0     0     1 0"/>
      <feComponentTransfer>
        <feFuncR type="table" tableValues="0.015 0.14 0.28"/>
        <feFuncG type="table" tableValues="0.02 0.10 0.26"/>
        <feFuncB type="table" tableValues="0.07 0.30 0.60"/>
      </feComponentTransfer>
    </filter>
    <radialGradient id="heroGlow" gradientUnits="userSpaceOnUse" cx="${CANVAS_W / 2}" cy="${HERO_PHOTO_HEIGHT * 0.35}" r="${HERO_PHOTO_HEIGHT * 0.35}">
      <stop offset="0%" stop-color="#A855F7" stop-opacity="0.36"/>
      <stop offset="60%" stop-color="#7C5CD6" stop-opacity="0.13"/>
      <stop offset="100%" stop-color="#6D5BD0" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="cornerPurpleVignette" cx="50%" cy="45%" r="75%">
      <stop offset="0%" stop-color="#3B82F6" stop-opacity="0"/>
      <stop offset="35%" stop-color="#3B82F6" stop-opacity="0"/>
      <stop offset="70%" stop-color="#3B82F6" stop-opacity="0.55"/>
      <stop offset="100%" stop-color="#A855F7" stop-opacity="0.9"/>
    </radialGradient>
    <radialGradient id="cornerDarkVignette" gradientUnits="userSpaceOnUse" cx="${CANVAS_W / 2}" cy="${HERO_PHOTO_HEIGHT * 0.35}" r="${HERO_PHOTO_HEIGHT * 0.95}">
      <stop offset="0%" stop-color="#0B1120" stop-opacity="0"/>
      <stop offset="30%" stop-color="#0B1120" stop-opacity="0"/>
      <stop offset="55%" stop-color="#0B1120" stop-opacity="0.5"/>
      <stop offset="78%" stop-color="#0B1120" stop-opacity="0.88"/>
      <stop offset="100%" stop-color="#0B1120" stop-opacity="0.97"/>
    </radialGradient>
    <radialGradient id="heroEdgeAccentGlow" gradientUnits="userSpaceOnUse" cx="${CANVAS_W / 2}" cy="${HERO_PHOTO_HEIGHT * 0.35}" r="${HERO_PHOTO_HEIGHT * 0.75}">
      <stop offset="0%" stop-color="#A855F7" stop-opacity="0"/>
      <stop offset="38%" stop-color="#A855F7" stop-opacity="0"/>
      <stop offset="62%" stop-color="#A855F7" stop-opacity="0.3"/>
      <stop offset="100%" stop-color="#3B82F6" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="headlineHalo" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.30"/>
      <stop offset="60%" stop-color="#FFFFFF" stop-opacity="0.08"/>
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="heroFadeToWhite" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0"/>
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="1"/>
    </linearGradient>
    <linearGradient id="whiteFadeToTransparent" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="1"/>
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="heroFade" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#0B1120" stop-opacity="0"/>
      <stop offset="100%" stop-color="#0B1120" stop-opacity="1"/>
    </linearGradient>
  </defs>`;
}

function gradientHeadlineCentered(text, x, y, fontSize, maxChars) {
  const lines = wrapText(text, maxChars);
  const lineHeight = fontSize * 1.2;
  const startY = y - ((lines.length - 1) * lineHeight) / 2;
  return lines.map((line, i) =>
    `<text x="${x}" y="${startY + i * lineHeight}" font-size="${fontSize}" font-weight="bold" font-family="${FONT}" fill="url(#headlineGrad)" text-anchor="middle">${escapeXml(line)}</text>`
  ).join('\n');
}

function gradientHeadlineCenteredBold(text, x, y, fontSize, maxChars) {
  const lines = wrapText(text, maxChars);
  const lineHeight = fontSize * 1.2;
  const startY = y - ((lines.length - 1) * lineHeight) / 2;
  return lines.map((line, i) =>
    `<text x="${x}" y="${startY + i * lineHeight}" font-size="${fontSize}" font-weight="900" font-family="${FONT}" fill="url(#headlineGrad)" stroke="#0B1120" stroke-width="2.5" paint-order="stroke" text-anchor="middle">${escapeXml(line)}</text>`
  ).join('\n');
}

function gradientHeadlineLeft(text, x, y, fontSize, maxChars) {
  const lines = wrapText(text, maxChars);
  const lineHeight = fontSize * 1.2;
  return lines.map((line, i) =>
    `<text x="${x}" y="${y + i * lineHeight}" font-size="${fontSize}" font-weight="bold" font-family="${FONT}" fill="url(#headlineGrad)" text-anchor="start">${escapeXml(line)}</text>`
  ).join('\n');
}

function whiteTextCentered(text, x, y, fontSize, maxChars, bold) {
  const lines = wrapText(text, maxChars);
  const lineHeight = fontSize * 1.3;
  return lines.map((line, i) =>
    `<text x="${x}" y="${y + i * lineHeight}" font-size="${fontSize}" font-weight="${bold ? 'bold' : 'normal'}" font-family="${FONT}" fill="#FFFFFF" text-anchor="middle">${escapeXml(line)}</text>`
  ).join('\n');
}

function bulletList(bullets, startX, startY, fontSize, maxChars) {
  const lineHeight = fontSize * 1.35;
  const gapBetween = 36;
  const iconSlot = fontSize * 1.3;
  const textOffset = iconSlot + 22;
  let cursorY = startY;
  const parts = [];
  for (const bulletItem of bullets) {
    const bulletText = typeof bulletItem === 'string' ? bulletItem : bulletItem.text;
    const iconUri = typeof bulletItem === 'string' ? null : bulletItem.iconUri;
    const lines = wrapText(bulletText, maxChars);
    const dotY = cursorY - fontSize * 0.35;
    if (iconUri) {
      parts.push(`<image href="${iconUri}" x="${startX - iconSlot / 2}" y="${dotY - iconSlot / 2}" width="${iconSlot}" height="${iconSlot}" preserveAspectRatio="xMidYMid meet"/>`);
    } else {
      parts.push(`<circle cx="${startX}" cy="${dotY}" r="9" fill="url(#headlineGrad)"/>`);
    }
    lines.forEach((line, i) => {
      parts.push(`<text x="${startX + textOffset}" y="${cursorY + i * lineHeight}" font-size="${fontSize}" font-family="${FONT}" fill="#FFFFFF" text-anchor="start">${escapeXml(line)}</text>`);
    });
    cursorY += lines.length * lineHeight + gapBetween;
  }
  return parts.join('\n');
}

function footer(canvasW, canvasH) {
  const y = canvasH - 60;
  const handle = `<text x="70" y="${y}" font-size="30" font-weight="600" font-family="${FONT}" fill="#FFFFFF" text-anchor="start">@theaidrill</text>`;

  const arrowY = y - 10;
  const xRight = canvasW - 70;
  const xLeft = xRight - 50;
  const shaft = `<line x1="${xLeft}" y1="${arrowY}" x2="${xRight}" y2="${arrowY}" stroke="#FFFFFF" stroke-width="5" stroke-linecap="round"/>`;

  const headLen = 14;
  const arrowHead = `<polygon points="${xRight},${arrowY} ${xRight - headLen},${arrowY - headLen} ${xRight - headLen},${arrowY + headLen}" fill="#FFFFFF"/>`;

  return handle + shaft + arrowHead;
}

function engageLine(canvasW, y) {
  const fontSize = 28;
  const iconSize = fontSize * 1.1;
  const charWidth = fontSize * 0.56;
  const seg1Text = 'Save this for later';
  const seg2Text = 'Tag a teammate';
  const iconGap = 14;
  const groupGap = 60;

  const seg1Width = iconSize + iconGap + seg1Text.length * charWidth;
  const seg2Width = iconSize + iconGap + seg2Text.length * charWidth;
  const totalWidth = seg1Width + groupGap + seg2Width;
  const startX = (canvasW - totalWidth) / 2;

  function pinIcon(x, topY, size) {
    const w = size, h = size;
    return `<g transform="translate(${x},${topY})">
      <path d="M ${w * 0.5} 0
               C ${w * 0.85} 0 ${w} ${h * 0.28} ${w} ${h * 0.42}
               C ${w} ${h * 0.68} ${w * 0.5} ${h} ${w * 0.5} ${h}
               C ${w * 0.5} ${h} 0 ${h * 0.68} 0 ${h * 0.42}
               C 0 ${h * 0.28} ${w * 0.15} 0 ${w * 0.5} 0 Z"
            fill="url(#headlineGrad)"/>
      <circle cx="${w * 0.5}" cy="${h * 0.4}" r="${w * 0.16}" fill="#0B1120"/>
    </g>`;
  }

  function tagIcon(x, topY, size) {
    const w = size, h = size;
    return `<g transform="translate(${x},${topY})">
      <path d="M ${w * 0.05} ${h * 0.05}
               L ${w * 0.55} ${h * 0.05}
               L ${w * 0.95} ${h * 0.45}
               L ${w * 0.5} ${h * 0.95}
               L ${w * 0.05} ${h * 0.5} Z"
            fill="url(#headlineGrad)"/>
      <circle cx="${w * 0.28}" cy="${h * 0.28}" r="${w * 0.09}" fill="#0B1120"/>
    </g>`;
  }

  const iconTopY = y - iconSize * 0.82;

  const icon1 = pinIcon(startX, iconTopY, iconSize);
  const text1 = `<text x="${startX + iconSize + iconGap}" y="${y}" font-size="${fontSize}" font-family="${FONT}" fill="#FFFFFF" text-anchor="start">${seg1Text}</text>`;

  const tagX = startX + seg1Width + groupGap;
  const icon2 = tagIcon(tagX, iconTopY, iconSize);
  const text2 = `<text x="${tagX + iconSize + iconGap}" y="${y}" font-size="${fontSize}" font-family="${FONT}" fill="#FFFFFF" text-anchor="start">${seg2Text}</text>`;

  return icon1 + text1 + icon2 + text2;
}

// ---------- canvas (Instagram portrait 4:5) ----------

const CANVAS_W = 1080;
const CANVAS_H = 1350;

// ---------- AI content generation (dark hero-photo carousel — unchanged) ----------

const COPY_SYSTEM_PROMPT = `You are a social media copywriter for an Instagram carousel account about AI and tech news called @theaidrill.
Return ONLY raw JSON, no markdown fences, no preamble, matching exactly this shape:
{
  "hook_headline": "ALL CAPS attention-grabbing hook for slide 1, 8 to 14 words, written to wrap across 2-3 lines",
  "hook_emphasis_words": ["2 to 4 short words or phrases, copied EXACTLY (same casing) from within hook_headline, that should be visually highlighted"],
  "hook_subtext": "one short teaser line under the hook headline, 8 to 14 words, NOT all caps - written like a strong CTA teaser telling the reader what's inside or how to do/fix something specific to this topic",
  "hook_subtext_emphasis_words": ["1 to 2 short words or phrases, copied EXACTLY (same casing) from within hook_subtext, that should be visually highlighted - usually a tool/product name or the core benefit"],
  "slides": [
    {"headline": "max 5 words", "bullets": ["short punchy bullet point, max 12 words", "short punchy bullet point, max 12 words", "short punchy bullet point, max 12 words", "short punchy bullet point, max 12 words"]},
    {"headline": "max 5 words", "bullets": ["short punchy bullet point, max 12 words", "short punchy bullet point, max 12 words", "short punchy bullet point, max 12 words", "short punchy bullet point, max 12 words"]},
    {"headline": "max 5 words", "bullets": ["short punchy bullet point, max 12 words", "short punchy bullet point, max 12 words", "short punchy bullet point, max 12 words", "short punchy bullet point, max 12 words"]},
    {"headline": "max 5 words", "bullets": ["short punchy bullet point, max 12 words", "short punchy bullet point, max 12 words", "short punchy bullet point, max 12 words", "short punchy bullet point, max 12 words"]}
  ],
  "closing_headline": "short headline for the closing slide, max 8 words",
  "closing_subtext": "one short supporting line under the closing headline, max 12 words, specific to this topic (not generic filler) - e.g. what the reader should remember or do next"
}
The "hook_headline" is the single most important line in the whole carousel — it must read like a professional, scroll-stopping headline written for the reader's own benefit (what THEY get, why THEY should care), not a dry restatement of the topic. Write it in ALL CAPS, 8 to 14 words long so it naturally wraps across 2-3 lines, punchy and specific to the topic — never a generic label like "AI TOOLS OVERVIEW".
"hook_emphasis_words" picks out the 2-4 most important individual words or short phrases from hook_headline (e.g. a number, a superlative, the core benefit) to be rendered in an accent color while the rest of the headline stays plain white — think of how a bold clickbait headline highlights only the punchiest words, not the whole sentence. Each entry MUST be an exact substring of hook_headline (same text, same case).
"hook_subtext" sits directly below the hook headline as a smaller supporting line — think "HERE'S HOW I USED [TOOL] TO FIX MINE — EXACT PROMPTS INSIDE:" — specific to the topic, never generic filler like "read more" or "find out how". "hook_subtext_emphasis_words" highlights 1-2 words from it (usually the tool/product name or the single biggest benefit) the same way hook_emphasis_words does; each entry MUST be an exact substring of hook_subtext (same text, same case).
Each "slides" entry needs 4 to 6 bullets (never fewer than 4, never more than 6).
The "slides" array must always contain EXACTLY 4 entries — no more, no fewer — regardless of the topic. If the topic is a list (e.g. "10 Best AI Tools"), do NOT make one slide per item — instead GROUP the items across the 4 slides (e.g. slide 1 covers items 1-3, slide 2 covers items 4-6, etc.), or pick the most important angle: what happened, why it matters, key numbers/facts, and what the reader should do. Keep language punchy, concrete, and specific to the topic — never generic filler like "stay informed".

CRITICAL — factual accuracy: only state specific facts, model names, version numbers, dates, statistics, or "built on X" claims that you are genuinely confident are true. Never invent a specific number, benchmark, release date, or technical claim just to sound concrete. If you are not certain of a real fact for this topic, write the bullet as a general, still-punchy statement instead (e.g. "Faster responses across most tasks" rather than a fabricated "40% faster" or a made-up model lineage). Getting a real fact wrong is worse than being slightly less specific.`;

const WEB_SEARCH_ACCURACY_NOTE = `

You have a web_search tool available. USE IT before writing the bullets, especially for anything
involving specific product names, model names, version numbers, release dates, or technical specs —
search for the current, real, correct names and facts (e.g. the actual current lineup of models for
the topic's company) rather than guessing from memory. Prefer real search-confirmed specifics over
generic phrasing whenever the topic calls for concrete technical detail.`;

function parseAndValidateCopy(messageText) {
  if (!messageText) throw new Error('No text content returned from the API.');

  let cleaned = messageText.replace(/```json|```/g, '').trim();
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (e) {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const extracted = cleaned.slice(firstBrace, lastBrace + 1);
      try {
        parsed = JSON.parse(extracted);
        cleaned = extracted;
      } catch (e2) {
        throw new Error(`Could not parse AI response as JSON: ${e2.message}\nRaw response: ${cleaned}`);
      }
    } else {
      throw new Error(`Could not parse AI response as JSON: ${e.message}\nRaw response: ${cleaned}`);
    }
  }

  if (!parsed.hook_headline || !Array.isArray(parsed.slides) || parsed.slides.length < 4 || !parsed.closing_headline) {
    throw new Error(`AI response was missing required fields.\nRaw response: ${cleaned}`);
  }
  if (!Array.isArray(parsed.hook_emphasis_words)) {
    parsed.hook_emphasis_words = [];
  }
  if (!parsed.hook_subtext || typeof parsed.hook_subtext !== 'string') {
    parsed.hook_subtext = '';
  }
  if (!Array.isArray(parsed.hook_subtext_emphasis_words)) {
    parsed.hook_subtext_emphasis_words = [];
  }
  if (!parsed.closing_subtext || typeof parsed.closing_subtext !== 'string') {
    parsed.closing_subtext = 'Save this before you need it again.';
  }
  if (parsed.slides.length > 4) {
    parsed.slides = parsed.slides.slice(0, 4);
  }
  for (const s of parsed.slides) {
    if (!Array.isArray(s.bullets) || s.bullets.length < 4 || s.bullets.length > 6) {
      throw new Error(`Each slide needs 4-6 bullets. Raw response: ${cleaned}`);
    }
  }

  parsed.hook_headline = stripCitations(parsed.hook_headline);
  parsed.hook_subtext = stripCitations(parsed.hook_subtext);
  parsed.closing_headline = stripCitations(parsed.closing_headline);
  parsed.closing_subtext = stripCitations(parsed.closing_subtext);
  for (const s of parsed.slides) {
    s.headline = stripCitations(s.headline);
    s.bullets = s.bullets.map(stripCitations);
  }

  return parsed;
}

async function generateCarouselCopy(topic, apiKey) {
  const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model: 'openai/gpt-oss-20b',
      max_completion_tokens: 1500,
      reasoning_effort: 'low',
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: COPY_SYSTEM_PROMPT },
        { role: 'user', content: `Carousel topic: ${topic}` }
      ]
    })
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Groq API error (${response.status}): ${errText}`);
  }

  const data = await response.json();
  return parseAndValidateCopy(data.choices?.[0]?.message?.content);
}

async function generateCarouselCopyOpenAI(topic, apiKey) {
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model: 'gpt-5.6',
      tools: [{ type: 'web_search' }],
      input: [
        { role: 'system', content: COPY_SYSTEM_PROMPT + WEB_SEARCH_ACCURACY_NOTE },
        { role: 'user', content: `Carousel topic: ${topic}` }
      ]
    })
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`OpenAI Responses API error (${response.status}): ${errText}`);
  }

  const data = await response.json();
  const messageItem = (data.output || []).find(item => item.type === 'message');
  const textPart = messageItem?.content?.find(c => c.type === 'output_text');
  return parseAndValidateCopy(textPart?.text);
}

function placeholderCopy(topic) {
  return {
    hook_headline: topic,
    hook_emphasis_words: [],
    hook_subtext: `Here's what you need to know about ${topic}.`,
    hook_subtext_emphasis_words: [],
    slides: [
      { headline: `What Happened`, bullets: [`[Add the latest development about ${topic} here]`, `[Add a second point here]`, `[Add a third point here]`, `[Add a fourth point here]`] },
      { headline: `Why It Matters`, bullets: [`[Explain the real-world impact here]`, `[Add a second point here]`, `[Add a third point here]`, `[Add a fourth point here]`] },
      { headline: `Key Numbers`, bullets: [`[Add a stat or data point here]`, `[Add a second stat here]`, `[Add a third stat here]`, `[Add a fourth stat here]`] },
      { headline: `What To Do`, bullets: [`[Add a practical takeaway here]`, `[Add a second tip here]`, `[Add a third tip here]`, `[Add a fourth tip here]`] }
    ],
    closing_headline: `Stay Ahead on ${topic}`,
    closing_subtext: `Everything you need to know about ${topic} in one place.`
  };
}

async function generateContentImage(contentText, apiKey, { size = '1024x1024', quality = 'high' } = {}) {
  if (!apiKey || !apiKey.startsWith('sk-')) {
    const msg = `OpenAI API key looks malformed (does not start with "sk-"). Received: ${apiKey ? apiKey.slice(0, 6) + '...' : '(empty)'}`;
    console.error('[generateContentImage] ' + msg);
    throw new Error(msg);
  }

  const prompt = `A highly detailed, photorealistic 3D render of an AI-and-technology-themed physical object that represents this specific idea: ${contentText}. `
    + `Draw from computing/AI hardware forms — e.g. a processor/chip, circuit board fragment, server or data-center unit, GPU-like module, fiber-optic cable cluster, holographic display panel, robotic arm or component, neural-network-shaped sculpture, glowing data core, or similar tech hardware. `
    + `Do NOT use generic literal metaphor objects like a scale/balance, stopwatch, clock, toggle switch, dial, gauge, ruler, speedometer, or measuring instrument — these read as unrelated stock-photo clichés, not as AI or technology. The object must clearly look like real computing/tech hardware, not a random household tool standing in for a concept. `
    + `Studio product-render quality — realistic materials (brushed metal, glass, frosted plastic, exposed circuitry), physically accurate soft shadows and reflections, subtle depth of field, shallow focus. `
    + `Strong glowing rim light and emissive glow wrapping the object's edges, using this exact brand color gradient: vivid electric blue (#1FA2FF) blending into a medium blue (#3B82F6) and out to violet-purple (#A855F7) — like it's lit from within by that specific blue-to-purple neon gradient, not a generic pale or light blue. Still rendered with real material depth and dimensionality — NOT a flat vector icon, NOT a line-art outline, NOT a flat illustration. `
    + `Do NOT depict any real brand's logo, wordmark, mascot, product design, or visual identity (no company logos of any kind, generic or specific) — represent the concept in a completely generic, invented, universal way that doesn't reference any actual company's real branding or product appearance. `
    + `Transparent background, no scenery, no backdrop, no gradient fill behind it — isolated centered object only, floating, so it can be composited on top of a dark UI slide. `
    + `No text, no words, no letters, no numbers, no logos, no watermarks.`;

  let response;
  try {
    response = await fetch('https://api.openai.com/v1/images/generations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: 'gpt-image-1',
        prompt,
        size,
        quality,
        background: 'transparent',
        output_format: 'png'
      })
    });
  } catch (networkErr) {
    console.error('[generateContentImage] network-level failure calling OpenAI:', networkErr);
    throw new Error(`Network error calling OpenAI image API: ${networkErr.message}`);
  }

  if (!response.ok) {
    const errText = await response.text();
    console.error(`[generateContentImage] OpenAI image API returned ${response.status}:`, errText);
    throw new Error(`OpenAI image API error (${response.status}): ${errText}`);
  }

  const data = await response.json();
  const b64 = data.data?.[0]?.b64_json;
  if (!b64) {
    console.error('[generateContentImage] Unexpected response shape:', JSON.stringify(data));
    throw new Error('No image data returned from the OpenAI image API.');
  }

  return Buffer.from(b64, 'base64');
}

// ---------- Premium AI editorial hook cover (strict style spec) ----------
// This is the mandatory visual style for the generate_carousel hook slide
// whenever no real hero photo is supplied. It replaces the old generic
// floating-icon fallback for the hook specifically — the hook slide either
// uses a real uploaded photo, or this exact premium AI cover, never the
// small 3D-object icon used on the 4 content slides.
function buildHookCoverImagePrompt(topic) {
  return `Create a premium editorial-style Instagram carousel cover background image (portrait orientation, roughly 1080x1350 / 4:5).
Dark navy-to-indigo gradient background (#0A0E2E -> #151B4D -> #2A1E4D) with a soft purple ambient glow and a subtle vignette.
A hyper-realistic professional portrait, centered in the upper two-thirds of the frame, occupying roughly 60% of the frame width. Bright, sharp facial details with cinematic studio lighting, natural skin tones, high contrast, shallow depth of field, and soft purple rim lighting behind the subject to separate them from the background. The portrait should represent someone plausibly discussing this topic: ${topic}.
Add one small futuristic floating tech element beside the subject (such as a holographic AI chip, glowing data cube, glass UI card, neural network sphere, terminal window, or abstract digital object). Keep it elegant and secondary to the portrait.
Minimal composition with generous negative space, premium magazine-cover aesthetic, subtle shadows, modern advertising style, ultra-high detail, cinematic lighting, 8K quality.
CRITICAL: leave the bottom 40% of the frame as a clean, mostly empty dark gradient area with no subject, no objects, and no text — that space is reserved for headline text to be added separately afterward. Do NOT render any text, words, letters, numbers, logos, watermarks, or company branding anywhere in the image.`;
}

async function generateHookCoverImage(topic, apiKey) {
  if (!apiKey || !apiKey.startsWith('sk-')) {
    const msg = `OpenAI API key looks malformed (does not start with "sk-"). Received: ${apiKey ? apiKey.slice(0, 6) + '...' : '(empty)'}`;
    console.error('[generateHookCoverImage] ' + msg);
    throw new Error(msg);
  }

  const prompt = buildHookCoverImagePrompt(topic);

  let response;
  try {
    response = await fetch('https://api.openai.com/v1/images/generations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: 'gpt-image-1',
        prompt,
        size: '1024x1536',
        quality: 'high',
        output_format: 'png'
      })
    });
  } catch (networkErr) {
    console.error('[generateHookCoverImage] network-level failure calling OpenAI:', networkErr);
    throw new Error(`Network error calling OpenAI image API: ${networkErr.message}`);
  }

  if (!response.ok) {
    const errText = await response.text();
    console.error(`[generateHookCoverImage] OpenAI image API returned ${response.status}:`, errText);
    throw new Error(`OpenAI image API error (${response.status}): ${errText}`);
  }

  const data = await response.json();
  const b64 = data.data?.[0]?.b64_json;
  if (!b64) {
    console.error('[generateHookCoverImage] Unexpected response shape:', JSON.stringify(data));
    throw new Error('No image data returned from the OpenAI image API for the hook cover.');
  }

  return Buffer.from(b64, 'base64');
}

// Generates a synthetic AI avatar person for hook slides where a real human
// photo isn't available/wanted (themes 2 & 3) — explicitly an AI-rendered
// character, not a depiction of any real identifiable person. Transparent
// background so it composites cleanly over the theme's own background.
function buildAIAvatarPrompt(poseHint) {
  return `Create a photorealistic 3D-rendered avatar of a friendly young tech creator/presenter, clearly a synthetic AI-generated character (not a real photograph of any real person). ${poseHint} `
    + `Modern casual streetwear, neutral confident expression, soft studio lighting, shallow depth of field, high detail skin/hair rendering but with a subtle stylized "digital human" quality so it reads as an avatar rather than a real photo. `
    + `Framed from the waist up, centered, looking toward camera. `
    + `Transparent background, no scenery, no backdrop, isolated centered subject only. `
    + `No text, no words, no letters, no logos, no watermarks.`;
}

async function generateAIAvatarImage(apiKey, poseHint) {
  const model = 'gemini-3.1-flash-image';
  const prompt = buildAIAvatarPrompt(poseHint);

  let response;
  try {
    response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }] })
    });
  } catch (networkErr) {
    console.error('[generateAIAvatarImage] network-level failure calling Gemini:', networkErr);
    throw new Error(`Network error calling Gemini image API: ${networkErr.message}`);
  }

  if (!response.ok) {
    const errText = await response.text();
    console.error(`[generateAIAvatarImage] Gemini image API returned ${response.status}:`, errText);
    throw new Error(`Gemini image API error (${response.status}): ${errText}`);
  }

  const data = await response.json();
  const parts = data.candidates?.[0]?.content?.parts || [];
  const imagePart = parts.find(p => p.inlineData || p.inline_data);
  const inline = imagePart?.inlineData || imagePart?.inline_data;
  if (!inline?.data) {
    console.error('[generateAIAvatarImage] Unexpected response shape:', JSON.stringify(data));
    throw new Error('No image data returned from the Gemini image API for the avatar.');
  }
  return Buffer.from(inline.data, 'base64');
}

// Gemini-based face swap for avatars: passes both images as inline_data parts
// in one generateContent call, same pattern generateSkillItemIcon already uses.
async function swapFaceOntoAvatarGemini(avatarImageBuffer, facePhotoBuffer, apiKey) {
  const model = 'gemini-3.1-flash-image';
  const prompt = `The first image is an AI-generated avatar character. The second image shows a real person's actual face.
Replace ONLY the face (eyes, nose, mouth, facial structure, skin tone) of the avatar in the first image with the face from the second image, matching the avatar's head angle, expression, lighting, and art style so it blends in naturally.
Do NOT change anything else — keep the exact same body, pose, clothing, hair, background, and composition from the first image.
Do not add any text, words, letters, logos, or watermarks.`;

  let response;
  try {
    response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{
          role: 'user',
          parts: [
            { inlineData: { mimeType: 'image/png', data: avatarImageBuffer.toString('base64') } },
            { inlineData: { mimeType: 'image/png', data: facePhotoBuffer.toString('base64') } },
            { text: prompt }
          ]
        }]
      })
    });
  } catch (networkErr) {
    console.error('[swapFaceOntoAvatarGemini] network-level failure calling Gemini:', networkErr);
    throw new Error(`Network error calling Gemini image API: ${networkErr.message}`);
  }

  if (!response.ok) {
    const errText = await response.text();
    console.error(`[swapFaceOntoAvatarGemini] Gemini image API returned ${response.status}:`, errText);
    throw new Error(`Gemini image API error (${response.status}): ${errText}`);
  }

  const data = await response.json();
  const parts = data.candidates?.[0]?.content?.parts || [];
  const imagePart = parts.find(p => p.inlineData || p.inline_data);
  const inline = imagePart?.inlineData || imagePart?.inline_data;
  if (!inline?.data) {
    console.error('[swapFaceOntoAvatarGemini] Unexpected response shape:', JSON.stringify(data));
    throw new Error('No image data returned from the Gemini image API for the face swap.');
  }
  return Buffer.from(inline.data, 'base64');
}

// Swaps ONLY the face on an already-generated hook cover image for the face in
// a real reference photo, via OpenAI's multi-image edit endpoint — pose, body,
// clothing, lighting, background, and the floating tech element are all
// instructed to stay exactly as generated. This is strictly an add-on step:
// generateHookCoverImage still runs first and is unaffected if this fails.
async function swapFaceOntoCoverImage(coverImageBuffer, facePhotoBuffer, apiKey) {
  if (!apiKey || !apiKey.startsWith('sk-')) {
    const msg = `OpenAI API key looks malformed (does not start with "sk-"). Received: ${apiKey ? apiKey.slice(0, 6) + '...' : '(empty)'}`;
    console.error('[swapFaceOntoCoverImage] ' + msg);
    throw new Error(msg);
  }

  const prompt = `The first image is a professional editorial portrait. The second image shows a real person's actual face.
Replace ONLY the face (eyes, nose, mouth, facial structure, skin tone, facial hair if any) of the person in the first image with the face from the second image, matching the first image's exact head angle, expression style, lighting direction, and color grading so the new face blends in naturally and realistically.
Do NOT change anything else — keep the exact same body, pose, clothing, hair silhouette, background, purple rim lighting, floating tech element, composition, and framing from the first image.
Do not add any text, words, letters, logos, or watermarks.`;

  const formData = new FormData();
  formData.append('model', 'gpt-image-1');
  formData.append('image[]', new Blob([coverImageBuffer], { type: 'image/png' }), 'cover.png');
  formData.append('image[]', new Blob([facePhotoBuffer], { type: 'image/png' }), 'face.png');
  formData.append('prompt', prompt);
  formData.append('size', '1024x1536');
  formData.append('quality', 'high');

  let response;
  try {
    response = await fetch('https://api.openai.com/v1/images/edits', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`
      },
      body: formData
    });
  } catch (networkErr) {
    console.error('[swapFaceOntoCoverImage] network-level failure calling OpenAI:', networkErr);
    throw new Error(`Network error calling OpenAI image edit API: ${networkErr.message}`);
  }

  if (!response.ok) {
    const errText = await response.text();
    console.error(`[swapFaceOntoCoverImage] OpenAI image edit API returned ${response.status}:`, errText);
    throw new Error(`OpenAI image edit API error (${response.status}): ${errText}`);
  }

  const data = await response.json();
  const b64 = data.data?.[0]?.b64_json;
  if (!b64) {
    console.error('[swapFaceOntoCoverImage] Unexpected response shape:', JSON.stringify(data));
    throw new Error('No image data returned from the OpenAI image edit API for the face swap.');
  }

  return Buffer.from(b64, 'base64');
}

// Generates (and optionally face-swaps) the AI avatar used by theme 2 & 3
// hook slides. Centralized here so both themes call one function.
async function resolveThemeAvatar(theme, resolvedGeminiKey, avatarPhotoPath, poseHint) {
  if (theme !== '2' && theme !== '3') return { uri: null, statusLine: null };
  if (!resolvedGeminiKey) {
    return { uri: null, statusLine: 'Avatar: no Gemini API key was provided (pass geminiApiKey, or set GEMINI_API_KEY), so the hook slide rendered without an avatar.' };
  }
  try {
    let avatarBuffer = await generateAIAvatarImage(resolvedGeminiKey, poseHint);
    let faceSwapSuffix = '';
    if (avatarPhotoPath) {
      if (!(await imageRefExists(avatarPhotoPath))) {
        faceSwapSuffix = ` ⚠️ avatarPhotoPath was given but no file exists at: ${avatarPhotoPath} — the AI-generated face was kept instead.`;
      } else {
        try {
          const avatarPhotoUri = await resolveImageRef(avatarPhotoPath);
          const faceBuffer = Buffer.from(avatarPhotoUri.slice(avatarPhotoUri.indexOf(',') + 1), 'base64');
          avatarBuffer = await swapFaceOntoAvatarGemini(avatarBuffer, faceBuffer, resolvedGeminiKey);
          faceSwapSuffix = ' The face from your avatarPhotoPath was swapped onto the AI avatar.';
        } catch (faceErr) {
          faceSwapSuffix = ` ⚠️ AVATAR FACE SWAP FAILED, so the AI-generated face was kept instead. Root cause: ${faceErr.message}`;
        }
      }
    }
    return { uri: `data:image/png;base64,${avatarBuffer.toString('base64')}`, statusLine: `Avatar: an AI-generated avatar was created for the hook slide.${faceSwapSuffix}` };
  } catch (err) {
    return { uri: null, statusLine: `⚠️ AI AVATAR GENERATION FAILED — the hook slide rendered without an avatar. Root cause: ${err.message}` };
  }
}

// ---------- slide builders (dark hero-photo carousel — unchanged) ----------

const HERO_PHOTO_HEIGHT = 750;

function computeHeroPhotoGeometry(count, aspectRatios) {
  const ratios = (aspectRatios && aspectRatios.length === count) ? aspectRatios : Array(count).fill(1);
  const MIN_WEIGHT = 0.65;
  const MAX_WEIGHT = 1.6;
  const clamped = ratios.map(r => Math.min(MAX_WEIGHT, Math.max(MIN_WEIGHT, r)));
  const totalWeight = clamped.reduce((a, b) => a + b, 0);
  const colWidths = clamped.map(w => (w / totalWeight) * CANVAS_W);

  const blend = count > 1 ? Math.min(150, Math.min(...colWidths) * 0.4) : 0;

  let cursor = 0;
  return colWidths.map((colWidth, i) => {
    const unblendedStart = cursor;
    const unblendedEnd = cursor + colWidth;
    cursor = unblendedEnd;
    const x = Math.max(0, unblendedStart - (i > 0 ? blend : 0));
    const right = Math.min(CANVAS_W, unblendedEnd + (i < count - 1 ? blend : 0));
    return { x, width: right - x, unblendedStart, unblendedEnd };
  });
}

async function getImageAspectRatio(dataUri) {
  const commaIdx = dataUri.indexOf(',');
  const buffer = Buffer.from(dataUri.slice(commaIdx + 1), 'base64');
  const meta = await sharp(buffer).metadata();
  return meta.width / meta.height;
}

async function cropPhotoToBox(dataUri, targetWidth, targetHeight, focusY, zoom = 1) {
  const commaIdx = dataUri.indexOf(',');
  const buffer = Buffer.from(dataUri.slice(commaIdx + 1), 'base64');
  const meta = await sharp(buffer).metadata();
  const srcW = meta.width;
  const srcH = meta.height;
  const targetAspect = targetWidth / targetHeight;
  const srcAspect = srcW / srcH;

  let cropW, cropH;
  if (srcAspect > targetAspect) {
    cropH = srcH;
    cropW = Math.round(srcH * targetAspect);
  } else {
    cropW = srcW;
    cropH = Math.round(srcW / targetAspect);
  }

  const safeZoom = Math.max(0.5, zoom || 1);
  cropW = Math.max(1, Math.round(cropW / safeZoom));
  cropH = Math.max(1, Math.round(cropH / safeZoom));

  const maxLeft = Math.max(0, srcW - cropW);
  const maxTop = Math.max(0, srcH - cropH);
  const left = Math.round(maxLeft / 2);
  const top = Math.round(maxTop * Math.min(1, Math.max(0, focusY)));

  const outBuffer = await sharp(buffer)
    .extract({ left, top, width: Math.min(cropW, srcW - left), height: Math.min(cropH, srcH - top) })
    .resize(targetWidth, targetHeight)
    .png()
    .toBuffer();

  return `data:image/png;base64,${outBuffer.toString('base64')}`;
}

function heroPhotoBlendRow(photos, heroHeight, aspectRatios) {
  const count = photos.length;
  const geometry = computeHeroPhotoGeometry(count, aspectRatios);

  let defs = '';
  let images = '';

  photos.forEach((uri, i) => {
    const { x: imgX, width: imgWidth, unblendedStart, unblendedEnd } = geometry[i];

    if (count === 1) {
      images += `<image href="${uri}" x="0" y="0" width="${CANVAS_W}" height="${heroHeight}" preserveAspectRatio="none"/>\n`;
      return;
    }

    const maskId = `heroMask${i}`;
    const stops = [];
    stops.push(i > 0
      ? `<stop offset="0" stop-color="#000000"/><stop offset="${((unblendedStart - imgX) / imgWidth).toFixed(4)}" stop-color="#FFFFFF"/>`
      : `<stop offset="0" stop-color="#FFFFFF"/>`);
    stops.push(i < count - 1
      ? `<stop offset="${((unblendedEnd - imgX) / imgWidth).toFixed(4)}" stop-color="#FFFFFF"/><stop offset="1" stop-color="#000000"/>`
      : `<stop offset="1" stop-color="#FFFFFF"/>`);

    defs += `
      <linearGradient id="${maskId}Grad" x1="0" y1="0" x2="1" y2="0">${stops.join('')}</linearGradient>
      <mask id="${maskId}" maskContentUnits="objectBoundingBox">
        <rect x="0" y="0" width="1" height="1" fill="url(#${maskId}Grad)"/>
      </mask>`;

    images += `<image href="${uri}" x="${imgX}" y="0" width="${imgWidth}" height="${heroHeight}" preserveAspectRatio="none" mask="url(#${maskId})"/>\n`;
  });

  return `<defs>${defs}</defs>${images}`;
}

// Picks the largest font size / char-wrap width (from a small ladder) that keeps
// the hook headline at 4 lines or fewer, so a long headline shrinks instead of
// pushing the subtext and footer off the bottom of the dark hook slide.
function hookHeadlineLayoutFor(headlineText) {
  // maxChars per size is calibrated to how wide this bold 900-weight font
  // actually renders (~0.70x fontSize per character), not a rough guess —
  // the previous values were too conservative, causing lines to wrap early
  // and leave a visible gap on the right instead of using the full width.
  const candidates = [
    { fontSize: 92, maxChars: 14 },
    { fontSize: 82, maxChars: 16 },
    { fontSize: 72, maxChars: 18 },
    { fontSize: 64, maxChars: 20 },
    { fontSize: 58, maxChars: 22 }
  ];
  for (const c of candidates) {
    if (wrapText(headlineText, c.maxChars).length <= 4) return c;
  }
  return candidates[candidates.length - 1];
}

function buildHookSlide(headlineText, backgroundUri, iconUri, heroPhotoUris, emphasisWords, bgRemoved, heroAspectRatios, subtextText, subtextEmphasisWords, heroCoverImageUri) {
  const hookFontSize = 78;
  const hookMaxChars = 14;
  const hookLeftMargin = 75;
  const photos = Array.isArray(heroPhotoUris) ? heroPhotoUris.filter(Boolean).slice(0, 4) : [];

  let topVisualSvg = '';
  let headline;

  if (photos.length > 0) {
    // Dark full-bleed style: the photo sits on the dark branded background with a
    // soft purple/blue glow halo, fading straight into the same dark canvas below
    // it (no white panel) — headline in white with gradient-highlighted words,
    // then a smaller subtext line underneath, matching the reference design.
    const heroHeight = HERO_PHOTO_HEIGHT;
    const photoRowSvg = heroPhotoBlendRow(photos, heroHeight, heroAspectRatios);

    const vignetteSvg = bgRemoved ? '' : `<rect x="0" y="0" width="${CANVAS_W}" height="${heroHeight}" fill="url(#cornerDarkVignette)"/>`;

    const glowSvg = bgRemoved
      ? `<rect x="0" y="0" width="${CANVAS_W}" height="${heroHeight}" fill="url(#cornerPurpleVignette)"/>`
      : `<rect x="0" y="0" width="${CANVAS_W}" height="${heroHeight}" fill="url(#heroGlow)"/>`;

    // Fades the photo's bottom edge into the same dark navy as the branded
    // background (#0B1120), then blankets everything below the photo in that
    // same solid near-black — so the headline/subtext/footer zone stays dark
    // like the reference instead of showing the normal vivid branded gradient.
    const bottomFadeSvg = `<rect x="0" y="${heroHeight - 280}" width="${CANVAS_W}" height="280" fill="url(#heroFade)"/>`;
    const belowPhotoCoverSvg = `<rect x="0" y="${heroHeight}" width="${CANVAS_W}" height="${CANVAS_H - heroHeight}" fill="#0B1120"/>`;

    // A soft magenta ring drawn on top of the vignette (non-removed path only)
    // so the now-darkened area reads as a glow halo rather than flat black.
    const edgeAccentSvg = bgRemoved ? '' : `<rect x="0" y="0" width="${CANVAS_W}" height="${heroHeight}" fill="url(#heroEdgeAccentGlow)"/>`;

    topVisualSvg = `
      ${glowSvg}
      ${photoRowSvg}
      ${vignetteSvg}
      ${edgeAccentSvg}
      ${bottomFadeSvg}
      ${belowPhotoCoverSvg}`;

    const upperHeadline = headlineText.toUpperCase();
    const { fontSize: headlineFontSize, maxChars: headlineMaxChars } = hookHeadlineLayoutFor(upperHeadline);
    const headlineStartY = heroHeight + 50 + headlineFontSize * 0.85;
    const { svg: headlineSvg, bottomY: headlineBottomY } = renderMixedLinesTopAligned(
      upperHeadline, emphasisWords || [], hookLeftMargin, headlineStartY, headlineFontSize, headlineMaxChars,
      { weight: 900, defaultColor: '#FFFFFF', lineHeightMultiplier: 1.22 }
    );

    let subtextSvg = '';
    if (subtextText) {
      const subtextStartY = headlineBottomY + 60;
      const { svg } = renderMixedLinesTopAligned(
        subtextText, subtextEmphasisWords || [], hookLeftMargin, subtextStartY, 30, 36,
        { weight: 600, defaultColor: '#C7CEDD', lineHeightMultiplier: 1.3 }
      );
      subtextSvg = svg;
    }

    headline = headlineSvg + subtextSvg;
  } else if (heroCoverImageUri) {
    // Premium AI editorial cover (strict style spec): the generated image already
    // contains the dark navy/indigo gradient, purple glow/vignette, hyper-realistic
    // portrait, and floating tech element per the required prompt — it fills the
    // entire canvas here (not just a small icon), replacing the static branded
    // background for this slide. It's asked to leave its bottom ~40% clear, so we
    // overlay the headline/subtext there in the same style as the real-photo path.
    topVisualSvg = `<image href="${heroCoverImageUri}" x="0" y="0" width="${CANVAS_W}" height="${CANVAS_H}" preserveAspectRatio="xMidYMid slice"/>`;

    const upperHeadlineCover = headlineText.toUpperCase();
    const { fontSize: coverHeadlineFontSize, maxChars: coverHeadlineMaxChars } = hookHeadlineLayoutFor(upperHeadlineCover);
    const coverHeadlineStartY = CANVAS_H * 0.62 + coverHeadlineFontSize * 0.3;
    const { svg: coverHeadlineSvg, bottomY: coverHeadlineBottomY } = renderMixedLinesTopAligned(
      upperHeadlineCover, emphasisWords || [], hookLeftMargin, coverHeadlineStartY, coverHeadlineFontSize, coverHeadlineMaxChars,
      { weight: 900, defaultColor: '#FFFFFF', lineHeightMultiplier: 1.22 }
    );

    let coverSubtextSvg = '';
    if (subtextText) {
      const coverSubtextStartY = coverHeadlineBottomY + 60;
      const { svg } = renderMixedLinesTopAligned(
        subtextText, subtextEmphasisWords || [], hookLeftMargin, coverSubtextStartY, 30, 36,
        { weight: 600, defaultColor: '#C7CEDD', lineHeightMultiplier: 1.3 }
      );
      coverSubtextSvg = svg;
    }

    // Solid flat strip at the very bottom so the footer sits on clean flat dark
    // navy — fully opaque so no lighter shade from the AI image bleeds through
    // behind the @handle/arrow.
    topVisualSvg += `<rect x="0" y="${CANVAS_H - 130}" width="${CANVAS_W}" height="130" fill="#0B1120"/>`;

    headline = coverHeadlineSvg + coverSubtextSvg;
  } else if (iconUri) {
    const iconSize = 580;
    const iconX = (CANVAS_W - iconSize) / 2;
    const iconY = 170;
    topVisualSvg = `<image href="${iconUri}" x="${iconX}" y="${iconY}" width="${iconSize}" height="${iconSize}" preserveAspectRatio="xMidYMid meet"/>`;
    const headlineY = iconY + iconSize + 150;
    headline = gradientHeadlineCentered(headlineText.toUpperCase(), CANVAS_W / 2, headlineY, hookFontSize, hookMaxChars);
  } else {
    const headlineY = CANVAS_H / 2;
    headline = gradientHeadlineCentered(headlineText.toUpperCase(), CANVAS_W / 2, headlineY, hookFontSize, hookMaxChars);
  }

  return `<svg width="${CANVAS_W}" height="${CANVAS_H}" xmlns="http://www.w3.org/2000/svg">
  ${gradientDefs()}
  <image href="${backgroundUri}" x="0" y="0" width="${CANVAS_W}" height="${CANVAS_H}" preserveAspectRatio="xMidYMid slice"/>
  ${topVisualSvg}
  ${headline}
  ${footer(CANVAS_W, CANVAS_H)}
</svg>`;
}

function bulletFontSizeFor(count) {
  if (count <= 3) return BODY_SIZE;
  if (count === 4) return BODY_SIZE - 6;
  if (count === 5) return BODY_SIZE - 11;
  return BODY_SIZE - 15;
}

function contentBlockHeight(headlineText, bullets) {
  const headlineLineHeight = HEADLINE_SIZE * 1.2;
  const headlineHeight = wrapText(headlineText, 18).length * headlineLineHeight;

  const bulletFontSize = bulletFontSizeFor(bullets.length);
  const bulletMaxChars = Math.round(28 * (BODY_SIZE / bulletFontSize));
  const bulletLineHeight = bulletFontSize * 1.35;
  const bulletGap = Math.max(14, 36 - (bullets.length - 3) * 6);
  const bulletsHeight = bullets.reduce((sum, b) => sum + wrapText(typeof b === 'string' ? b : b.text, bulletMaxChars).length * bulletLineHeight + bulletGap, 0) - bulletGap;

  const headlineToBulletsGap = 55;
  return { headlineHeight, bulletsHeight, total: headlineHeight + headlineToBulletsGap + bulletsHeight, headlineToBulletsGap, bulletFontSize, bulletMaxChars };
}

function buildContentSlide(headlineText, bullets, backgroundUri, iconUri) {
  const leftMargin = 90;
  const iconSize = 340;
  const iconY = 60;
  const topSafe = iconUri ? (iconY + iconSize + 40) : 170;
  const bottomSafe = CANVAS_H - 220;

  const { headlineHeight, headlineToBulletsGap, bulletFontSize, bulletMaxChars } = contentBlockHeight(headlineText, bullets);
  const startY = topSafe;

  const headline = gradientHeadlineLeft(headlineText, leftMargin, startY + HEADLINE_SIZE * 0.85, HEADLINE_SIZE, 18);
  const bulletsSvg = bulletList(bullets, leftMargin, startY + headlineHeight + headlineToBulletsGap, bulletFontSize, bulletMaxChars);

  let iconSvg = '';
  if (iconUri) {
    const iconX = CANVAS_W - iconSize - 50;
    iconSvg = `<image href="${iconUri}" x="${iconX}" y="${iconY}" width="${iconSize}" height="${iconSize}" preserveAspectRatio="xMidYMid meet"/>`;
  }

  return `<svg width="${CANVAS_W}" height="${CANVAS_H}" xmlns="http://www.w3.org/2000/svg">
  ${gradientDefs()}
  <image href="${backgroundUri}" x="0" y="0" width="${CANVAS_W}" height="${CANVAS_H}" preserveAspectRatio="xMidYMid slice"/>
  ${headline}
  ${bulletsSvg}
  ${iconSvg}
  ${footer(CANVAS_W, CANVAS_H)}
</svg>`;
}

function buildClosingSlide(closingHeadline, subtextText, backgroundUri, logoUri) {
  const logoWidth = 900;
  const logoX = (CANVAS_W - logoWidth) / 2;
  const logoY = 220;
  const logoHeight = logoWidth * 0.35;

  const closingHeadlineSize = 58;
  const closingHeadlineMaxChars = 24;
  const closingHeadlineLineHeight = closingHeadlineSize * 1.2;
  const closingHeadlineLines = wrapText(closingHeadline, closingHeadlineMaxChars).length;

  const subtextSize = BODY_SIZE - 4;
  const subtextMaxChars = 32;
  const subtextLineHeight = subtextSize * 1.3;
  const subtextLines = wrapText(subtextText, subtextMaxChars).length;

  const gapLogoToHeadline = 60;
  const gapHeadlineToSubtext = 90;
  const gapSubtextToEngage = 80;
  const gapEngageToCta = 70;

  const headlineBlockTop = logoY + logoHeight + gapLogoToHeadline;
  const headlineCenterY = headlineBlockTop + closingHeadlineSize * 0.8 + (closingHeadlineLines - 1) * closingHeadlineLineHeight / 2;
  const headlineBottom = headlineCenterY + (closingHeadlineLines - 1) * closingHeadlineLineHeight / 2;

  const subtextY = headlineBottom + gapHeadlineToSubtext;
  const subtextBottom = subtextY + (subtextLines - 1) * subtextLineHeight;

  const engageY = subtextBottom + gapSubtextToEngage;
  const ctaY = engageY + gapEngageToCta;

  const headline = gradientHeadlineCentered(closingHeadline, CANVAS_W / 2, headlineCenterY, closingHeadlineSize, closingHeadlineMaxChars);
  const subtext = whiteTextCentered(subtextText, CANVAS_W / 2, subtextY, subtextSize, subtextMaxChars, false);
  const engage = engageLine(CANVAS_W, engageY);

  const ctaText = 'Follow @theaidrill';
  const ctaWidth = 460;
  const ctaHeight = 90;
  const ctaX = (CANVAS_W - ctaWidth) / 2;

  const cta = `
  <rect x="${ctaX}" y="${ctaY}" width="${ctaWidth}" height="${ctaHeight}" rx="${ctaHeight / 2}" fill="url(#ctaFillGrad)" stroke="url(#ctaStrokeGrad)" stroke-width="3"/>
  <text x="${CANVAS_W / 2}" y="${ctaY + ctaHeight / 2 + 12}" font-size="34" font-weight="bold" font-family="${FONT}" fill="#FFFFFF" text-anchor="middle">${escapeXml(ctaText)}</text>`;

  return `<svg width="${CANVAS_W}" height="${CANVAS_H}" xmlns="http://www.w3.org/2000/svg">
  ${gradientDefs()}
  <image href="${backgroundUri}" x="0" y="0" width="${CANVAS_W}" height="${CANVAS_H}" preserveAspectRatio="xMidYMid slice"/>
  <image href="${logoUri}" x="${logoX}" y="${logoY}" width="${logoWidth}" height="${logoHeight}" preserveAspectRatio="xMidYMid meet"/>
  ${headline}
  ${subtext}
  ${engage}
  ${cta}
</svg>`;
}

// Renders the SVG to a PNG buffer in-memory (no local disk involved) and
// uploads ONLY the .png to S3 under `${folder}/${baseName}` (PNG-only, no
// SVG generated or uploaded). `folder` is an S3 key prefix — e.g.
// "carousel-output/My Topic (skill-list)". Returns an S3 key and s3:// URI
// instead of a local path.
// Builds a clickable HTTPS URL for an S3 object using the virtual-hosted-style
// endpoint (https://{bucket}.s3.{region}.amazonaws.com/{key}). This only
// works for objects/buckets that are actually publicly readable — if yours
// isn't public, this URL will 403 in a browser even though the object exists.
// AWS_REGION is set automatically by the Lambda runtime.
function s3HttpsUrl(bucket, key) {
  const region = process.env.AWS_REGION || 'ap-south-1';
  const encodedKey = key.split('/').map(encodeURIComponent).join('/');
  return `https://${bucket}.s3.${region}.amazonaws.com/${encodedKey}`;
}

// Renders the SVG to a PNG buffer in-memory (no local disk involved) and
// uploads ONLY the .png to S3 under `${folder}/${baseName}` (PNG-only, no
// SVG generated or uploaded). `folder` is an S3 key prefix — e.g.
// "carousel-output/My Topic (skill-list)". Returns a clickable HTTPS link
// (pngPath) plus the raw S3 key.
async function saveSlide(svg, folder, baseName) {
  const pngKey = `${folder}/${baseName}.png`;
  const pngBuffer = await sharp(Buffer.from(svg)).png().toBuffer();
  await s3PutBuffer(OUTPUT_BUCKET, pngKey, pngBuffer, 'image/png');
  return {
    pngPath: s3HttpsUrl(OUTPUT_BUCKET, pngKey),
    pngKey
  };
}

// ---------- the tool ----------
//
// Originally registered as an MCP tool on an McpServer over stdio. It's now
// a plain async function with the same input shape, called directly from
// the Lambda handler at the bottom of this file.

// ---------- SKILL-LIST CAROUSEL MODE ----------
  // A completely separate carousel style: light dot-grid "notebook" background,
  // catchy per-item vector icons, folded-corner cards, hand-drawn doodle accents
  // (sparkles/arrows), a fraction+segmented progress bar, and a comment-bubble
  // closing slide — all baked into the code. No background, logo, or color params —
  // topic alone drives everything. Fixed at exactly 6 total slides (hook + 4 grid
  // pages + closing) no matter how many items are requested.

  const SKILL_CARD_PALETTE = [
    { border: '#F4A15B', badge: '#F4A15B', tag: '#FBE4CF', tagText: '#B5651D' },
    { border: '#B18CE0', badge: '#B18CE0', tag: '#E9DEF7', tagText: '#6A3FA0' },
    { border: '#7FC79A', badge: '#7FC79A', tag: '#DDF2E3', tagText: '#2E7D4F' },
    { border: '#6FB3E0', badge: '#6FB3E0', tag: '#DCEEFA', tagText: '#2E6A99' },
    { border: '#E88FB0', badge: '#E88FB0', tag: '#FBE0EA', tagText: '#B23A63' },
    { border: '#E8CB5C', badge: '#E8CB5C', tag: '#FBF3D0', tagText: '#9C7F0E' },
    { border: '#5FC7C1', badge: '#5FC7C1', tag: '#DAF3F1', tagText: '#1F7B75' },
    { border: '#C97FE0', badge: '#C97FE0', tag: '#F1DEF7', tagText: '#8A2FA8' }
  ];

  const SKILL_INK = '#2B2A26';
  const SKILL_PAPER_BG = '#EFEDE7';
  const SKILL_GRID_LINE = '#DEDAD0';
  const SKILL_SCRIPT_FONT = "'Noto Sans', cursive";
  const SKILL_SANS_FONT = FONT;
  const SKILL_ORANGE = '#E8703A';

  // ---- Theme presets (theme param: '1' | '2' | '3' | '4') ----
  // Theme 1: "Design Prompts" style — soft white/lavender-to-peach gradient, glass cards, orange starburst badge
  // Theme 2: "Paid vs Free" style — near-black background, neon green/blue split, AI avatar
  // Theme 3: "Things to Install" style — cream background, floating rounded plugin cards, AI avatar
  // Theme 4: "50+ Skills" style — your existing notebook-paper look (SKILL_INK/SKILL_PAPER_BG/SKILL_ORANGE)
  const THEME_PRESETS = {
    '1': {
      kind: 'glass',
      bgTop: '#EAF0FB', bgMid: '#F3E9F5', bgBottom: '#FDEFE6',
      ink: '#151522',
      accent: '#FF7A3D', accentGradientFrom: '#FFB25C', accentGradientTo: '#FF5C1A',
      cardFill: 'rgba(255,255,255,0.55)', cardStroke: 'rgba(255,255,255,0.8)',
      cardPalette: SKILL_CARD_PALETTE
    },
    '2': {
      kind: 'dark_split',
      bg: '#0A0D12',
      ink: '#FFFFFF',
      neonGreen: '#39FF6A', neonBlue: '#39D6FF',
      cardFill: '#12161C', cardStroke: '#2A2F38',
      cardPalette: SKILL_CARD_PALETTE
    },
    '3': {
      kind: 'cream_cards',
      bg: '#EFEAE0',
      ink: '#1C1B18',
      accent: '#8B7FD1',
      cardPalette: SKILL_CARD_PALETTE
    },
    '4': {
      kind: 'notebook',
      bg: SKILL_PAPER_BG,
      ink: SKILL_INK,
      accent: SKILL_ORANGE,
      iconStyle: 'flat',
      cardPalette: SKILL_CARD_PALETTE
    }
  };

  function resolveThemePreset(theme) {
    return THEME_PRESETS[String(theme || '4')] || THEME_PRESETS['4'];
  }

  // ---- Style theming (from a user-supplied reference image, analyzed by
  // Claude in conversation and passed in as hex/number overrides) ----
  function hexToRgb(hex) {
    const clean = (hex || '').replace('#', '').trim();
    const full = clean.length === 3 ? clean.split('').map(c => c + c).join('') : clean;
    const n = parseInt(full, 16);
    if (isNaN(n) || full.length !== 6) return { r: 0, g: 0, b: 0 };
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  }

  function rgbToHex({ r, g, b }) {
    const clamp = v => Math.max(0, Math.min(255, Math.round(v)));
    return '#' + [r, g, b].map(v => clamp(v).toString(16).padStart(2, '0')).join('');
  }

  function mixColor(hexA, hexB, ratioOfB) {
    const a = hexToRgb(hexA), b = hexToRgb(hexB);
    return rgbToHex({
      r: a.r + (b.r - a.r) * ratioOfB,
      g: a.g + (b.g - a.g) * ratioOfB,
      b: a.b + (b.b - a.b) * ratioOfB
    });
  }

  // Given just a border/accent color (the one thing easy to read off a
  // reference image), derives a matching pastel tag background and a
  // readable dark tag text color — mirrors the relationship already present
  // in every hand-picked SKILL_CARD_PALETTE entry above.
  function deriveCardPaletteEntry(borderHex) {
    return {
      border: borderHex,
      badge: borderHex,
      tag: mixColor(borderHex, '#FFFFFF', 0.82),
      tagText: mixColor(borderHex, '#000000', 0.35)
    };
  }

  // ---- Reference-image style extraction (real Claude API call) ----
  // Given a local image file, asks Claude to look at it and return exactly
  // the fields buildSkillTheme() already knows how to consume — this is the
  // "analyze the reference image automatically" path, as opposed to a human
  // (or a Claude conversation) reading the image and typing the values in.
  const REFERENCE_IMAGE_STYLE_PROMPT = `You are analyzing a reference Instagram carousel image to extract its visual style so it can be recreated programmatically.

Look at the image and identify:
- The main accent/brand color (used for badges, buttons, CTA pills, banners) as a hex code.
- The main dark text/ink color (used for headlines and body text) as a hex code.
- The background/paper color as a hex code.
- Up to 8 distinct border/accent colors used across individual cards, in the order they appear (reading left to right, top to bottom), as hex codes. If fewer than 8 cards are visible, return only the ones you see — never invent extra ones.
- The approximate corner radius of the cards, in pixels, assuming the image is roughly 1080px wide (small ~8px, medium ~14px, large ~24px or more).
- The approximate border/stroke width of the cards in pixels (thin ~2px, medium ~3-4px, thick ~5px or more).
- The icon style used inside the cards: "flat" (simple flat vector icons, one or two solid colors, no shading) or "3d" (glossy, photorealistic, shaded/lit renders). If there are no icons at all, pick whichever style would fit the rest of the image's aesthetic best.

Return ONLY raw JSON, no markdown fences, no preamble, matching exactly this shape:
{
  "accentColor": "#RRGGBB",
  "inkColor": "#RRGGBB",
  "paperBackgroundColor": "#RRGGBB",
  "cardPalette": ["#RRGGBB", "..."],
  "cardCornerRadius": 14,
  "cardBorderWidth": 3,
  "iconStyle": "flat"
}`;

  function parseReferenceImageStyleResponse(messageText) {
    if (!messageText) throw new Error('No text content returned from the Claude API.');
    let cleaned = messageText.replace(/```json|```/g, '').trim();
    let parsed;
    try {
      parsed = JSON.parse(cleaned);
    } catch (e) {
      const firstBrace = cleaned.indexOf('{');
      const lastBrace = cleaned.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      } else {
        throw new Error(`Could not parse Claude's style analysis as JSON: ${e.message}\nRaw response: ${cleaned}`);
      }
    }
    // Loosely validate — any missing/malformed field just falls back to
    // buildSkillTheme's own defaults for that field, so a partially-useful
    // analysis still improves the result instead of being discarded entirely.
    return {
      accentColor: typeof parsed.accentColor === 'string' ? parsed.accentColor : undefined,
      inkColor: typeof parsed.inkColor === 'string' ? parsed.inkColor : undefined,
      paperBackgroundColor: typeof parsed.paperBackgroundColor === 'string' ? parsed.paperBackgroundColor : undefined,
      cardPalette: Array.isArray(parsed.cardPalette) ? parsed.cardPalette.filter(c => typeof c === 'string').slice(0, 8) : undefined,
      cardCornerRadius: typeof parsed.cardCornerRadius === 'number' ? parsed.cardCornerRadius : undefined,
      cardBorderWidth: typeof parsed.cardBorderWidth === 'number' ? parsed.cardBorderWidth : undefined,
      iconStyle: parsed.iconStyle === 'flat' || parsed.iconStyle === '3d' ? parsed.iconStyle : undefined
    };
  }

  async function analyzeReferenceImageStyle(imagePath, apiKey) {
    if (!apiKey) {
      throw new Error('No Claude API key was provided (pass claudeApiKey, or set ANTHROPIC_API_KEY).');
    }
    if (!(await imageRefExists(imagePath))) {
      throw new Error(`referenceImagePath was given but no file exists at: ${imagePath}`);
    }
    const dataUri = await resolveImageRef(imagePath);
    const mediaType = dataUri.slice(5, dataUri.indexOf(';'));
    const base64 = dataUri.slice(dataUri.indexOf(',') + 1);

    const model = 'claude-sonnet-5';
    let response;
    try {
      response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model,
          max_tokens: 1000,
          messages: [{
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } },
              { type: 'text', text: REFERENCE_IMAGE_STYLE_PROMPT }
            ]
          }]
        })
      });
    } catch (networkErr) {
      throw new Error(`Network error calling the Claude API: ${networkErr.message}`);
    }

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Claude API error (${response.status}): ${errText}`);
    }

    const data = await response.json();
    const textBlock = (data.content || []).find(b => b.type === 'text');
    return parseReferenceImageStyleResponse(textBlock?.text);
  }

  // Merges any style values extracted from a reference image with the
  // existing defaults — only used by the list-mode builders below; the
  // pros/cons builders are untouched and keep using their own fixed colors.
  function buildSkillTheme(opts) {
    opts = opts || {};
    const cardPalette = (Array.isArray(opts.cardPalette) && opts.cardPalette.length)
      ? opts.cardPalette.map(deriveCardPaletteEntry)
      : SKILL_CARD_PALETTE;
    const paperBg = opts.paperBackgroundColor || SKILL_PAPER_BG;
    return {
      ink: opts.inkColor || SKILL_INK,
      orange: opts.accentColor || SKILL_ORANGE,
      paperBg,
      gridLine: opts.paperBackgroundColor ? mixColor(paperBg, '#000000', 0.09) : SKILL_GRID_LINE,
      cardPalette,
      cardRadius: (typeof opts.cardCornerRadius === 'number' && opts.cardCornerRadius >= 0) ? opts.cardCornerRadius : 14,
      cardBorderWidth: (typeof opts.cardBorderWidth === 'number' && opts.cardBorderWidth > 0) ? opts.cardBorderWidth : 3,
      iconStyle: opts.iconStyle === 'flat' ? 'flat' : '3d'
    };
  }

  // Fixed regardless of totalSkills: exactly 4 grid pages -> 6 slides total.
  const SKILL_ITEMS_PER_PAGE = 8;
  const SKILL_MIN_ITEMS = 8;
  const SKILL_MAX_ITEMS = 48; // hard ceiling — keeps the carousel from growing unbounded

  function buildSkillCopySystemPrompt(targetItemCount) {
    const targetItemCountInstruction = targetItemCount
      ? `You MUST return EXACTLY ${targetItemCount} items — not fewer, not more. This topic needs to fill a fixed number of slides, so the exact count matters more than usual here. If you can't immediately think of ${targetItemCount} flagship items, broaden your search: include secondary features, lesser-known-but-real tools within the same product family, related sub-tools, or smaller-but-genuine entries — anything real and verifiably true is acceptable filler, but NEVER invent a fictional tool/feature/name that doesn't actually exist. Use web search as needed to find enough real items to reach exactly ${targetItemCount}.`
      : `Decide how many items this topic genuinely supports. Do NOT default to a large round number — count how many real, distinct, high-quality items actually exist for this specific topic. Your count MUST be a multiple of ${SKILL_ITEMS_PER_PAGE} (so it fills whole card-grid pages), somewhere between ${SKILL_MIN_ITEMS} and ${SKILL_MAX_ITEMS}. If the topic only genuinely supports a small set, use the smaller end rather than padding with weak or repetitive filler.`;

    return `You are a social media copywriter for an Instagram carousel account about AI and tech.

STEP 1 — Read the topic carefully and decide what KIND of list it is asking for. Common kinds:
- A comparison of named tools/products/services (e.g. "Free vs Paid AI Tools", "ChatGPT vs Claude vs Gemini") -> each item MUST be a real, specific, named tool/product (e.g. "ChatGPT", "Midjourney", "Notion AI", "Grammarly", "Canva Magic Studio") — never a generic task category like "Image Creation" or "Email Drafts".
- A list of features/capabilities/skills for ONE specific product (e.g. "Claude Skills", "ChatGPT Features") -> each item is a real, specific feature or skill name of THAT product.
- A ranked list of things (e.g. "Top 20 AI Startups", "Best Productivity Apps 2026") -> each item is one specific real entry from that ranking (a real company, app, or product name).
- A list of tips/steps/facts (e.g. "AI Prompting Tips", "History of AI Milestones") -> each item is one specific concrete tip, step, or fact.
Always prefer real, specific, concrete, nameable things over generic category labels. If the topic names or implies a comparison between multiple tools/products, your items must be drawn from real, well-known tools in that space (use web search to confirm exact current names) — do NOT invent generic "task" buckets as a substitute for actually naming the tools.

STEP 2 — Decide how many items to return.
${targetItemCountInstruction}

STEP 3 — Return ONLY raw JSON, no markdown fences, no preamble, matching exactly this shape:
{
  "hook_count_label": "the exact item count you chose, followed by '+', e.g. '16+' if you chose 16 items",
  "hook_title": "1-2 words, e.g. Claude Skills",
  "hook_cta": "short all-caps call to action, max 6 words, e.g. EVERY CLAUDE USER NEEDS",
  "items": [
    {"title": "max 3 words - the SPECIFIC real name (tool, feature, tip, ranked entry) per STEP 1, never a generic bucket", "tag": "max 2 words category label", "icon_keyword": "ONE lowercase English word describing what this item visually represents (e.g. code, chat, brain, video, music, chart, search, book, palette, image, heart, mail, people, rocket, gear, globe, camera, lightning, shield, star) — pick the single closest concrete noun, used to choose an icon", "description": "max 16 words, punchy, concrete, specific to THIS item - e.g. for a free-vs-paid tools topic, state what's free vs what requires payment for that specific tool"}
  ],
  "closing_keyword": "ONE short all-caps word people comment to get the list, e.g. SKILLS, TOOLS, LIST",
  "closing_count_label": "the same item count you chose, as a plain number string, e.g. '16'"
}
"items" must contain exactly the count decided in STEP 2. Every item's "title" must be DIFFERENT from every other item — never repeat the same tool/feature/entry twice.
Each item's "tag" is a short category label (e.g. "Writing", "Image", "Coding", "Free Tier", "Paid Only") — vary these naturally across items, don't repeat the same tag more than 3-4 times total.
Each "description" must be a genuinely distinct, concrete, specific fact or capability — never generic filler like "helps you work faster" or "improves productivity".
CRITICAL — factual accuracy: only name real tools/products/features you are genuinely confident exist and are named correctly, and only state pricing/capability facts you're confident are true. If unsure of an exact real name or fact, use web search to confirm it rather than guessing or inventing one.`;
  }

  // Combines the two existing shape-specific prompts under one layout decision
  // made by the model itself — this replaces topic-string keyword matching
  // entirely. Adding a third layout later just means adding its own prompt
  // block and validator here, never adding more string-matching conditions.
  function buildUnifiedCopySystemPrompt(targetItemCount) {
    const listShapePrompt = buildSkillCopySystemPrompt(targetItemCount).replace(
      '"hook_count_label": "the exact item count you chose, followed by \'+\', e.g. \'16+\' if you chose 16 items",',
      '"layout_type": "list",\n  "hook_count_label": "the exact item count you chose, followed by \'+\', e.g. \'16+\' if you chose 16 items",'
    );
    const prosConsShapePrompt = PROS_CONS_COPY_SYSTEM_PROMPT.replace(
      '"subject": "the specific real thing being evaluated, 1-4 words, e.g. \'Claude\' or \'Remote Work\'",',
      '"layout_type": "pros_cons",\n  "subject": "the specific real thing being evaluated, 1-4 words, e.g. \'Claude\' or \'Remote Work\'",'
    );

    return `You are a social media copywriter for an Instagram carousel account about AI and tech.

STEP 0 — Decide the "layout_type" for this topic before writing anything else:
- Use "pros_cons" ONLY if the topic is a two-sided evaluation of ONE specific subject (e.g. "Claude pros and cons", "advantages and disadvantages of remote work", "benefits and drawbacks of X", "strengths and weaknesses of Y").
- Otherwise use "list" — this is the default for tool/product comparisons, feature lists, ranked lists, tips/steps/facts lists, news roundups, and anything else that's naturally a set of many distinct items.

If layout_type is "list", follow these instructions and return exactly this shape:
${listShapePrompt}

If layout_type is "pros_cons", follow these instructions instead and return exactly this shape:
${prosConsShapePrompt}

Return ONLY the one JSON object matching whichever layout_type you chose — never both, never markdown fences, no preamble.`;
  }

  // Shared dispatch: given raw model text output (JSON, possibly with a
  // layout_type field), figures out which layout it is and runs it through
  // the matching validator. Used by both the Gemini and Claude content paths
  // so the parsing/validation logic only lives in one place.
  function dispatchUnifiedCopyText(textPart, targetItemCount) {
    const cleanedForPeek = textPart.replace(/```json|```/g, '').trim();
    let peek;
    try {
      peek = JSON.parse(cleanedForPeek);
    } catch (e) {
      const firstBrace = cleanedForPeek.indexOf('{');
      const lastBrace = cleanedForPeek.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        peek = JSON.parse(cleanedForPeek.slice(firstBrace, lastBrace + 1));
      } else {
        throw new Error(`Could not parse AI response as JSON: ${e.message}\nRaw response: ${textPart}`);
      }
    }

    if (peek.layout_type === 'pros_cons') {
      return { layoutType: 'pros_cons', data: parseAndValidateProsConsCopy(textPart) };
    }
    return { layoutType: 'list', data: parseAndValidateSkillCopy(textPart, targetItemCount) };
  }

  // Makes one Gemini call that both classifies the topic's layout_type,
  // decides how many items the topic genuinely supports (or hits an exact
  // targetItemCount if one is given), and writes the matching content, then
  // dispatches to whichever existing validator matches.
  async function generateUnifiedCarouselCopy(topic, apiKey, targetItemCount) {
    const model = 'gemini-flash-latest';
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: buildUnifiedCopySystemPrompt(targetItemCount) + WEB_SEARCH_ACCURACY_NOTE }] },
        contents: [{ role: 'user', parts: [{ text: `Topic: ${topic}` }] }],
        tools: [{ google_search: {} }]
      })
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Gemini API error (${response.status}): ${errText}`);
    }
    const data = await response.json();
    const parts = data.candidates?.[0]?.content?.parts || [];
    const textPart = parts.map(p => p.text || '').join('');
    return dispatchUnifiedCopyText(textPart, targetItemCount);
  }

  // Same content-generation job as generateUnifiedCarouselCopy above, but via
  // the Claude API (claudeApiKey / ANTHROPIC_API_KEY) instead of Gemini — so
  // whichever ONE of the two keys is supplied is enough to write the copy.
  // Uses Claude's built-in web_search tool for the same fact-grounding Gemini
  // gets via Google Search. NOTE: this covers CONTENT only — Claude has no
  // image-generation endpoint, so it can't be used for the hook card icons;
  // those are now always rendered as guaranteed built-in flat vector icons
  // regardless of which provider (or neither) is used for content.
  async function generateUnifiedCarouselCopyClaude(topic, apiKey, targetItemCount) {
    const model = 'claude-sonnet-5';
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model,
        max_tokens: 4000,
        system: buildUnifiedCopySystemPrompt(targetItemCount) + WEB_SEARCH_ACCURACY_NOTE,
        tools: [{ type: 'web_search_20250305', name: 'web_search' }],
        messages: [{ role: 'user', content: `Topic: ${topic}` }]
      })
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Claude API error (${response.status}): ${errText}`);
    }
    const data = await response.json();
    const textPart = (data.content || []).filter(b => b.type === 'text').map(b => b.text || '').join('');
    return dispatchUnifiedCopyText(textPart, targetItemCount);
  }

  function parseAndValidateSkillCopy(messageText, targetItemCount) {
    if (!messageText) throw new Error('No text content returned from the API.');
    let cleaned = messageText.replace(/```json|```/g, '').trim();
    let parsed;
    try {
      parsed = JSON.parse(cleaned);
    } catch (e) {
      const firstBrace = cleaned.indexOf('{');
      const lastBrace = cleaned.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        const extracted = cleaned.slice(firstBrace, lastBrace + 1);
        parsed = JSON.parse(extracted);
        cleaned = extracted;
      } else {
        throw new Error(`Could not parse AI response as JSON: ${e.message}\nRaw response: ${cleaned}`);
      }
    }
    if (!parsed.hook_title || !Array.isArray(parsed.items) || !parsed.closing_keyword) {
      throw new Error(`AI response was missing required fields.\nRaw response: ${cleaned}`);
    }
    if (parsed.items.length < SKILL_MIN_ITEMS) {
      throw new Error(`AI returned only ${parsed.items.length} items, need at least ${SKILL_MIN_ITEMS}.\nRaw response: ${cleaned}`);
    }
    let itemCount;
    if (targetItemCount) {
      // An exact target was requested (so the carousel hits a specific slide
      // count) — trim down to it if the model overshot; if it undershot,
      // keep what real items we got rather than inventing fake ones (the
      // handler recomputes the actual page/slide count from this length).
      itemCount = Math.min(targetItemCount, parsed.items.length);
    } else {
      // No exact target — round DOWN to the nearest full page rather than
      // padding, so every item stays genuinely AI-written.
      const clampedCount = Math.min(SKILL_MAX_ITEMS, Math.floor(parsed.items.length / SKILL_ITEMS_PER_PAGE) * SKILL_ITEMS_PER_PAGE);
      itemCount = Math.max(SKILL_MIN_ITEMS, clampedCount);
    }
    if (parsed.items.length > itemCount) parsed.items = parsed.items.slice(0, itemCount);
    if (!parsed.hook_count_label) parsed.hook_count_label = `${parsed.items.length}+`;
    if (!parsed.hook_cta) parsed.hook_cta = 'SAVE THIS FOR LATER';
    if (!parsed.closing_count_label) parsed.closing_count_label = String(parsed.items.length);
    parsed.hook_title = stripCitations(parsed.hook_title);
    parsed.hook_cta = stripCitations(parsed.hook_cta);
    parsed.closing_keyword = stripCitations(parsed.closing_keyword).toUpperCase();
    parsed.items = parsed.items.map(it => ({
      title: stripCitations(it.title || 'Untitled'),
      tag: stripCitations(it.tag || 'General'),
      iconKeyword: (it.icon_keyword || '').toLowerCase().trim(),
      description: stripCitations(it.description || '')
    }));
    return parsed;
  }

  function placeholderSkillCopy(topic, itemCount) {
    const count = itemCount || 16;
    const items = Array.from({ length: count }, (_, i) => ({
      title: `${topic} #${i + 1}`,
      tag: 'General',
      iconKeyword: '',
      description: `[Add a description for item ${i + 1} here]`
    }));
    return {
      hook_count_label: `${count}+`,
      hook_title: topic,
      hook_cta: 'EVERY USER NEEDS THIS',
      items,
      closing_keyword: 'LIST',
      closing_count_label: String(count)
    };
  }

  // NOTE: hook-card icons used to be generated per-item via Gemini's image
  // model here, but that made icons fail to show up reliably (network/model
  // issues, or icons rendering too subtly at small size). Icons are now
  // always the guaranteed built-in flat vector set drawn directly in
  // buildSkillHookSlide — no AI image call, no API key, and no failure mode.

  // ---- Small vector icon library (line-art, ~40x40 box, keyword-matched) ----
  // Each function draws into a 0,0 - 40,40 local box using `stroke` only — the
  // caller wraps it in a <g> and colors it via the palette, so one shape works
  // for every card color without redefining per-color icons.
  const SKILL_ICONS = {
    code: () => `<path d="M13 11 L5 20 L13 29 M27 11 L35 20 L27 29" stroke-linecap="round" stroke-linejoin="round"/>`,
    chat: () => `<path d="M6 10 h28 v16 h-16 l-6 6 v-6 h-6 z" stroke-linejoin="round"/>`,
    brain: () => `<path d="M20 8 C13 8 9 13 10 18 C7 19 7 25 11 26 C11 30 16 33 20 31 C24 33 29 30 29 26 C33 25 33 19 30 18 C31 13 27 8 20 8 Z M20 8 V31" stroke-linejoin="round"/>`,
    video: () => `<rect x="6" y="11" width="20" height="18" rx="3"/><path d="M26 17 L35 12 V28 L26 23" stroke-linejoin="round"/>`,
    refresh: () => `<path d="M31 12 A13 13 0 1 0 33 20" stroke-linecap="round"/><path d="M31 6 V13 H24" stroke-linecap="round" stroke-linejoin="round"/>`,
    mic: () => `<rect x="15" y="6" width="10" height="18" rx="5"/><path d="M9 19 a11 11 0 0 0 22 0 M20 30 v6 M14 36 h12" stroke-linecap="round"/>`,
    film: () => `<rect x="5" y="9" width="30" height="22" rx="2"/><path d="M13 9 v22 M27 9 v22"/><path d="M17 16 l8 4 l-8 4 z" fill="currentColor" stroke="none"/>`,
    chart: () => `<path d="M7 33 V20 M16 33 V13 M25 33 V22 M34 33 V8" stroke-linecap="round"/><path d="M4 33 H36" stroke-linecap="round"/>`,
    hook: () => `<path d="M15 8 v14 a6 6 0 0 0 12 0 v-4" stroke-linecap="round"/><circle cx="15" cy="8" r="3"/>`,
    feather: () => `<path d="M32 6 C18 8 8 18 6 32 C20 30 30 20 32 6 Z M6 32 L18 20" stroke-linejoin="round" stroke-linecap="round"/>`,
    book: () => `<path d="M6 9 C10 6 16 6 20 9 C24 6 30 6 34 9 V31 C30 28 24 28 20 31 C16 28 10 28 6 31 Z M20 9 V31" stroke-linejoin="round"/>`,
    palette: () => `<path d="M20 6 C10 6 4 14 4 21 C4 27 9 29 13 27 C15 26 18 27 18 30 C18 33 21 34 24 33 C33 30 36 22 36 18 C36 10 29 6 20 6 Z" stroke-linejoin="round"/><circle cx="13" cy="16" r="2" fill="currentColor" stroke="none"/><circle cx="22" cy="12" r="2" fill="currentColor" stroke="none"/><circle cx="29" cy="18" r="2" fill="currentColor" stroke="none"/>`,
    image: () => `<rect x="5" y="8" width="30" height="24" rx="3"/><circle cx="14" cy="17" r="3"/><path d="M8 29 L16 21 L22 27 L29 18 L35 25" stroke-linejoin="round" stroke-linecap="round"/>`,
    heart: () => `<path d="M20 33 C7 24 6 15 12 11 C16 8.5 20 11 20 15 C20 11 24 8.5 28 11 C34 15 33 24 20 33 Z" stroke-linejoin="round"/>`,
    mail: () => `<rect x="5" y="9" width="30" height="22" rx="3"/><path d="M6 11 L20 23 L34 11" stroke-linejoin="round"/>`,
    people: () => `<circle cx="14" cy="14" r="5"/><circle cx="27" cy="16" r="4"/><path d="M5 34 C5 26 9 22 14 22 C19 22 23 26 23 34 M23 33 C23 27 26 24 30 24 C34 24 36 28 36 33" stroke-linecap="round"/>`,
    rocket: () => `<path d="M20 6 C27 10 29 20 26 27 L20 33 L14 27 C11 20 13 10 20 6 Z" stroke-linejoin="round"/><circle cx="20" cy="17" r="3"/><path d="M14 27 L9 32 M26 27 L31 32" stroke-linecap="round"/>`,
    gear: () => `<circle cx="20" cy="20" r="7"/><path d="M20 5 V10 M20 30 V35 M35 20 H30 M10 20 H5 M30.6 9.4 L27 13 M13 27 L9.4 30.6 M30.6 30.6 L27 27 M13 13 L9.4 9.4" stroke-linecap="round"/>`,
    globe: () => `<circle cx="20" cy="20" r="14"/><path d="M6 20 H34 M20 6 C25 12 25 28 20 34 C15 28 15 12 20 6 Z" stroke-linejoin="round"/>`,
    camera: () => `<rect x="5" y="12" width="30" height="20" rx="3"/><path d="M14 12 L17 7 H23 L26 12" stroke-linejoin="round"/><circle cx="20" cy="22" r="6"/>`,
    lightning: () => `<path d="M22 6 L10 22 H18 L16 34 L30 16 H22 Z" stroke-linejoin="round"/>`,
    shield: () => `<path d="M20 5 L34 11 V19 C34 28 28 33 20 35 C12 33 6 28 6 19 V11 Z" stroke-linejoin="round"/><path d="M14 20 L18 24 L27 14" stroke-linecap="round" stroke-linejoin="round"/>`,
    star: () => `<path d="M20 5 L24 16 L36 16 L26 23 L30 34 L20 27 L10 34 L14 23 L4 16 L16 16 Z" stroke-linejoin="round"/>`,
    search: () => `<circle cx="17" cy="17" r="11"/><path d="M25 25 L35 35" stroke-linecap="round"/>`,
    folder: () => `<path d="M5 12 V32 H35 V15 H19 L15 12 Z" stroke-linejoin="round"/>`,
    target: () => `<circle cx="20" cy="20" r="14"/><circle cx="20" cy="20" r="8"/><circle cx="20" cy="20" r="2" fill="currentColor" stroke="none"/>`,
    dna: () => `<path d="M12 6 C12 16 28 24 28 34 M28 6 C28 16 12 24 12 34" stroke-linecap="round"/><path d="M14 12 H26 M13 20 H27 M14 28 H26" stroke-linecap="round"/>`,
    sparkle: () => `<path d="M20 4 L23 17 L36 20 L23 23 L20 36 L17 23 L4 20 L17 17 Z" stroke-linejoin="round"/>`
  };

  const SKILL_ICON_KEYWORD_ALIASES = {
    coding: 'code', developer: 'code', software: 'gear', engineering: 'gear', api: 'code',
    social: 'chat', message: 'chat', messaging: 'chat', comment: 'chat',
    thinking: 'brain', creativity: 'brain', idea: 'brain', knowledge: 'brain', research: 'search',
    motion: 'video', animation: 'video', media: 'video',
    audio: 'mic', voice: 'mic', sound: 'mic', song: 'mic',
    clip: 'film', reel: 'film', movie: 'film',
    analytics: 'chart', growth: 'chart', data: 'chart', stats: 'chart',
    copywriting: 'hook', headline: 'hook',
    writing: 'feather', text: 'feather', prose: 'feather',
    reading: 'book', document: 'book', notes: 'book',
    design: 'palette', color: 'palette', art: 'palette',
    photo: 'image', picture: 'image', visual: 'image', thumbnail: 'image',
    health: 'heart', wellness: 'heart', love: 'heart',
    email: 'mail', newsletter: 'mail',
    team: 'people', customer: 'people', community: 'people', interview: 'people',
    launch: 'rocket', speed: 'rocket', fast: 'rocket',
    automation: 'gear', settings: 'gear', system: 'gear',
    web: 'globe', browser: 'globe', international: 'globe', translation: 'globe',
    photography: 'camera', vision: 'camera',
    power: 'lightning', energy: 'lightning', ai: 'sparkle',
    security: 'shield', privacy: 'shield', safety: 'shield',
    quality: 'star', premium: 'star', best: 'star',
    files: 'folder', repository: 'folder', repo: 'folder',
    ads: 'target', marketing: 'target', competitive: 'target',
    bio: 'dna', biology: 'dna', genetics: 'dna'
  };

  // Picks an icon for a card: 1) exact keyword the AI gave us, 2) a keyword alias
  // lookup, 3) a plain substring match against the tag/title, 4) the default sparkle.
  function skillPickIconKey(iconKeyword, tag, title) {
    const kw = (iconKeyword || '').toLowerCase().trim();
    if (kw && SKILL_ICONS[kw]) return kw;
    if (kw && SKILL_ICON_KEYWORD_ALIASES[kw]) return SKILL_ICON_KEYWORD_ALIASES[kw];
    const haystack = `${tag || ''} ${title || ''}`.toLowerCase();
    for (const key of Object.keys(SKILL_ICONS)) {
      if (haystack.includes(key)) return key;
    }
    for (const alias of Object.keys(SKILL_ICON_KEYWORD_ALIASES)) {
      if (haystack.includes(alias)) return SKILL_ICON_KEYWORD_ALIASES[alias];
    }
    return 'sparkle';
  }

  // Renders the chosen icon centered at (cx, cy) inside a soft-tint rounded square
  // of the given palette color.
  function skillCardIconSvg(iconKey, cx, cy, boxSize, palette) {
    const drawFn = SKILL_ICONS[iconKey] || SKILL_ICONS.sparkle;
    const glyphScale = (boxSize * 0.62) / 40;
    const glyphOffset = (boxSize - 40 * glyphScale) / 2;
    return `
      <rect x="${cx - boxSize / 2}" y="${cy - boxSize / 2}" width="${boxSize}" height="${boxSize}" rx="${boxSize * 0.28}" fill="${palette.tag}"/>
      <g transform="translate(${cx - boxSize / 2 + glyphOffset}, ${cy - boxSize / 2 + glyphOffset}) scale(${glyphScale})" fill="none" stroke="${palette.tagText}" stroke-width="2.6">
        ${drawFn()}
      </g>`;
  }

  function skillPaperDefs(theme) {
    const gridLine = (theme && theme.gridLine) || SKILL_GRID_LINE;
    return `
    <pattern id="skillDotGrid" width="34" height="34" patternUnits="userSpaceOnUse">
      <circle cx="2" cy="2" r="1.4" fill="${gridLine}"/>
    </pattern>`;
  }

  function skillPaperBackground(canvasW, canvasH, theme) {
    const paperBg = (theme && theme.paperBg) || SKILL_PAPER_BG;
    return `
    <rect x="0" y="0" width="${canvasW}" height="${canvasH}" fill="${paperBg}"/>
    <rect x="0" y="0" width="${canvasW}" height="${canvasH}" fill="url(#skillDotGrid)"/>`;
  }

  function skillBookmarkIcon(x, y, size, color) {
    const w = size, h = size * 1.3;
    return `<path d="M ${x} ${y} L ${x + w} ${y} L ${x + w} ${y + h} L ${x + w / 2} ${y + h * 0.75} L ${x} ${y + h} Z" fill="${color}"/>`;
  }

  // ---- Hand-drawn doodle accents: sparkle stars, exclamation dashes, curved arrow ----
  function skillSparkleDoodle(cx, cy, size, color) {
    return `<path d="M ${cx} ${cy - size} L ${cx + size * 0.18} ${cy - size * 0.18} L ${cx + size} ${cy} L ${cx + size * 0.18} ${cy + size * 0.18} L ${cx} ${cy + size} L ${cx - size * 0.18} ${cy + size * 0.18} L ${cx - size} ${cy} L ${cx - size * 0.18} ${cy - size * 0.18} Z" fill="${color}"/>`;
  }

  function skillExclamationDoodle(x, y, size, rotate, color) {
    return `<g transform="rotate(${rotate}, ${x}, ${y})">
      <path d="M ${x} ${y} L ${x + size} ${y - size * 0.3}" stroke="${color}" stroke-width="4" stroke-linecap="round"/>
      <path d="M ${x - size * 0.3} ${y + size * 0.4} L ${x + size * 0.5} ${y + size * 0.1}" stroke="${color}" stroke-width="4" stroke-linecap="round"/>
    </g>`;
  }

  function skillCurvedArrowDoodle(x, y, size, color) {
    return `<path d="M ${x} ${y} C ${x - size * 0.6} ${y + size * 0.2} ${x - size * 0.6} ${y + size} ${x} ${y + size * 1.1}" stroke="${color}" stroke-width="4" fill="none" stroke-linecap="round"/>
      <polygon points="${x - size * 0.15},${y + size * 0.85} ${x + size * 0.15},${y + size * 1.05} ${x - size * 0.2},${y + size * 1.25}" fill="${color}"/>`;
  }

  // ---- Fraction badge + segmented progress bar (replaces the old plain dots) ----
  function skillProgressBar(canvasW, canvasH, totalPages, currentPage, theme) {
    const ink = (theme && theme.ink) || SKILL_INK;
    const orange = (theme && theme.orange) || SKILL_ORANGE;
    const badgeW = 90, badgeH = 44;
    const badgeX = 55, badgeY = canvasH - 66;
    const barX = badgeX + badgeW + 16;
    const barRight = canvasW - 55;
    const barW = barRight - barX;
    const barH = 44;
    const segGap = 5;
    const segW = (barW - segGap * (totalPages - 1)) / totalPages;

    let segments = '';
    for (let i = 0; i < totalPages; i++) {
      const sx = barX + i * (segW + segGap);
      const filled = i <= currentPage;
      segments += `<rect x="${sx}" y="${badgeY}" width="${segW}" height="${barH}" rx="${barH / 2}" fill="${filled ? orange : '#E4E0D5'}"/>`;
    }

    return `
      <rect x="${badgeX}" y="${badgeY}" width="${badgeW}" height="${badgeH}" rx="${badgeH / 2}" fill="${ink}"/>
      <text x="${badgeX + badgeW / 2}" y="${badgeY + badgeH / 2 + 8}" font-size="22" font-weight="800" font-family="${SKILL_SANS_FONT}" fill="#FFFFFF" text-anchor="middle">${currentPage + 1}/${totalPages}</text>
      ${segments}`;
  }

  // ---------------------------------------------------------------------
  // HOOK SLIDE — matches the reference layout:
  //   small bookmark ribbon accent (top-left, no wording)
  //   handle (top-right)
  //   orange icon badge + bordered count pill ("N+")
  //   small hand-drawn squiggle doodle near the title
  //   big bold title (1-2 words)
  //   orange CTA banner pill directly under the title
  //   sparkle + curved-arrow doodles
  //   4x2 grid of catchy, slightly-tilted cards with a drop shadow, a solid-
  //     color icon square (white glyph), title, and colored underline
  //   fraction badge + segmented progress bar (bottom)
  // NOTE: the old "SWIPE TO SEE ALL N" pill and the "Save This Right Now"
  // wording have both been removed per request; only the small bookmark
  // ribbon icon remains as a corner accent.
  // ---------------------------------------------------------------------
  function buildSkillHookSlide(hookCountLabel, hookTitle, hookCta, sampleItems, handle, totalItemCount, totalPages, theme) {
    const t = theme || buildSkillTheme();

    // ---- Handle (top-right) — bookmark ribbon removed per request ----
    const headerRowCenterY = 55;
    const handleSvg = handle
      ? `<text x="${CANVAS_W - 55}" y="${headerRowCenterY + 8}" font-size="24" font-weight="700" font-family="${SKILL_SANS_FONT}" fill="${t.ink}" text-anchor="end">${escapeXml(handle)}</text>`
      : '';

    // ---- Badge icon (orange rounded square + sparkle) + bordered count pill ----
    const badgeIconSize = 100;
    const badgeIconX = 55;
    const badgeIconY = 55;

    const sparklePath = SKILL_ICONS.sparkle();
    const badgeIconSvg = `
      <rect x="${badgeIconX}" y="${badgeIconY}" width="${badgeIconSize}" height="${badgeIconSize}" rx="26" fill="${t.orange}"/>
      <g transform="translate(${badgeIconX + badgeIconSize * 0.19}, ${badgeIconY + badgeIconSize * 0.19}) scale(${(badgeIconSize * 0.62) / 40})" fill="#FFFFFF" stroke="none">
        ${sparklePath}
      </g>`;

    const countPillW = 190;
    const countPillH = 100;
    const countPillX = badgeIconX + badgeIconSize + 20;
    const countPillY = badgeIconY;

    const countPillSvg = `
      <rect x="${countPillX}" y="${countPillY}" width="${countPillW}" height="${countPillH}" rx="${countPillH / 2}" fill="none" stroke="${t.ink}" stroke-width="4"/>
      <text x="${countPillX + countPillW / 2}" y="${countPillY + countPillH / 2 + 18}" font-size="52" font-weight="900" font-family="${SKILL_SANS_FONT}" fill="${t.ink}" text-anchor="middle">${escapeXml(hookCountLabel)}</text>`;

    // ---- Title ----
    const titleY = badgeIconY + badgeIconSize + 78;
    const titleLines = wrapText(hookTitle, 13);
    const titleLineHeight = 80;
    let titleSvg = '';
    titleLines.forEach((line, i) => {
      titleSvg += `<text x="55" y="${titleY + i * titleLineHeight}" font-size="76" font-weight="900" font-family="${SKILL_SANS_FONT}" fill="${t.ink}" text-anchor="start">${escapeXml(line)}</text>\n`;
    });
    const titleBottom = titleY + (titleLines.length - 1) * titleLineHeight + 30;

    // ---- Colored CTA banner strip right under the title ----
    const bannerText = hookCta.toUpperCase();
    const bannerPillH = 58;
    const bannerPillW = Math.min(CANVAS_W - 110, 60 + bannerText.length * 18);
    const bannerY = titleBottom;
    const bannerSvg = `
      <rect x="55" y="${bannerY}" width="${bannerPillW}" height="${bannerPillH}" rx="${bannerPillH / 2}" fill="${t.orange}"/>
      <text x="${55 + bannerPillW / 2}" y="${bannerY + bannerPillH / 2 + 8}" font-size="24" font-weight="800" font-family="${SKILL_SANS_FONT}" fill="#FFFFFF" text-anchor="middle">${escapeXml(bannerText)}</text>`;
    const bannerBottom = bannerY + bannerPillH;

    // Remaining doodle accents (sparkles + curved arrow) — the small squiggle
    // scribble near the title has been removed per request.
    const doodlesSvg = `
      ${skillSparkleDoodle(CANVAS_W - 60, bannerBottom + 30, 12, t.orange)}
      ${skillSparkleDoodle(45, bannerBottom + 60, 9, '#B18CE0')}
      ${skillCurvedArrowDoodle(CANVAS_W - 100, bannerBottom + 55, 40, t.ink)}`;

    // ---- 4x2 grid of preview cards — every sample fully visible (not
    // overlapping), each with its own generated icon, title, and a small
    // colored underline accent. ----
    const usedSamples = (sampleItems && sampleItems.length ? sampleItems : []).slice(0, 8);
    const cols = Math.min(4, usedSamples.length) || 4;
    const rows = Math.max(1, Math.ceil(usedSamples.length / cols));
    const gridMargin = 50;
    const colGap = 16;
    const rowGap = 32;
    const cardW = (CANVAS_W - gridMargin * 2 - colGap * (cols - 1)) / cols;
    const cardH = 300;
    const gridTop = bannerBottom + 95;

    // A tiny alternating tilt per card (like a loosely fanned stack of real
    // cards) plus a soft drop shadow — this, plus the solid vivid icon
    // squares below, is what makes the grid read as "catchy" like the
    // reference instead of a flat, uniform table.
    const cardRotations = [-2, 2, -1.5, 2.5, 2, -2.5, 1.5, -2];

    let gridSvg = '';
    usedSamples.forEach((item, i) => {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const x = gridMargin + col * (cardW + colGap);
      const y = gridTop + row * (cardH + rowGap);
      const palette = t.cardPalette[i % t.cardPalette.length];
      const rotate = cardRotations[i % cardRotations.length];
      const cx = x + cardW / 2, cy = y + cardH / 2;
      const foldSize = 20;

      // Neutral paper-fold corner (a real dog-ear, not tinted to the card's
      // own color) — matches the reference's folded-page look.
      const foldSvg = `<path d="M ${x + cardW - foldSize} ${y} L ${x + cardW} ${y} L ${x + cardW} ${y + foldSize} Z" fill="#E7E3D8"/>
        <path d="M ${x + cardW - foldSize} ${y} L ${x + cardW} ${y + foldSize}" stroke="${palette.border}" stroke-width="1.5" opacity="0.6"/>`;

      const iconBoxSize = 70;
      const iconX = x + (cardW - iconBoxSize) / 2;

      const cardTitleLines = wrapText(item.title, Math.round((cardW - 28) / 9.5)).slice(0, 2);
      const titleLineHeight = 25;
      const underlineGap = 16;
      const iconToTitleGap = 26;
      const contentBlockHeight = iconBoxSize + iconToTitleGap + cardTitleLines.length * titleLineHeight + underlineGap + 5;
      const blockTopY = y + (cardH - contentBlockHeight) / 2;

      const iconY = blockTopY;
      // Solid vivid icon square (the card's own border color) with a WHITE
      // glyph on top — matches the reference's colorful "frontend design /
      // social media / daydream" style icon squares. Always the guaranteed
      // built-in flat vector glyph — no AI image call, so it always renders.
      const iconContentSvg = `<rect x="${iconX}" y="${iconY}" width="${iconBoxSize}" height="${iconBoxSize}" rx="17" fill="${palette.border}"/>
           <g transform="translate(${iconX + iconBoxSize * 0.19}, ${iconY + iconBoxSize * 0.19}) scale(${(iconBoxSize * 0.62) / 40})" fill="none" stroke="#FFFFFF" stroke-width="2.8">
             ${(SKILL_ICONS[skillPickIconKey(item.iconKeyword, item.tag, item.title)] || SKILL_ICONS.sparkle)()}
           </g>`;

      const cardTitleY = iconY + iconBoxSize + iconToTitleGap;
      let cardTitleSvg = '';
      cardTitleLines.forEach((line, li) => {
        cardTitleSvg += `<text x="${x + cardW / 2}" y="${cardTitleY + li * titleLineHeight}" font-size="21" font-weight="800" font-family="${SKILL_SANS_FONT}" fill="${t.ink}" text-anchor="middle">${escapeXml(line)}</text>\n`;
      });
      const underlineY = cardTitleY + (cardTitleLines.length - 1) * titleLineHeight + underlineGap;
      const underlineSvg = `<rect x="${x + cardW / 2 - 18}" y="${underlineY}" width="36" height="5" rx="2.5" fill="${palette.border}"/>`;

      gridSvg += `
      <g transform="rotate(${rotate}, ${cx}, ${cy})" filter="url(#skillCardShadow)">
        <rect x="${x}" y="${y}" width="${cardW}" height="${cardH}" rx="${t.cardRadius}" fill="#FFFFFF" stroke="${palette.border}" stroke-width="${t.cardBorderWidth}"/>
        ${foldSvg}
        ${iconContentSvg}
        ${cardTitleSvg}
        ${underlineSvg}
      </g>`;
    });

    const progressSvg = skillProgressBar(CANVAS_W, CANVAS_H, totalPages, 0, t);

    return `<svg width="${CANVAS_W}" height="${CANVAS_H}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    ${skillPaperDefs(t)}
    <filter id="skillCardShadow" x="-30%" y="-30%" width="160%" height="160%">
      <feDropShadow dx="0" dy="6" stdDeviation="8" flood-color="#000000" flood-opacity="0.16"/>
    </filter>
  </defs>
  ${skillPaperBackground(CANVAS_W, CANVAS_H, t)}
  ${handleSvg}
  ${badgeIconSvg}
  ${countPillSvg}
  ${titleSvg}
  ${bannerSvg}
  ${doodlesSvg}
  ${gridSvg}
  ${progressSvg}
</svg>`;
  }

  function theme2LockBadge(cx, cy, r, color, locked) {
    const bodyW = r * 1.1, bodyH = r * 0.85;
    const shackle = locked
      ? `<path d="M ${cx - bodyW * 0.28} ${cy - bodyH * 0.15} v-${bodyH * 0.35} a ${bodyW * 0.28} ${bodyW * 0.28} 0 0 1 ${bodyW * 0.56} 0 v${bodyH * 0.35}" stroke="${color}" stroke-width="${r * 0.14}" fill="none" stroke-linecap="round"/>`
      : `<path d="M ${cx - bodyW * 0.28} ${cy - bodyH * 0.15} v-${bodyH * 0.35} a ${bodyW * 0.28} ${bodyW * 0.28} 0 0 1 ${bodyW * 0.5} -${bodyH * 0.1}" stroke="${color}" stroke-width="${r * 0.14}" fill="none" stroke-linecap="round"/>`;
    return `
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${color}" stroke-width="3" opacity="0.9"/>
      ${shackle}
      <rect x="${cx - bodyW * 0.32}" y="${cy - bodyH * 0.1}" width="${bodyW * 0.64}" height="${bodyH * 0.5}" rx="6" fill="${color}"/>`;
  }

  function buildTheme2HookSlide(hookTitle, hookEmphasisWords, hookSubtext, handle, theme, avatarUri) {
    const t = theme;

    const bgDefs = `
      <linearGradient id="theme2NeonGrad" x1="0%" y1="0%" x2="100%" y2="0%">
        <stop offset="0%" stop-color="${t.neonGreen}"/>
        <stop offset="100%" stop-color="${t.neonBlue}"/>
      </linearGradient>
      <radialGradient id="theme2Vignette" cx="50%" cy="30%" r="75%">
        <stop offset="0%" stop-color="#1A1F26" stop-opacity="0.4"/>
        <stop offset="100%" stop-color="#000000" stop-opacity="0.85"/>
      </radialGradient>`;

    const bgSvg = `
      <rect x="0" y="0" width="${CANVAS_W}" height="${CANVAS_H}" fill="${t.bg}"/>
      <rect x="0" y="0" width="${CANVAS_W}" height="${CANVAS_H}" fill="url(#theme2Vignette)"/>`;

    // Vertical neon zigzag streak down the middle, matching the reference.
    const midX = CANVAS_W / 2;
    const zigzagSvg = `<path d="M ${midX} 0 L ${midX - 22} 90 L ${midX + 22} 170 L ${midX - 18} 260 L ${midX} 340"
      stroke="url(#theme2NeonGrad)" stroke-width="4" fill="none" opacity="0.8"/>`;

    const handleSvg = handle
      ? `<text x="${CANVAS_W - 55}" y="55" font-size="24" font-weight="700" font-family="${SKILL_SANS_FONT}" fill="${t.ink}" text-anchor="end" opacity="0.6">${escapeXml(handle)}</text>`
      : '';

    const headlineY = 130;
    const upperTitle = hookTitle.toUpperCase();
    const headlineSvg = mixedHeadlineCenteredAccent(upperTitle, hookEmphasisWords, midX, headlineY, 74, 13, t.neonGreen, t.ink);
    const headlineLines = wrapWords(upperTitle, 13).length;
    const headlineBottom = headlineY + (headlineLines - 1) * 74 * 1.16;

    const subtitleY = headlineBottom + 60;
    const subtitleSvg = hookSubtext
      ? `<text x="${midX}" y="${subtitleY}" font-size="26" font-family="${SKILL_SANS_FONT}" fill="${t.neonBlue}" text-anchor="middle" opacity="0.9">${escapeXml(hookSubtext)}</text>`
      : '';

    // Side badges (locked = green/"paid", unlocked = blue/"free") — decorative
    // motif from the reference, generic enough to sit under any topic.
    const badgeY = subtitleY + 140;
    const badgesSvg = `
      ${theme2LockBadge(midX - 250, badgeY, 55, t.neonGreen, true)}
      ${theme2LockBadge(midX + 250, badgeY, 55, t.neonBlue, false)}`;

    // AI avatar, centered lower third, same footprint as the reference's shrugging figure.
    const avatarW = 620, avatarH = 780;
    const avatarX = (CANVAS_W - avatarW) / 2;
    const avatarY = CANVAS_H - avatarH - 40;
    const avatarSvg = avatarUri
      ? `<image href="${avatarUri}" x="${avatarX}" y="${avatarY}" width="${avatarW}" height="${avatarH}" preserveAspectRatio="xMidYMax meet"/>`
      : '';

    return `<svg width="${CANVAS_W}" height="${CANVAS_H}" xmlns="http://www.w3.org/2000/svg">
    <defs>${bgDefs}</defs>
    ${bgSvg}
    ${zigzagSvg}
    ${handleSvg}
    ${headlineSvg}
    ${subtitleSvg}
    ${badgesSvg}
    ${avatarSvg}
  </svg>`;
  }

  // A rounded card with a small colored icon square + two lines of text — the
  // "plugin/tool" card style from the reference (e.g. "google-drive", "claude-for-legal").
  function theme3PluginCard(x, y, w, h, iconColor, iconKey, titleText, subtitleText, ink) {
    const iconSize = 42;
    const iconX = x + 18;
    const iconY = y + h / 2 - iconSize / 2;
    const drawFn = SKILL_ICONS[iconKey] || SKILL_ICONS.sparkle;
    const glyphScale = (iconSize * 0.6) / 40;
    const glyphOffset = (iconSize - 40 * glyphScale) / 2;

    const titleLines = wrapText(titleText, 16).slice(0, 1);
    const subtitleLines = wrapText(subtitleText, 20).slice(0, 2);
    const textX = iconX + iconSize + 16;

    let textSvg = `<text x="${textX}" y="${iconY + iconSize * 0.42}" font-size="19" font-weight="800" font-family="${SKILL_SANS_FONT}" fill="${ink}" text-anchor="start">${escapeXml(titleLines[0] || titleText)}</text>`;
    subtitleLines.forEach((line, i) => {
      textSvg += `<text x="${textX}" y="${iconY + iconSize * 0.42 + 22 + i * 18}" font-size="14" font-family="${SKILL_SANS_FONT}" fill="${ink}" opacity="0.55" text-anchor="start">${escapeXml(line)}</text>`;
    });

    return `
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="18" fill="#FFFFFF" opacity="0.92" stroke="#E5DED0" stroke-width="1.5"/>
      <rect x="${iconX}" y="${iconY}" width="${iconSize}" height="${iconSize}" rx="12" fill="${iconColor}" opacity="0.16"/>
      <g transform="translate(${iconX + glyphOffset}, ${iconY + glyphOffset}) scale(${glyphScale})" fill="none" stroke="${iconColor}" stroke-width="2.6">
        ${drawFn()}
      </g>
      ${textSvg}`;
  }

  function theme3StatPill(x, y, w, h, valueText, labelText, ink, accent) {
    return `
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${h / 2}" fill="#FFFFFF" opacity="0.9" stroke="#E5DED0" stroke-width="1.5"/>
      <circle cx="${x + 30}" cy="${y + h / 2}" r="12" fill="${accent}" opacity="0.5"/>
      <text x="${x + w / 2 + 10}" y="${y + h / 2 + 6}" font-size="16" font-weight="700" font-family="${SKILL_SANS_FONT}" fill="${ink}" text-anchor="middle">${escapeXml(valueText)} ${escapeXml(labelText)}</text>`;
  }

  function buildTheme3HookSlide(hookTitle, hookEmphasisWords, hookSubtitle, handle, theme, avatarUri, statPills) {
    const t = theme;
    const leftMargin = 55;

    const bgSvg = `<rect x="0" y="0" width="${CANVAS_W}" height="${CANVAS_H}" fill="${t.bg}"/>`;

    const handleSvg = handle
      ? `<text x="${CANVAS_W - 55}" y="55" font-size="22" font-weight="700" font-family="${SKILL_SANS_FONT}" fill="${t.ink}" text-anchor="end" opacity="0.5">${escapeXml(handle)}</text>`
      : '';

    const titleY = 220;
    const upperTitle = hookTitle.toUpperCase();
    const titleSvg = mixedHeadlineCenteredAccent(upperTitle, hookEmphasisWords, CANVAS_W / 2, titleY, 62, 15, t.accent, t.ink)
      .replace(/text-anchor="middle"/g, `text-anchor="start" x="${leftMargin}"`);
    // (left-aligned, matching the reference's left-anchored headline)

    const titleLines = wrapWords(upperTitle, 15).length;
    const subtitleY = titleY + (titleLines - 1) * 62 * 1.16 + 55;
    const subtitleSvg = hookSubtitle
      ? `<text x="${leftMargin}" y="${subtitleY}" font-size="24" font-family="${SKILL_SANS_FONT}" fill="${t.ink}" opacity="0.6" text-anchor="start">${escapeXml(hookSubtitle)}</text>`
      : '';

    // Floating plugin cards, upper-right cluster — generic 4-card layout.
    const cards = (statPills && statPills.cards) || [];
    const cardW = 260, cardH = 90;
    const cardPositions = [
      { x: CANVAS_W - cardW - 40, y: 130, rot: 4 },
      { x: CANVAS_W - cardW - 220, y: 260, rot: -3 },
      { x: CANVAS_W - cardW - 30, y: 320, rot: 5 },
      { x: CANVAS_W - cardW - 210, y: 430, rot: -4 }
    ];
    let cardsSvg = '';
    cards.slice(0, 4).forEach((card, i) => {
      const pos = cardPositions[i];
      const palette = t.cardPalette[i % t.cardPalette.length];
      cardsSvg += `<g transform="rotate(${pos.rot}, ${pos.x + cardW / 2}, ${pos.y + cardH / 2})">
        ${theme3PluginCard(pos.x, pos.y, cardW, cardH, palette.border, card.iconKey || 'sparkle', card.title || '', card.subtitle || '', t.ink)}
      </g>`;
    });

    // AI avatar seated at a laptop, lower-left — footprint matches the reference.
    const avatarW = 520, avatarH = 640;
    const avatarX = leftMargin - 10;
    const avatarY = CANVAS_H - avatarH - 30;
    const avatarSvg = avatarUri
      ? `<image href="${avatarUri}" x="${avatarX}" y="${avatarY}" width="${avatarW}" height="${avatarH}" preserveAspectRatio="xMidYMax meet"/>`
      : '';

    // Small stat pills row (e.g. "7 PLUGINS · 7 SKILLS · 7 MCP") along the bottom.
    const pillY = CANVAS_H - 80;
    const pillW = 180, pillH = 56, pillGap = 20;
    const pillStartX = CANVAS_W - (pillW * 3 + pillGap * 2) - 40;
    let pillsSvg = '';
    (statPills && statPills.stats || []).slice(0, 3).forEach((s, i) => {
      pillsSvg += theme3StatPill(pillStartX + i * (pillW + pillGap), pillY, pillW, pillH, s.value, s.label, t.ink, t.accent);
    });

    return `<svg width="${CANVAS_W}" height="${CANVAS_H}" xmlns="http://www.w3.org/2000/svg">
    ${bgSvg}
    ${cardsSvg}
    ${avatarSvg}
    ${handleSvg}
    ${titleSvg}
    ${subtitleSvg}
    ${pillsSvg}
  </svg>`;
  }

  function buildSkillCardGridSlide(items, pageLabel, totalPages, currentPage, handle, theme) {
    const t = theme || buildSkillTheme();
    const leftMargin = 55;
    const topMargin = 150;
    const colGap = 24;
    const rowGap = 22;
    const cols = 2;
    const rows = 4;
    const cardW = (CANVAS_W - leftMargin * 2 - colGap * (cols - 1)) / cols;
    const bottomSafe = CANVAS_H - 140; // room for the fraction badge + progress bar
    const gridTop = topMargin;
    const cardH = (bottomSafe - gridTop - rowGap * (rows - 1)) / rows;
    const foldSize = 22;

    const handleSvg = handle
      ? `<text x="${CANVAS_W - 55}" y="46" font-size="24" font-weight="700" font-family="${SKILL_SANS_FONT}" fill="${t.ink}" text-anchor="end">${escapeXml(handle)}</text>`
      : '';

    let headerSvg = `
      ${skillBookmarkIcon(leftMargin, 30, 30, t.orange)}
      <text x="${leftMargin + 46}" y="52" font-size="34" font-weight="700" font-family="${SKILL_SCRIPT_FONT}" fill="${t.ink}" text-anchor="start">Save This Right Now</text>
      ${handleSvg}
      ${skillSparkleDoodle(leftMargin + 10, 105, 8, '#B18CE0')}
      ${skillExclamationDoodle(CANVAS_W - 180, 95, 22, 10, t.ink)}`;

    // ---- Card layout (icon box removed on user request): the number badge now
    // sits inline with the title on the same row, the category tag pill sits
    // below that row, and the description sits below the tag. ----
    let cardsSvg = '';
    items.forEach((item, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      const x = leftMargin + col * (cardW + colGap);
      const y = gridTop + row * (cardH + rowGap);
      const palette = t.cardPalette[idx % t.cardPalette.length];
      const number = item.number;

      // Folded top-right corner, like a real dog-eared card — matches the reference cards.
      const foldSvg = `<path d="M ${x + cardW - foldSize} ${y} L ${x + cardW} ${y} L ${x + cardW} ${y + foldSize} Z" fill="${palette.tag}"/>
        <path d="M ${x + cardW - foldSize} ${y} L ${x + cardW} ${y + foldSize}" stroke="${palette.border}" stroke-width="2"/>`;

      // Number badge + title share the top row.
      const badgeSize = 34;
      const badgeX = x + 16;
      const badgeY = y + 18;
      const badgeCenterY = badgeY + badgeSize / 2;

      const titleX = badgeX + badgeSize + 14;
      const titleMaxWidthChars = Math.max(6, Math.round((cardW - (titleX - x) - 16) / 13.5));
      const titleLines = wrapText(item.title, titleMaxWidthChars).slice(0, 2);
      const titleLineHeight = 27;
      // Vertically center the (possibly 2-line) title against the number badge.
      const titleBlockHeight = (titleLines.length - 1) * titleLineHeight;
      const titleStartY = badgeCenterY - titleBlockHeight / 2 + 8;
      let titleSvg = '';
      titleLines.forEach((line, i) => {
        titleSvg += `<text x="${titleX}" y="${titleStartY + i * titleLineHeight}" font-size="24" font-weight="800" font-family="${SKILL_SANS_FONT}" fill="${t.ink}" text-anchor="start">${escapeXml(line)}</text>\n`;
      });
      const titleRowBottom = Math.max(badgeY + badgeSize, titleStartY + titleBlockHeight + 10);

      // Category tag pill, directly below the number+title row.
      const tagTopY = titleRowBottom + 18;
      const tagText = item.tag;
      const tagPillH = 30;
      const tagPillW = Math.min(cardW - 32, 24 + tagText.length * 10.5);
      const tagBaselineY = tagTopY + tagPillH / 2 + 6;

      // Description, below the tag pill.
      const descFontSize = 21;
      const descY = tagTopY + tagPillH + 26;
      const descMaxChars = Math.round((cardW - 32) / 11.1);
      const descLines = wrapText(item.description, descMaxChars).slice(0, 3);
      const descLineHeight = 26;
      let descSvg = '';
      descLines.forEach((line, i) => {
        descSvg += `<text x="${x + 16}" y="${descY + i * descLineHeight}" font-size="${descFontSize}" font-family="${SKILL_SANS_FONT}" fill="#5B584F" text-anchor="start">${escapeXml(line)}</text>\n`;
      });

      cardsSvg += `
      <rect x="${x}" y="${y}" width="${cardW}" height="${cardH}" rx="${t.cardRadius}" fill="#FFFFFF" stroke="${palette.border}" stroke-width="${t.cardBorderWidth}"/>
      ${foldSvg}
      <rect x="${badgeX}" y="${badgeY}" width="${badgeSize}" height="${badgeSize}" rx="8" fill="${palette.badge}"/>
      <text x="${badgeX + badgeSize / 2}" y="${badgeCenterY + 7}" font-size="17" font-weight="800" font-family="${SKILL_SANS_FONT}" fill="#FFFFFF" text-anchor="middle">${number}</text>
      ${titleSvg}
      <rect x="${x + 16}" y="${tagTopY}" width="${tagPillW}" height="${tagPillH}" rx="${tagPillH / 2}" fill="${palette.tag}"/>
      <text x="${x + 16 + tagPillW / 2}" y="${tagBaselineY}" font-size="15" font-weight="700" font-family="${SKILL_SANS_FONT}" fill="${palette.tagText}" text-anchor="middle">${escapeXml(tagText.toUpperCase())}</text>
      ${descSvg}`;
    });

    const progressSvg = skillProgressBar(CANVAS_W, CANVAS_H, totalPages, currentPage + 1, t);

    return `<svg width="${CANVAS_W}" height="${CANVAS_H}" xmlns="http://www.w3.org/2000/svg">
  <defs>${skillPaperDefs(t)}</defs>
  ${skillPaperBackground(CANVAS_W, CANVAS_H, t)}
  ${headerSvg}
  ${cardsSvg}
  ${progressSvg}
</svg>`;
  }

  // ---- Reusable: center-aligned headline with per-word accent color (used by
  // light-background themes 1 & 3). Unlike mixedHeadlineOnLight (which always
  // uses the blue/purple url(#headlineGrad)), this takes a plain accent hex so
  // each theme can use its own accent color. ----
  function mixedHeadlineCenteredAccent(text, emphasisWords, x, centerY, fontSize, maxChars, accentColor, baseColor) {
    const highlightSet = new Set();
    for (const phrase of (emphasisWords || [])) {
      for (const w of phrase.split(/\s+/)) {
        const n = normalizeWord(w);
        if (n) highlightSet.add(n);
      }
    }
    const lines = wrapWords(text, maxChars);
    const lineHeight = fontSize * 1.16;
    const startY = centerY - ((lines.length - 1) * lineHeight) / 2;
    return lines.map((words, i) => {
      const y = startY + i * lineHeight;
      const tspans = words.map((w, wi) => {
        const isHi = highlightSet.has(normalizeWord(w));
        const fill = isHi ? accentColor : baseColor;
        const withSpace = wi < words.length - 1 ? w + ' ' : w;
        return `<tspan fill="${fill}">${escapeXml(withSpace)}</tspan>`;
      }).join('');
      return `<text x="${x}" y="${y}" font-size="${fontSize}" font-weight="900" font-family="${SKILL_SANS_FONT}" text-anchor="middle" xml:space="preserve">${tspans}</text>`;
    }).join('\n');
  }

  // A small "frosted glass" decorative UI card — generic (browser window,
  // color-swatch grid, typography sample, phone mockup) never a real screenshot
  // or brand. rotate is in degrees, applied around the card's own center.
  function theme1GlassCard(x, y, w, h, rotate, cardFill, cardStroke, innerSvg) {
    return `<g transform="rotate(${rotate}, ${x + w / 2}, ${y + h / 2})">
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="20" fill="${cardFill}" stroke="${cardStroke}" stroke-width="1.5"/>
      ${innerSvg || ''}
    </g>`;
  }

  function theme1BrowserCardInner(x, y, w, h, ink) {
    return `
      <circle cx="${x + 18}" cy="${y + 18}" r="3" fill="${ink}" opacity="0.35"/>
      <circle cx="${x + 30}" cy="${y + 18}" r="3" fill="${ink}" opacity="0.35"/>
      <circle cx="${x + 42}" cy="${y + 18}" r="3" fill="${ink}" opacity="0.35"/>
      <rect x="${x + 16}" y="${y + h * 0.42}" width="${w * 0.4}" height="${h * 0.3}" rx="6" fill="${ink}" opacity="0.12"/>
      <rect x="${x + 16}" y="${y + h * 0.78}" width="${w - 32}" height="8" rx="4" fill="${ink}" opacity="0.2"/>
      <rect x="${x + 16}" y="${y + h * 0.86}" width="${(w - 32) * 0.6}" height="8" rx="4" fill="${ink}" opacity="0.14"/>`;
  }

  function theme1SwatchGridInner(x, y, w, h, colors) {
    const cols = 3, rows = 3, gap = 8;
    const cellW = (w - 24 - gap * (cols - 1)) / cols;
    const cellH = (h - 24 - gap * (rows - 1)) / rows;
    let svg = '';
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const cx = x + 12 + c * (cellW + gap);
        const cy = y + 12 + r * (cellH + gap);
        svg += `<rect x="${cx}" y="${cy}" width="${cellW}" height="${cellH}" rx="6" fill="${colors[(r * cols + c) % colors.length]}"/>`;
      }
    }
    return svg;
  }

  function theme1TypeCardInner(x, y, w, h, ink) {
    return `
      <text x="${x + w / 2}" y="${y + h * 0.42}" font-size="42" font-weight="700" font-family="Georgia, serif" fill="${ink}" text-anchor="middle" opacity="0.8">Aa</text>
      <rect x="${x + 14}" y="${y + h * 0.62}" width="${w - 28}" height="4" rx="2" fill="${ink}" opacity="0.25"/>
      <rect x="${x + 14}" y="${y + h * 0.74}" width="${(w - 28) * 0.7}" height="4" rx="2" fill="${ink}" opacity="0.2"/>`;
  }

  function theme1PhoneMockup(x, y, w, h, ink, accent) {
    return `
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${w * 0.16}" fill="#FFFFFF" stroke="${ink}" stroke-width="3" opacity="0.9"/>
      <rect x="${x + w * 0.08}" y="${y + h * 0.06}" width="${w * 0.84}" height="${h * 0.38}" rx="10" fill="${accent}" opacity="0.18"/>
      <rect x="${x + w * 0.08}" y="${y + h * 0.5}" width="${w * 0.6}" height="6" rx="3" fill="${ink}" opacity="0.25"/>
      <rect x="${x + w * 0.08}" y="${y + h * 0.58}" width="${w * 0.72}" height="6" rx="3" fill="${ink}" opacity="0.18"/>
      <circle cx="${x + w * 0.22}" cy="${y + h * 0.82}" r="9" fill="${accent}" opacity="0.5"/>
      <circle cx="${x + w * 0.42}" cy="${y + h * 0.82}" r="9" fill="${ink}" opacity="0.15"/>`;
  }

  function buildTheme1HookSlide(hookTitle, hookEmphasisWords, hookSubtitle, handle, theme) {
    const t = theme;

    // Soft multi-stop diagonal gradient background (lavender -> peach), unique
    // defs id so it never collides with the shared gradientDefs() used elsewhere.
    const bgDefs = `
      <linearGradient id="theme1Bg" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="${t.bgTop}"/>
        <stop offset="55%" stop-color="${t.bgMid}"/>
        <stop offset="100%" stop-color="${t.bgBottom}"/>
      </linearGradient>
      <radialGradient id="theme1BadgeGlow" cx="50%" cy="38%" r="60%">
        <stop offset="0%" stop-color="${t.accentGradientFrom}" stop-opacity="0.9"/>
        <stop offset="100%" stop-color="${t.accentGradientTo}" stop-opacity="0.95"/>
      </radialGradient>`;

    const bgSvg = `<rect x="0" y="0" width="${CANVAS_W}" height="${CANVAS_H}" fill="url(#theme1Bg)"/>`;

    // Central glass-sphere starburst badge, matching the reference's orange
    // "burst" icon inside a translucent circle.
    const badgeCx = CANVAS_W / 2, badgeCy = 195, badgeR = 105;
    const burstSvg = SKILL_ICONS.sparkle();
    const badgeSvg = `
      <circle cx="${badgeCx}" cy="${badgeCy}" r="${badgeR}" fill="#FFFFFF" opacity="0.5" stroke="#FFFFFF" stroke-width="2"/>
      <circle cx="${badgeCx}" cy="${badgeCy}" r="${badgeR * 0.68}" fill="url(#theme1BadgeGlow)"/>
      <g transform="translate(${badgeCx - badgeR * 0.42}, ${badgeCy - badgeR * 0.42}) scale(${(badgeR * 0.84) / 40})" fill="#FFFFFF" stroke="none">
        ${burstSvg}
      </g>`;

    // Floating decorative cards around the edges — fixed generic layout, four
    // corners plus one lower-left, mirroring the reference composition.
    const swatchColors = t.cardPalette.slice(0, 6).map(p => p.border);
    const cardsSvg = `
      ${theme1GlassCard(35, 60, 190, 230, -8, t.cardFill, t.cardStroke, theme1BrowserCardInner(35, 60, 190, 230, t.ink))}
      ${theme1GlassCard(CANVAS_W - 235, 90, 200, 200, 6, t.cardFill, t.cardStroke, theme1SwatchGridInner(CANVAS_W - 235, 90, 200, 200, swatchColors))}
      ${theme1GlassCard(30, CANVAS_H * 0.42, 175, 210, -5, t.cardFill, t.cardStroke, theme1TypeCardInner(30, CANVAS_H * 0.42, 175, 210, t.ink))}
      ${theme1GlassCard(CANVAS_W - 250, CANVAS_H * 0.4, 220, 190, 7, t.cardFill, t.cardStroke, theme1BrowserCardInner(CANVAS_W - 250, CANVAS_H * 0.4, 220, 190, t.ink))}
      ${theme1PhoneMockup(CANVAS_W - 260, CANVAS_H - 320, 210, 300, t.ink, t.accent)}`;

    const handleSvg = handle
      ? `<text x="${CANVAS_W - 55}" y="55" font-size="24" font-weight="700" font-family="${SKILL_SANS_FONT}" fill="${t.ink}" text-anchor="end" opacity="0.7">${escapeXml(handle)}</text>`
      : '';

    const headlineY = badgeCy + badgeR + 130;
    const headlineSvg = mixedHeadlineCenteredAccent(hookTitle.toUpperCase(), hookEmphasisWords, CANVAS_W / 2, headlineY, 82, 12, t.accent, t.ink);

    const headlineLines = wrapWords(hookTitle.toUpperCase(), 12).length;
    const subtitleY = headlineY + (headlineLines * 82 * 1.16) / 2 + 55;
    const subtitleSvg = hookSubtitle
      ? `<text x="${CANVAS_W / 2}" y="${subtitleY}" font-size="28" font-family="${SKILL_SANS_FONT}" fill="${t.ink}" text-anchor="middle" opacity="0.65">${escapeXml(hookSubtitle)}</text>`
      : '';

    return `<svg width="${CANVAS_W}" height="${CANVAS_H}" xmlns="http://www.w3.org/2000/svg">
    <defs>${bgDefs}</defs>
    ${bgSvg}
    ${cardsSvg}
    ${badgeSvg}
    ${headlineSvg}
    ${subtitleSvg}
    ${handleSvg}
  </svg>`;
  }

  function buildSkillClosingSlide(closingKeyword, closingCountLabel, handle, theme) {
    const t = theme || buildSkillTheme();
    const ribbonX = CANVAS_W - 110;
    const ribbonSvg = skillBookmarkIcon(ribbonX, 0, 60, t.orange);

    // Comment-bubble icon above the "COMMENT" line, matching the reference's chat-bubble motif.
    const bubbleCx = CANVAS_W / 2;
    const bubbleCy = 200;
    const bubbleGlyph = `<g transform="translate(${bubbleCx - 60}, ${bubbleCy - 42}) scale(3)" fill="none" stroke="${t.orange}" stroke-width="2">
        ${SKILL_ICONS.chat()}
      </g>`;

    const lines = [
      { text: 'COMMENT', highlight: false },
      { text: closingKeyword, highlight: true },
      { text: 'TO GET', highlight: false },
      { text: `ALL ${closingCountLabel}`, highlight: false, accentNumber: true },
      { text: 'ITEMS', highlight: false },
      { text: 'IN YOUR DM', highlight: false }
    ];

    const fontSize = 74;
    const lineHeight = fontSize * 1.15;
    const startY = 420;

    let textSvg = '';
    lines.forEach((line, i) => {
      const y = startY + i * lineHeight;
      if (line.highlight) {
        const pillW = line.text.length * 46 + 60;
        textSvg += `<rect x="${(CANVAS_W - pillW) / 2}" y="${y - fontSize * 0.85}" width="${pillW}" height="${fontSize * 1.15}" rx="16" fill="${t.orange}"/>`;
        textSvg += `<text x="${CANVAS_W / 2}" y="${y}" font-size="${fontSize}" font-weight="900" font-family="${SKILL_SANS_FONT}" fill="#FFFFFF" text-anchor="middle">${escapeXml(line.text)}</text>`;
      } else if (line.accentNumber) {
        const parts = line.text.split(' ');
        textSvg += `<text x="${CANVAS_W / 2}" y="${y}" font-size="${fontSize}" font-weight="900" font-family="${SKILL_SANS_FONT}" text-anchor="middle">`
          + `<tspan fill="${t.ink}">${escapeXml(parts[0])} </tspan>`
          + `<tspan fill="${t.orange}">${escapeXml(parts.slice(1).join(' '))}</tspan></text>`;
        textSvg += `<path d="M ${CANVAS_W - 90} ${y - 60} L ${CANVAS_W - 30} ${y - 10}" stroke="${t.orange}" stroke-width="8" stroke-linecap="round"/>`
          + `<polygon points="${CANVAS_W - 30},${y - 10} ${CANVAS_W - 55},${y - 22} ${CANVAS_W - 42},${y + 4}" fill="${t.orange}"/>`;
      } else {
        textSvg += `<text x="${CANVAS_W / 2}" y="${y}" font-size="${fontSize}" font-weight="900" font-family="${SKILL_SANS_FONT}" fill="${t.ink}" text-anchor="middle">${escapeXml(line.text)}</text>`;
      }
    });

    const doodlesSvg = `
      ${skillSparkleDoodle(90, 300, 16, '#B18CE0')}
      ${skillSparkleDoodle(CANVAS_W - 90, 340, 12, t.orange)}
      ${skillCurvedArrowDoodle(90, CANVAS_H - 260, 60, t.ink)}`;

    const followY = CANVAS_H - 150;
    const followSvg = `<text x="${CANVAS_W / 2}" y="${followY}" font-size="32" font-weight="700" font-family="${SKILL_SANS_FONT}" fill="${t.ink}" text-anchor="middle">Follow <tspan fill="${t.orange}">${escapeXml(handle)}</tspan></text>`;

    const taglineY = CANVAS_H - 100;
    const taglineSvg = `<text x="${CANVAS_W / 2}" y="${taglineY}" font-size="24" font-family="${SKILL_SCRIPT_FONT}" fill="#8C887C" text-anchor="middle">Let's build the future with AI, together.</text>`;

    return `<svg width="${CANVAS_W}" height="${CANVAS_H}" xmlns="http://www.w3.org/2000/svg">
  <defs>${skillPaperDefs(t)}</defs>
  ${skillPaperBackground(CANVAS_W, CANVAS_H, t)}
  ${ribbonSvg}
  ${bubbleGlyph}
  ${textSvg}
  ${doodlesSvg}
  ${followSvg}
  ${taglineSvg}
</svg>`;
  }

  // ---------- PROS/CONS MODE (AI-classified, additive) ----------
  // Which layout is used is now decided by the model itself as part of
  // generateUnifiedCarouselCopy's single call — not by matching keywords in
  // the topic string. This keeps working no matter how someone phrases a
  // pros/cons-style request, without needing new string-matching rules added
  // over time. This mode reuses the same paper background, fonts, doodles,
  // and closing slide for visual consistency, but replaces the numbered-card
  // grid with a pros/cons-shaped layout instead of forcing pros/cons content
  // into 32 numbered items.

  const PROS_CONS_COPY_SYSTEM_PROMPT = `You are a social media copywriter for an Instagram carousel account about AI and tech.
The topic is a two-sided evaluation of ONE specific subject (a product, tool, model, or approach) — the person wants its real pros AND cons, not a comparison across many different products.

Return ONLY raw JSON, no markdown fences, no preamble, matching exactly this shape:
{
  "subject": "the specific real thing being evaluated, 1-4 words, e.g. 'Claude' or 'Remote Work'",
  "hook_title": "punchy hook title, ALL CAPS, 4-8 words, e.g. 'THE REAL CLAUDE PROS AND CONS'",
  "hook_subtitle": "one short teaser line, NOT all caps, max 12 words",
  "pros": [{"title": "max 4 words", "description": "max 16 words, specific and concrete, never generic filler"}],
  "cons": [{"title": "max 4 words", "description": "max 16 words, specific and concrete, never generic filler"}],
  "verdict_headline": "short headline for the verdict slide, max 8 words",
  "verdict_text": "2-3 sentences giving an honest, specific recommendation based on the actual pros/cons above",
  "recommended_for": "short phrase, max 10 words, who this is genuinely great for",
  "not_for": "short phrase, max 10 words, who should probably look elsewhere",
  "closing_keyword": "ONE short all-caps word people comment to get the full breakdown, e.g. 'PROSCONS'"
}
"pros" and "cons" must each contain between 4 and 6 entries — never fewer than 4, never more than 6. Every entry must be a genuinely distinct, real, specific point (a real capability, limitation, cost, behavior) — never generic filler like "it's good" or "it has some downsides".
CRITICAL — factual accuracy: only state facts/capabilities/limitations you are genuinely confident are true and current. If you are not certain of a specific claim, write a general still-concrete point instead of inventing a number or fact. Use web search to confirm anything about specific products, pricing, or capabilities before writing it.`;

  function parseAndValidateProsConsCopy(messageText) {
    if (!messageText) throw new Error('No text content returned from the API.');
    let cleaned = messageText.replace(/```json|```/g, '').trim();
    let parsed;
    try {
      parsed = JSON.parse(cleaned);
    } catch (e) {
      const firstBrace = cleaned.indexOf('{');
      const lastBrace = cleaned.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        const extracted = cleaned.slice(firstBrace, lastBrace + 1);
        parsed = JSON.parse(extracted);
        cleaned = extracted;
      } else {
        throw new Error(`Could not parse AI response as JSON: ${e.message}\nRaw response: ${cleaned}`);
      }
    }
    if (!parsed.hook_title || !Array.isArray(parsed.pros) || !Array.isArray(parsed.cons) || !parsed.verdict_text) {
      throw new Error(`AI response was missing required fields.\nRaw response: ${cleaned}`);
    }
    if (parsed.pros.length < 4 || parsed.cons.length < 4) {
      throw new Error(`Expected at least 4 pros and 4 cons.\nRaw response: ${cleaned}`);
    }
    parsed.pros = parsed.pros.slice(0, 6);
    parsed.cons = parsed.cons.slice(0, 6);
    if (!parsed.subject) parsed.subject = 'This';
    if (!parsed.hook_subtitle) parsed.hook_subtitle = `${parsed.pros.length} pros, ${parsed.cons.length} cons — the honest breakdown.`;
    if (!parsed.verdict_headline) parsed.verdict_headline = 'Should You Use It?';
    if (!parsed.recommended_for) parsed.recommended_for = 'Most everyday use cases';
    if (!parsed.not_for) parsed.not_for = 'Highly specialized needs';
    if (!parsed.closing_keyword) parsed.closing_keyword = 'PROSCONS';

    parsed.subject = stripCitations(parsed.subject);
    parsed.hook_title = stripCitations(parsed.hook_title);
    parsed.hook_subtitle = stripCitations(parsed.hook_subtitle);
    parsed.verdict_headline = stripCitations(parsed.verdict_headline);
    parsed.verdict_text = stripCitations(parsed.verdict_text);
    parsed.recommended_for = stripCitations(parsed.recommended_for);
    parsed.not_for = stripCitations(parsed.not_for);
    parsed.closing_keyword = stripCitations(parsed.closing_keyword).toUpperCase();
    parsed.pros = parsed.pros.map(p => ({ title: stripCitations(p.title || 'Pro'), description: stripCitations(p.description || '') }));
    parsed.cons = parsed.cons.map(c => ({ title: stripCitations(c.title || 'Con'), description: stripCitations(c.description || '') }));
    return parsed;
  }

  function placeholderProsConsCopy(topic) {
    const mkItems = (n, label) => Array.from({ length: n }, (_, i) => ({
      title: `${label} ${i + 1}`,
      description: `[Add a specific, concrete ${label.toLowerCase()} point for item ${i + 1} here]`
    }));
    return {
      subject: topic,
      hook_title: topic,
      hook_subtitle: "The honest breakdown — pros and cons.",
      pros: mkItems(5, 'Pro'),
      cons: mkItems(5, 'Con'),
      verdict_headline: 'Should You Use It?',
      verdict_text: `[Add an honest recommendation about ${topic} here based on the pros and cons above.]`,
      recommended_for: 'Most everyday use cases',
      not_for: 'Highly specialized needs',
      closing_keyword: 'PROSCONS'
    };
  }

  const PROS_CONS_GREEN = { border: '#4CAF7D', badge: '#4CAF7D', tag: '#DCF3E7', tagText: '#1E7A4D' };
  const PROS_CONS_RED = { border: '#E0616B', badge: '#E0616B', tag: '#FBE0E3', tagText: '#B23444' };

  function prosConsCheckIcon(cx, cy, size, color) {
    const r = size / 2;
    return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}"/>
      <path d="M ${cx - r * 0.45} ${cy} L ${cx - r * 0.1} ${cy + r * 0.35} L ${cx + r * 0.45} ${cy - r * 0.35}" stroke="#FFFFFF" stroke-width="${Math.max(2.5, size * 0.11)}" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`;
  }

  function prosConsXIcon(cx, cy, size, color) {
    const r = size / 2;
    return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}"/>
      <path d="M ${cx - r * 0.4} ${cy - r * 0.4} L ${cx + r * 0.4} ${cy + r * 0.4} M ${cx + r * 0.4} ${cy - r * 0.4} L ${cx - r * 0.4} ${cy + r * 0.4}" stroke="#FFFFFF" stroke-width="${Math.max(2.5, size * 0.11)}" stroke-linecap="round"/>`;
  }

  function buildProsConsHookSlide(subject, hookTitle, hookSubtitle, prosCount, consCount, handle) {
    const handleSvg = handle
      ? `<text x="${CANVAS_W - 55}" y="60" font-size="26" font-weight="700" font-family="${SKILL_SANS_FONT}" fill="${SKILL_INK}" text-anchor="end">${escapeXml(handle)}</text>`
      : '';

    const titleY = 130;
    const titleLines = wrapText(hookTitle, 16);
    const titleLineHeight = 78;
    let titleSvg = '';
    titleLines.forEach((line, i) => {
      titleSvg += `<text x="70" y="${titleY + i * titleLineHeight}" font-size="68" font-weight="900" font-family="${SKILL_SANS_FONT}" fill="${SKILL_INK}" text-anchor="start">${escapeXml(line)}</text>\n`;
    });
    const titleBottom = titleY + (titleLines.length - 1) * titleLineHeight + 30;

    const subtitleLines = wrapText(hookSubtitle, 44);
    let subtitleSvg = '';
    subtitleLines.forEach((line, i) => {
      subtitleSvg += `<text x="70" y="${titleBottom + 40 + i * 34}" font-size="26" font-family="${SKILL_SANS_FONT}" fill="#5B584F" text-anchor="start">${escapeXml(line)}</text>\n`;
    });
    const subtitleBottom = titleBottom + 40 + (subtitleLines.length - 1) * 34;

    // Split visual: a green "pros" circle and a red "cons" circle facing off,
    // each labeled with its count — replaces the numbered-card fan since this
    // topic isn't a flat list of items.
    const splitY = subtitleBottom + 160;
    const circleR = 130;
    const leftCx = CANVAS_W / 2 - 160;
    const rightCx = CANVAS_W / 2 + 160;

    const vsBadgeSvg = `
      <circle cx="${CANVAS_W / 2}" cy="${splitY}" r="42" fill="${SKILL_INK}"/>
      <text x="${CANVAS_W / 2}" y="${splitY + 9}" font-size="24" font-weight="900" font-family="${SKILL_SANS_FONT}" fill="#FFFFFF" text-anchor="middle">VS</text>`;

    const splitSvg = `
      <circle cx="${leftCx}" cy="${splitY}" r="${circleR}" fill="${PROS_CONS_GREEN.tag}" stroke="${PROS_CONS_GREEN.border}" stroke-width="5"/>
      ${prosConsCheckIcon(leftCx, splitY - 30, 70, PROS_CONS_GREEN.badge)}
      <text x="${leftCx}" y="${splitY + 55}" font-size="44" font-weight="900" font-family="${SKILL_SANS_FONT}" fill="${PROS_CONS_GREEN.tagText}" text-anchor="middle">${prosCount}</text>
      <text x="${leftCx}" y="${splitY + 88}" font-size="20" font-weight="700" font-family="${SKILL_SANS_FONT}" fill="${PROS_CONS_GREEN.tagText}" text-anchor="middle">PROS</text>
      <circle cx="${rightCx}" cy="${splitY}" r="${circleR}" fill="${PROS_CONS_RED.tag}" stroke="${PROS_CONS_RED.border}" stroke-width="5"/>
      ${prosConsXIcon(rightCx, splitY - 30, 70, PROS_CONS_RED.badge)}
      <text x="${rightCx}" y="${splitY + 55}" font-size="44" font-weight="900" font-family="${SKILL_SANS_FONT}" fill="${PROS_CONS_RED.tagText}" text-anchor="middle">${consCount}</text>
      <text x="${rightCx}" y="${splitY + 88}" font-size="20" font-weight="700" font-family="${SKILL_SANS_FONT}" fill="${PROS_CONS_RED.tagText}" text-anchor="middle">CONS</text>
      ${vsBadgeSvg}`;

    const ctaY = splitY + circleR + 110;
    const ctaText = 'SEE THE FULL BREAKDOWN →';
    const ctaPillW = Math.min(880, 120 + ctaText.length * 20);
    const ctaPillH = 92;
    const ctaPillX = (CANVAS_W - ctaPillW) / 2;
    const ctaSvg = `
      <rect x="${ctaPillX}" y="${ctaY}" width="${ctaPillW}" height="${ctaPillH}" rx="${ctaPillH / 2}" fill="${SKILL_ORANGE}"/>
      <text x="${CANVAS_W / 2}" y="${ctaY + ctaPillH / 2 + 12}" font-size="30" font-weight="800" font-family="${SKILL_SANS_FONT}" fill="#FFFFFF" text-anchor="middle">${escapeXml(ctaText)}</text>`;

    const doodlesSvg = `
      ${skillSparkleDoodle(CANVAS_W - 70, 200, 14, SKILL_ORANGE)}
      ${skillSparkleDoodle(55, splitY - circleR - 40, 10, '#B18CE0')}`;

    const progressSvg = skillProgressBar(CANVAS_W, CANVAS_H, 6, 0);

    return `<svg width="${CANVAS_W}" height="${CANVAS_H}" xmlns="http://www.w3.org/2000/svg">
  <defs>${skillPaperDefs()}</defs>
  ${skillPaperBackground(CANVAS_W, CANVAS_H)}
  ${handleSvg}
  ${titleSvg}
  ${subtitleSvg}
  ${doodlesSvg}
  ${splitSvg}
  ${ctaSvg}
  ${progressSvg}
</svg>`;
  }

  function buildProsConsListSlide(items, kind, subject, currentPage, handle) {
    const isPro = kind === 'pro';
    const palette = isPro ? PROS_CONS_GREEN : PROS_CONS_RED;
    const headerLabel = isPro ? 'THE PROS' : 'THE CONS';

    const leftMargin = 55;
    const topMargin = 150;
    const bottomSafe = CANVAS_H - 140;
    const cardGap = 18;
    const cardW = CANVAS_W - leftMargin * 2;
    const cardH = (bottomSafe - topMargin - cardGap * (items.length - 1)) / items.length;

    const handleSvg = handle
      ? `<text x="${CANVAS_W - 55}" y="46" font-size="24" font-weight="700" font-family="${SKILL_SANS_FONT}" fill="${SKILL_INK}" text-anchor="end">${escapeXml(handle)}</text>`
      : '';

    const headerSvg = `
      <text x="${leftMargin}" y="52" font-size="40" font-weight="900" font-family="${SKILL_SANS_FONT}" fill="${palette.tagText}" text-anchor="start">${escapeXml(headerLabel)}</text>
      <text x="${leftMargin}" y="88" font-size="22" font-family="${SKILL_SANS_FONT}" fill="#5B584F" text-anchor="start">${escapeXml(subject)}</text>
      ${handleSvg}`;

    let cardsSvg = '';
    items.forEach((item, idx) => {
      const y = topMargin + idx * (cardH + cardGap);
      const iconCx = leftMargin + 38;
      const iconCy = y + cardH / 2;
      const iconSvg = isPro ? prosConsCheckIcon(iconCx, iconCy, 44, palette.badge) : prosConsXIcon(iconCx, iconCy, 44, palette.badge);

      const textX = leftMargin + 80;
      const titleMaxChars = 30;
      const titleLines = wrapText(item.title, titleMaxChars).slice(0, 1);
      const descMaxChars = Math.round((cardW - 110) / 10.5);
      const descLines = wrapText(item.description, descMaxChars).slice(0, 2);

      const titleY = iconCy - (descLines.length > 1 ? 12 : 4);
      let titleSvg = `<text x="${textX}" y="${titleY}" font-size="23" font-weight="800" font-family="${SKILL_SANS_FONT}" fill="${SKILL_INK}" text-anchor="start">${escapeXml(titleLines[0] || item.title)}</text>`;

      const descStartY = titleY + 26;
      let descSvg = '';
      descLines.forEach((line, i) => {
        descSvg += `<text x="${textX}" y="${descStartY + i * 22}" font-size="17" font-family="${SKILL_SANS_FONT}" fill="#5B584F" text-anchor="start">${escapeXml(line)}</text>\n`;
      });

      cardsSvg += `
      <rect x="${leftMargin}" y="${y}" width="${cardW}" height="${cardH}" rx="14" fill="#FFFFFF" stroke="${palette.border}" stroke-width="3"/>
      ${iconSvg}
      ${titleSvg}
      ${descSvg}`;
    });

    const progressSvg = skillProgressBar(CANVAS_W, CANVAS_H, 6, currentPage);

    return `<svg width="${CANVAS_W}" height="${CANVAS_H}" xmlns="http://www.w3.org/2000/svg">
  <defs>${skillPaperDefs()}</defs>
  ${skillPaperBackground(CANVAS_W, CANVAS_H)}
  ${headerSvg}
  ${cardsSvg}
  ${progressSvg}
</svg>`;
  }

  function buildProsConsVerdictSlide(subject, verdictHeadline, verdictText, recommendedFor, notFor, handle) {
    const leftMargin = 55;
    const rightMargin = CANVAS_W - 55;

    const handleSvg = handle
      ? `<text x="${rightMargin}" y="60" font-size="26" font-weight="700" font-family="${SKILL_SANS_FONT}" fill="${SKILL_INK}" text-anchor="end">${escapeXml(handle)}</text>`
      : '';

    const badgeSvg = `
      <rect x="${leftMargin}" y="60" width="70" height="70" rx="20" fill="${SKILL_ORANGE}"/>
      <g transform="translate(${leftMargin + 13}, 73) scale(1.1)" fill="#FFFFFF" stroke="none">${SKILL_ICONS.sparkle()}</g>`;

    const headlineY = 190;
    const headlineLines = wrapText(verdictHeadline, 20);
    let headlineSvg = '';
    headlineLines.forEach((line, i) => {
      headlineSvg += `<text x="${leftMargin}" y="${headlineY + i * 56}" font-size="48" font-weight="900" font-family="${SKILL_SANS_FONT}" fill="${SKILL_INK}" text-anchor="start">${escapeXml(line)}</text>\n`;
    });
    const headlineBottom = headlineY + (headlineLines.length - 1) * 56 + 40;

    const bodyMaxChars = 42;
    const bodyLines = wrapText(verdictText, bodyMaxChars);
    let bodySvg = '';
    bodyLines.forEach((line, i) => {
      bodySvg += `<text x="${leftMargin}" y="${headlineBottom + i * 34}" font-size="25" font-family="${SKILL_SANS_FONT}" fill="#3C3A34" text-anchor="start">${escapeXml(line)}</text>\n`;
    });
    const bodyBottom = headlineBottom + (bodyLines.length - 1) * 34 + 60;

    const tagW = CANVAS_W - leftMargin * 2;
    const tagH = 110;
    const tagGap = 22;

    const recLines = wrapText(recommendedFor, 40).slice(0, 2);
    const notLines = wrapText(notFor, 40).slice(0, 2);

    const recTagSvg = `
      <rect x="${leftMargin}" y="${bodyBottom}" width="${tagW}" height="${tagH}" rx="16" fill="${PROS_CONS_GREEN.tag}" stroke="${PROS_CONS_GREEN.border}" stroke-width="3"/>
      ${prosConsCheckIcon(leftMargin + 46, bodyBottom + tagH / 2, 44, PROS_CONS_GREEN.badge)}
      <text x="${leftMargin + 90}" y="${bodyBottom + tagH / 2 - (recLines.length > 1 ? 8 : -4)}" font-size="18" font-weight="800" font-family="${SKILL_SANS_FONT}" fill="${PROS_CONS_GREEN.tagText}" text-anchor="start">GREAT FOR</text>
      ${recLines.map((l, i) => `<text x="${leftMargin + 90}" y="${bodyBottom + tagH / 2 + 20 + i * 22}" font-size="19" font-family="${SKILL_SANS_FONT}" fill="${SKILL_INK}" text-anchor="start">${escapeXml(l)}</text>`).join('')}`;

    const notTagY = bodyBottom + tagH + tagGap;
    const notTagSvg = `
      <rect x="${leftMargin}" y="${notTagY}" width="${tagW}" height="${tagH}" rx="16" fill="${PROS_CONS_RED.tag}" stroke="${PROS_CONS_RED.border}" stroke-width="3"/>
      ${prosConsXIcon(leftMargin + 46, notTagY + tagH / 2, 44, PROS_CONS_RED.badge)}
      <text x="${leftMargin + 90}" y="${notTagY + tagH / 2 - (notLines.length > 1 ? 8 : -4)}" font-size="18" font-weight="800" font-family="${SKILL_SANS_FONT}" fill="${PROS_CONS_RED.tagText}" text-anchor="start">SKIP IF</text>
      ${notLines.map((l, i) => `<text x="${leftMargin + 90}" y="${notTagY + tagH / 2 + 20 + i * 22}" font-size="19" font-family="${SKILL_SANS_FONT}" fill="${SKILL_INK}" text-anchor="start">${escapeXml(l)}</text>`).join('')}`;

    const progressSvg = skillProgressBar(CANVAS_W, CANVAS_H, 6, 3);

    return `<svg width="${CANVAS_W}" height="${CANVAS_H}" xmlns="http://www.w3.org/2000/svg">
  <defs>${skillPaperDefs()}</defs>
  ${skillPaperBackground(CANVAS_W, CANVAS_H)}
  ${badgeSvg}
  ${handleSvg}
  ${headlineSvg}
  ${bodySvg}
  ${recTagSvg}
  ${notTagSvg}
  ${progressSvg}
</svg>`;
  }

  function buildProsConsRecapSlide(subject, pros, cons, handle) {
    const leftMargin = 55;
    const topMargin = 150;
    const colGap = 30;
    const colW = (CANVAS_W - leftMargin * 2 - colGap) / 2;

    const handleSvg = handle
      ? `<text x="${CANVAS_W - 55}" y="60" font-size="26" font-weight="700" font-family="${SKILL_SANS_FONT}" fill="${SKILL_INK}" text-anchor="end">${escapeXml(handle)}</text>`
      : '';

    const headerSvg = `
      <text x="${leftMargin}" y="60" font-size="40" font-weight="900" font-family="${SKILL_SANS_FONT}" fill="${SKILL_INK}" text-anchor="start">Quick Recap</text>
      <text x="${leftMargin}" y="96" font-size="22" font-family="${SKILL_SANS_FONT}" fill="#5B584F" text-anchor="start">${escapeXml(subject)}</text>
      ${handleSvg}`;

    function column(items, kind, x) {
      const isPro = kind === 'pro';
      const palette = isPro ? PROS_CONS_GREEN : PROS_CONS_RED;
      const label = isPro ? 'TOP PROS' : 'TOP CONS';
      const topN = items.slice(0, 3);
      const rowH = 78;
      let svg = `
        <rect x="${x}" y="${topMargin}" width="${colW}" height="${rowH * topN.length + 55}" rx="18" fill="#FFFFFF" stroke="${palette.border}" stroke-width="3"/>
        <text x="${x + 24}" y="${topMargin + 40}" font-size="20" font-weight="800" font-family="${SKILL_SANS_FONT}" fill="${palette.tagText}" text-anchor="start">${label}</text>`;
      topN.forEach((item, i) => {
        const rowY = topMargin + 60 + i * rowH;
        const iconCx = x + 44;
        const iconCy = rowY + 30;
        svg += isPro ? prosConsCheckIcon(iconCx, iconCy, 34, palette.badge) : prosConsXIcon(iconCx, iconCy, 34, palette.badge);
        const titleLines = wrapText(item.title, 16).slice(0, 2);
        titleLines.forEach((line, li) => {
          svg += `<text x="${x + 76}" y="${rowY + 22 + li * 24}" font-size="19" font-weight="700" font-family="${SKILL_SANS_FONT}" fill="${SKILL_INK}" text-anchor="start">${escapeXml(line)}</text>\n`;
        });
      });
      return svg;
    }

    const prosColSvg = column(pros, 'pro', leftMargin);
    const consColSvg = column(cons, 'con', leftMargin + colW + colGap);

    const footerNoteY = CANVAS_H - 190;
    const footerNoteSvg = `<text x="${CANVAS_W / 2}" y="${footerNoteY}" font-size="22" font-family="${SKILL_SCRIPT_FONT}" fill="#8C887C" text-anchor="middle">Full breakdown a few slides back ↑</text>`;

    const progressSvg = skillProgressBar(CANVAS_W, CANVAS_H, 6, 4);

    return `<svg width="${CANVAS_W}" height="${CANVAS_H}" xmlns="http://www.w3.org/2000/svg">
  <defs>${skillPaperDefs()}</defs>
  ${skillPaperBackground(CANVAS_W, CANVAS_H)}
  ${headerSvg}
  ${prosColSvg}
  ${consColSvg}
  ${footerNoteSvg}
  ${progressSvg}
</svg>`;
  }

/* Original tool description (unchanged), kept for reference:
      description: 'Generate a catchy "notebook paper" carousel as PNG + SVG, from just a topic. Content is written by EITHER Gemini (geminiApiKey / GEMINI_API_KEY) OR Claude (claudeApiKey / ANTHROPIC_API_KEY) — only one of the two is required, Gemini is tried first if both are given. That one AI call classifies which of two layouts fits the topic, decides how many genuinely distinct, high-quality items the topic actually supports, and writes the matching content, grounded with web search (Google Search for Gemini, Claude's built-in web_search tool for Claude). This is a semantic decision by the model itself, not topic-string keyword matching, so it keeps working regardless of how a topic is phrased. NOTE on images: Claude has no image-generation API, so it can only be used for the text content, never for generating pictures — this tool never needs AI-generated images anyway, since every icon is a guaranteed built-in flat vector glyph. DEFAULT LAYOUT ("list"): hook + 4 card-grid slides + closing slide (6 total), 32 items across 4 grid pages. Each grid card shows a numbered badge inline with its title, a category tag pill, and a description. The hook slide shows up to 8 of the items in a 4x2 grid of catchy, slightly-tilted cards with a soft drop shadow, each with a solid-vivid-color icon square (a built-in flat vector glyph, white on the card's own color), a colored underline accent, and a colored banner under the headline. ALTERNATE LAYOUT ("pros_cons", chosen automatically by the AI only for a genuine two-sided evaluation of ONE subject, e.g. "Claude pros and cons" or "advantages and disadvantages of remote work"): fixed 6 slides — hook (green-vs-red pros/cons split visual with real counts), a PROS slide (green cards), a CONS slide (red cards), a verdict/recommendation slide with "great for" / "skip if" tags, a top-3-pros-vs-top-3-cons recap slide, then the closing slide. Output is PNG only (no SVG). No background image, no icon files, no hero photo, no reference image, no custom colors/theme needed for either layout — the dot-grid paper background, fonts, doodle accents, and default look are all baked in. Only topic (required) plus geminiApiKey/claudeApiKey (optional — falls back to placeholder text if neither is given or both fail) are accepted.'
*/
const generateSkillCarouselInputSchema = z.object({
  topic: z.string(),
  geminiApiKey: z.string().optional(),
  claudeApiKey: z.string().optional()
});

async function generateSkillCarousel(rawInput) {
  const { topic, geminiApiKey, claudeApiKey } = generateSkillCarouselInputSchema.parse(rawInput);
  {
      // Only topic + the two API key fields are exposed to callers now.
      // Everything else this tool used to accept (outputFolder, handle,
      // referenceImagePath, totalSlides, accentColor, inkColor,
      // paperBackgroundColor, cardPalette, cardCornerRadius, cardBorderWidth,
      // iconStyle, theme, avatarPhotoPath) is fixed to its original default
      // below so the rest of the function doesn't need to change.
      const outputFolder = undefined;
      const handle = undefined;
      const referenceImagePath = undefined;
      const totalSlides = undefined;
      const accentColor = undefined;
      const inkColor = undefined;
      const paperBackgroundColor = undefined;
      const cardPalette = undefined;
      const cardCornerRadius = undefined;
      const cardBorderWidth = undefined;
      const iconStyle = undefined;
      const theme = undefined;
      const avatarPhotoPath = undefined;

      if (!OUTPUT_BUCKET) {
        return { content: [{ type: 'text', text: 'No OUTPUT_BUCKET configured (defaults to "my-custom-mcp" — set the OUTPUT_BUCKET env var to override).' }] };
      }
      const handleFinal = handle || '@theaidrill';
      // outputFolder is an S3 key prefix. Each topic gets its own
      // sub-"folder" automatically below (sanitizeFolderName(topic)) — S3
      // has no real folders, just "/"-separated keys created on upload.
      const baseFolder = (outputFolder || 'carousel-output').replace(/\/+$/, '');
      const resolvedGeminiKey = geminiApiKey || process.env.GEMINI_API_KEY;
      const resolvedClaudeKey = claudeApiKey || process.env.ANTHROPIC_API_KEY;

      // Desired slide count -> exact item count needed for the "list" layout
      // (ignored entirely by "pros_cons", which is always fixed at 6 slides).
      const desiredTotalSlides = (typeof totalSlides === 'number' && totalSlides >= 3) ? Math.round(totalSlides) : 6;
      const desiredGridPageCount = Math.max(1, desiredTotalSlides - 2);
      const targetItemCount = Math.min(SKILL_MAX_ITEMS, Math.max(SKILL_MIN_ITEMS, desiredGridPageCount * SKILL_ITEMS_PER_PAGE));


      // Manually-supplied fields always win over whatever the image analysis
      // extracted for that same field — the image just fills in anything not
      // explicitly overridden.
      const manualStyleOverrides = { accentColor, inkColor, paperBackgroundColor, cardPalette, cardCornerRadius, cardBorderWidth, iconStyle };
      let extractedStyle = {};
      let styleAnalysisStatusLine = null;
      if (referenceImagePath) {
        try {
          extractedStyle = await analyzeReferenceImageStyle(referenceImagePath, resolvedClaudeKey);
          styleAnalysisStatusLine = 'Style: analyzed your reference image with the Claude API and extracted colors/shape/icon style from it.';
        } catch (err) {
          styleAnalysisStatusLine = `⚠️ REFERENCE IMAGE STYLE ANALYSIS FAILED — generated using manual style overrides and/or defaults instead. Root cause: ${err.message}`;
        }
      }
      const resolvedStyleOverrides = { ...extractedStyle };
      for (const key of Object.keys(manualStyleOverrides)) {
        if (manualStyleOverrides[key] !== undefined) resolvedStyleOverrides[key] = manualStyleOverrides[key];
      }

      // Theme preset fills in anything not already set by a reference image
      // or explicit manual override — manual/image values always win.
      const themePreset = resolveThemePreset(theme);
      const presetStyleOverrides = {
        accentColor: themePreset.accent || themePreset.neonGreen,
        inkColor: themePreset.ink,
        paperBackgroundColor: themePreset.bg || themePreset.bgBottom,
        cardPalette: (themePreset.cardPalette || SKILL_CARD_PALETTE).map(p => p.border),
        iconStyle: themePreset.iconStyle
      };
      for (const key of Object.keys(presetStyleOverrides)) {
        if (resolvedStyleOverrides[key] === undefined) resolvedStyleOverrides[key] = presetStyleOverrides[key];
      }

      // Only affects the list layout below — the pros/cons branch never
      // receives this and keeps its own fixed green/red look untouched.
      const skillTheme = buildSkillTheme(resolvedStyleOverrides);

      // ---- One AI call decides the layout, hits the exact item count needed
      // for the requested slide count, and writes the content — tries Gemini
      // first, then falls back to Claude if only a Claude key is available,
      // so either ONE of the two keys alone is enough. ----
      let layoutType = 'list';
      let copy;
      let usedAI = false;
      let aiProviderUsed = null;
      let aiError = null;
      if (resolvedGeminiKey) {
        try {
          const result = await generateUnifiedCarouselCopy(topic, resolvedGeminiKey, targetItemCount);
          layoutType = result.layoutType;
          copy = result.data;
          usedAI = true;
          aiProviderUsed = 'Gemini';
        } catch (err) {
          aiError = `Gemini: ${err.message}`;
        }
      }
      if (!usedAI && resolvedClaudeKey) {
        try {
          const result = await generateUnifiedCarouselCopyClaude(topic, resolvedClaudeKey, targetItemCount);
          layoutType = result.layoutType;
          copy = result.data;
          usedAI = true;
          aiProviderUsed = 'Claude';
        } catch (err) {
          aiError = aiError ? `${aiError} | Claude: ${err.message}` : `Claude: ${err.message}`;
        }
      }
      if (!usedAI) {
        layoutType = 'list';
        copy = placeholderSkillCopy(topic, targetItemCount);
      }

      if (layoutType === 'pros_cons') {
        const pcCopy = copy;
        const topicFolderName = sanitizeFolderName(topic);
        const folder = `${baseFolder}/${topicFolderName} (pros-cons)`;

        const pcSavedFiles = [];

        const hookSvg = buildProsConsHookSlide(pcCopy.subject, pcCopy.hook_title, pcCopy.hook_subtitle, pcCopy.pros.length, pcCopy.cons.length, handleFinal);
        pcSavedFiles.push((await saveSlide(hookSvg, folder, 'slide_1_hook')).pngPath);

        const prosSvg = buildProsConsListSlide(pcCopy.pros, 'pro', pcCopy.subject, 1, handleFinal);
        pcSavedFiles.push((await saveSlide(prosSvg, folder, 'slide_2_pros')).pngPath);

        const consSvg = buildProsConsListSlide(pcCopy.cons, 'con', pcCopy.subject, 2, handleFinal);
        pcSavedFiles.push((await saveSlide(consSvg, folder, 'slide_3_cons')).pngPath);

        const verdictSvg = buildProsConsVerdictSlide(pcCopy.subject, pcCopy.verdict_headline, pcCopy.verdict_text, pcCopy.recommended_for, pcCopy.not_for, handleFinal);
        pcSavedFiles.push((await saveSlide(verdictSvg, folder, 'slide_4_verdict')).pngPath);

        const recapSvg = buildProsConsRecapSlide(pcCopy.subject, pcCopy.pros, pcCopy.cons, handleFinal);
        pcSavedFiles.push((await saveSlide(recapSvg, folder, 'slide_5_recap')).pngPath);

        const closingSvg = buildSkillClosingSlide(pcCopy.closing_keyword, String(pcCopy.pros.length + pcCopy.cons.length), handleFinal);
        pcSavedFiles.push((await saveSlide(closingSvg, folder, 'slide_6_closing')).pngPath);

        let pcCopyStatusLine;
        if (usedAI) {
          pcCopyStatusLine = `Copy: written by ${aiProviderUsed} based on your topic (auto-classified as a pros/cons topic).`;
        } else if (aiError) {
          pcCopyStatusLine = `Copy: AI content generation failed, so placeholder text was used instead. Error: ${aiError}`;
        } else {
          pcCopyStatusLine = 'Copy: no Gemini or Claude API key was provided (pass geminiApiKey/claudeApiKey, or set GEMINI_API_KEY/ANTHROPIC_API_KEY), so placeholder text was used.';
        }

        return {
          content: [{
            type: 'text',
            text: `${aiProviderUsed || 'The AI'} classified this topic as pros/cons and used that layout instead of the numbered-list template.\n\nGenerated ${pcSavedFiles.length} slides (1080x1350, PNG) for "${topic}" (${pcCopy.pros.length} pros, ${pcCopy.cons.length} cons) in folder: ${folder}\n${pcSavedFiles.join('\n')}\n\n${pcCopyStatusLine}\nBackground: baked-in dot-grid paper (no file needed).`
          }]
        };
      }

      const topicFolderName = sanitizeFolderName(topic);
      const folder = `${baseFolder}/${topicFolderName} (skill-list)`;

      const numberedItems = copy.items.map((it, i) => ({ ...it, number: i + 1 }));

      // Page count comes from however many items actually came back (should
      // match targetItemCount exactly whenever the AI call succeeded).
      const gridPageCount = Math.max(1, Math.ceil(numberedItems.length / SKILL_ITEMS_PER_PAGE));
      const totalSlideCount = gridPageCount + 2; // + hook + closing
      const pages = [];
      for (let p = 0; p < gridPageCount; p++) {
        pages.push(numberedItems.slice(p * SKILL_ITEMS_PER_PAGE, (p + 1) * SKILL_ITEMS_PER_PAGE));
      }

      const savedFiles = [];

      const sampleItems = numberedItems.slice(0, 8);

      // Hook card icons are always the guaranteed built-in flat vector glyphs
      // drawn directly in buildSkillHookSlide — no AI image call needed, so
      // they can never fail to render.
      const iconAiStatusLine = 'Hook card icons: built-in flat vector icons (no AI image generation needed, so they always render).';

      const themeChoice = String(theme || '4');
      let avatarResult = { uri: null, statusLine: null };
      if (themeChoice === '2') {
        avatarResult = await resolveThemeAvatar(themeChoice, resolvedGeminiKey, avatarPhotoPath, 'Standing, arms slightly raised in a casual shrug, headphones around the neck.');
      } else if (themeChoice === '3') {
        avatarResult = await resolveThemeAvatar(themeChoice, resolvedGeminiKey, avatarPhotoPath, 'Seated at a laptop, one hand on the keyboard, relaxed posture, looking slightly down at the screen then up toward camera.');
      }

      let hookSvg;
      if (themeChoice === '1') {
        hookSvg = buildTheme1HookSlide(copy.hook_title, [], copy.hook_cta, handleFinal, skillTheme);
      } else if (themeChoice === '2') {
        hookSvg = buildTheme2HookSlide(copy.hook_title, [], copy.hook_cta, handleFinal, skillTheme, avatarResult.uri);
      } else if (themeChoice === '3') {
        const statPillsData = {
          cards: sampleItems.slice(0, 4).map(it => ({
            iconKey: skillPickIconKey(it.iconKeyword, it.tag, it.title),
            title: it.title,
            subtitle: it.tag
          })),
          stats: [
            { value: numberedItems.length, label: 'ITEMS' },
            { value: gridPageCount, label: 'PAGES' },
            { value: '1', label: 'TOPIC' }
          ]
        };
        hookSvg = buildTheme3HookSlide(copy.hook_title, [], copy.hook_cta, handleFinal, skillTheme, avatarResult.uri, statPillsData);
      } else {
        hookSvg = buildSkillHookSlide(copy.hook_count_label, copy.hook_title, copy.hook_cta, sampleItems, handleFinal, numberedItems.length, totalSlideCount, skillTheme);
      }
      const hookSaved = await saveSlide(hookSvg, folder, 'slide_1_hook');
      savedFiles.push(hookSaved.pngPath);

      for (let p = 0; p < gridPageCount; p++) {
        const pageLabel = `page M${p + 1}`;
        const svg = buildSkillCardGridSlide(pages[p], pageLabel, totalSlideCount, p, handleFinal, skillTheme);
        const saved = await saveSlide(svg, folder, `slide_${p + 2}_grid`);
        savedFiles.push(saved.pngPath);
      }

      const closingSvg = buildSkillClosingSlide(copy.closing_keyword, copy.closing_count_label, handleFinal, skillTheme);
      const closingSaved = await saveSlide(closingSvg, folder, `slide_${gridPageCount + 2}_closing`);
      savedFiles.push(closingSaved.pngPath);

      let copyStatusLine;
      if (usedAI) {
        copyStatusLine = `Copy: written by ${aiProviderUsed} based on your topic.`;
        if (numberedItems.length !== targetItemCount) {
          copyStatusLine += ` Note: asked for exactly ${targetItemCount} items (for ${desiredTotalSlides} slides) but got ${numberedItems.length} genuinely real ones back, so this carousel has ${totalSlideCount} slides instead.`;
        }
      } else if (aiError) {
        copyStatusLine = `Copy: AI content generation failed, so placeholder text was used instead. Error: ${aiError}`;
      } else {
        copyStatusLine = 'Copy: no Gemini or Claude API key was provided (pass geminiApiKey/claudeApiKey, or set GEMINI_API_KEY/ANTHROPIC_API_KEY), so placeholder text was used.';
      }

      const warnings = [iconAiStatusLine, styleAnalysisStatusLine, avatarResult.statusLine].filter(s => s && s.startsWith('⚠️'));
      const warningPrefix = warnings.length ? `${warnings.join('\n\n')}\n\n` : '';
      return {
        content: [{
          type: 'text',
          text: `${warningPrefix}Generated ${savedFiles.length} slides (1080x1350, PNG) for "${topic}" (${numberedItems.length} numbered items across ${gridPageCount} grid pages) in folder: ${folder}\n${savedFiles.join('\n')}\n\n${copyStatusLine}\n${iconAiStatusLine}${styleAnalysisStatusLine ? '\n' + styleAnalysisStatusLine : ''}${avatarResult.statusLine ? '\n' + avatarResult.statusLine : ''}\nBackground: baked-in dot-grid paper (no file needed).\nColors: baked-in 8-color pastel palette, auto-cycled per item.`
        }]
      };
  }
}

// ---------- MCP layer (JSON-RPC 2.0 over HTTP) ----------
//
// v2: the plain REST handler was replaced with a Model Context Protocol
// server. Everything above is unchanged — generateSkillCarousel() already
// returns the MCP tool-result shape { content: [{ type: 'text', text }] },
// so tools/call can hand its return value straight back.

const PROTOCOL_VERSION = "2025-06-18";
const SERVER_INFO = { name: "carousel-mcp", version: "2.0.0" };
const TOOL_NAME = "generate_skill_carousel";

// Cold-start diagnostic: confirms the bundled fonts are present where
// FONTCONFIG_PATH points. Runs once per container instead of per request.
try {
  const fontsDir = "/var/task/fonts";
  const exists = fs.existsSync(fontsDir);
  console.error("[fonts diagnostic]", JSON.stringify({
    fontconfigPath: process.env.FONTCONFIG_PATH || "(not set)",
    fontsDirExists: exists,
    fontFiles: exists ? fs.readdirSync(fontsDir) : []
  }));
} catch (diagErr) {
  console.error("[fonts diagnostic] failed:", diagErr.message);
}

const TOOLS = [
  {
    name: TOOL_NAME,
    description: "Generate a catchy \"notebook paper\" carousel as PNG + SVG, from just a topic. Content is written by EITHER Gemini (geminiApiKey / GEMINI_API_KEY) OR Claude (claudeApiKey / ANTHROPIC_API_KEY) — only one of the two is required, Gemini is tried first if both are given. That one AI call classifies which of two layouts fits the topic, decides how many genuinely distinct, high-quality items the topic actually supports, and writes the matching content, grounded with web search (Google Search for Gemini, Claude\u0027s built-in web_search tool for Claude). This is a semantic decision by the model itself, not topic-string keyword matching, so it keeps working regardless of how a topic is phrased. NOTE on images: Claude has no image-generation API, so it can only be used for the text content, never for generating pictures — this tool never needs AI-generated images anyway, since every icon is a guaranteed built-in flat vector glyph. DEFAULT LAYOUT (\"list\"): hook + 4 card-grid slides + closing slide (6 total), 32 items across 4 grid pages. Each grid card shows a numbered badge inline with its title, a category tag pill, and a description. The hook slide shows up to 8 of the items in a 4x2 grid of catchy, slightly-tilted cards with a soft drop shadow, each with a solid-vivid-color icon square (a built-in flat vector glyph, white on the card\u0027s own color), a colored underline accent, and a colored banner under the headline. ALTERNATE LAYOUT (\"pros_cons\", chosen automatically by the AI only for a genuine two-sided evaluation of ONE subject, e.g. \"Claude pros and cons\" or \"advantages and disadvantages of remote work\"): fixed 6 slides — hook (green-vs-red pros/cons split visual with real counts), a PROS slide (green cards), a CONS slide (red cards), a verdict/recommendation slide with \"great for\" / \"skip if\" tags, a top-3-pros-vs-top-3-cons recap slide, then the closing slide. Output is PNG only (no SVG). No background image, no icon files, no hero photo, no reference image, no custom colors/theme needed for either layout — the dot-grid paper background, fonts, doodle accents, and default look are all baked in. Only topic (required) plus geminiApiKey/claudeApiKey (optional — falls back to placeholder text if neither is given or both fail) are accepted.",
    inputSchema: {
      type: "object",
      properties: {
        topic: {
          type: "string",
          description: "What the carousel is about, e.g. 'python libraries every data engineer should know'"
        },
        geminiApiKey: {
          type: "string",
          description: "Optional. Overrides the server's GEMINI_API_KEY for this call."
        },
        claudeApiKey: {
          type: "string",
          description: "Optional. Overrides the server's ANTHROPIC_API_KEY for this call."
        }
      },
      required: ["topic"]
    }
  }
];

export const handler = async (event = {}) => {
  const headers = event.headers ?? {};
  const supplied =
    headers["x-api-key"] ??
    headers["X-Api-Key"] ??
    (event.queryStringParameters ?? {}).key;
  const expected = process.env.MCP_API_KEY;

  // Fail closed. A missing or blank secret rejects everything, and this runs
  // before any model call or S3 write so nothing costs money first.
  if (!expected || supplied !== expected) {
    return json(401, rpcError(null, -32001, "Unauthorized"));
  }

  let req;
  try {
    req = typeof event.body === "string" ? JSON.parse(event.body) : (event.body ?? event);
  } catch {
    return json(400, rpcError(null, -32700, "Parse error"));
  }
  if (req === null || typeof req !== "object") {
    return json(400, rpcError(null, -32700, "Parse error"));
  }

  // A JSON-RPC notification has no id and must get no response body.
  if (req.id === undefined) return { statusCode: 202, body: "" };

  try {
    return json(200, { jsonrpc: "2.0", id: req.id, result: await dispatch(req) });
  } catch (e) {
    return json(200, rpcError(req.id, e.code ?? -32603, e.message));
  }
};

async function dispatch(req) {
  switch (req.method) {
    case "initialize":
      return {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO
      };
    case "tools/list":
      return { tools: TOOLS };
    case "tools/call":
      return callTool(req.params ?? {});
    default:
      throw rpcThrow(-32601, `Method not found: ${req.method}`);
  }
}

async function callTool({ name, arguments: args = {} }) {
  if (name !== TOOL_NAME) throw rpcThrow(-32602, `Unknown tool: ${name}`);
  if (typeof args.topic !== "string" || !args.topic.trim()) {
    return { content: [{ type: "text", text: 'Error: missing required field "topic".' }], isError: true };
  }

  try {
    const result = await generateSkillCarousel({
      topic: args.topic.trim(),
      geminiApiKey: typeof args.geminiApiKey === "string" ? args.geminiApiKey : undefined,
      claudeApiKey: typeof args.claudeApiKey === "string" ? args.claudeApiKey : undefined
    });

    // Also surface the slide URLs as structured data, so a client can render
    // them instead of scraping them back out of the text block.
    const files = pngUrls(result);
    return files.length
      ? { ...result, structuredContent: { topic: args.topic.trim(), slideCount: files.length, files } }
      : result;
  } catch (e) {
    return { content: [{ type: "text", text: `Error: ${e.message}` }], isError: true };
  }
}

function pngUrls(result) {
  const text = (result?.content ?? []).map((b) => b?.text ?? "").join("\n");
  return [...new Set(text.match(/https:\/\/[^\s"'<>]+\.png/gi) ?? [])];
}

const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
const rpcThrow = (code, message) => Object.assign(new Error(message), { code });
const json = (statusCode, body) => ({
  statusCode,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body)
});