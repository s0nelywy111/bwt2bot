// Галерея работает как Telegram Mini App: данные отдаёт наш сервер (/api/gallery),
// только своим, после проверки подписи Telegram. Ключей базы в коде сайта больше нет.
const tg = window.Telegram && window.Telegram.WebApp;
const tgInitData = (tg && tg.initData) || '';

if (tg && tgInitData) {
  tg.ready();
  tg.expand();
}

const $ = id => document.getElementById(id);

const openGalleryButton = $('open-gallery-btn');
const featuredPreview = $('featured-preview');
const featuredTrack = $('featured-track');
const galleryPanel = $('gallery-panel');
const galleryGrid = $('gallery-grid');
const heroStats = $('hero-stats');
const searchInput = $('search-input');
const sortSelect = $('sort-select');
const themeToggle = $('theme-toggle');
const galleryTabs = Array.from(document.querySelectorAll('[data-gallery-tab]'));

const lightbox = $('lightbox');
const lightboxStage = $('lightbox-stage');
const lightboxCounter = $('lightbox-counter');
const lightboxCaption = $('lightbox-caption');
const lightboxDate = $('lightbox-date');
const lightboxPrev = $('lightbox-prev');
const lightboxNext = $('lightbox-next');
const lightboxClose = $('lightbox-close');
const lightboxDownload = $('lightbox-download');

const COLLECTION_PREFIX = '__COLLECTION__:';
const FEATURED_COUNT = 3;
const FEATURED_INTERVAL_MS = 2800;
const CAPTION_FALLBACKS = {
  photo: 'Фото без підпису',
  video: 'Відео без підпису',
  collection: 'Колекція без підпису',
};

const state = {
  entries: [],        // всё: фото, видео, коллекции
  tab: 'all',
  query: '',
  sort: 'desc',
  featured: [],
  slides: [],         // текущий список для лайтбокса
  slideIndex: 0,
};

let featuredTimerId = null;

/* ---------- Нормализация данных из Supabase ---------- */

function getMediaUrl(item) {
  return item.media_url || item.image_url || item.video_url || '';
}

