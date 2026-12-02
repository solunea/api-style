import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import * as path from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
import sharp from 'sharp';
import {DEFAULT_STYLE_MODEL, IDEOGRAM_STYLE_MODEL as pImage, IDEOGRAM_4_6_STYLE_MODEL as ideogram46, normalizeStyleModel, previewMode, buildPreviewRequest} from '../style-model.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const draftFile = url => path.join(root, 'uploads', 'draft-images', path.basename(url));
const reference = 'images/reference.png';
const scene = 'A forest beside a lake. The sign reads "R&D $& {{primary_color}}".';
const subjectDetails = 'One black cat with pointed ears, large white eyes and thin whiskers.';
const uploadedReference = 'https://api.replicate.com/v1/files/source';
const pImageStyle = {
  look: 'Retro pixel art with stair-stepped outlines and checkerboard dithering.',
  cutout: 'Crisp pixel clusters and dark stair-stepped outlines around the subject.'
};

// Exercise the real routes and export builder against in-memory storage and Replicate.
function server(styles = [], { failSubjectDescription = false, failPreviewPrompt, pauseModel, onPause, generatedImage = new ArrayBuffer(8) } = {}) {
  const files = new Map([
    [path.join(root, 'data', 'styles.json'), JSON.stringify(styles)],
    [path.join(root, reference), Buffer.from('image')]
  ]);
  const routes = new Map(), calls = [], uploads = [], canceled = [];
  const app = {use() {}, listen() {}};
  for (const method of ['get', 'post', 'put', 'delete']) app[method] = (route, ...handlers) => routes.set(`${method} ${route}`, handlers.at(-1));
  const express = Object.assign(() => app, {json() {}, static() {}});
  const replicate = {run: async (model, {input, signal, wait}) => {
    calls.push({model, input});
    if (pauseModel?.(model, input)) {
      assert.equal(wait.mode, 'poll');
      return new Promise(resolve => {
        signal.addEventListener('abort', () => {canceled.push(model); resolve(null);}, {once: true});
        onPause();
      });
    }
    if (model === 'google/gemini-3.1-pro') {
      return JSON.stringify(input.prompt.startsWith('Extract the visual style of this single image') ? pImageStyle : {prompt: '{{subject}}'});
    }
    if (model === 'openai/gpt-5-nano') {
      if (input.prompt.startsWith("Describe the main subject's visual identity")) {
        if (failSubjectDescription) throw new Error('Vision unavailable');
        return [subjectDetails];
      }
      return [scene];
    }
    if (failPreviewPrompt && input.prompt.includes(failPreviewPrompt)) throw new Error('Preview unavailable');
    return ['https://example.test/image.webp'];
  }};
  replicate.files = {create: async image => {
    uploads.push(image);
    return {urls: {get: uploadedReference}};
  }};
  const source = readFileSync(new URL('../server.js', import.meta.url), 'utf8')
    .replace(/^import .*;\r?$/gm, '').replaceAll('import.meta.url', JSON.stringify(new URL('../server.js', import.meta.url).href));
  vm.runInNewContext(source, {
    ...path, fileURLToPath, DEFAULT_STYLE_MODEL, IDEOGRAM_STYLE_MODEL: pImage, IDEOGRAM_4_6_STYLE_MODEL: ideogram46,
    normalizeStyleModel, previewMode, buildPreviewRequest, sharp,
    express, cors() {}, multer: () => ({single: () => () => {}}), Replicate: function () {return replicate;},
    readFileSync: file => files.get(file), writeFileSync: (file, data) => files.set(file, data),
    existsSync: file => files.has(file), mkdirSync() {}, unlinkSync: file => files.delete(file),
    copyFileSync: (source, target) => files.set(target, files.get(source)),
    readdirSync: folder => [...files.keys()].filter(file => path.dirname(file) === folder).map(file => path.basename(file)),
    statSync: () => ({mtime: new Date(0)}),
    promisify: () => () => {}, execCb() {},
    process: {env: {}}, console: {log() {}, error() {}, warn() {}}, Buffer, Blob, AbortController, AbortSignal, randomUUID,
    fetch: async () => ({ok: true, arrayBuffer: async () => generatedImage})
  });
  return {
    files, calls, uploads, canceled,
    async request(method, route, body = {}, id, file, draftId) {
      const result = {status: 200};
      const response = {
        once() {},
        status(code) {result.status = code; return this;},
        sendStatus(code) {result.status = code;},
        set(headers) {result.headers = headers; return this;},
        type(format) {result.format = format; return this;},
        send(data) {result.body = data;},
        json(data) {result.body = JSON.parse(JSON.stringify(data));}
      };
      try {await routes.get(`${method} ${route}`)({body, params: {id}, file, get: () => draftId}, response);}
      catch (error) {result.status = error.status || 500; result.body = {error: error.message};}
      return result;
    }
  };
}

