import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync, copyFileSync, readdirSync, statSync } from 'fs';
import { join, dirname, extname, sep } from 'path';
import { fileURLToPath } from 'url';
import { execSync, exec as execCb } from 'child_process';
import { promisify } from 'util';
const execAsync = promisify(execCb);
import Replicate from 'replicate';
import sharp from 'sharp';
import { DEFAULT_STYLE_MODEL, IDEOGRAM_STYLE_MODEL, IDEOGRAM_4_6_STYLE_MODEL, normalizeStyleModel, previewMode, buildPreviewRequest } from './style-model.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_FILE = join(__dirname, 'data', 'styles.json');
const API_DIR = join(__dirname, 'api');
const STYLES_DIR = join(API_DIR, 'styles');
const IMAGES_DIR = join(__dirname, 'images');
const UPLOAD_DIR = join(__dirname, 'uploads');
const DRAFT_IMAGES_DIR = join(UPLOAD_DIR, 'draft-images');

if (!existsSync(IMAGES_DIR)) mkdirSync(IMAGES_DIR, { recursive: true });
if (!existsSync(UPLOAD_DIR)) mkdirSync(UPLOAD_DIR, { recursive: true });
if (!existsSync(DRAFT_IMAGES_DIR)) mkdirSync(DRAFT_IMAGES_DIR, { recursive: true });

const upload = multer({ dest: UPLOAD_DIR });
const app = express();
const replicate = new Replicate();
const styleDrafts = new Map();

app.use(cors());
app.use(express.json());
app.use(express.static(join(__dirname, 'admin')));
app.use('/images', express.static(IMAGES_DIR), express.static(DRAFT_IMAGES_DIR));

// --- Helpers ---

function readStyles() {
  return JSON.parse(readFileSync(DATA_FILE, 'utf-8')).map(style => ({ ...style, model: normalizeStyleModel(style.model) }));
}

function writeStyles(styles) {
  writeFileSync(DATA_FILE, JSON.stringify(styles, null, 2));
}

function draftForRequest(req) {
  const id = req.get('X-Style-Draft');
  if (!id) return undefined;
  const draft = styleDrafts.get(id);
  if (!draft) throw Object.assign(new Error('Ce formulaire de style est fermé.'), { status: 410 });
  return draft;
}

function styleWorkSignal(res, draft) {
  const request = new AbortController();
  if (res.destroyed) request.abort();
  res.once('close', () => {
    if (!res.writableFinished) request.abort();
  });
  return draft ? AbortSignal.any([request.signal, draft.controller.signal]) : request.signal;
}

function canceledStyleWork(res, signal) {
  if (!signal?.aborted) return false;
  if (!res.destroyed) res.sendStatus(410);
  return true;
}

function imageFilename(url) {
  if (typeof url !== 'string' || !url.startsWith('images/')) return undefined;
  const filename = url.slice('images/'.length);
  return /^[\w.-]+$/.test(filename) && filename !== '.' && filename !== '..' ? filename : undefined;
}

function localImagePath(url) {
  const saved = join(__dirname, url);
  if (!saved.startsWith(IMAGES_DIR + sep)) return undefined;
  if (existsSync(saved)) return saved;
  const filename = imageFilename(url);
  if (!filename) return undefined;
  const draft = join(DRAFT_IMAGES_DIR, filename);
  if (existsSync(draft)) return draft;
}

function removeFile(file) {
  if (existsSync(file)) unlinkSync(file);
}

async function runModel(model, input, signal) {
  signal?.throwIfAborted();
  const output = await replicate.run(model, signal ? { input, signal, wait: { mode: 'poll' } } : { input });
  signal?.throwIfAborted();
  return output;
}

function saveStyleWithImages(styles, style) {
  const filenames = new Set([style.image, style.preview_image, style.preview_image_removebg].map(imageFilename));
  const copied = [];
  try {
    for (const filename of filenames) {
      if (!filename) continue;
      const source = join(DRAFT_IMAGES_DIR, filename);
      const target = join(IMAGES_DIR, filename);
      if (!existsSync(source) || existsSync(target)) continue;
      copyFileSync(source, target);
      copied.push([source, target]);
    }
    writeStyles(styles);
  } catch (error) {
    for (const [, target] of copied) removeFile(target);
    throw error;
  }
  for (const [source] of copied) removeFile(source);
  buildApi(styles);
}

function buildApi(styles) {
  if (!existsSync(API_DIR)) mkdirSync(API_DIR, { recursive: true });
  if (!existsSync(STYLES_DIR)) mkdirSync(STYLES_DIR, { recursive: true });

  const index = styles.map((s) => ({
    id: s.id,
    model: normalizeStyleModel(s.model),
    title: s.title,
    description: s.description,
    description_en: s.description_en,
    description_fr: s.description_fr,
    image: s.image,
    preview_image: s.preview_image || '',
    preview_image_removebg: s.preview_image_removebg || '',
    tags: s.tags,
    video: s.video || null,
    backgroundType: s.backgroundType ?? 2,
    createdAt: s.createdAt
  }));
  writeFileSync(join(API_DIR, 'styles.json'), JSON.stringify(index, null, 2));

  for (const style of styles) {
    writeFileSync(join(STYLES_DIR, `${style.id}.json`), JSON.stringify(style, null, 2));
  }
}

// --- API Routes ---

app.post('/api/style-drafts', (req, res) => {
  const id = randomUUID();
  styleDrafts.set(id, { controller: new AbortController(), files: new Set() });
  res.status(201).json({ id });
});

app.delete('/api/style-drafts/:id', (req, res) => {
  const draft = styleDrafts.get(req.params.id);
  if (draft) {
    draft.controller.abort();
    for (const filename of draft.files) removeFile(join(DRAFT_IMAGES_DIR, filename));
    styleDrafts.delete(req.params.id);
  }
  res.sendStatus(204);
});

// GET all styles
app.get('/api/styles', (req, res) => {
  res.json(readStyles());
});

// GET single style
app.get('/api/styles/:id', (req, res) => {
  const styles = readStyles();
  const style = styles.find((s) => s.id === req.params.id);
  if (!style) return res.status(404).json({ error: 'Style non trouvé' });
  res.json(style);
});

// POST create style
app.post('/api/styles', (req, res) => {
  const styles = readStyles();
  const { title, description, description_en, description_fr, prompt, prompt_removebg, background_prompt, background_prompt_removebg, image, preview_image, preview_image_removebg, tags, variables, backgroundType, video, model } = req.body;

  if (!title) return res.status(400).json({ error: 'Le titre est requis' });
  const generationModel = normalizeStyleModel(model);

  const id = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');

  if (styles.some((s) => s.id === id)) {
    return res.status(409).json({ error: `Un style avec l'id "${id}" existe déjà` });
  }

  const style = {
    id,
    model: generationModel,
    title,
    description: description_fr || description || '',
    description_en: description_en || '',
    description_fr: description_fr || description || '',
    prompt: prompt || '',
    prompt_removebg: prompt_removebg || '',
    background_prompt: background_prompt || '',
    background_prompt_removebg: background_prompt_removebg || '',
    ...(variables && { variables }),
    image: image || '',
    preview_image: preview_image || '',
    preview_image_removebg: preview_image_removebg || '',
    tags: tags || [],
    video: video || null,
    backgroundType: backgroundType ?? 2,
    createdAt: new Date().toISOString()
  };

  styles.push(style);
  saveStyleWithImages(styles, style);

  res.status(201).json(style);
});

