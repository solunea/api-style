export const DEFAULT_STYLE_MODEL = 'prunaai/z-image-turbo';
export const IDEOGRAM_STYLE_MODEL = 'prunaai/p-image-ideogram';
export const IDEOGRAM_4_6_STYLE_MODEL = 'ideogram-ai/ideogram-4-6';
export const STYLE_MODELS = [DEFAULT_STYLE_MODEL, IDEOGRAM_STYLE_MODEL, IDEOGRAM_4_6_STYLE_MODEL];
const Z_IMAGE_TURBO_IMG2IMG = 'prunaai/z-image-turbo-img2img:7142e836070262fece6f2c4356aec87e9aec27bf31c65ef6b3983e0153e9518c';

export function normalizeStyleModel(model = DEFAULT_STYLE_MODEL) {
  if (!STYLE_MODELS.includes(model)) {
    throw Object.assign(new Error('Modèle de génération non pris en charge'), { status: 400 });
  }
  return model;
}

export function previewMode(model, mode, referenceImage) {
  if (referenceImage && model === IDEOGRAM_STYLE_MODEL) return 'vlm';
  if (referenceImage && model === IDEOGRAM_4_6_STYLE_MODEL) return 'direct';
  return mode;
}

export function buildPreviewRequest(model, prompt, settings, referenceImage, styleImage) {
  if (model === IDEOGRAM_4_6_STYLE_MODEL) {
    const images = [referenceImage, styleImage].filter(Boolean);
    return {
      model,
      input: {
        prompt,
        quality: 'very_low',
        size: referenceImage ? 'source' : 'auto',
        ...(images.length && { images })
      }
    };
  }
  if (model === IDEOGRAM_STYLE_MODEL) {
    return {
      model,
      input: {
        prompt, thinking: 'very low', prompt_upsampling: settings.promptUpsampling ?? true,
        aspect_ratio: 'custom',
        width: Math.round(settings.width / 16) * 16,
        height: Math.round(settings.height / 16) * 16,
        output_format: 'webp', output_quality: 100
      }
    };
  }
  if (referenceImage) {
    return {
      model: Z_IMAGE_TURBO_IMG2IMG,
      input: { prompt, image: referenceImage, strength: settings.strength, output_format: 'webp' }
    };
  }
  return { model, input: { prompt, width: settings.width, height: settings.height } };
}