test('only a style reference below the requested long side goes through P-Image Upscale', async () => {
  const png = (width, height) => sharp({create: {width, height, channels: 3, background: '#8ab'}}).png().toBuffer();
  const api = server([], {generatedImage: await png(1250, 1560)});
  const pathname = path.join(root, 'uploads', 'new-style');
  const file = {path: pathname, mimetype: 'image/png'};

  const transparent = await sharp({create: {
    width: 736, height: 920, channels: 4, background: {r: 80, g: 100, b: 125, alpha: 0.5}
  }}).png().toBuffer();
  api.files.set(pathname, transparent);
  const upscaled = await api.request('post', '/api/upscale-style-image', {min_side: '1536', output_format: 'webp'}, undefined, file);
  assert.equal(upscaled.status, 200);
  assert.equal(upscaled.format, 'webp');
  const [prediction] = api.calls;
  assert.equal(prediction.model, 'prunaai/p-image-upscale');
  assert.equal(prediction.input.upscale_mode, 'factor');
  assert.equal(prediction.input.factor, 1536 / 920);
  assert.equal(prediction.input.enhance_realism, false);
  assert.equal(prediction.input.enhance_details, false);
  assert.equal(prediction.input.output_format, 'png');
  const {width, height, format, hasAlpha} = await sharp(upscaled.body).metadata();
  assert.deepEqual([width, height, format], [1231, 1536, 'webp']);
  assert.equal(hasAlpha, true);
  const alphaPixel = await sharp(upscaled.body).extract({left: 0, top: 0, width: 1, height: 1}).extractChannel('alpha').raw().toBuffer();
  assert.equal(alphaPixel[0], 128);
  assert.equal(api.files.has(pathname), false);

  api.files.set(pathname, transparent);
  const legacy = await api.request('post', '/api/upscale-style-image', {min_side: '1536'}, undefined, file);
  assert.equal(legacy.status, 200);
  assert.equal(legacy.format, 'png');
  assert.equal((await sharp(legacy.body).metadata()).format, 'png');
  assert.ok(upscaled.body.length < legacy.body.length);

  api.files.set(pathname, await png(1600, 900));
  const unchanged = await api.request('post', '/api/upscale-style-image', {min_side: '1536', output_format: 'webp'}, undefined, file);
  assert.equal(unchanged.status, 204);
  assert.equal(api.files.has(pathname), false);
  assert.equal(api.calls.length, 2);
});

test('creation, partial update, validation and JSON exports retain each style model', async () => {
  const api = server();
  for (const [title, model] of [['Default', undefined], ['Ideogram', pImage], ['Ideogram 4.6', ideogram46]]) {
    const result = await api.request('post', '/api/styles', {title, model});
    assert.equal(result.status, 201);
    assert.equal(result.body.model, model || DEFAULT_STYLE_MODEL);
  }
  const updated = await api.request('put', '/api/styles/:id', {title: 'Renamed'}, 'ideogram');
  assert.equal(updated.body.model, pImage);
  const before = api.files.get(path.join(root, 'data', 'styles.json'));
  for (const model of ['', null, 'other/model']) {
    assert.equal((await api.request('put', '/api/styles/:id', {model}, 'ideogram')).status, 400);
    assert.equal((await api.request('post', '/api/styles', {title: 'Invalid', model})).status, 400);
    assert.equal(api.files.get(path.join(root, 'data', 'styles.json')), before);
  }
  const index = JSON.parse(api.files.get(path.join(root, 'api', 'styles.json')));
  assert.deepEqual(index.map(style => style.model), [DEFAULT_STYLE_MODEL, pImage, ideogram46]);
  assert.equal(JSON.parse(api.files.get(path.join(root, 'api', 'styles', 'ideogram.json'))).model, pImage);
  assert.equal(JSON.parse(api.files.get(path.join(root, 'api', 'styles', 'ideogram-4-6.json'))).model, ideogram46);
  const changed = await api.request('put', '/api/styles/:id', {model: DEFAULT_STYLE_MODEL}, 'ideogram');
  assert.equal(changed.body.model, DEFAULT_STYLE_MODEL);
});

