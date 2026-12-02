const API = '';
const PREVIEW_SETTINGS_KEY = 'preview-generation-settings';
const DEFAULT_PREVIEW_SETTINGS = {
  primary_color: '#0b1f46',
  accent_color: '#d4af37',
  secondary_color: '#fffff0',
  background_color: '#ffffff',
  strength: 0.75,
};

let allStyles = [];
let deleteTargetId = null;
let generatedPrompts = { standard: '', removebg: '' };
let generatedBgPrompts = { standard: '', removebg: '' };
let currentPromptMode = 'standard';
let activeStyleForm = null;

// --- Init ---
document.addEventListener('DOMContentLoaded', () => {
  loadStyles();
  loadRefImage();
  loadPreviewMode();
  loadPreviewSettings();

  // Click thumbnail to upload
  document.getElementById('preview-ref-thumb').addEventListener('click', () => {
    document.getElementById('preview-ref-file').click();
  });

  document.getElementById('search-input').addEventListener('input', handleSearch);
  document.getElementById('form-prompt').addEventListener('input', (e) => {
    generatedPrompts[currentPromptMode] = e.target.value;
    showPreviewSection();
  });
  document.getElementById('form-background-prompt').addEventListener('input', (e) => {
    generatedBgPrompts[currentPromptMode] = e.target.value;
  });

  // Drag & drop on upload zone
  const zone = document.getElementById('upload-zone');
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.style.borderColor = 'var(--primary)'; });
  zone.addEventListener('dragleave', () => { zone.style.borderColor = ''; });
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.style.borderColor = '';
    if (e.dataTransfer.files.length) {
      document.getElementById('form-image-file').files = e.dataTransfer.files;
      handleFileSelect({ target: { files: e.dataTransfer.files } });
    }
  });
});

function getPreviewSettings() {
  const settings = { ...DEFAULT_PREVIEW_SETTINGS };
  const strength = parseFloat(document.getElementById('preview-setting-strength').value);

  settings.primary_color = document.getElementById('preview-setting-primary-color').value || DEFAULT_PREVIEW_SETTINGS.primary_color;
  settings.accent_color = document.getElementById('preview-setting-accent-color').value || DEFAULT_PREVIEW_SETTINGS.accent_color;
  settings.secondary_color = document.getElementById('preview-setting-secondary-color').value || DEFAULT_PREVIEW_SETTINGS.secondary_color;
  settings.background_color = document.getElementById('preview-setting-background-color').value || DEFAULT_PREVIEW_SETTINGS.background_color;
  settings.strength = Number.isFinite(strength) ? strength : DEFAULT_PREVIEW_SETTINGS.strength;
  return settings;
}

function savePreviewSettings() {
  localStorage.setItem(PREVIEW_SETTINGS_KEY, JSON.stringify(getPreviewSettings()));
}

function loadPreviewSettings() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(PREVIEW_SETTINGS_KEY) || '{}');
  } catch {
    saved = {};
  }

  const settings = { ...DEFAULT_PREVIEW_SETTINGS, ...saved };
  document.getElementById('preview-setting-primary-color').value = settings.primary_color;
  document.getElementById('preview-setting-accent-color').value = settings.accent_color;
  document.getElementById('preview-setting-secondary-color').value = settings.secondary_color;
  document.getElementById('preview-setting-background-color').value = settings.background_color;
  document.getElementById('preview-setting-strength').value = settings.strength;

  document.querySelectorAll('.global-preview-settings input').forEach((input) => {
    input.addEventListener('input', savePreviewSettings);
    input.addEventListener('change', savePreviewSettings);
  });
}

// --- API Calls ---

async function loadStyles() {
  try {
    const res = await fetch(`${API}/api/styles`);
    allStyles = await res.json();
    renderStyles(allStyles);
    updateStats();
  } catch (err) {
    showToast('Erreur de chargement des styles', 'error');
  }
}

async function createStyle(data) {
  const res = await fetch(`${API}/api/styles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const err = await res.json();
    throw new Error(err.error);
  }
  return res.json();
}

async function updateStyle(id, data) {
  const res = await fetch(`${API}/api/styles/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const err = await res.json();
    throw new Error(err.error);
  }
  return res.json();
}