function isVideoUrl(url) {
  return /\.(mp4|webm|mov|m4v)(\?|#|$)/i.test(url || '');
}

function parseDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function parseCollectionMetadata(rawCaption) {
  if (!rawCaption.startsWith(COLLECTION_PREFIX)) {
    return { isCollectionMember: false, collectionKey: null, collectionTitle: null };
  }

  const encoded = rawCaption.slice(COLLECTION_PREFIX.length);
  const separatorIndex = encoded.indexOf('|');

  if (separatorIndex === -1) {
    return { isCollectionMember: true, collectionKey: encoded || null, collectionTitle: encoded || '' };
  }

  return {
    isCollectionMember: true,
    collectionKey: encoded.slice(0, separatorIndex) || null,
    collectionTitle: encoded.slice(separatorIndex + 1) || '',
  };
}

function parseCollectionPayload(rawCaption) {
  if (!rawCaption || !rawCaption.trim().startsWith('{')) return null;

  try {
    const parsed = JSON.parse(rawCaption);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (error) {
    return null;
  }
}

function normalizeCollectionItems(items) {
  if (!Array.isArray(items)) return [];

  return items
    .map((item, index) => {
      if (!item || !item.url) return null;
      return {
        id: String(item.id || `${item.type || 'media'}-${index}-${item.url}`),
        type: item.type === 'video' || isVideoUrl(item.url) ? 'video' : 'photo',
        src: item.url,
        caption: item.caption || '',
      };
    })
    .filter(Boolean);
}

function normalizeMediaItem(item) {
  const src = getMediaUrl(item);
  if (!src) return null;

  const rawCaption = item.command_text || '';
  const date = parseDate(item.created_at);
  const collectionPayload = parseCollectionPayload(rawCaption);
  const isCollectionRecord = item.media_type === 'collection' || Boolean(collectionPayload?.items?.length);

  if (isCollectionRecord) {
    const caption = collectionPayload?.caption || (collectionPayload ? '' : rawCaption);
    const collectionItems = normalizeCollectionItems(collectionPayload?.items);

    return {
      id: String(item.id || `collection-${src}`),
      type: 'collection',
      src,
      caption,
      date,
      items: collectionItems.length > 0
        ? collectionItems
        : [{ id: `${item.id}-cover`, type: isVideoUrl(src) ? 'video' : 'photo', src, caption }],
      collectionKey: collectionPayload?.collectionId || String(item.id || src),
      isCollectionMember: false,
    };
  }

  const meta = parseCollectionMetadata(rawCaption);
  const type = item.media_type === 'video' || item.media_type === 'photo'
    ? item.media_type
    : (isVideoUrl(src) ? 'video' : 'photo');

  return {
    id: String(item.id || `${type}-${src}`),
    type,
    src,
    caption: meta.isCollectionMember ? meta.collectionTitle : rawCaption,
    date,
    collectionKey: meta.collectionKey,
    isCollectionMember: meta.isCollectionMember,
  };
}

function buildEntries(items) {
  const result = [];
  const collectionMap = new Map();

  items.forEach(item => {
    if (item.type === 'collection') {
      collectionMap.set(item.collectionKey || item.id, item);
      result.push(item);
      return;
    }

    if (item.isCollectionMember && item.collectionKey) {
      const key = String(item.collectionKey);
      let collection = collectionMap.get(key);

      if (!collection) {
        collection = {
          id: `collection-${key}`,
          type: 'collection',
          src: item.src,
          caption: item.caption,
          date: item.date,
          items: [],
        };
        collectionMap.set(key, collection);
        result.push(collection);
      }

      collection.items.push({ id: item.id, type: item.type, src: item.src, caption: '' });
      return;
    }

    result.push(item);
  });

  return result.filter(entry => entry.type !== 'collection' || entry.items.length > 0);
}

/* ---------- Форматирование ---------- */

const shortDateFormat = new Intl.DateTimeFormat('uk-UA', { day: 'numeric', month: 'short', year: 'numeric' });
const longDateFormat = new Intl.DateTimeFormat('uk-UA', { day: 'numeric', month: 'long', year: 'numeric' });
const monthFormat = new Intl.DateTimeFormat('uk-UA', { month: 'long', year: 'numeric' });

function stripYearSuffix(text) {
  return text.replace(/\s*р\.$/, '');
}

function formatShortDate(date) {
  return date ? stripYearSuffix(shortDateFormat.format(date)) : '';
}

function formatLongDate(date) {
  return date ? stripYearSuffix(longDateFormat.format(date)) : '';
}

function formatMonth(date) {
  if (!date) return 'Без дати';
  // Для месяца с годом нужен именительный падеж: «листопад 2026».
  const parts = monthFormat.formatToParts(date);
  const month = parts.find(part => part.type === 'month')?.value || '';
  const label = `${month} ${date.getFullYear()}`;
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function monthKey(date) {
  return date ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}` : 'none';
}

function plural(count, one, few, many) {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

function displayCaption(entry) {
  return entry.caption || CAPTION_FALLBACKS[entry.type] || 'Медіа без підпису';
}

/* ---------- Ленивая загрузка ---------- */

const lazyObserver = 'IntersectionObserver' in window
  ? new IntersectionObserver(onLazyIntersect, { rootMargin: '300px 0px' })
  : null;

function onLazyIntersect(observerEntries) {
  observerEntries.forEach(observerEntry => {
    if (!observerEntry.isIntersecting) return;
    lazyObserver.unobserve(observerEntry.target);
    loadLazyMedia(observerEntry.target);
  });
}

function loadLazyMedia(element) {
  const src = element.dataset.src;
  if (!src) return;
  delete element.dataset.src;

  if (element.tagName === 'VIDEO') {
    element.preload = 'metadata';
    element.src = `${src}#t=0.1`; // первый кадр как превью (iOS)
  } else {
    element.src = src;
  }
}

function markLoaded(element) {
  const frame = element.closest('.media-card__frame, .collection-stack__item');
  if (frame) frame.classList.add('is-loaded');
}

function createLazyMedia(media, className) {
  const isVideo = media.type === 'video' || isVideoUrl(media.src);
  const element = document.createElement(isVideo ? 'video' : 'img');
  element.className = className;
  element.dataset.src = media.src;

  if (isVideo) {
    element.muted = true;
    element.playsInline = true;
    element.preload = 'none';
    element.addEventListener('loadeddata', () => markLoaded(element), { once: true });
  } else {
    element.alt = media.caption || '';
    element.decoding = 'async';
    element.addEventListener('load', () => markLoaded(element), { once: true });
  }

  element.addEventListener('error', () => markLoaded(element), { once: true });

  if (lazyObserver) {
    lazyObserver.observe(element);
  } else {
    loadLazyMedia(element);
  }

  return element;
}

/* ---------- Карточки ---------- */

function createOverlay(entry, tagText) {
  const overlay = document.createElement('div');
  overlay.className = 'media-card__overlay';

  const tag = document.createElement('span');
  tag.className = 'media-card__tag';
  tag.textContent = tagText;

  const caption = document.createElement('p');
  caption.className = 'media-card__caption';
  caption.textContent = displayCaption(entry);
  if (!entry.caption) caption.classList.add('is-placeholder');

  overlay.append(tag, caption);

  if (entry.date) {
    const date = document.createElement('time');
    date.className = 'media-card__date';
    date.dateTime = entry.date.toISOString();
    date.textContent = formatShortDate(entry.date);
    overlay.appendChild(date);
  }

  return overlay;
}

function createMediaCard(entry) {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'media-card';
  card.dataset.entryId = entry.id;

  const frame = document.createElement('div');
  frame.className = 'media-card__frame';
  frame.appendChild(createLazyMedia(entry, 'media-card__media'));

  if (entry.type === 'video') {
    const play = document.createElement('span');
    play.className = 'media-card__play';
    play.setAttribute('aria-hidden', 'true');
    frame.appendChild(play);
  }

  card.append(frame, createOverlay(entry, entry.type === 'video' ? 'Відео' : 'Фото'));
  card.setAttribute('aria-label', displayCaption(entry));
  return card;
}

function createCollectionCard(entry) {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'media-card media-card--collection';
  card.dataset.entryId = entry.id;

  const frame = document.createElement('div');
  frame.className = 'media-card__frame media-card__frame--collection is-loaded';

  const stack = document.createElement('div');
  stack.className = 'collection-stack';

  entry.items.slice(0, 3).forEach((item, index) => {
    const thumb = document.createElement('div');
    thumb.className = `collection-stack__item collection-stack__item--${index + 1}`;
    thumb.appendChild(createLazyMedia(item, 'collection-stack__media'));
    stack.appendChild(thumb);
  });

  const count = document.createElement('div');
  count.className = 'collection-stack__count';
  count.textContent = `${entry.items.length} медіа`;

  frame.append(stack, count);
  card.append(frame, createOverlay(entry, 'Колекція'));
  card.setAttribute('aria-label', displayCaption(entry));
  return card;
}

function createCard(entry) {
  return entry.type === 'collection' ? createCollectionCard(entry) : createMediaCard(entry);
}

/* ---------- Фильтр, сортировка, группировка ---------- */

function entrySearchText(entry) {
  const parts = [entry.caption];
  if (entry.items) entry.items.forEach(item => parts.push(item.caption));
  return parts.join(' ').toLowerCase();
}

function getVisibleEntries() {
  const query = state.query.trim().toLowerCase();
  const filtered = state.entries.filter(entry => {
    if (state.tab !== 'all' && entry.type !== state.tab) return false;
    if (query && !entrySearchText(entry).includes(query)) return false;
    return true;
  });

  const direction = state.sort === 'asc' ? 1 : -1;
  return filtered.sort((a, b) => {
    const timeA = a.date ? a.date.getTime() : 0;
    const timeB = b.date ? b.date.getTime() : 0;
    if (timeA !== timeB) return (timeA - timeB) * direction;
    return (Number(a.id) - Number(b.id) || 0) * direction;
  });
}

function groupByMonth(entries) {
  const groups = [];
  let current = null;

  entries.forEach(entry => {
    const key = monthKey(entry.date);
    if (!current || current.key !== key) {
      current = { key, label: formatMonth(entry.date), entries: [] };
      groups.push(current);
    }
    current.entries.push(entry);
  });

  return groups;
}

function renderEmpty(container, text, isError) {
  container.innerHTML = '';
  const empty = document.createElement('p');
  empty.className = isError ? 'empty-state empty-state--error' : 'empty-state';
  empty.textContent = text;
  container.appendChild(empty);
}

function renderGallery() {
  const visible = getVisibleEntries();
  state.slides = buildSlides(visible);

  if (visible.length === 0) {
    const emptyText = state.query.trim()
      ? `Нічого не знайдено за запитом «${state.query.trim()}».`
      : {
        all: 'Тут поки порожньо.',
        photo: 'Тут поки немає фото.',
        video: 'Тут поки немає відео.',
        collection: 'Тут поки немає колекцій.',
      }[state.tab];
    renderEmpty(galleryGrid, emptyText);
    return;
  }

  const fragment = document.createDocumentFragment();

  groupByMonth(visible).forEach(group => {
    const section = document.createElement('section');
    section.className = 'month-group';

    const heading = document.createElement('h3');
    heading.className = 'month-group__title';
    heading.textContent = group.label;

    const count = document.createElement('span');
    count.className = 'month-group__count';
    count.textContent = group.entries.length;
    heading.appendChild(count);

    const track = document.createElement('div');
    track.className = 'media-track';
    group.entries.forEach(entry => track.appendChild(createCard(entry)));

    section.append(heading, track);
    fragment.appendChild(section);
  });

  galleryGrid.innerHTML = '';
  galleryGrid.appendChild(fragment);
}

function updateCounts() {
  const counts = { all: state.entries.length, photo: 0, video: 0, collection: 0 };
  state.entries.forEach(entry => { counts[entry.type] += 1; });

  document.querySelectorAll('[data-count]').forEach(element => {
    element.textContent = counts[element.dataset.count] || 0;
  });

  if (heroStats && state.entries.length > 0) {
    const parts = [`${counts.photo} фото`, `${counts.video} відео`];
    if (counts.collection > 0) {
      parts.push(`${counts.collection} ${plural(counts.collection, 'колекція', 'колекції', 'колекцій')}`);
    }
    heroStats.textContent = parts.join(' · ');
    heroStats.hidden = false;
  }
}

/* ---------- Превью на главной ---------- */

function photoEntries() {
  return state.entries.filter(entry => entry.type === 'photo');
}

function pickRandom(items, count) {
  const pool = [...items];
  const selected = [];
  while (pool.length > 0 && selected.length < count) {
    selected.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
  }
  return selected;
}

function renderFeatured() {
  if (state.featured.length === 0) {
    renderEmpty(featuredTrack, 'Тут поки немає фото.');
    return;
  }

  featuredTrack.innerHTML = '';
  state.featured.forEach(entry => featuredTrack.appendChild(createMediaCard(entry)));
}

function rotateFeatured() {
  const photos = photoEntries();
  if (photos.length <= FEATURED_COUNT || state.featured.length === 0 || document.hidden) return;

  const visibleIds = new Set(state.featured.map(entry => entry.id));
  const candidates = photos.filter(entry => !visibleIds.has(entry.id));
  if (candidates.length === 0) return;

  const next = candidates[Math.floor(Math.random() * candidates.length)];
  const index = Math.floor(Math.random() * state.featured.length);
  state.featured[index] = next;

  const oldCard = featuredTrack.children[index];
  if (oldCard) {
    featuredTrack.replaceChild(createMediaCard(next), oldCard);
  }
}

function startFeaturedRotation() {
  stopFeaturedRotation();
  featuredTimerId = setInterval(rotateFeatured, FEATURED_INTERVAL_MS);
}

function stopFeaturedRotation() {
  if (featuredTimerId) {
    clearInterval(featuredTimerId);
    featuredTimerId = null;
  }
}

/* ---------- Галерея: открытие, вкладки, поиск ---------- */

function setGalleryOpen(isOpen) {
  galleryPanel.classList.toggle('is-open', isOpen);
  galleryPanel.setAttribute('aria-hidden', String(!isOpen));
  openGalleryButton.textContent = isOpen ? 'Сховати галерею' : 'Відкрити галерею';
  featuredPreview.classList.toggle('is-hidden', isOpen);

  if (isOpen) {
    stopFeaturedRotation();
    galleryPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } else {
    startFeaturedRotation();
  }
}

function setActiveTab(tab) {
  state.tab = tab;
  galleryTabs.forEach(button => {
    const isActive = button.dataset.galleryTab === tab;
    button.classList.toggle('is-active', isActive);
    button.setAttribute('aria-selected', String(isActive));
  });
  renderGallery();
}

/* ---------- Лайтбокс ---------- */

function buildSlides(entries) {
  const slides = [];

  entries.forEach(entry => {
    if (entry.type === 'collection') {
      entry.items.forEach((item, index) => {
        slides.push({
          entryId: entry.id,
          type: item.type,
          src: item.src,
          caption: item.caption || displayCaption(entry),
          date: entry.date,
          collectionLabel: `Колекція · ${index + 1} з ${entry.items.length}`,
        });
      });
    } else {
      slides.push({
        entryId: entry.id,
        type: entry.type,
        src: entry.src,
        caption: displayCaption(entry),
        date: entry.date,
      });
    }
  });

  return slides;
}

function openLightbox(slides, startIndex) {
  if (!slides.length) return;
  state.lightboxSlides = slides;
  showSlide(startIndex);
  lightbox.classList.add('is-open');
  lightbox.setAttribute('aria-hidden', 'false');
  document.body.classList.add('modal-open');
  lightboxClose.focus({ preventScroll: true });
}

function closeLightbox() {
  if (!lightbox.classList.contains('is-open')) return;
  lightbox.classList.remove('is-open');
  lightbox.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('modal-open');
  lightboxStage.querySelectorAll('video').forEach(video => video.pause());
  lightboxStage.innerHTML = '';
}

function preloadImage(slide) {
  if (slide && slide.type === 'photo') {
    const image = new Image();
    image.src = slide.src;
  }
}

function showSlide(index) {
  const slides = state.lightboxSlides || [];
  if (!slides.length) return;

  state.slideIndex = (index + slides.length) % slides.length;
  const slide = slides[state.slideIndex];

  lightboxStage.querySelectorAll('video').forEach(video => video.pause());
  lightboxStage.innerHTML = '';

  let media;
  if (slide.type === 'video') {
    media = document.createElement('video');
    media.controls = true;
    media.playsInline = true;
    media.autoplay = true;
    media.src = slide.src;
  } else {
    media = document.createElement('img');
    media.alt = slide.caption;
    media.src = slide.src;
    media.draggable = false;
  }
  media.className = 'lightbox__media';
  lightboxStage.appendChild(media);

  lightboxCounter.textContent = slides.length > 1 ? `${state.slideIndex + 1} / ${slides.length}` : '';
  lightboxCaption.textContent = slide.caption;
  lightboxDate.textContent = [slide.collectionLabel, formatLongDate(slide.date)].filter(Boolean).join(' · ');

  const single = slides.length < 2;
  lightboxPrev.hidden = single;
  lightboxNext.hidden = single;

  preloadImage(slides[(state.slideIndex + 1) % slides.length]);
  preloadImage(slides[(state.slideIndex - 1 + slides.length) % slides.length]);
}

function fileNameFromUrl(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop()) || 'media';
  } catch (error) {
    return 'media';
  }
}