test('legacy styles expose Z-Image Turbo without changing their prompts', async () => {
  const api = server([{id: 'old', prompt: '{{subject}}'}]);
  const result = await api.request('get', '/api/styles/:id', {}, 'old');
  assert.equal(result.body.model, DEFAULT_STYLE_MODEL);
  assert.equal(result.body.prompt, '{{subject}}');
});

test('image analysis uses the selected prompt profile for uploaded and stored images', async () => {
  const api = server();
  assert.equal((await api.request('post', '/api/analyze', {model: ideogram46, image_path: reference})).status, 200);
  assert.match(api.calls.at(-1).input.prompt, /four reusable English prompt strings for Ideogram 4\.6/);
  assert.match(api.calls.at(-1).input.prompt, /Use \{\{primary_color\}\} where the dominant style color belongs/);
  assert.match(api.calls.at(-1).input.prompt, /Map any distinct contrasting accent in the reference to \{\{accent_color\}\}/);
  for (const [body, file] of [
    [{model: pImage, image_path: reference}],
    [{model: pImage}, {path: path.join(root, reference), mimetype: 'image/png'}]
  ]) {
    assert.equal((await api.request('post', '/api/analyze', body, undefined, file)).status, 200);
    const {prompt} = api.calls.at(-1).input;
    assert.match(prompt, /four reusable English prompt strings for Pruna P-Image-Ideogram/);
    assert.match(prompt, /begin with the literal \{\{subject\}\}/);
    assert.doesNotMatch(prompt, /130 to 190 words/);
  }
});

test('batch analysis uses the saved model and defaults legacy styles to Z-Image Turbo', async () => {
  const api = server([{id: 'z', image: reference}, {id: 'p', model: pImage, image: reference}]);
  assert.equal((await api.request('post', '/api/analyze', {image_path: reference, model: 'bad'})).status, 400);
  assert.equal(api.calls.length, 0);
  assert.equal((await api.request('post', '/api/analyze', {image_path: reference})).status, 200);
  assert.match(api.calls[0].input.prompt, /four reusable English prompt strings for Z-Image Turbo/);
  assert.match(api.calls[0].input.prompt, /Avoid negative-prompt blocks/);
  const result = await api.request('post', '/api/analyze-all');
  assert.equal(result.body.processed, 2);
  assert.match(api.calls[1].input.prompt, /130 to 190 words/);
  assert.match(api.calls[2].input.prompt, /Pruna P-Image-Ideogram/);
});

