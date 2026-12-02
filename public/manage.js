// Загрузка файлов и создание коллекций прямо из Mini App.
// Использует общие переменные и функции из script.js (state, tgInitData, loadGalleryMedia …).

const addButton = $('add-btn');
const selectButton = $('select-btn');
const selectBar = $('select-bar');
const selectCount = $('select-count');
const selectCancel = $('select-cancel');
const selectMerge = $('select-merge');

const uploadSheet = $('upload-sheet');
const uploadInput = $('upload-input');
const uploadPick = $('upload-pick');
const uploadPreviews = $('upload-previews');
const uploadCaption = $('upload-caption');
const uploadCollectionRow = $('upload-collection-row');
const uploadAsCollection = $('upload-as-collection');
const uploadProgress = $('upload-progress');
const uploadProgressFill = $('upload-progress-fill');
const uploadProgressText = $('upload-progress-text');
const uploadError = $('upload-error');
const uploadSubmit = $('upload-submit');

const mergeSheet = $('merge-sheet');
const mergeSummary = $('merge-summary');
const mergeCaption = $('merge-caption');
const mergeError = $('merge-error');
const mergeSubmit = $('merge-submit');

const toast = $('toast');

const MAX_UPLOAD_MB = 50;
const UPLOAD_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska'];

const manage = {
  files: [],          // { file, url }
  uploading: false,
  selecting: false,
  selected: [],       // id записей в порядке выбора
};

/* ---------- общее ---------- */

async function api(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': tgInitData },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401) throw new Error('Сесія застаріла. Закрий і відкрий галерею знову.');
    if (response.status === 403) throw new Error('Немає доступу.');
    throw new Error(data.error || 'Сервер не відповідає. Спробуй ще раз.');
  }
  return data;
}

let toastTimer = null;
function showToast(text) {
  toast.textContent = text;
  toast.hidden = false;
  requestAnimationFrame(() => toast.classList.add('is-visible'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.remove('is-visible');
    setTimeout(() => { toast.hidden = true; }, 250);
  }, 2600);
}

function haptic(type) {
  try { tg && tg.HapticFeedback && tg.HapticFeedback.notificationOccurred(type); } catch (error) { /* старый клиент */ }
}

function setSheetOpen(sheet, isOpen) {
  sheet.classList.toggle('is-open', isOpen);
  sheet.setAttribute('aria-hidden', String(!isOpen));
  document.body.classList.toggle('has-sheet', Boolean(document.querySelector('.sheet.is-open')));
}

function showError(element, text) {
  element.textContent = text || '';
  element.hidden = !text;
}

function formatMb(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} МБ`;
}

/* ---------- загрузка ---------- */

function openUploadSheet() {
  showError(uploadError, '');
  setSheetOpen(uploadSheet, true);
  if (manage.files.length === 0) uploadInput.click();
}

function closeUploadSheet() {
  if (manage.uploading) return;
  setSheetOpen(uploadSheet, false);
}

function resetUpload() {
  manage.files.forEach(item => URL.revokeObjectURL(item.url));
  manage.files = [];
  uploadCaption.value = '';
  uploadAsCollection.checked = true;
  uploadProgress.hidden = true;
  renderUploadPreviews();
}

function renderUploadPreviews() {
  uploadPreviews.innerHTML = '';

  manage.files.forEach((item, index) => {
    const tile = document.createElement('div');
    tile.className = 'upload-tile';

    const isVideo = item.file.type.startsWith('video/');
    const media = document.createElement(isVideo ? 'video' : 'img');
    media.className = 'upload-tile__media';
    if (isVideo) {
      media.src = `${item.url}#t=0.1`;
      media.muted = true;
      media.playsInline = true;
      media.preload = 'metadata';
    } else {
      media.src = item.url;
      media.alt = '';
    }
    tile.appendChild(media);

    if (isVideo) {
      const badge = document.createElement('span');
      badge.className = 'upload-tile__badge';
      badge.textContent = 'відео';
      tile.appendChild(badge);
    }

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'upload-tile__remove';
    remove.setAttribute('aria-label', 'Прибрати');
    remove.textContent = '×';
    remove.disabled = manage.uploading;
    remove.addEventListener('click', () => {
      URL.revokeObjectURL(item.url);
      manage.files.splice(index, 1);
      renderUploadPreviews();
    });
    tile.appendChild(remove);

    uploadPreviews.appendChild(tile);
  });

  const count = manage.files.length;
  uploadPreviews.hidden = count === 0;
  uploadCollectionRow.hidden = count < 2;
  uploadPick.querySelector('span').textContent = count ? 'Додати ще' : 'Вибрати фото і відео';
  uploadSubmit.disabled = count === 0 || manage.uploading;
  uploadSubmit.textContent = count > 1 ? `Завантажити (${count})` : 'Завантажити';
}