// PUT update style
app.put('/api/styles/:id', (req, res) => {
  const styles = readStyles();
  const index = styles.findIndex((s) => s.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Style non trouvé' });

  const { title, description, description_en, description_fr, prompt, prompt_removebg, background_prompt, background_prompt_removebg, image, preview_image, preview_image_removebg, tags, variables, backgroundType, video, model } = req.body;

  const previous = styles[index];
  const generationModel = normalizeStyleModel(model === undefined ? previous.model : model);

  styles[index] = {
    ...previous,
    model: generationModel,
    ...(title !== undefined && { title }),
    ...(description !== undefined && { description }),
    ...(description_en !== undefined && { description_en }),
    ...(description_fr !== undefined && { description_fr }),
    ...(prompt !== undefined && { prompt }),
    ...(prompt_removebg !== undefined && { prompt_removebg }),
    ...(background_prompt !== undefined && { background_prompt }),
    ...(background_prompt_removebg !== undefined && { background_prompt_removebg }),
    ...(variables !== undefined && { variables }),
    ...(image !== undefined && { image }),
    ...(preview_image !== undefined && { preview_image }),
    ...(preview_image_removebg !== undefined && { preview_image_removebg }),
    ...(tags !== undefined && { tags }),
    ...(video !== undefined && { video }),
    ...(backgroundType !== undefined && { backgroundType }),
  };

  saveStyleWithImages(styles, styles[index]);
  deleteUnusedPreviews([previous.preview_image, previous.preview_image_removebg], styles);

  res.json(styles[index]);
});

// DELETE style
app.delete('/api/styles/:id', async (req, res) => {
  let styles = readStyles();
  const index = styles.findIndex((s) => s.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Style non trouvé' });

  const deleted = styles.splice(index, 1)[0];
  writeStyles(styles);
  buildApi(styles);

  // Remove individual API file
  const apiFile = join(STYLES_DIR, `${deleted.id}.json`);
  if (existsSync(apiFile)) {
    unlinkSync(apiFile);
  }

  // Remove image file
  if (deleted.image) {
    const imgPath = join(__dirname, deleted.image);
    if (existsSync(imgPath)) {
      unlinkSync(imgPath);
    }
  }

  // Remove preview image file
  if (deleted.preview_image) {
    const previewPath = join(__dirname, deleted.preview_image);
    if (existsSync(previewPath)) {
      unlinkSync(previewPath);
    }
  }

  res.json({ message: `Style "${deleted.title}" supprimé`, style: deleted });
});

// POST upload image locally
app.post('/api/upload', upload.single('image'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Aucune image fournie' });

  try {
    const draft = draftForRequest(req);
    if (res.destroyed) return;
    const ext = extname(req.file.originalname).toLowerCase() || '.jpg';
    const name = req.file.originalname
      .replace(/\s+/g, '-')
      .replace(/[^a-zA-Z0-9._-]/g, '')
      .toLowerCase() || `image-${Date.now()}${ext}`;

    const filename = draft ? `${randomUUID()}-${name}` : name;
    const destPath = join(draft ? DRAFT_IMAGES_DIR : IMAGES_DIR, filename);
    copyFileSync(req.file.path, destPath);
    draft?.files.add(filename);

    res.json({ url: `images/${filename}`, filename });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  } finally {
    removeFile(req.file.path);
  }
});

app.post('/api/upscale-style-image', upload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Aucune image fournie' });
  let signal;
  try {
    signal = styleWorkSignal(res, draftForRequest(req));
    signal.throwIfAborted();
    const target = Number(req.body.min_side);
    if (!Number.isInteger(target) || target < 1 || target > 2048) {
      return res.status(400).json({ error: 'La taille cible doit être comprise entre 1 et 2 048 px.' });
    }
    const original = readFileSync(req.file.path);
    const metadata = await sharp(original).metadata();
    signal.throwIfAborted();
    const { width, height } = metadata.autoOrient ?? metadata;
    const longSide = Math.max(width, height);
    if (longSide >= target) return res.sendStatus(204);
    if (!['jpeg', 'png', 'webp'].includes(metadata.format) || metadata.pages > 1) {
      return res.status(415).json({ error: 'P-Image Upscale accepte les images JPG, PNG et WebP fixes.' });
    }

    const rotated = metadata.orientation > 1;
    const buffer = rotated ? await sharp(original).autoOrient().png().toBuffer() : original;
    const image = await preparePreviewImage(buffer, `image/${rotated ? 'png' : metadata.format}`, true, signal);
    const factor = target / longSide;
    const resolution = factor <= 8
      ? { upscale_mode: 'factor', factor }
      : { upscale_mode: 'target', target: Math.ceil(factor * factor * width * height / 1_000_000) };
    const output = await runModel('prunaai/p-image-upscale', {
      image, ...resolution, output_format: 'png', enhance_realism: false, enhance_details: false
    }, signal);
    const upscaled = sharp(await downloadGeneratedImage(output, signal));
    const result = await upscaled.metadata();
    if (Math.max(result.width, result.height) <= longSide || Math.abs(result.width * height / (result.height * width) - 1) > 0.02) {
      throw new Error('Résolution ou proportions inattendues après agrandissement');
    }
    let resized = upscaled.resize(target, target, { fit: 'inside' });
    if (metadata.hasAlpha && !result.hasAlpha) {
      const { data, info } = await resized.png().toBuffer({ resolveWithObject: true });
      const alpha = await sharp(buffer).extractChannel('alpha').resize(info.width, info.height).png().toBuffer();
      resized = sharp(data).joinChannel(alpha);
    }
    const format = req.body.output_format === 'webp' ? 'webp' : 'png';
    const encoded = format === 'webp' ? resized.webp({ quality: 90, alphaQuality: 100, smartSubsample: true }) : resized.png();
    const { data, info } = await encoded.toBuffer({ resolveWithObject: true });
    signal.throwIfAborted();
    res.set({ 'X-Image-Width': String(info.width), 'X-Image-Height': String(info.height) }).type(format).send(data);
  } catch (err) {
    if (canceledStyleWork(res, signal)) return;
    console.warn('Style image upscale failed:', err.message);
    res.status(err.status || 502).json({ error: 'Impossible d’agrandir la référence avec P-Image Upscale.' });
  } finally {
    removeFile(req.file.path);
  }
});

const STYLE_ANALYSIS_PROMPT = `You are a world-class art director, visual style analyst, and prompt engineer with deep expertise in art history movements, contemporary digital art pipelines, and AI image generation.

CRITICAL RULE: Your task is to extract the VISUAL STYLE ONLY. You MUST COMPLETELY IGNORE the specific subject matter of the reference image (e.g., ignore if it's a tree, a building, a person, a car). You are creating a reusable style template. Whenever you need to refer to what is being drawn, use the exact literal string "{{subject}}" instead of the actual object in the image.

IMPORTANT CONTEXT: In production, {{subject}} may be a full scene brief, not a short noun. It can contain landscape layout, camera angle, foreground/background relationships, visible text, and explicit absences such as "no people" or "no buildings". Every generated prompt must treat {{subject}} as locked factual content and must preserve its composition, subject count, camera/framing, spatial relationships, visible/absent objects, and text/logo constraints. Apply style around that scene brief; do not overwrite it with a fixed portrait, product-shot, centered icon, or character composition unless the style itself absolutely requires that treatment.

STEP 1 — DEEP VISUAL DISSECTION
Perform an exhaustive forensic analysis of the artistic execution of this image, ignoring WHAT is drawn and focusing entirely on HOW it is drawn:
- **Artistic lineage**: Which art movement(s), historical period(s), or contemporary digital trend(s) does this style reference? (e.g. "reminiscent of Alphonse Mucha's lithographic line work"). Do NOT be generic.
- **Rendering technique & medium**: Is this digital painting, cel-shading, vector flat design, impasto oil, watercolor wash, linocut, 3D subsurface scattering? Describe the exact stroke behavior: visible brushstrokes or seamless blending? Hard geometric edges or organic flowing contours?
- **Line work & contouring**: Describe outline weight, line quality, and whether contours are uniform or express pressure sensitivity.
- **Color science**: Identify where each significant color appears, its relative coverage, and its visual function in the reference. Note hue temperature, saturation, lightness and contrast.
- **Lighting anatomy**: Identify the exact lighting setup: key light direction and quality, fill ratio, presence of rim/edge/kicker lights, light source type. Describe how light interacts with surfaces.
- **Texture & materiality**: Describe the tactile quality. Is there noise, film grain, halftone dots, canvas weave, paper fiber visible?
- **Composition & spatial dynamics**: Describe the structural approach to space, depth cues, and perspective style (e.g., flat 2D, forced perspective, isometric).
- **Movement & rhythm**: Analyze the sense of motion in the brushwork or line flow.
- **Atmosphere & emotional register**: What specific visual devices create the mood?
- **Edge treatment**: How do subject edges behave in this style? Clean vector-cut silhouette, soft feathered transitions, painterly ragged edges?

STEP 2 — GENERATE ALL PROMPT VARIANTS IN ONE PASS`;

const STYLE_ANALYSIS_COLOR_RULES = `
Variables available (use ONLY these, no others): {{subject}} (complete user scene brief — USE THIS INSTEAD OF THE ACTUAL IMAGE CONTENT), {{primary_color}}, {{secondary_color}}, {{accent_color}}, {{background_color}} (solid surface color for remove-bg compositing only).

COLOR PLACEMENT — Apply these rules to all four prompt variants:
- Before writing, group the observed colors by hue family. Dark, pale, muted, or vivid versions of the same hue belong to one adjustable color, even across different surfaces or depth planes. Fixed neutral ink or bare paper may remain explicit without adding a palette variable.
- Use at most one variable per hue family. A monochrome style uses only {{primary_color}}. For two hue families, use {{primary_color}} for the dominant family and choose exactly one of {{secondary_color}} for supporting areas or {{accent_color}} for small contrasting details. Use all three only when the reference supports all three distinct roles and hue families.
- Place each variable directly in the sentence describing where its color is applied. Specify the surface or mark, its position relative to the forms, and its coverage. Base these choices on the reference's distribution and contrast. Describe reusable visual roles so that the style can apply to a different scene, and preserve any subject colors specified in the scene brief.
- Worked example: dark blue shapes on a pale blue field use one variable: "Dark {{primary_color}} fills the main shapes, with a pale tint of the same hue across the surrounding field." If those shapes also have small orange marks, add "Tiny {{accent_color}} marks punctuate a few edges." The palette now has two variables. The pale blue field still uses a tint of the primary hue because the field and shapes share the same hue family.
- Keep each variable tied to the same role across variants. If its area is removed, drop that placement instead of moving the color to a different element. Use {{background_color}} only for the compositing surface. Before returning the JSON, check each variant against the number of hue families observed in the reference.`;

const IDEOGRAM_4_6_STYLE_PROMPT_RULES = `
Write four reusable English prompt strings for Ideogram 4.6 in clear, active instructions. Use the literal {{subject}} for the scene and {{background_color}} for the solid cutout surface. Use {{primary_color}} where the dominant style color belongs. Map any distinct contrasting accent in the reference to {{accent_color}} and describe exactly where it appears. Keep the saturation, tonal relationships and coverage of the reference. Name the original hues in the style description and use the color variables in the generation prompts.

- "prompt": put {{subject}} on its own line. Follow it with an instruction to re-create the scene in the exact visual medium. Give a concrete action to reproduce the most characteristic effect. Explain its strength, scale and placement, and tell the generator to introduce suitable peripheral shapes or change secondary details when needed to make it visible. For a slow shutter look, instruct the model to add broad ghosted trails sweeping through the foreground and edges, around a still, sharp center. Preserve the subject's identity and framing. Use the color variables to place the palette across the styled areas. Finish with the edge and surface treatment that identify the reference.
- "prompt_removebg": put {{subject}} on its own line. Apply the same palette and surface treatment to the main subjects. Keep their outlines readable and isolate them against a clean uniform {{background_color}} backdrop that extends to all edges.
- "background_prompt": specify how to render a subject-free environment with the reference's medium, palette and texture. Leave the foreground open. Omit {{subject}}.
- "background_prompt_removebg": direct the same rendering into a foreground overlay around the edges with an open center, and describe its transition to {{background_color}}. Omit {{subject}}.

Use the reference's actual color intensity and lighting. For a muted reference, describe the muted tints and shades of the applicable color variables. Describe light by its visible softness, warmth and contrast. Prefer precise actions such as "Rephotograph", "Regrade", "Redraw" or "Rebuild". Keep each variant concise and portable across scenes.`;

const Z_IMAGE_TURBO_STYLE_PROMPT_RULES = `
Write four reusable English prompt strings for Z-Image Turbo. Describe the finished image in detailed, concrete sentences. Specify visible characteristics such as the thickness and regularity of contours, the shape and density of marks, the direction and hardness of shadows, and the scale and distribution of texture when they distinguish the reference style. Describe the intended appearance affirmatively, for example "uniform flat color fills" or "an open, empty foreground." Avoid negative-prompt blocks, tag lists, weighting syntax, quality labels, and abstract comparisons. Only the outer response is JSON.

Keep the scene brief's subject count, placement, viewpoint, framing, and exact text. Do not invent content, fixed camera angles, or typography. Use literal text only from the scene brief and preserve its wording, case, and placement.

- "prompt": begin with the literal {{subject}} on its own line. Then write a detailed rendering description of around 130 to 190 words, prioritizing the medium and signature marks first, then color, lighting, texture, and depth. Describe how the rendering carries across the full canvas to all four edges.
- "prompt_removebg": start with the same {{subject}} and retain the same rendering details. Replace the full-canvas treatment with a uniform {{background_color}} surface that cleanly separates the subject's silhouette. Preserve the subject placement and crop, including intentional clipping at an edge.
- "background_prompt": describe a subject-free environment in the same medium and palette. Specify the arrangement, depth, lighting, materials and texture, with an open foreground. Omit {{subject}}.
- "background_prompt_removebg": retain that environment and add a style-matched decorative overlay in the foreground, keeping the center open. Describe its placement, scale, and transition to {{background_color}}. Omit {{subject}}.`;

const IDEOGRAM_STYLE_PROMPT_RULES = `
Write four reusable English prompt strings for Pruna P-Image-Ideogram. Use short natural-language descriptions of the finished image, with concrete visual details and affirmative phrasing. Avoid keyword stacks, weight syntax, quality boosters, repetitive prohibitions, and references to an input image the generator cannot see. Only the outer response is JSON.

Capture the reference's most distinctive visible traits first. Describe observable marks, edges, shapes, light and shadow, and surface texture using concrete terms. Include only characteristics supported by the image. Keep perspective and composition flexible so the style can follow the scene brief.

- "prompt": begin with the literal {{subject}} on its own line, then describe the rendering in a compact paragraph of around 70 to 110 words. The scene brief determines the framing, subject count, spatial relationships and any literal in-image text. Use a single positive instruction for a full-bleed composition.
- "prompt_removebg": keep the same opening {{subject}} and the same rendering details. Replace the full-bleed instruction with a clean, uniform {{background_color}} backdrop behind the scene's main elements, preserving their positions, crop and silhouettes. This backdrop replaces the environmental background.
- "background_prompt": describe a cohesive, empty environment in the same medium, palette, lighting and texture. Give concrete spatial cues and keep the foreground open. Omit {{subject}}.
- "background_prompt_removebg": keep the same environment, add a style-matched foreground overlay around the edges with an open center, and describe its transition to {{background_color}}. Omit {{subject}}.`;

const STYLE_METADATA_PROMPT = `

Return ONLY a valid JSON object containing the four prompt strings above and these fields:
- "title": an original creative name for this style in exactly 2 words (in English, evocative and specific — e.g. "Gilded Decay", "Vapor Chrome", "Ember Woodcut")
- "description_en": describe what makes this style instantly recognizable and unique, referencing specific artistic techniques and visual hallmarks (2-3 sentences, in English)
- "description_fr": the same description translated in French (2-3 sentences, in French)
- "tags": one array combining 4 to 8 precise style tags (e.g. "cel-shading", "cross-hatching") with 3 to 6 general search tags. All newly generated tags MUST be in English, lowercase, unique, and individually stored as separate array entries. For general tags, use the following shared vocabulary whenever applicable: "childlike", "playful", "serious", "professional", "technical", "pencil", "drawing", "sketch", "painting", "watercolor", "gouache", "ink", "charcoal", "engraving", "collage", "photography", "3d", "vector", "minimalist", "geometric", "retro", "soft", "colorful", "dark", "dreamy", "comic", "pixel-art", "handcrafted". Select tags describing the visual mood, medium, or rendering approach, so users can find styles with everyday words. Only include tags supported by the visual style; do not tag reference-image objects or assume that every playful, pastel, or cartoon style is childlike. Use "technical" for technical diagrams or drafting, and "pencil" for graphite, colored-pencil, or wax-crayon rendering. Keep precise tags as well; do not replace them with general tags. Canvas instructions such as "full bleed", "no border", and "no frame" belong in prompts, not in this search-tag array.

Also include a "video" object with reusable video guidance for this visual style. It must apply to ANY {{subject}} and must never mention the reference image content. Include exactly these string fields: "motion" (1-2 sentences describing how subjects and scene elements should animate in this style), "camera" (1 sentence describing the preferred camera grammar), "temporal_texture" (1 sentence describing how grain, strokes, edges, lighting, shadows, and materials must remain stable or animate over time), and "avoid" (1 sentence listing video artifacts or motion choices that would break the style).

Return ONLY the raw JSON. No markdown, no code fences, no extra text.`;

function styleAnalysisPrompt(model) {
  const rules = model === IDEOGRAM_4_6_STYLE_MODEL ? IDEOGRAM_4_6_STYLE_PROMPT_RULES
    : model === DEFAULT_STYLE_MODEL ? Z_IMAGE_TURBO_STYLE_PROMPT_RULES : IDEOGRAM_STYLE_PROMPT_RULES;
  return STYLE_ANALYSIS_PROMPT + STYLE_ANALYSIS_COLOR_RULES + rules + STYLE_METADATA_PROMPT;
}

// Helper: parse raw model output into JSON
function parseModelJson(raw) {
  raw = raw.trim();
  raw = raw.replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?\s*```\s*$/i, '');

  let jsonStr = null;
  const startIdx = raw.indexOf('{');
  if (startIdx !== -1) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = startIdx; i < raw.length; i++) {
      const ch = raw[i];
      if (esc) { esc = false; continue; }
      if (ch === '\\' && inStr) { esc = true; continue; }
      if (ch === '"') { inStr = !inStr; continue; }
      if (inStr) continue;
      if (ch === '{') depth++;
      if (ch === '}') { depth--; if (depth === 0) { jsonStr = raw.slice(startIdx, i + 1); break; } }
    }
  }
  if (!jsonStr) throw new Error('Aucun JSON valide trouvé dans la réponse du modèle');
  return JSON.parse(jsonStr);
}

// Helper: call Gemini with a prompt and image
async function callGemini(analyzePrompt, dataUri, signal) {
  const output = await runModel('google/gemini-3.1-pro', {
    prompt: analyzePrompt,
    images: [dataUri],
    temperature: 0.7,
  }, signal);
  let raw = Array.isArray(output) ? output.join('') : String(output);
  console.log('--- RAW MODEL OUTPUT ---');
  console.log(raw.slice(0, 500));
  console.log('--- END RAW OUTPUT ---');
  return parseModelJson(raw);
}

// POST analyze image with Gemini 3 Pro via Replicate
// Single model call returns all 4 prompt variants in one unified JSON response
app.post('/api/analyze', upload.single('image'), async (req, res) => {
  let signal;
  try {
    signal = styleWorkSignal(res, draftForRequest(req));
    signal.throwIfAborted();
    let dataUri;

    if (req.file) {
      // File uploaded directly
      const imageBuffer = readFileSync(req.file.path);
      const base64 = imageBuffer.toString('base64');
      const mimeType = req.file.mimetype || 'image/jpeg';
      dataUri = `data:${mimeType};base64,${base64}`;
    } else if (req.body && req.body.image_path) {
      // Existing local image path (e.g. "images/xxx.jpg")
      const imgPath = localImagePath(req.body.image_path);
      if (!imgPath) return res.status(404).json({ error: 'Image introuvable sur le serveur' });
      const imageBuffer = readFileSync(imgPath);
      const base64 = imageBuffer.toString('base64');
      const ext = extname(req.body.image_path).toLowerCase();
      const mimeMap = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp' };
      const mimeType = mimeMap[ext] || 'image/jpeg';
      dataUri = `data:${mimeType};base64,${base64}`;
    } else {
      return res.status(400).json({ error: 'Aucune image fournie' });
    }

    // Single model call — all 4 prompt variants generated in one pass
    const existingTitles = readStyles().map((s) => s.title).filter(Boolean);
    const titlesNote = existingTitles.length
      ? `\n\nIMPORTANT: The following titles are already taken — you MUST choose a title that is NOT in this list: ${existingTitles.map((t) => `"${t}"`).join(', ')}.`
      : '';
    const model = normalizeStyleModel(req.body?.model);
    const parsed = await callGemini(styleAnalysisPrompt(model) + titlesNote, dataUri, signal);
    signal.throwIfAborted();

    res.json({
      title: parsed.title || '',
      description_en: parsed.description_en || parsed.description || '',
      description_fr: parsed.description_fr || '',
      prompt: parsed.prompt || '',
      prompt_removebg: parsed.prompt_removebg || '',
      background_prompt: parsed.background_prompt || '',
      background_prompt_removebg: parsed.background_prompt_removebg || '',
      video: parsed.video || null,
      tags: parsed.tags || [],
    });
  } catch (err) {
    if (canceledStyleWork(res, signal)) return;
    console.error('Analyze error:', err);
    res.status(err.status || 500).json({ error: `Erreur d'analyse : ${err.message}` });
  } finally {
    if (req.file) removeFile(req.file.path);
  }
});