test('single preview uses an unsaved model selection and describes a reference once for both variants', async () => {
  const api = server([{id: 'style', model: DEFAULT_STYLE_MODEL}]);
  const result = await api.request('post', '/api/generate-preview', {
    style_id: 'style', model: pImage, mode: 'direct', reference_image: 'https://example.test/reference.png',
    prompt: '{{subject}}\nStyle {{primary_color}}', prompt_removebg: 'Cutout'
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(api.calls.map(call => call.model), ['openai/gpt-5-nano', pImage, pImage]);
  assert.match(api.calls[0].input.prompt, /legible text verbatim/);
  assert.ok(api.calls[1].input.prompt.endsWith(`${scene}\nStyle deep navy blue`));
  assert.ok(api.calls[2].input.prompt.endsWith(`${scene}\n\nCutout`));
  for (const {input} of api.calls.slice(1)) {
    assert.match(input.prompt, /A forest beside a lake/);
    assert.equal(input.thinking, 'very low');
    assert.equal(input.prompt_upsampling, true);
    assert.equal(input.aspect_ratio, 'custom');
    assert.equal(input.width, 512);
    assert.equal(input.height, 512);
    assert.equal('image_size' in input, false);
    assert.equal('image' in input, false);
    assert.equal('strength' in input, false);
  }
  assert.ok(result.body.url_removebg);
});

test('P-Image analyzes the scene and uploaded style independently and uses the palette in both previews', async () => {
  const api = server();
  const photo = path.join(root, 'uploads', 'p-image-draft');
  api.files.set(photo, Buffer.from('pixel style'));
  const result = await api.request('post', '/api/generate-preview', {preview: JSON.stringify({
    model: pImage, reference_image: reference, mode: 'direct',
    prompt: '{{subject}} in {{primary_color}}', prompt_removebg: 'Separate {{subject}} from {{background_color}}',
    preview_settings: {palette_mode: 'reference', primary_color: '#162f52', background_color: '#f7f7f7'}
  })}, undefined, {path: photo, mimetype: 'image/jpeg'});
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(api.files.has(photo), false);

  const sceneAnalyses = api.calls.filter(call => call.model === 'openai/gpt-5-nano');
  assert.equal(sceneAnalyses.length, 1);
  assert.deepEqual([...sceneAnalyses[0].input.image_input], [`data:image/png;base64,${Buffer.from('image').toString('base64')}`]);
  const styleAnalyses = api.calls.filter(call => call.model === 'google/gemini-3.1-pro');
  assert.equal(styleAnalyses.length, 1);
  assert.deepEqual([...styleAnalyses[0].input.images], [`data:image/jpeg;base64,${Buffer.from('pixel style').toString('base64')}`]);
  const [standard, cutout] = api.calls.filter(call => call.model === pImage).map(call => call.input);
  assert.ok(standard.prompt.startsWith(pImageStyle.look));
  assert.ok(standard.prompt.endsWith(`${scene} in #162f52 (rgb 22, 47, 82)`));
  assert.ok(cutout.prompt.startsWith(`${pImageStyle.cutout} Uniform #f7f7f7 (rgb 247, 247, 247) backdrop to all edges.`));
  assert.ok(cutout.prompt.endsWith(`Separate ${scene} from #f7f7f7 (rgb 247, 247, 247)`));
  for (const input of [standard, cutout]) {
    assert.equal(input.thinking, 'very low');
    assert.equal(input.prompt_upsampling, false);
    assert.equal(input.images, undefined);
    assert.equal(input.image, undefined);
  }
});

test('Ideogram previews use selected colors with a style image in single and batch generation', async () => {
  const styles = [pImage, ideogram46].map((model, index) => ({
    id: `style-${index}`, model, image: reference,
    prompt: 'Layered ink collage in {{primary_color}}, {{secondary_color}}, and {{accent_color}}.',
    prompt_removebg: 'Layered ink collage with a clear outline.'
  }));
  const settings = {primary_color: '#162f52', secondary_color: '#759c75', accent_color: '#c23576', background_color: '#f7e6d5'};

  for (const [route, body, modelStyles] of [
    ['/api/generate-preview', {...styles[0], style_image: reference}, styles.slice(0, 1)],
    ['/api/generate-all-previews', {}, styles]
  ]) {
    const api = server(styles);
    const result = await api.request('post', route, {...body, preview_settings: settings});
    assert.equal(result.status, 200, JSON.stringify(result.body));

    const analysis = api.calls.find(call => call.model === 'google/gemini-3.1-pro').input.prompt;
    assert.match(analysis, /Recolor the visual treatment before describing it/);
    for (const color of [settings.primary_color, settings.secondary_color, settings.accent_color]) {
      assert.ok(analysis.includes(color));
    }

    for (const {model} of modelStyles) {
      const inputs = api.calls.filter(call => call.model === model).map(call => call.input);
      assert.equal(inputs.length, 2);
      const [standard, cutout] = inputs;
      for (const input of inputs) {
        assert.match(input.prompt, /#162f52 \(rgb 22, 47, 82\) as the dominant color/);
        assert.match(input.prompt, /#759c75 \(rgb 117, 156, 117\) for supporting areas/);
        assert.match(input.prompt, /#c23576 \(rgb 194, 53, 118\) for smaller accents/);
      }
      assert.match(standard.prompt, /Layered ink collage in #162f52/);
      assert.doesNotMatch(standard.prompt, /#f7e6d5/);
      assert.match(cutout.prompt, /uniform #f7e6d5 \(rgb 247, 230, 213\) backdrop/i);
    }
  }
});

test('P-Image uses each saved style image and one common scene description in a batch', async () => {
  const watercolor = 'https://example.test/paint.webp';
  const pixel = 'images/pixel.png';
  const api = server([
    {id: 'p1', model: pImage, image: watercolor, prompt: 'Watercolor of {{subject}}'},
    {id: 'p2', model: pImage, image: pixel, prompt: '{{subject}} in {{secondary_color}}', prompt_removebg: '{{subject}} cutout'}
  ]);
  api.files.set(path.join(root, pixel), Buffer.from('pixel'));
  const result = await api.request('post', '/api/generate-all-previews', {mode: 'direct', reference_image: reference});
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.generated.length, 2);
  assert.equal(api.calls.filter(call => call.model === 'openai/gpt-5-nano').length, 1);
  assert.deepEqual(api.calls.filter(call => call.model === 'google/gemini-3.1-pro').map(call => call.input.images[0]).sort(),
    [`data:image/png;base64,${Buffer.from('pixel').toString('base64')}`, watercolor]);
  assert.equal(api.calls.filter(call => call.model === pImage).length, 3);
});

test('P-Image uses the sample subject when a style image is the only reference', async () => {
  const api = server();
  const result = await api.request('post', '/api/generate-preview', {
    model: pImage, style_image: 'https://example.test/paint.webp', prompt: 'Matte ink on paper'
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(api.calls.map(call => call.model), ['google/gemini-3.1-pro', pImage]);
  assert.ok(api.calls[1].input.prompt.startsWith(pImageStyle.look));
  assert.ok(api.calls[1].input.prompt.endsWith('a luxury perfume bottle\n\nMatte ink on paper'));
});

test('direct Z-Image previews use the same subject details and original image for both variants', async () => {
  const api = server();
  const result = await api.request('post', '/api/generate-preview', {
    mode: 'direct', reference_image: reference, preview_settings: {strength: 0.6},
    prompt: '{{subject}} Ink illustration', prompt_removebg: 'Uniform {{background_color}} backdrop'
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.ok(result.body.url_removebg);
  assert.equal(api.calls.length, 3);
  const [vision, standard, cutout] = api.calls;
  assert.equal(vision.model, 'openai/gpt-5-nano');
  assert.match(vision.input.prompt, /ear shape, eye size and color/);
  const [image] = vision.input.image_input;
  assert.match(image, /^data:image\/png;base64,/);
  for (const call of [standard, cutout]) {
    assert.match(call.model, /^prunaai\/z-image-turbo-img2img:/);
    assert.equal(call.input.image, image);
    assert.equal(call.input.strength, 0.6);
  }
  assert.equal(standard.input.prompt, `${subjectDetails} Ink illustration`);
  assert.equal(cutout.input.prompt, `${subjectDetails} Uniform white backdrop`);
});

test('direct Z-Image previews still use the original image when the subject analysis fails', async () => {
  const api = server([], {failSubjectDescription: true});
  const result = await api.request('post', '/api/generate-preview', {
    mode: 'direct', reference_image: 'https://example.test/reference.png', prompt: '{{subject}} Ink illustration'
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(api.calls.length, 2);
  const {input} = api.calls[1];
  assert.equal(input.image, 'https://example.test/reference.png');
  assert.match(input.prompt, /the scene in the input image/);
  assert.doesNotMatch(input.prompt, /luxury perfume bottle/);
});

test('Ideogram 4.6 sends the reference to both previews without a scene description and lists the PNGs', async () => {
  const api = server([{id: 'style', model: ideogram46}]);
  const result = await api.request('post', '/api/generate-preview', {
    style_id: 'style', mode: 'vlm', reference_image: reference,
    prompt: '{{subject}} in blue ink', prompt_removebg: 'Ink illustration against a uniform {{background_color}} backdrop'
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(api.calls.map(call => call.model), [ideogram46, ideogram46]);
  for (const {input} of api.calls) {
    assert.deepEqual(input.images, [`data:image/png;base64,${Buffer.from('image').toString('base64')}`]);
    assert.equal(input.size, 'source');
    assert.equal(input.strength, undefined);
    assert.match(input.prompt, /Restyle the source image/);
  }
  assert.match(api.calls[0].input.prompt, /the scene in the source image in blue ink/);
  assert.match(api.calls[1].input.prompt, /uniform white backdrop/);
  assert.deepEqual(api.uploads, []);
  const paths = [result.body.url, result.body.url_removebg].sort();
  assert.ok(paths.every(url => /^images\/preview-.+\.png$/.test(url)));
  api.files.set(path.join(root, 'images', 'preview-source.png'), Buffer.from('source'));
  const previews = await api.request('get', '/api/previews');
  assert.deepEqual(previews.body.map(preview => preview.url).sort(), paths);
  assert.ok(paths.every(url => api.files.has(draftFile(url)) && !api.files.has(path.join(root, url))));
  const saved = await api.request('get', '/api/styles/:id', {}, 'style');
  assert.equal(saved.body.preview_image, undefined);
  assert.equal(saved.body.preview_image_removebg, undefined);

  const updated = await api.request('put', '/api/styles/:id', {preview_image: result.body.url, preview_image_removebg: result.body.url_removebg}, 'style');
  assert.equal(updated.status, 200);
  assert.equal(updated.body.preview_image, result.body.url);
  assert.equal(updated.body.preview_image_removebg, result.body.url_removebg);
  assert.ok(paths.every(url => !api.files.has(draftFile(url)) && api.files.has(path.join(root, url))));
});

test('discarding draft previews keeps saved images and unrelated files', async () => {
  const savedPreview = 'images/preview-101-a.png';
  const savedCutout = 'images/preview-102-b.webp';
  const styleImage = 'images/preview-103-c.png';
  const unrelatedPreview = 'images/preview-104-d.webp';
  const api = server([{
    id: 'style', image: `https://example.test/${styleImage}?v=1`, preview_image: savedPreview, preview_image_removebg: savedCutout,
  }]);
  for (const url of [savedPreview, savedCutout, styleImage, unrelatedPreview]) {
    api.files.set(path.join(root, url), Buffer.from('keep'));
  }
  const generated = await api.request('post', '/api/generate-preview', {
    model: ideogram46, prompt: 'Ink illustration', prompt_removebg: 'Ink cutout',
  });
  assert.equal(generated.status, 200);
  const draftUrls = [generated.body.url, generated.body.url_removebg];
  assert.ok(draftUrls.every(url => api.files.has(draftFile(url))));
  const discard = await api.request('delete', '/api/previews', {
    urls: [...draftUrls, savedPreview, savedCutout, styleImage, reference, 'images/../data/styles.json'],
  });
  assert.deepEqual(discard.body, {deleted: 2});
  assert.ok(draftUrls.every(url => !api.files.has(draftFile(url))));
  assert.ok([savedPreview, savedCutout, styleImage, unrelatedPreview, reference, 'data/styles.json']
    .every(url => api.files.has(path.join(root, url))));
  assert.deepEqual((await api.request('delete', '/api/previews', {urls: draftUrls})).body, {deleted: 0});
});

test('a failed preview pair removes any generated file from that request', async () => {
  const api = server([], { failPreviewPrompt: 'Ink cutout' });
  const result = await api.request('post', '/api/generate-preview', {
    model: ideogram46, prompt: 'Ink illustration', prompt_removebg: 'Ink cutout',
  });
  assert.equal(result.status, 500);
  assert.match(result.body.error, /Preview unavailable/);
  assert.deepEqual((await api.request('get', '/api/previews')).body, []);
});

test('closing a style draft cancels its predictions and removes its staged files', async () => {
  const savedPreview = 'images/preview-101-a.png';
  const upscaler = 'prunaai/p-image-upscale';
  const analyzer = 'google/gemini-3.1-pro';
  let started = 0;
  let allStarted;
  const waiting = new Promise(resolve => { allStarted = resolve; });
  const api = server([{id: 'style', model: ideogram46, preview_image: savedPreview}], {
    pauseModel: (model, input) => [upscaler, analyzer].includes(model) || input.prompt.includes('Pending preview'),
    onPause: () => { if (++started === 4) allStarted(); },
  });
  api.files.set(path.join(root, savedPreview), Buffer.from('keep'));
  const opened = await api.request('post', '/api/style-drafts');
  const id = opened.body.id;
  const request = (route, body, file) => api.request('post', route, body, undefined, file, id);
  const completed = await request('/api/generate-preview', {style_id: 'style', prompt: 'Finished preview'});
  assert.equal(completed.status, 200);
  assert.ok(api.files.has(draftFile(completed.body.url)));

  const source = path.join(root, 'uploads', 'new-reference');
  const image = await sharp({create: {width: 80, height: 100, channels: 3, background: '#8ab'}}).png().toBuffer();
  api.files.set(source, image);
  const uploaded = await request('/api/upload', {}, {path: source, originalname: 'new-reference.png'});
  assert.equal(uploaded.status, 200);
  assert.ok(api.files.has(draftFile(uploaded.body.url)));

  const upscaleSource = path.join(root, 'uploads', 'upscale-reference');
  api.files.set(upscaleSource, image);
  const pending = Promise.all([
    request('/api/generate-preview', {style_id: 'style', prompt: 'Pending preview', prompt_removebg: 'Pending preview cutout'}),
    request('/api/analyze', {image_path: reference}),
    request('/api/upscale-style-image', {min_side: '1536'}, {path: upscaleSource, mimetype: 'image/png'}),
  ]);
  await Promise.race([waiting, pending.then(() => assert.fail('The draft did not start its predictions'))]);

  assert.equal((await api.request('delete', '/api/style-drafts/:id', {}, id)).status, 204);
  assert.deepEqual((await pending).map(result => result.status), [410, 410, 410]);
  assert.deepEqual(api.canceled.sort(), [ideogram46, ideogram46, upscaler, analyzer].sort());
  assert.ok(!api.files.has(draftFile(completed.body.url)));
  assert.ok(!api.files.has(draftFile(uploaded.body.url)));
  assert.ok(!api.files.has(upscaleSource));
  assert.ok(api.files.has(path.join(root, savedPreview)));
  assert.equal((await api.request('get', '/api/styles/:id', {}, 'style')).body.preview_image, savedPreview);
  assert.equal((await request('/api/generate-preview', {style_id: 'style', prompt: 'Too late'})).status, 410);
});

test('Ideogram 4.6 uploads a large local reference once for a batch and reuses it for each variant', async () => {
  const api = server([
    {id: 'first', prompt: 'Ink illustration', prompt_removebg: 'White backdrop', model: ideogram46, image: 'images/ink.png'},
    {id: 'second', prompt: 'Watercolor', model: ideogram46, image: 'https://example.test/paint.webp'}
  ]);
  const bytes = Buffer.alloc(300_000);
  api.files.set(path.join(root, reference), bytes);
  api.files.set(path.join(root, 'images', 'ink.png'), Buffer.from('ink'));
  const result = await api.request('post', '/api/generate-all-previews', {mode: 'direct', reference_image: reference});
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.generated.length, 2);
  assert.equal(api.uploads.length, 1);
  assert.equal(api.uploads[0].type, 'image/png');
  assert.deepEqual(Buffer.from(await api.uploads[0].arrayBuffer()), bytes);
  assert.deepEqual(api.calls.map(call => [call.model, call.input.images[0]]), Array(3).fill([ideogram46, uploadedReference]));
  assert.deepEqual(api.calls.filter(({input}) => !input.prompt.includes('Watercolor')).map(({input}) => input.images[1]),
    Array(2).fill(`data:image/png;base64,${Buffer.from('ink').toString('base64')}`));
  assert.equal(api.calls.find(({input}) => input.prompt.includes('Watercolor')).input.images[1], 'https://example.test/paint.webp');
});

test('Ideogram 4.6 uses an uploaded style photo in both variants before saving the style', async () => {
  const api = server();
  const photo = path.join(root, 'uploads', 'draft');
  api.files.set(photo, Buffer.from('style'));
  const result = await api.request('post', '/api/generate-preview', {preview: JSON.stringify({
    model: ideogram46, mode: 'vlm', reference_image: reference,
    prompt: '{{subject}} in warm {{primary_color}}', prompt_removebg: 'Ink against {{background_color}}',
    preview_settings: {primary_color: '#162f52', background_color: '#f7f7f7'}
  })}, undefined, {path: photo, mimetype: 'image/jpeg'});
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(api.files.has(photo), false);
  assert.deepEqual(api.calls.map(call => call.model), [ideogram46, ideogram46]);
  for (const {input} of api.calls) {
    assert.deepEqual(input.images, [`data:image/png;base64,${Buffer.from('image').toString('base64')}`,
      `data:image/jpeg;base64,${Buffer.from('style').toString('base64')}`]);
    assert.equal(input.quality, 'very_low');
    assert.equal(input.size, 'source');
    assert.match(input.prompt, /Image 2 is the visual style reference/);
    assert.match(input.prompt, /#162f52/);
  }
  assert.match(api.calls[0].input.prompt, /in warm #162f52 \(rgb 22, 47, 82\)/);
  assert.match(api.calls[1].input.prompt, /uniform #f7f7f7 \(rgb 247, 247, 247\) backdrop/);
});

test('Ideogram 4.6 can use the style image as the only visual reference', async () => {
  const api = server();
  const result = await api.request('post', '/api/generate-preview', {
    model: ideogram46, style_image: 'https://example.test/inks.png', prompt: 'Gentle cross-hatching'
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(api.calls.length, 1);
  const {input} = api.calls[0];
  assert.deepEqual(input.images, ['https://example.test/inks.png']);
  assert.match(input.prompt, /Image 1 is the visual style reference\. Create a new image of a luxury perfume bottle/);
  assert.equal(input.size, 'auto');
});
test('batch previews reuse one description per model in direct mode', async () => {
  const api = server([
    {id: 'z', prompt: 'Z {{subject}}', model: DEFAULT_STYLE_MODEL},
    {id: 'other-z', prompt: 'Ink illustration'},
    {id: 'p', prompt: 'P {{subject}}', prompt_removebg: 'Cutout {{subject}}', model: pImage},
    {id: 'other-p', prompt: 'P {{subject}}', model: pImage}
  ]);
  const result = await api.request('post', '/api/generate-all-previews', {
    mode: 'direct', reference_image: 'https://example.test/reference.png'
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.generated.length, 4);
  const descriptions = api.calls.filter(call => call.model === 'openai/gpt-5-nano');
  assert.equal(descriptions.length, 2);
  assert.match(descriptions[0].input.prompt, /main subject's visual identity/);
  assert.match(descriptions[1].input.prompt, /visible scene for P-Image-Ideogram/);
  const img2img = api.calls.filter(call => call.input.image);
  assert.equal(img2img.length, 2);
  for (const {model, input} of img2img) {
    assert.match(model, /^prunaai\/z-image-turbo-img2img:[a-f0-9]{64}$/);
    assert.equal(input.image, 'https://example.test/reference.png');
    assert.equal(input.strength, 0.75);
    assert.equal('width' in input, false);
    assert.ok(input.prompt.includes(subjectDetails));
  }
  assert.match(api.calls.find(call => call.model === pImage).input.prompt, /A forest beside a lake/);
});

test('mixed VLM previews describe the reference once per model and support older templates', async () => {
  const api = server([
    {id: 'z', prompt: 'Ink illustration'},
    {id: 'p', prompt: '{{subject}}\nWatercolor', model: pImage},
    {id: 'i', prompt: '{{subject}}\nPencil', model: ideogram46}
  ]);
  const result = await api.request('post', '/api/generate-all-previews', {
    mode: 'vlm', reference_image: 'https://example.test/reference.png'
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.generated.length, 3);
  const descriptions = api.calls.filter(call => call.model === 'openai/gpt-5-nano');
  assert.equal(descriptions.length, 2);
  assert.match(descriptions[0].input.prompt, /describing this scene for Z-Image Turbo/);
  assert.match(descriptions[1].input.prompt, /visible scene for P-Image-Ideogram/);
  assert.equal(api.calls.find(call => call.model === DEFAULT_STYLE_MODEL).input.prompt, `${scene} Ink illustration`);
  assert.deepEqual(api.calls.find(call => call.model === ideogram46).input.images, ['https://example.test/reference.png']);
});

test('previews without references keep the selected text-to-image model; invalid requests make no call', async () => {
  const api = server();
  for (const model of [DEFAULT_STYLE_MODEL, pImage, ideogram46]) {
    assert.equal((await api.request('post', '/api/generate-preview', {model, prompt: 'A cat', mode: 'direct'})).status, 200);
    assert.equal(api.calls.at(-1).model, model);
  }
  assert.equal((await api.request('post', '/api/generate-preview', {model: 'bad', prompt: 'A cat'})).status, 400);
  assert.equal(api.calls.length, 3);
  const {prompt, ...input} = api.calls.at(-1).input;
  assert.ok(prompt.endsWith('A cat'));
  assert.match(prompt, /deep navy blue as the dominant color/);
  assert.deepEqual(input, {quality: 'very_low', size: 'auto'});
});

test('preview dimensions keep the previous 1024 pixel limit', async () => {
  const api = server();
  const result = await api.request('post', '/api/generate-preview', {
    model: pImage, prompt: 'A landscape', preview_settings: {width: 2048, height: 2048}
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const {input} = api.calls.at(-1);
  assert.deepEqual([input.width, input.height], [1024, 1024]);
});