async function downloadCurrentSlide() {
  const slide = (state.lightboxSlides || [])[state.slideIndex];
  if (!slide) return;

  // Внутри Telegram обычная загрузка через <a download> не работает — просим Telegram
  if (tg && tgInitData && tg.isVersionAtLeast && tg.isVersionAtLeast('8.0')) {
    tg.downloadFile({ url: slide.src, file_name: fileNameFromUrl(slide.src) });
    return;
  }

  try {
    const response = await fetch(slide.src);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blobUrl = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = blobUrl;
    link.download = fileNameFromUrl(slide.src);
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
  } catch (error) {
    if (tg && tgInitData) tg.openLink(slide.src);
    else window.open(slide.src, '_blank', 'noopener');
  }
}

// Свайп: тянем медиа пальцем, отпускаем дальше порога — листаем.
let touchStartX = 0;
let touchStartY = 0;
let touchDeltaX = 0;
let isSwiping = false;

lightboxStage.addEventListener('touchstart', event => {
  if (event.touches.length !== 1) return;
  touchStartX = event.touches[0].clientX;
  touchStartY = event.touches[0].clientY;
  touchDeltaX = 0;
  isSwiping = false;
}, { passive: true });

lightboxStage.addEventListener('touchmove', event => {
  if (event.touches.length !== 1) return;
  const deltaX = event.touches[0].clientX - touchStartX;
  const deltaY = event.touches[0].clientY - touchStartY;
  if (!isSwiping && Math.abs(deltaX) > 10 && Math.abs(deltaX) > Math.abs(deltaY)) isSwiping = true;
  if (!isSwiping) return;
  touchDeltaX = deltaX;
  const media = lightboxStage.firstElementChild;
  if (media) media.style.transform = `translateX(${deltaX}px)`;
}, { passive: true });