function addFiles(fileList) {
  const problems = [];
  Array.from(fileList).forEach(file => {
    if (!UPLOAD_TYPES.includes(file.type)) {
      problems.push(`«${file.name}»: формат ${file.type || 'невідомий'} не підтримується`);
    } else if (file.size > MAX_UPLOAD_MB * 1024 * 1024) {
      problems.push(`«${file.name}»: ${formatMb(file.size)}, максимум ${MAX_UPLOAD_MB} МБ`);
    } else {
      manage.files.push({ file, url: URL.createObjectURL(file) });
    }
  });
  showError(uploadError, problems.join('\n'));
  renderUploadPreviews();
}

// PUT прямо в Supabase Storage по подписанной ссылке, с прогрессом
function putFile(signedUrl, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', signedUrl);
    xhr.setRequestHeader('Content-Type', file.type);
    xhr.setRequestHeader('x-upsert', 'false');
    xhr.setRequestHeader('cache-control', 'max-age=3600');
    xhr.upload.onprogress = event => {
      if (event.lengthComputable) onProgress(event.loaded);
    };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`HTTP ${xhr.status}`)));
    xhr.onerror = () => reject(new Error('network'));
    xhr.send(file);
  });
}

function setProgress(done, total, text) {
  uploadProgress.hidden = false;
  uploadProgressFill.style.width = `${Math.round((done / total) * 100)}%`;
  uploadProgressText.textContent = text;
}

function setUploading(isUploading) {
  manage.uploading = isUploading;
  uploadPick.disabled = isUploading;
  uploadCaption.disabled = isUploading;
  uploadAsCollection.disabled = isUploading;
  uploadSheet.classList.toggle('is-busy', isUploading);
  renderUploadPreviews();
}

async function submitUpload() {
  if (manage.uploading || manage.files.length === 0) return;
  showError(uploadError, '');
  setUploading(true);

  const files = manage.files.map(item => item.file);
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  let doneBytes = 0;

  try {
    setProgress(0, 1, 'Готую завантаження…');
    const { uploads } = await api('/api/uploads', { files: files.map(file => ({ type: file.type, size: file.size })) });

    for (let i = 0; i < files.length; i += 1) {
      const label = files.length > 1 ? `Файл ${i + 1} з ${files.length}` : 'Завантажую';
      try {
        await putFile(uploads[i].signedUrl, files[i], loaded => {
          setProgress(doneBytes + loaded, totalBytes, `${label} · ${Math.round(((doneBytes + loaded) / totalBytes) * 100)}%`);
        });
      } catch (error) {
        throw new Error(`Не вдалося завантажити «${files[i].name}». Перевір інтернет і спробуй ще раз.`);
      }
      doneBytes += files[i].size;
    }

    setProgress(1, 1, 'Зберігаю…');
    const asCollection = files.length > 1 && uploadAsCollection.checked;
    await api('/api/records', {
      paths: uploads.map(item => item.path),
      caption: uploadCaption.value,
      asCollection,
    });

    haptic('success');
    setUploading(false);
    resetUpload();
    setSheetOpen(uploadSheet, false);
    showToast(asCollection ? `✅ Колекцію з ${files.length} файлів додано` : files.length > 1 ? `✅ Додано ${files.length} файли` : '✅ Додано');
    await loadGalleryMedia();
  } catch (error) {
    haptic('error');
    setUploading(false);
    uploadProgress.hidden = true;
    showError(uploadError, error.message);
  }
}

/* ---------- выбор и объединение в коллекцию ---------- */

// Объединять можно только настоящие записи из базы (числовые id)
function isSelectable(entryId) {
  return /^\d+$/.test(String(entryId));
}

function entryById(id) {
  return state.entries.find(entry => entry.id === id);
}

function setSelecting(isSelecting) {
  manage.selecting = isSelecting;
  manage.selected = [];
  document.body.classList.toggle('is-selecting', isSelecting);
  selectBar.hidden = !isSelecting;
  selectButton.textContent = isSelecting ? 'Готово' : 'Вибрати';
  addButton.hidden = isSelecting || !tgInitData;
  applySelection();
}