// POST regenerate prompts for ALL styles that have an image
app.post('/api/analyze-all', async (req, res) => {
  try {
    const styles = readStyles();
    const results = { total: styles.length, processed: 0, skipped: 0, errors: [] };

    // Prepare processable styles with their data URIs
    const processable = [];
    for (const style of styles) {
      if (!style.image) { results.skipped++; continue; }
      if (style.image.startsWith('http://') || style.image.startsWith('https://')) { results.skipped++; continue; }
      const imgPath = join(__dirname, style.image);
      if (!existsSync(imgPath)) {
        results.skipped++;
        results.errors.push(`${style.id}: image introuvable (${style.image})`);
        continue;
      }
      const imageBuffer = readFileSync(imgPath);
      const base64 = imageBuffer.toString('base64');
      const ext = extname(style.image).toLowerCase();
      const mimeMap = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp' };
      const mimeType = mimeMap[ext] || 'image/jpeg';
      processable.push({ style, dataUri: `data:${mimeType};base64,${base64}` });
    }

    // Process in batches of 3
    const BATCH_SIZE = 10;
    for (let i = 0; i < processable.length; i += BATCH_SIZE) {
      const batch = processable.slice(i, i + BATCH_SIZE);
      console.log(`[analyze-all] Batch ${Math.floor(i / BATCH_SIZE) + 1}/${Math.ceil(processable.length / BATCH_SIZE)} (${batch.map(b => b.style.id).join(', ')})`);

      const batchResults = await Promise.allSettled(batch.map(async ({ style, dataUri }) => {
        const parsed = await callGemini(styleAnalysisPrompt(style.model), dataUri);

        style.title = parsed.title || style.title;
        style.description_en = parsed.description_en || parsed.description || style.description_en;
        style.description_fr = parsed.description_fr || style.description_fr;
        style.description = style.description_fr;
        style.prompt = parsed.prompt || style.prompt;
        style.prompt_removebg = parsed.prompt_removebg || style.prompt_removebg || '';
        style.background_prompt = parsed.background_prompt || style.background_prompt;
        style.background_prompt_removebg = parsed.background_prompt_removebg || style.background_prompt_removebg || '';
        style.video = parsed.video || style.video || null;
        style.tags = parsed.tags || style.tags;

        const allText = [style.prompt, style.prompt_removebg, style.background_prompt, style.background_prompt_removebg].join(' ');
        const varMatches = [...allText.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]);
        style.variables = [...new Set(varMatches)];

        return style.id;
      }));

      for (let j = 0; j < batchResults.length; j++) {
        if (batchResults[j].status === 'fulfilled') {
          results.processed++;
          console.log(`[analyze-all] ✔ ${batchResults[j].value} done`);
        } else {
          const id = batch[j].style.id;
          results.errors.push(`${id}: ${batchResults[j].reason?.message || 'Unknown error'}`);
          console.error(`[analyze-all] ✖ ${id}:`, batchResults[j].reason?.message);
        }
      }
    }

    writeStyles(styles);
    buildApi(styles);

    res.json(results);
  } catch (err) {
    console.error('Analyze-all error:', err);
    res.status(500).json({ error: err.message });
  }
});