lightboxStage.addEventListener('touchend', () => {
  const media = lightboxStage.firstElementChild;
  if (media) media.style.transform = '';
  if (isSwiping && Math.abs(touchDeltaX) > 60 && (state.lightboxSlides || []).length > 1) {
    showSlide(state.slideIndex + (touchDeltaX < 0 ? 1 : -1));
  }
  isSwiping = false;
});

/* ---------- Тема ---------- */

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = theme === 'dark' ? '#1b1115' : '#fff4f7';
  themeToggle.setAttribute('aria-label', theme === 'dark' ? 'Світла тема' : 'Темна тема');
  themeToggle.title = themeToggle.getAttribute('aria-label');
}

/* ---------- События ---------- */

openGalleryButton.addEventListener('click', () => {
  setGalleryOpen(!galleryPanel.classList.contains('is-open'));
});

galleryTabs.forEach(button => {
  button.addEventListener('click', () => setActiveTab(button.dataset.galleryTab));
});

let searchTimerId = null;
searchInput.addEventListener('input', () => {
  clearTimeout(searchTimerId);
  searchTimerId = setTimeout(() => {
    state.query = searchInput.value;
    renderGallery();
  }, 150);
});

sortSelect.addEventListener('change', () => {
  state.sort = sortSelect.value;
  renderGallery();
});