function applySelection() {
  galleryGrid.querySelectorAll('.media-card').forEach(card => {
    const id = card.dataset.entryId;
    const order = manage.selected.indexOf(id);
    card.classList.toggle('is-selected', order !== -1);
    card.classList.toggle('is-unselectable', manage.selecting && !isSelectable(id));
    if (order !== -1) card.dataset.order = String(order + 1);
    else delete card.dataset.order;
  });

  const files = manage.selected.reduce((sum, id) => sum + (entryById(id)?.items?.length || 1), 0);
  selectCount.textContent = manage.selected.length
    ? `Вибрано ${manage.selected.length} · ${files} ${plural(files, 'файл', 'файли', 'файлів')}`
    : 'Торкнись фото';
  selectMerge.disabled = manage.selected.length < 2;
}

function toggleSelected(id) {
  if (!isSelectable(id)) {
    showToast('Цей елемент не можна додати в колекцію');
    return;
  }
  const index = manage.selected.indexOf(id);
  if (index === -1) manage.selected.push(id);
  else manage.selected.splice(index, 1);
  try { tg && tg.HapticFeedback && tg.HapticFeedback.selectionChanged(); } catch (error) { /* старый клиент */ }
  applySelection();
}

function openMergeSheet() {
  const entries = manage.selected.map(entryById).filter(Boolean);
  const files = entries.reduce((sum, entry) => sum + (entry.items?.length || 1), 0);
  mergeSummary.textContent = `${entries.length} ${plural(entries.length, 'елемент', 'елементи', 'елементів')}, ${files} ${plural(files, 'файл', 'файли', 'файлів')}. Порядок — як ти вибирав. Окремі записи зникнуть, а файли переїдуть у колекцію.`;
  mergeCaption.value = entries.map(entry => entry.caption).find(Boolean) || '';
  showError(mergeError, '');
  setSheetOpen(mergeSheet, true);
  setTimeout(() => mergeCaption.focus(), 250);
}

async function submitMerge() {
  mergeSubmit.disabled = true;
  showError(mergeError, '');
  try {
    const result = await api('/api/collections', { ids: manage.selected, caption: mergeCaption.value });
    haptic('success');
    setSheetOpen(mergeSheet, false);
    setSelecting(false);
    showToast(result.warning ? `⚠️ ${result.warning}` : '✅ Колекцію створено');
    await loadGalleryMedia();
  } catch (error) {
    haptic('error');
    showError(mergeError, error.message);
  } finally {
    mergeSubmit.disabled = false;
  }
}

/* ---------- события ---------- */

addButton.addEventListener('click', openUploadSheet);
uploadPick.addEventListener('click', () => uploadInput.click());
uploadInput.addEventListener('change', () => {
  addFiles(uploadInput.files);
  uploadInput.value = '';
});
uploadSubmit.addEventListener('click', submitUpload);

selectButton.addEventListener('click', () => setSelecting(!manage.selecting));
selectCancel.addEventListener('click', () => setSelecting(false));
selectMerge.addEventListener('click', openMergeSheet);
mergeSubmit.addEventListener('click', submitMerge);
mergeCaption.addEventListener('keydown', event => {
  if (event.key === 'Enter') submitMerge();
});

document.querySelectorAll('[data-close-sheet]').forEach(button => {
  button.addEventListener('click', () => {
    const sheet = button.closest('.sheet');
    if (sheet === uploadSheet) closeUploadSheet();
    else setSheetOpen(sheet, false);
  });
});

[uploadSheet, mergeSheet].forEach(sheet => {
  sheet.addEventListener('click', event => {
    if (event.target !== sheet) return;
    if (sheet === uploadSheet) closeUploadSheet();
    else setSheetOpen(sheet, false);
  });
});

document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  if (mergeSheet.classList.contains('is-open')) setSheetOpen(mergeSheet, false);
  else if (uploadSheet.classList.contains('is-open')) closeUploadSheet();
  else if (manage.selecting) setSelecting(false);
});

// В режиме выбора тап по карточке выбирает её, а не открывает лайтбокс
galleryGrid.addEventListener('click', event => {
  if (!manage.selecting) return;
  const card = event.target.closest('.media-card');
  if (!card) return;
  event.stopImmediatePropagation();
  toggleSelected(card.dataset.entryId);
}, true);

// Галерея перерисовывается при поиске, вкладках и перезагрузке — возвращаем отметки
new MutationObserver(() => {
  if (manage.selecting) applySelection();
}).observe(galleryGrid, { childList: true });

document.addEventListener('gallery:loaded', () => {
  addButton.hidden = manage.selecting;
  selectButton.hidden = false;
  if (manage.selecting) {
    manage.selected = manage.selected.filter(id => entryById(id));
    applySelection();
  }
});

renderUploadPreviews();