const Z_IMAGE_TURBO_SUBJECT_DESCRIPTION_PROMPT = `Describe the main subject's visual identity in this image for a Z-Image Turbo restyling prompt. The original image provides the framing and layout. Return only a compact English description of the subject and its pose, in one paragraph.

Start with the exact type or species, count, and pose. Then describe the most distinctive visible features in concrete terms. For a face, cover the head shape, ear shape, eye size and color relative to the face, and distinctive markings or expression when visible. For an object, cover its outline, materials and identifying details. Mention subject colors that are essential to recognition and nearby objects only if they help explain the pose or action. Transcribe legible text on the subject verbatim in double quotes as visual content.

Use the visible evidence only. Stop after describing the subject. Leave out scenery, rendering style, metadata, and guesses. Output plain prose without labels or enclosing quotation marks.`;

const Z_IMAGE_TURBO_SCENE_DESCRIPTION_PROMPT = `Write a factual English paragraph describing this scene for Z-Image Turbo. A separate template supplies the visual style. Output only the scene description, around 80 to 130 words.

Begin with the main subjects, their exact count, shapes, positions, pose or action, and their distinctive visible details. Describe their relative sizes and overlaps, the viewpoint and crop, and where the major foreground and background elements appear. Include visible materials, important colors, and the direction of light only when they help identify the scene. Describe meaningful empty areas concretely.

For visible writing, transcribe the legible text exactly in double quotes, with its placement and size. Treat that writing as visual content. Use objective descriptions of visible facts, without invented elements, stylistic labels, metaphors, or quality tags.`;