async function deleteStyle(id) {
  const res = await fetch(`${API}/api/styles/${id}`, { method: 'DELETE' });
  if (!res.ok) {
    const err = await res.json();
    throw new Error(err.error);
  }
  return res.json();
}

async function uploadImage(file, form) {
  const formData = new FormData();
  formData.append('image', file);
  const request = { method: 'POST', body: formData };
  const res = form ? await fetchForStyle(form, '/api/upload', request) : await fetch(`${API}/api/upload`, request);
  if (!res.ok) {
    const err = await res.json();
    throw new Error(err.error);
  }
  return res.json();
}

async function buildApi() {
  try {
    const res = await fetch(`${API}/api/build`, { method: 'POST' });
    const data = await res.json();
    showToast(data.message, 'success');
  } catch {
    showToast('Erreur lors du rebuild', 'error');
  }
}

async function setBackgroundType(id, value, btn) {
  const card = btn.closest('.style-card');
  card.querySelectorAll('.bg-type-btn').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');

  const style = allStyles.find((s) => s.id === id);
  if (!style) return;
  style.backgroundType = value;

  // Swap the card image immediately
  const img = card.querySelector('.card-image');
  if (img) {
    const src = value === 1
      ? (img.dataset.previewRemovebg || img.dataset.preview)
      : (img.dataset.preview || img.dataset.previewRemovebg);
    if (src) img.src = src;
  }

  try {
    await updateStyle(id, { backgroundType: value });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function pushToCDN() {
  const btn = document.getElementById('push-btn');
  btn.disabled = true;
  btn.textContent = '⏳ Publication...';

  try {
    const res = await fetch(`${API}/api/push`, { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    showToast(data.message, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '🚀 Publier sur CDN';
  }
}

async function regenerateAllPrompts() {
  const btn = document.getElementById('regenerate-all-btn');
  btn.disabled = true;
  btn.textContent = '⏳ Régénération en cours...';

  showToast('Régénération de tous les prompts en cours... Cela peut prendre plusieurs minutes.', 'success');

  try {
    const res = await fetch(`${API}/api/analyze-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.error);

    await loadStyles();
    let msg = `${data.processed} styles traités, ${data.skipped} ignorés`;
    if (data.errors && data.errors.length > 0) {
      msg += `, ${data.errors.length} erreurs`;
      console.error('Analyze-all errors:', data.errors);
    }
    showToast(msg, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '🤖 Regénérer tous les prompts';
  }
}

async function generateAllPreviews() {
  const btn = document.getElementById('generate-all-btn');
  btn.disabled = true;
  btn.textContent = '⏳ Génération en cours...';

  const referenceImage = localStorage.getItem('preview-ref-image') || '';
  const mode = localStorage.getItem('preview-mode') || 'direct';

  if (!referenceImage && mode === 'direct') {
    showToast('Veuillez d\'abord définir une image de référence', 'error');
    btn.disabled = false;
    btn.textContent = '🖼️ Générer tous les previews';
    return;
  }

  showToast('Génération de tous les previews en cours... Cela peut prendre plusieurs minutes.', 'success');

  try {
    const body = { mode, preview_settings: getPreviewSettings() };
    if (referenceImage) body.reference_image = referenceImage;

    const res = await fetch(`${API}/api/generate-all-previews`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.error);

    await loadStyles();
    showToast(`${data.message}`, 'success');
    if (data.errors && data.errors.length > 0) {
      console.error('Preview generation errors:', data.errors);
    }
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '🖼️ Générer tous les previews';
  }
}

// --- Rendering ---

function renderStyles(styles) {
  const grid = document.getElementById('styles-grid');
  const empty = document.getElementById('empty-state');

  if (styles.length === 0) {
    grid.style.display = 'none';
    empty.style.display = 'block';
    return;
  }

  grid.style.display = '';
  empty.style.display = 'none';

  grid.innerHTML = styles.map((s) => {
    const bgType = s.backgroundType ?? 2;
    const displayImage = bgType === 1
      ? (s.preview_image_removebg || s.preview_image || s.image)
      : (s.preview_image || s.image);
    return `
    <div class="style-card" data-id="${s.id}">
      ${(displayImage || s.preview_image_removebg)
        ? `<img class="card-image" src="${displayImage || ''}" alt="${s.title}"
            data-preview="${s.preview_image || s.image || ''}"
            data-preview-removebg="${s.preview_image_removebg || s.preview_image || s.image || ''}"
            onerror="this.outerHTML='<div class=\'card-image-placeholder\'>🎨</div>'">`
        : '<div class="card-image-placeholder">🎨</div>'}
      <div class="card-body">
        <div class="card-header">
          <span class="card-title">${esc(s.title)}</span>
          <div class="card-actions">
            <button class="btn-icon" onclick="openModal('${s.id}')" title="Modifier">✏️</button>
            <button class="btn-icon danger" onclick="openDeleteModal('${s.id}', '${esc(s.title)}')" title="Supprimer">🗑️</button>
          </div>
        </div>
        ${(s.description_fr || s.description) ? `<p class="card-description">${esc(s.description_fr || s.description)}</p>` : ''}
        <div class="card-tags">
          ${(s.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join('')}
        </div>
        <div class="card-bg-type">
          <span class="bg-type-label">Fond :</span>
          <div class="bg-type-selector">
            <button class="bg-type-btn ${(s.backgroundType ?? 2) === 0 ? 'active' : ''}" onclick="setBackgroundType('${s.id}', 0, this)" title="Avec fond">Avec fond</button>
            <button class="bg-type-btn ${(s.backgroundType ?? 2) === 1 ? 'active' : ''}" onclick="setBackgroundType('${s.id}', 1, this)" title="Sans fond">Sans fond</button>
            <button class="bg-type-btn ${(s.backgroundType ?? 2) === 2 ? 'active' : ''}" onclick="setBackgroundType('${s.id}', 2, this)" title="Auto">Auto</button>
          </div>
        </div>
      </div>
    </div>
  `;}).join('');
}

function updateStats() {
  document.getElementById('stat-total').textContent = allStyles.length;
  const allTags = new Set(allStyles.flatMap((s) => s.tags || []));
  document.getElementById('stat-tags').textContent = allTags.size;
}

function handleSearch(e) {
  const q = e.target.value.toLowerCase().trim();
  if (!q) return renderStyles(allStyles);

  const filtered = allStyles.filter((s) =>
    s.title.toLowerCase().includes(q) ||
    (s.description_en || s.description || '').toLowerCase().includes(q) ||
    (s.description_fr || '').toLowerCase().includes(q) ||
    (s.prompt || '').toLowerCase().includes(q) ||
    (s.tags || []).some((t) => t.toLowerCase().includes(q))
  );
  renderStyles(filtered);
}

// --- Modal ---

function openModal(editId) {
  if (activeStyleForm) return;
  const overlay = document.getElementById('modal-overlay');
  const titleEl = document.getElementById('modal-title');
  const submitBtn = document.getElementById('form-submit-btn');
  const form = document.getElementById('style-form');

  form.reset();
  document.getElementById('style-upscale-settings').hidden = !!editId;
  resetUploadPreview();
  resetPreviewSection();
  document.getElementById('form-editing-id').value = '';
  document.getElementById('form-preview-image').value = '';
  document.getElementById('form-preview-image-removebg').value = '';
  switchImageTab('upload');
  resetGeneratedPrompts();

  if (editId) {
    const style = allStyles.find((s) => s.id === editId);
    if (!style) return;

    titleEl.textContent = 'Modifier le style';
    submitBtn.textContent = 'Enregistrer';
    document.getElementById('form-editing-id').value = style.id;
    document.getElementById('form-title').value = style.title;
    document.getElementById('form-model').value = style.model || 'prunaai/z-image-turbo';
    document.getElementById('form-description-fr').value = style.description_fr || style.description || '';
    document.getElementById('form-description-en').value = style.description_en || '';
    switchDescLang('fr');
    document.getElementById('form-tags').value = (style.tags || []).join(', ');
    document.getElementById('form-video-motion').value = (style.video && style.video.motion) || '';
    document.getElementById('form-video-camera').value = (style.video && style.video.camera) || '';
    document.getElementById('form-video-temporal-texture').value = (style.video && style.video.temporal_texture) || '';
    document.getElementById('form-video-avoid').value = (style.video && style.video.avoid) || '';
    document.getElementById('form-preview-image').value = style.preview_image || '';
    document.getElementById('form-preview-image-removebg').value = style.preview_image_removebg || '';
    document.getElementById('form-background-type').value = style.backgroundType ?? 2;
    generatedPrompts.standard = style.prompt || '';
    generatedPrompts.removebg = style.prompt_removebg || '';
    generatedBgPrompts.standard = style.background_prompt || '';
    generatedBgPrompts.removebg = style.background_prompt_removebg || '';
    switchPromptMode('standard');
    if (style.image) {
      switchImageTab('url');
      document.getElementById('form-image-url').value = style.image;
      updateUrlPreview();
      if (style.image.startsWith('images/')) {
        document.getElementById('analyze-url-btn').style.display = '';
      }
    }
    showPreviewSection();
  } else {
    titleEl.textContent = 'Nouveau style';
    submitBtn.textContent = 'Créer le style';
  }

  activeStyleForm = { controller: new AbortController(), draft: null, committing: false };
  overlay.classList.add('open');
}

function closeModal(e) {
  if (e && e.target !== e.currentTarget) return;
  const form = activeStyleForm;
  if (!form || form.committing) return;
  activeStyleForm = null;
  form.controller.abort();
  document.getElementById('modal-overlay').classList.remove('open');
  document.getElementById('style-form').reset();
  document.getElementById('form-submit-btn').disabled = false;
  resetUploadPreview();
  resetPreviewSection();
  resetGeneratedPrompts();
  discardStyleDraft(form);
}

function switchDescLang(lang) {
  document.getElementById('form-description-en').style.display = lang === 'en' ? '' : 'none';
  document.getElementById('form-description-fr').style.display = lang === 'fr' ? '' : 'none';
  document.getElementById('desc-tab-en').classList.toggle('active', lang === 'en');
  document.getElementById('desc-tab-fr').classList.toggle('active', lang === 'fr');
}

function switchImageTab(tab) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
  document.getElementById('tab-upload').style.display = tab === 'upload' ? '' : 'none';
  document.getElementById('tab-url').style.display = tab === 'url' ? '' : 'none';
  event.target ? event.target.classList.add('active') :
    document.querySelector(`.tab:${tab === 'upload' ? 'first' : 'last'}-child`).classList.add('active');
  if (tab === 'url') updateUrlPreview();
}

function updateUrlPreview() {
  const url = document.getElementById('form-image-url').value.trim();
  const preview = document.getElementById('url-image-preview');
  const img = preview.querySelector('img');
  if (url) {
    img.src = url;
    preview.style.display = '';
  } else {
    preview.style.display = 'none';
    img.src = '';
  }
}

let selectedFile = null;
let styleImagePreparation = null;

function getUploadedStyleFile() {
  return document.getElementById('tab-upload').style.display === 'none' ? null : selectedFile;
}

function showUploadStatus(state = '', message = '') {
  const status = document.getElementById('upload-status');
  status.style.display = message ? 'block' : 'none';
  status.className = state ? `upload-status ${state}` : 'upload-status';
  status.textContent = message;
}

function renderUploadPreview(file, label = `${file.name} (${(file.size / 1024).toFixed(1)} Ko)`) {
  const img = document.createElement('img');
  const name = document.createElement('span');
  const url = URL.createObjectURL(file);
  img.onload = img.onerror = () => URL.revokeObjectURL(url);
  img.alt = 'Image de style';
  img.src = url;
  name.textContent = label;
  document.getElementById('upload-preview').replaceChildren(img, name);
}

function resetStyleImagePreparation() {
  styleImagePreparation = null;
  showUploadStatus();
  if (selectedFile) renderUploadPreview(selectedFile);
}

async function prepareStyleFile(file, form) {
  const signal = form.controller.signal;
  signal.throwIfAborted();
  const target = Number(document.getElementById('form-style-min-side').value);
  if (!file || !target || document.getElementById('form-editing-id').value) return file;

  if (styleImagePreparation?.file !== file || styleImagePreparation.target !== target) {
    const preparation = { file, target };
    styleImagePreparation = preparation;
    showUploadStatus('uploading', 'Vérification de la résolution de l’image de style…');
    preparation.result = (async () => {
      try {
        const formData = new FormData();
        formData.append('image', file);
        formData.append('min_side', String(target));
        formData.append('output_format', 'webp');
        const res = await fetchForStyle(form, '/api/upscale-style-image', { method: 'POST', body: formData });
        if (res.status === 204) {
          if (styleImagePreparation === preparation) showUploadStatus();
          return file;
        }
        if (!res.ok) throw new Error('Agrandissement indisponible');
        const pixels = `${res.headers.get('X-Image-Width')} × ${res.headers.get('X-Image-Height')} px`;
        const name = file.name.replace(/\.[^.]*$/, '');
        const blob = await res.blob();
        const extension = blob.type === 'image/webp' ? 'webp' : 'png';
        const suffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        const upscaled = new File([blob], `${name}-${suffix}.${extension}`, { type: blob.type });
        if (styleImagePreparation === preparation) {
          renderUploadPreview(upscaled, file.name);
          const size = (upscaled.size / 1024).toLocaleString('fr-FR', { maximumFractionDigits: 1 });
          showUploadStatus('success', `Référence agrandie à ${pixels} avec P-Image Upscale. ${extension.toUpperCase()} de ${size} Ko.`);
        }
        return upscaled;
      } catch {
        signal.throwIfAborted();
        if (styleImagePreparation === preparation) {
          const message = 'Agrandissement indisponible. L’image originale sera utilisée.';
          showUploadStatus('error', message);
          showToast(message, 'error');
        }
        return file;
      }
    })();
  }

  const preparation = styleImagePreparation;
  const result = await preparation.result;
  signal.throwIfAborted();
  if (preparation !== styleImagePreparation || file !== getUploadedStyleFile()) {
    throw new Error('L’image de style ou la taille cible a changé. Relancez l’opération.');
  }
  return result;
}

function handleFileSelect(e) {
  const file = e.target.files[0];
  if (!file) return;
  selectedFile = file;
  resetStyleImagePreparation();
  document.getElementById('analyze-btn').style.display = '';
}

function resetUploadPreview() {
  selectedFile = null;
  resetStyleImagePreparation();
  document.getElementById('upload-preview').innerHTML = '<span class="upload-icon">📁</span><span>Cliquer ou glisser une image</span>';
  for (const id of ['analyze-btn', 'analyze-url-btn']) {
    const btn = document.getElementById(id);
    btn.style.display = 'none';
    btn.disabled = false;
    btn.textContent = '🤖 Auto-remplir avec IA';
  }
  document.getElementById('form-model').disabled = false;
}

async function handleSubmit(e) {
  e.preventDefault();
  const form = activeStyleForm;
  if (!form) return;
  const signal = form.controller.signal;

  const editingId = document.getElementById('form-editing-id').value;
  const title = document.getElementById('form-title').value.trim();
  const description_en = document.getElementById('form-description-en').value.trim();
  const description_fr = document.getElementById('form-description-fr').value.trim();
  const description = description_fr;
  const prompt = generatedPrompts.standard.trim();
  const prompt_removebg = generatedPrompts.removebg.trim();
  const background_prompt = generatedBgPrompts.standard.trim();
  const background_prompt_removebg = generatedBgPrompts.removebg.trim();
  const tagsRaw = document.getElementById('form-tags').value;
  const tags = tagsRaw.split(',').map((t) => t.trim()).filter(Boolean);
  const video = {
    motion: document.getElementById('form-video-motion').value.trim(),
    camera: document.getElementById('form-video-camera').value.trim(),
    temporal_texture: document.getElementById('form-video-temporal-texture').value.trim(),
    avoid: document.getElementById('form-video-avoid').value.trim()
  };

  let image = document.getElementById('form-image-url').value.trim();

  const submitBtn = document.getElementById('form-submit-btn');
  if (submitBtn.disabled) return;
  submitBtn.disabled = true;
  submitBtn.textContent = 'Chargement...';
  let saved = false;

  try {
    // Upload file if selected
    const file = getUploadedStyleFile();
    if (file) {
      const prepared = await prepareStyleFile(file, form);
      showUploadStatus('uploading', '⏳ Upload en cours...');
      const result = await uploadImage(prepared, form);
      signal.throwIfAborted();
      image = result.url;
      showUploadStatus('success', `✔ ${result.filename}`);
    }

    // Auto-detect variables from all prompt variants
    const allPromptText = [prompt, prompt_removebg, background_prompt, background_prompt_removebg].join(' ');
    const varMatches = [...allPromptText.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]);
    const variables = [...new Set(varMatches)];
    const preview_image = document.getElementById('form-preview-image').value.trim();
    const preview_image_removebg = document.getElementById('form-preview-image-removebg').value.trim();
    const backgroundType = parseInt(document.getElementById('form-background-type').value, 10);
    const model = document.getElementById('form-model').value;
    const data = { model, title, description, description_en, description_fr, prompt, prompt_removebg, background_prompt, background_prompt_removebg, image, preview_image, preview_image_removebg, tags, variables: variables.length > 0 ? variables : undefined, backgroundType, video };

    form.committing = true;
    if (editingId) {
      await updateStyle(editingId, data);
      showToast(`Style "${title}" mis à jour`, 'success');
    } else {
      await createStyle(data);
      showToast(`Style "${title}" créé`, 'success');
    }

    saved = true;
  } catch (err) {
    if (signal.aborted) return;
    showToast(err.message, 'error');

    const statusEl = document.getElementById('upload-status');
    if (statusEl.style.display === 'block') {
      statusEl.className = 'upload-status error';
      statusEl.textContent = `✖ ${err.message}`;
    }
  } finally {
    form.committing = false;
    if (!signal.aborted) {
      submitBtn.disabled = false;
      submitBtn.textContent = editingId ? 'Enregistrer' : 'Créer le style';
    }
  }
  if (saved) {
    closeModal();
    await loadStyles();
  }
}

// --- AI Analyze ---

async function analyzeImage() {
  const form = activeStyleForm;
  if (!form) return;
  const signal = form.controller.signal;
  const imageUrl = document.getElementById('form-image-url').value.trim();
  const file = getUploadedStyleFile();
  const useExisting = !file && imageUrl.startsWith('images/');

  if (!file && !useExisting) return showToast('Sélectionnez d\'abord une image', 'error');

  // Disable both buttons
  const btn = document.getElementById('analyze-btn');
  const urlBtn = document.getElementById('analyze-url-btn');
  const activeBtn = useExisting ? urlBtn : btn;
  const modelField = document.getElementById('form-model');
  btn.disabled = urlBtn.disabled = modelField.disabled = true;
  activeBtn.innerHTML = '<span class="spinner"></span> Analyse en cours...';

  try {
    const formData = new FormData();
    formData.append('model', modelField.value);
    if (useExisting) {
      formData.append('image_path', imageUrl);
    } else {
      formData.append('image', await prepareStyleFile(file, form));
    }
    const res = await fetchForStyle(form, '/api/analyze', { method: 'POST', body: formData });

    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.error);
    }

    const data = await res.json();
    signal.throwIfAborted();

    const titleField = document.getElementById('form-title');
    if (data.title && !titleField.value.trim()) titleField.value = data.title;
    document.getElementById('form-description-en').value = data.description_en || '';
    document.getElementById('form-description-fr').value = data.description_fr || '';
    if (data.tags && data.tags.length) document.getElementById('form-tags').value = data.tags.join(', ');
    document.getElementById('form-video-motion').value = (data.video && data.video.motion) || '';
    document.getElementById('form-video-camera').value = (data.video && data.video.camera) || '';
    document.getElementById('form-video-temporal-texture').value = (data.video && data.video.temporal_texture) || '';
    document.getElementById('form-video-avoid').value = (data.video && data.video.avoid) || '';

    // Store both prompt versions
    generatedPrompts.standard = data.prompt || '';
    generatedPrompts.removebg = data.prompt_removebg || '';
    generatedBgPrompts.standard = data.background_prompt || '';
    generatedBgPrompts.removebg = data.background_prompt_removebg || '';

    // Display the current mode
    switchPromptMode(currentPromptMode);

    showToast('Champs remplis automatiquement par l\'IA', 'success');
    showPreviewSection();
  } catch (err) {
    if (!signal.aborted) showToast(err.message, 'error');
  } finally {
    if (!signal.aborted) {
      btn.disabled = urlBtn.disabled = modelField.disabled = false;
      activeBtn.textContent = '🤖 Auto-remplir avec IA';
    }
  }
}

// --- AI Preview ---

function showPreviewSection() {
  const prompt = generatedPrompts.standard.trim();
  const section = document.getElementById('preview-section');
  section.style.display = prompt ? '' : 'none';
}

function loadRefImage() {
  const saved = localStorage.getItem('preview-ref-image') || '';
  updateRefThumb(saved);
}

function switchPreviewMode(mode) {
  localStorage.setItem('preview-mode', mode);
  document.getElementById('mode-tab-direct').classList.toggle('active', mode === 'direct');
  document.getElementById('mode-tab-vlm').classList.toggle('active', mode === 'vlm');
  document.getElementById('preview-mode-hint').textContent = mode === 'direct'
    ? 'img2img + détails du sujet'
    : 'VLM → text-to-image';
}

function loadPreviewMode() {
  const mode = localStorage.getItem('preview-mode') || 'direct';
  switchPreviewMode(mode);
}

function saveRefImage() {
  // No longer needed - ref image is only set via file upload
}

function updateRefThumb(src) {
  const thumb = document.getElementById('preview-ref-thumb');
  if (src) {
    thumb.innerHTML = `<img src="${src}" alt="Scène de test" onerror="this.parentElement.innerHTML='?'">`;
  } else {
    thumb.innerHTML = '?';
  }
}

async function handleRefFileSelect(e) {
  const file = e.target.files[0];
  if (!file) return;

  try {
    const result = await uploadImage(file);
    localStorage.setItem('preview-ref-image', result.url);
    updateRefThumb(result.url);
    showToast('Image de référence uploadée', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function fetchForStyle(form, route, request) {
  const signal = form.controller.signal;
  signal.throwIfAborted();
  form.draft ??= fetch(`${API}/api/style-drafts`, { method: 'POST' }).then(async response => {
    if (!response.ok) throw new Error('Impossible d’ouvrir le brouillon. Relancez le serveur API Style.');
    return (await response.json()).id;
  }).catch(error => {
    form.draft = null;
    throw error;
  });
  const id = await form.draft;
  signal.throwIfAborted();
  return fetch(`${API}${route}`, {
    ...request,
    headers: { ...request.headers, 'X-Style-Draft': id },
    signal,
  });
}

async function discardStyleDraft(form) {
  const id = await form.draft?.catch(() => null);
  if (!id) return;
  try {
    const res = await fetch(`${API}/api/style-drafts/${id}`, { method: 'DELETE', keepalive: true });
    if (res.ok) return;
  } catch (error) {
    console.error('Style draft cleanup failed:', error);
  }
  showToast('Impossible de nettoyer le brouillon du style.', 'error');
}

async function generatePreview() {
  const form = activeStyleForm;
  if (!form) return;
  const signal = form.controller.signal;
  const prompt = generatedPrompts.standard.trim();
  const promptRemovebg = generatedPrompts.removebg.trim();
  if (!prompt) return showToast('Remplissez d\'abord le prompt', 'error');

  const btn = document.getElementById('generate-preview-btn');
  const loading = document.getElementById('preview-loading');
  const container = document.getElementById('preview-container');
  const referenceImage = localStorage.getItem('preview-ref-image') || '';
  const styleId = document.getElementById('form-editing-id').value;

  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> Génération...';
  loading.style.display = 'flex';
  container.style.display = 'none';

  const mode = localStorage.getItem('preview-mode') || 'direct';

  try {
    const body = { prompt, model: document.getElementById('form-model').value, mode, preview_settings: getPreviewSettings() };
    if (promptRemovebg) body.prompt_removebg = promptRemovebg;
    if (referenceImage) body.reference_image = referenceImage;

    let styleImage;
    if (body.model === 'ideogram-ai/ideogram-4-6' || body.model === 'prunaai/p-image-ideogram') {
      const file = getUploadedStyleFile();
      if (file) {
        styleImage = await prepareStyleFile(file, form);
      } else if (document.getElementById('tab-upload').style.display === 'none') {
        styleImage = document.getElementById('form-image-url').value.trim();
      } else {
        styleImage = allStyles.find(style => style.id === styleId)?.image;
      }
    }
    let request = { method: 'POST', headers: { 'Content-Type': 'application/json' } };
    if (styleImage instanceof File) {
      const formData = new FormData();
      formData.append('preview', JSON.stringify(body));
      formData.append('style_image', styleImage);
      request = { method: 'POST', body: formData };
    } else {
      if (typeof styleImage === 'string') body.style_image = styleImage;
      request.body = JSON.stringify(body);
    }
    const res = await fetchForStyle(form, '/api/generate-preview', request);

    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.error);
    }

    const data = await res.json();
    signal.throwIfAborted();

    document.getElementById('preview-image').src = data.url;
    document.getElementById('form-preview-image').value = data.url;
    if (data.url_removebg) {
      document.getElementById('preview-image-removebg').src = data.url_removebg;
      document.getElementById('preview-removebg-wrap').style.display = '';
      document.getElementById('form-preview-image-removebg').value = data.url_removebg;
    } else {
      document.getElementById('preview-removebg-wrap').style.display = 'none';
    }
    container.style.display = '';
    showToast('Aperçus générés', 'success');
  } catch (err) {
    if (!signal.aborted) showToast(err.message, 'error');
  } finally {
    if (!signal.aborted) {
      btn.disabled = false;
      btn.textContent = '🖼️ Générer un aperçu';
      loading.style.display = 'none';
    }
  }
}

function usePreviewAsImage() {
  const previewSrc = document.getElementById('preview-image').src;
  if (!previewSrc) return;

  // Extract relative path (images/preview-xxx.webp) from the full URL
  const url = new URL(previewSrc);
  const relativePath = url.pathname.replace(/^\//, '');

  document.getElementById('form-preview-image').value = relativePath;
  showToast('Image de preview définie', 'success');
}

function resetPreviewSection() {
  const btn = document.getElementById('generate-preview-btn');
  btn.disabled = false;
  btn.textContent = '🖼️ Générer un aperçu';
  document.getElementById('preview-section').style.display = 'none';
  document.getElementById('preview-container').style.display = 'none';
  document.getElementById('preview-loading').style.display = 'none';
  document.getElementById('preview-image').src = '';
  document.getElementById('preview-image-removebg').src = '';
  document.getElementById('preview-removebg-wrap').style.display = 'none';
}

// --- Delete Modal ---

function openDeleteModal(id, title) {
  deleteTargetId = id;
  document.getElementById('delete-message').textContent = `Supprimer le style "${title}" ? Cette action est irréversible.`;
  document.getElementById('delete-overlay').style.display = 'flex';
}

function closeDeleteModal(e) {
  if (e && e.target !== e.currentTarget) return;
  document.getElementById('delete-overlay').style.display = 'none';
  deleteTargetId = null;
}

async function confirmDelete() {
  if (!deleteTargetId) return;
  const btn = document.getElementById('delete-confirm-btn');
  btn.disabled = true;
  btn.textContent = 'Suppression...';

  try {
    const result = await deleteStyle(deleteTargetId);
    showToast(result.message, 'success');
    closeDeleteModal();
    await loadStyles();
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Supprimer';
  }
}

// --- Prompt Mode Toggle ---

function switchPromptMode(mode) {
  currentPromptMode = mode;
  document.getElementById('prompt-tab-standard').classList.toggle('active', mode === 'standard');
  document.getElementById('prompt-tab-removebg').classList.toggle('active', mode === 'removebg');
  document.getElementById('bg-prompt-tab-standard').classList.toggle('active', mode === 'standard');
  document.getElementById('bg-prompt-tab-removebg').classList.toggle('active', mode === 'removebg');

  document.getElementById('form-prompt').value = generatedPrompts[mode];
  document.getElementById('form-background-prompt').value = generatedBgPrompts[mode];
}

function resetGeneratedPrompts() {
  generatedPrompts = { standard: '', removebg: '' };
  generatedBgPrompts = { standard: '', removebg: '' };
  switchPromptMode('standard');
}

// --- Toast ---

function showToast(message, type = '') {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.className = `toast show ${type}`;
  clearTimeout(toast._timeout);
  toast._timeout = setTimeout(() => toast.className = 'toast', 3000);
}

// --- Helpers ---

function esc(str) {
  const div = document.createElement('div');
  div.textContent = str || '';
  return div.innerHTML;
}

function highlightVars(prompt) {
  return esc(prompt).replace(/\{\{(\w+)\}\}/g, '<span class="var-highlight">{{$1}}</span>');
}

function renderVarBadges(variables) {
  if (!variables || !Array.isArray(variables) || variables.length === 0) return '';
  const badges = variables.map((key) =>
    `<span class="var-badge">{{${key}}}</span>`
  ).join('');
  return `<div class="card-vars">${badges}</div>`;
}