galleryGrid.addEventListener('click', event => {
  const card = event.target.closest('.media-card');
  if (!card) return;
  const index = state.slides.findIndex(slide => slide.entryId === card.dataset.entryId);
  if (index !== -1) openLightbox(state.slides, index);
});

featuredTrack.addEventListener('click', event => {
  const card = event.target.closest('.media-card');
  if (!card) return;
  const slides = buildSlides(state.featured);
  const index = slides.findIndex(slide => slide.entryId === card.dataset.entryId);
  if (index !== -1) openLightbox(slides, index);
});

lightboxPrev.addEventListener('click', () => showSlide(state.slideIndex - 1));
lightboxNext.addEventListener('click', () => showSlide(state.slideIndex + 1));
lightboxClose.addEventListener('click', closeLightbox);
lightboxDownload.addEventListener('click', downloadCurrentSlide);

lightbox.addEventListener('click', event => {
  if (event.target === lightbox || event.target === lightboxStage) closeLightbox();
});

document.addEventListener('keydown', event => {
  if (!lightbox.classList.contains('is-open')) return;
  if (event.key === 'Escape') closeLightbox();
  if (event.key === 'ArrowLeft') showSlide(state.slideIndex - 1);
  if (event.key === 'ArrowRight') showSlide(state.slideIndex + 1);
});