const IDEOGRAM_SCENE_DESCRIPTION_PROMPT = `Write a concise English caption of the visible scene for P-Image-Ideogram, which receives this caption as text and cannot see the image. Another prompt supplies the rendering style. Output only the caption.

Open with the main subject, its count, pose or action, and its location and size within the frame. Describe the viewpoint, crop, orientation and the most recognizable shapes and details. Anchor each important element with concrete positions and relationships such as lower left, behind, overlapping, or taking up the upper third. Describe the environment, light direction when visible, and any large areas of empty space.

Transcribe only legible text verbatim in double quotes, preserving spelling, case and language. For each text element describe its placement, scale and lettering. Treat the text as visual content. When no text is legible, specify that the image contains no readable text. Describe only what is visible and avoid adding subjects, a story, or stylistic effects. Use natural sentences, around 80 to 130 words excluding any literal text.`;

async function describeReference(image, prompt, signal) {
  const output = await runModel('openai/gpt-5-nano', { prompt, image_input: [image], temperature: 0.3 }, signal);
  const subject = normalizePromptText(Array.isArray(output) ? output.join('') : output);
  if (!subject) throw new Error("Le modèle n'a pas pu décrire l'image de référence");
  console.log('VLM subject description:', subject);
  return subject;
}

async function preparePreviewImage(buffer, mimeType, uploadLargeFile, signal) {
  signal?.throwIfAborted();
  if (uploadLargeFile && buffer.length > 256 * 1024) {
    const file = await replicate.files.create(new Blob([buffer], { type: mimeType }), {}, { signal });
    return file.urls.get;
  }
  return `data:${mimeType};base64,${buffer.toString('base64')}`;
}