themeToggle.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  try { localStorage.setItem('theme', next); } catch (error) { /* приватный режим */ }
});

applyTheme(document.documentElement.dataset.theme || 'light');

/* ---------- Загрузка ---------- */

const RELOAD_EVERY_MS = 45 * 60 * 1000; // ссылки на файлы живут 1 час
let lastLoadedAt = 0;

function showGalleryMessage(text) {
  openGalleryButton.style.display = 'none';
  renderEmpty(galleryGrid, text, true);
  renderEmpty(featuredTrack, text, true);
}

async function loadGalleryMedia() {
  if (!tgInitData) {
    showGalleryMessage('🔒 Галерея відкривається лише через бота в Telegram: кнопка «Галерея» в чаті з ботом.');
    return;
  }

  let response;
  try {
    response = await fetch('/api/gallery', { headers: { 'X-Telegram-Init-Data': tgInitData } });
  } catch (error) {
    console.error('Помилка мережі:', error);
    showGalleryMessage('Немає звʼязку з сервером. Спробуй ще раз.');
    return;
  }

  if (response.status === 401 || response.status === 403) {
    const body = await response.json().catch(() => ({}));
    showGalleryMessage(
      body.userId
        ? `🔒 Немає доступу. Твій Telegram id: ${body.userId} — передай його власнику.`
        : '🔒 Немає доступу. Відкрий галерею заново через бота.'
    );
    return;
  }

  if (!response.ok) {
    console.error('Помилка при спробі відкрити галерею:', response.status);
    showGalleryMessage('Помилка. Не вдалось відкрити галерею');
    return;
  }

  const { rows } = await response.json();
  lastLoadedAt = Date.now();

  state.entries = buildEntries((rows || []).map(normalizeMediaItem).filter(Boolean));
  state.featured = pickRandom(photoEntries(), FEATURED_COUNT);

  updateCounts();
  renderFeatured();
  renderGallery();
  document.dispatchEvent(new CustomEvent('gallery:loaded'));
}

loadGalleryMedia();
startFeaturedRotation();

// Новые записи и свежие ссылки: перезагружаем, когда галерею снова открыли
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && Date.now() - lastLoadedAt > 60 * 1000) {
    loadGalleryMedia();
  }
});
setInterval(loadGalleryMedia, RELOAD_EVERY_MS);

if (tg && tgInitData) {
  tg.onEvent('themeChanged', () => {
    let saved = null;
    try { saved = localStorage.getItem('theme'); } catch (error) { /* приватный режим */ }
    if (!saved) applyTheme(tg.colorScheme === 'dark' ? 'dark' : 'light');
  });
}