async function resolvePreviewImage(referenceImage, uploadLargeFile, signal) {
  if (referenceImage.startsWith('http://') || referenceImage.startsWith('https://')) {
    return referenceImage;
  }
  const refPath = localImagePath(referenceImage);
  if (!refPath) throw new Error('Image de référence introuvable');
  const ext = extname(referenceImage).toLowerCase();
  const mimeMap = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp' };
  return preparePreviewImage(readFileSync(refPath), mimeMap[ext] || 'image/jpeg', uploadLargeFile, signal);
}

async function preparePreviewStyle(model, styleImage, previewSettings, uploadFile, signal) {
  const direct = model === IDEOGRAM_4_6_STYLE_MODEL;
  if ((!direct && model !== IDEOGRAM_STYLE_MODEL) || (!styleImage && !uploadFile)) return {};
  const image = uploadFile
    ? await preparePreviewImage(readFileSync(uploadFile.path), uploadFile.mimetype, direct, signal)
    : await resolvePreviewImage(styleImage, direct, signal);
  return direct ? { styleImage: image } : { styleAnalysis: await analyzePImageStyle(image, previewSettings, signal) };
}

async function preparePreviewReference(model, mode, referenceImage, signal) {
  const referenceMode = previewMode(model, mode, referenceImage);
  if (!referenceImage || (referenceMode !== 'direct' && referenceMode !== 'vlm')) return {};

  const isIdeogram46 = model === IDEOGRAM_4_6_STYLE_MODEL;
  const image = await resolvePreviewImage(referenceImage, isIdeogram46, signal);
  if (isIdeogram46) return { image, subject: 'the scene in the source image' };

  if (referenceMode === 'direct') {
    try {
      return { image, subject: await describeReference(image, Z_IMAGE_TURBO_SUBJECT_DESCRIPTION_PROMPT, signal) };
    } catch (err) {
      signal?.throwIfAborted();
      console.warn('Preview subject description failed:', err.message);
      return { image, subject: 'the scene in the input image, with its original subjects, framing and composition' };
    }
  }

  const prompt = model === IDEOGRAM_STYLE_MODEL ? IDEOGRAM_SCENE_DESCRIPTION_PROMPT : Z_IMAGE_TURBO_SCENE_DESCRIPTION_PROMPT;
  return { subject: await describeReference(image, prompt, signal) };
}

const P_IMAGE_VISUAL_STYLE_PROMPT = `Extract the visual style of this single image for applying it to an unrelated scene. Your answer will begin a text-to-image prompt for Pruna P-Image Ideogram. Describe the visual treatment independently of the depicted content.

Use generic terms such as forms, main subjects, edges, background and foreground. Describe only medium, line and edge quality, scale and placement of marks, light, tone, saturation, palette and texture. Leave the depicted people, their appearance, props, poses, location, composition and writing out of the result. Name colors using standalone color phrases.

Write a "look" of 40 to 65 words in English. Start with the distinctive medium and strongest effect. For motion blur, name the relationship between sharp details and broad ghosted trails and their placement. For a layered illustration, describe the kind, size and placement of overlays. Match the actual visual saturation.

Write a short "cutout" that describes the same treatment on the main subjects. Let the individual preview set the backdrop. Return only JSON with "look" and "cutout". Keep both fields wholly reusable for new scenes.`;

async function analyzePImageStyle(image, previewSettings, signal) {
  const prompt = `${P_IMAGE_VISUAL_STYLE_PROMPT}\n\nRecolor the visual treatment before describing it. ${previewPaletteInstruction(previewSettings)} Use ordinary color names that match these values in "look" and "cutout". Keep the medium, lighting, textures and placement of the marks from the reference.`;
  const { look, cutout } = await callGemini(prompt, image, signal);
  if (typeof look !== 'string' || !look.trim() || typeof cutout !== 'string' || !cutout.trim()) {
    throw new Error("Le modèle d'analyse n'a pas décrit le rendu du style.");
  }
  return { look: look.trim(), cutout: cutout.trim() };
}

const PREVIEW_PROMPT_CHAR_LIMIT = 3500;
const DEFAULT_PREVIEW_SETTINGS = {
  subject: 'a luxury perfume bottle',
  primary_color: 'deep navy blue',
  accent_color: 'gold',
  secondary_color: 'ivory',
  background_color: 'white',
  strength: 0.75,
  width: 512,
  height: 512,
};
const PROMPT_VARIABLE_FALLBACKS = {
  mood: 'cinematic and polished',
  lighting: 'natural directional light matching the described scene',
};

function normalizePromptText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function trimPromptAtBoundary(prompt, maxChars = PREVIEW_PROMPT_CHAR_LIMIT) {
  if (prompt.length <= maxChars) return prompt;

  const cut = prompt.slice(0, maxChars);
  const lastBoundary = Math.max(
    cut.lastIndexOf('. '),
    cut.lastIndexOf('; '),
    cut.lastIndexOf(', ')
  );

  if (lastBoundary > Math.floor(maxChars * 0.75)) {
    const trimmed = cut.slice(0, lastBoundary + 1).trim().replace(/[;,]$/, '.');
    return `${trimmed} Quality constraints: preserve the described composition, factual details, and stated exclusions.`;
  }

  return `${cut.trim()} Quality constraints: preserve the described composition, factual details, and stated exclusions.`;
}

function resolvePromptVariables(rawPrompt, sampleVars) {
  return rawPrompt.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    const value = Object.hasOwn(sampleVars, key) ? sampleVars[key] : PROMPT_VARIABLE_FALLBACKS[key];
    return typeof value === 'string' ? normalizePromptText(value) : '';
  });
}

function clampNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function describeColor(value) {
  const color = String(value || '').trim();
  const match = color.match(/^#([0-9a-f]{6})$/i);
  if (!match) return color;

  const hex = match[1];
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  return `${color} (rgb ${r}, ${g}, ${b})`;
}

function getPreviewSettings(input = {}) {
  const settings = { ...DEFAULT_PREVIEW_SETTINGS };
  for (const key of ['primary_color', 'accent_color', 'secondary_color', 'background_color']) {
    if (typeof input[key] === 'string' && input[key].trim()) {
      settings[key] = describeColor(input[key]);
    }
  }
  settings.strength = clampNumber(input.strength, DEFAULT_PREVIEW_SETTINGS.strength, 0, 1);
  settings.width = clampNumber(input.width, DEFAULT_PREVIEW_SETTINGS.width, 256, 1024);
  settings.height = clampNumber(input.height, DEFAULT_PREVIEW_SETTINGS.height, 256, 1024);
  return settings;
}

function previewPaletteInstruction({ primary_color, secondary_color, accent_color }) {
  return `Render the styled areas with ${primary_color} as the dominant color, ${secondary_color} for supporting areas, and ${accent_color} for smaller accents. Use these hues whenever the visual style assigns a color, replacing any conflicting hues in the reference or style description.`;
}

function formatPreviewPrompt(rawPrompt, reference, previewSettings, model, cutout) {
  const template = String(rawPrompt || '');
  const { image, styleImage, subject = previewSettings.subject } = reference;
  const stylePrompt = resolvePromptVariables(template, { ...previewSettings, subject });
  let prompt = stylePrompt;
  if (styleImage) {
    const references = image
      ? 'Image 1 is the scene to transform. Keep its main subjects, their poses, the recognizable composition and any readable text. Image 2 is the visual style reference.'
      : `Image 1 is the visual style reference. Create a new image of ${subject}.`;
    const treatment = 'Re-create the visuals in the reference style. Match its contrast, light, texture and rendering techniques. Use the reference for its visual treatment only. Make its strongest effects clearly visible.';
    const framing = cutout
      ? `Apply the treatment to the main subjects. Isolate them against a uniform ${previewSettings.background_color} backdrop that fills the entire background.`
      : 'Carry the treatment across the full frame. Adapt peripheral details to reproduce the signature effects of the style.';
    prompt = `${references}\n\n${treatment} ${framing}\n\n${stylePrompt}`;
  } else if (model === IDEOGRAM_4_6_STYLE_MODEL && image) {
    prompt = `Restyle the source image in the visual style below. Preserve the subjects, framing, composition and readable text.\n\n${stylePrompt}`;
  } else if (reference.subject && !template.includes('{{subject}}')) {
    prompt = `${subject}\n\n${stylePrompt}`;
  }
  return prompt;
}

async function downloadGeneratedImage(output, signal) {
  const imageUrl = Array.isArray(output) ? String(output[0]) : String(output);
  const response = await fetch(imageUrl, { signal });
  if (!response.ok) throw new Error('Impossible de télécharger l\'image générée');
  return Buffer.from(await response.arrayBuffer());
}

async function generatePreviewImage(prompt, reference, previewSettings, model, directory, signal) {
  const resolvedPrompt = trimPromptAtBoundary(model === DEFAULT_STYLE_MODEL ? normalizePromptText(prompt) : prompt.trim());

  console.log('--- PREVIEW PROMPT ---');
  console.log(resolvedPrompt.slice(0, 400) + '...');
  console.log('--- END PREVIEW PROMPT ---');

  const request = buildPreviewRequest(model, resolvedPrompt, previewSettings, reference.image, reference.styleImage);
  const output = await runModel(request.model, request.input, signal);

  const buffer = await downloadGeneratedImage(output, signal);
  signal?.throwIfAborted();
  const extension = model === IDEOGRAM_4_6_STYLE_MODEL ? 'png' : 'webp';
  const filename = `preview-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.${extension}`;
  const destPath = join(directory, filename);
  writeFileSync(destPath, buffer);
  return `images/${filename}`;
}

async function generateStylePreviews(style, reference, previewSettings, model, { directory = IMAGES_DIR, signal } = {}) {
  const templates = [style.prompt, style.prompt_removebg].filter(Boolean);
  const { styleAnalysis } = reference;
  const settings = styleAnalysis ? { ...previewSettings, promptUpsampling: false } : previewSettings;
  const palette = model === IDEOGRAM_STYLE_MODEL || model === IDEOGRAM_4_6_STYLE_MODEL
    ? previewPaletteInstruction(settings)
    : '';
  const promptReference = styleAnalysis ? { ...reference, subject: reference.subject ?? settings.subject } : reference;
  const prompts = templates.map((template, index) => {
    const cutout = index === 1;
    const prompt = formatPreviewPrompt(template, promptReference, settings, model, cutout);
    const rendering = styleAnalysis ? (cutout ? styleAnalysis.cutout : styleAnalysis.look) : '';
    const backdrop = cutout && (styleAnalysis || (palette && !reference.styleImage))
      ? `Uniform ${settings.background_color} backdrop to all edges.`
      : '';
    return [[rendering, backdrop].filter(Boolean).join(' '), palette, prompt].filter(Boolean).join('\n\n');
  });
  const results = await Promise.allSettled(prompts.map(prompt => generatePreviewImage(prompt, reference, settings, model, directory, signal)));
  const urls = results.filter(result => result.status === 'fulfilled').map(result => result.value);
  const failed = results.find(result => result.status === 'rejected');
  if (failed || signal?.aborted) {
    deleteUnusedPreviews(urls, [], directory);
    signal?.throwIfAborted();
    throw failed.reason;
  }
  return urls;
}

app.post('/api/generate-preview', upload.single('style_image'), async (req, res) => {
  let signal;
  let urls = [];
  try {
    const draft = draftForRequest(req);
    signal = styleWorkSignal(res, draft);
    signal.throwIfAborted();
    const body = req.file ? JSON.parse(req.body.preview) : req.body;
    const { prompt, reference_image, mode, style_id } = body;
    const savedStyle = style_id ? readStyles().find(style => style.id === style_id) : null;
    const model = normalizeStyleModel(body.model === undefined ? savedStyle?.model : body.model);
    if (!prompt) return res.status(400).json({ error: 'Aucun prompt fourni' });

    const previewSettings = getPreviewSettings(body.preview_settings);
    const styleImagePath = body.style_image ?? savedStyle?.image;
    const [scene, visualStyle] = await Promise.all([
      preparePreviewReference(model, mode, reference_image, signal),
      preparePreviewStyle(model, styleImagePath, previewSettings, req.file, signal)
    ]);
    const reference = { ...scene, ...visualStyle };
    urls = await generateStylePreviews(body, reference, previewSettings, model, { directory: DRAFT_IMAGES_DIR, signal });
    signal.throwIfAborted();
    for (const url of urls) draft?.files.add(imageFilename(url));

    const [previewUrl, previewRemovebgUrl] = urls;
    const result = { url: previewUrl };
    if (previewRemovebgUrl) result.url_removebg = previewRemovebgUrl;
    res.json(result);
  } catch (err) {
    deleteUnusedPreviews(urls, [], DRAFT_IMAGES_DIR);
    if (canceledStyleWork(res, signal)) return;
    console.error('Generate preview error:', err);
    res.status(err.status || 500).json({ error: `Erreur de génération : ${err.message}` });
  } finally {
    if (req.file) removeFile(req.file.path);
  }
});

// POST generate all previews for all styles (concurrent processing)
app.post('/api/generate-all-previews', async (req, res) => {
  try {
    const { reference_image, mode } = req.body;
    const previewSettings = getPreviewSettings(req.body.preview_settings);
    const styles = readStyles();
    const results = [];
    const errors = [];
    const replacedPreviews = [];
    const CONCURRENCY = 5;

    // Reuse each model's prepared reference across styles and preview variants.
    const references = new Map();

    async function processStyle(style) {
      if (!style.prompt) {
        return { type: 'error', data: { id: style.id, error: 'Pas de prompt' } };
      }

      try {
        const model = normalizeStyleModel(style.model);
        if (!references.has(model)) {
          references.set(model, preparePreviewReference(model, mode, reference_image));
        }
        const [scene, visualStyle] = await Promise.all([references.get(model), preparePreviewStyle(model, style.image, previewSettings)]);
        const reference = { ...scene, ...visualStyle };
        const [previewUrl, previewRemovebgUrl] = await generateStylePreviews(style, reference, previewSettings, model);

        return { type: 'success', style, previewUrl, previewRemovebgUrl };
      } catch (err) {
        console.error(`Error generating preview for ${style.id}:`, err);
        return { type: 'error', data: { id: style.id, error: err.message } };
      }
    }

    for (let i = 0; i < styles.length; i += CONCURRENCY) {
      const batch = styles.slice(i, i + CONCURRENCY);
      const batchResults = await Promise.all(batch.map(processStyle));

      for (const result of batchResults) {
        if (result.type === 'success') {
          const { style, previewUrl, previewRemovebgUrl } = result;
          replacedPreviews.push(style.preview_image, style.preview_image_removebg);
          style.preview_image = previewUrl;
          if (previewRemovebgUrl) style.preview_image_removebg = previewRemovebgUrl;
          results.push({ id: style.id, preview_image: previewUrl, preview_image_removebg: previewRemovebgUrl || '' });
        } else {
          errors.push(result.data);
        }
      }

      console.log(`Batch ${Math.floor(i / CONCURRENCY) + 1}/${Math.ceil(styles.length / CONCURRENCY)} completed`);
    }

    writeStyles(styles);
    buildApi(styles);
    deleteUnusedPreviews(replacedPreviews, styles);

    res.json({
      message: `Généré ${results.length}/${styles.length} previews (en parallèle)`,
      generated: results,
      errors: errors
    });

  } catch (err) {
    console.error('Generate all previews error:', err);
    res.status(500).json({ error: `Erreur : ${err.message}` });
  }
});

function isPreviewImage(filename) {
  return /^preview-\d+-[a-z0-9]{0,4}\.(webp|png)$/.test(filename);
}

function deleteUnusedPreviews(urls, styles = [], directory = IMAGES_DIR) {
  const referencedNames = new Set(styles
    .flatMap(style => [style.image, style.preview_image, style.preview_image_removebg])
    .filter(url => typeof url === 'string')
    .map(url => url.split(/[?#]/, 1)[0].split('/').pop()));
  let deleted = 0;
  for (const url of urls) {
    const filename = imageFilename(url);
    if (!filename || !isPreviewImage(filename) || referencedNames.has(filename)) continue;
    const file = join(directory, filename);
    if (!existsSync(file)) continue;
    unlinkSync(file);
    deleted++;
  }
  return deleted;
}

app.delete('/api/previews', (req, res) => {
  const urls = req.body?.urls;
  if (!Array.isArray(urls)) return res.status(400).json({ error: 'Fournissez les chemins des aperçus à supprimer.' });
  const styles = readStyles();
  const deleted = deleteUnusedPreviews(urls, styles) + deleteUnusedPreviews(urls, styles, DRAFT_IMAGES_DIR);
  res.json({ deleted });
});

// GET list all preview images
app.get('/api/previews', (req, res) => {
  try {
    const files = [...new Set([...readdirSync(IMAGES_DIR), ...readdirSync(DRAFT_IMAGES_DIR)])]
      .filter(isPreviewImage)
      .map(f => ({
        filename: f,
        url: `images/${f}`,
        createdAt: statSync(localImagePath(`images/${f}`)).mtime.toISOString()
      }))
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json(files);
  } catch (err) {
    res.status(500).json({ error: `Erreur: ${err.message}` });
  }
});

// POST build API
app.post('/api/build', (req, res) => {
  const styles = readStyles();
  buildApi(styles);
  res.json({ message: `API regénérée (${styles.length} styles)` });
});

// POST push to Git (commit + push → disponible en ~5 min sur GitHub raw)
app.post('/api/push', async (req, res) => {
  try {
    const syncOpts = { cwd: __dirname, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' } };

    // Build API first
    const styles = readStyles();
    buildApi(styles);

    // Cleanup orphaned preview files (not referenced by any style)
    const deletedCount = deleteUnusedPreviews(readdirSync(IMAGES_DIR).map(file => `images/${file}`), styles);
    if (deletedCount > 0) {
      console.log(`Cleaned up ${deletedCount} orphaned preview files`);
    }

    // Git add
    execSync('git add -A', syncOpts);

    // Check if there are changes to commit
    let statusOut = '';
    try {
      statusOut = execSync('git status --porcelain', syncOpts).toString();
    } catch (e) {
      statusOut = (e.stdout || '').toString();
    }
    if (!statusOut.trim()) {
      return res.json({ message: 'Rien à publier, tout est déjà à jour.' });
    }

    const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const msg = `Update styles - ${ts}`;
    execSync(`git commit -m "${msg}"`, syncOpts);

    // Git push with longer timeout (async to avoid blocking)
    try {
      await execAsync('git push', { cwd: __dirname, encoding: 'utf8', timeout: 120000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    } catch (pushErr) {
      console.error('Git push error:', pushErr);
      return res.status(500).json({ error: `Erreur git push : ${pushErr.stderr || pushErr.message}` });
    }

    res.json({ message: `Publié (${styles.length} styles) — disponible sur le CDN dans ~5 min` });
  } catch (err) {
    console.error('Push error:', err);
    res.status(500).json({ error: `Erreur push : ${err.stderr || err.message}` });
  }
});

app.use((err, req, res, next) => {
  res.status(err.status || 500).json({ error: err.message });
});

const PORT = process.env.PORT || 3003;
app.listen(PORT, () => {
  console.log(`\n🎨 Style Manager — http://localhost:${PORT}`);
  console.log(`   API           — http://localhost:${PORT}/api/styles`);
  console.log(`   Admin         — http://localhost:${PORT}\n`);
});
