// API галереи для Telegram Mini App.
// Telegram подписывает initData токеном бота: проверяем подпись и список ALLOWED_USER_IDS,
// а файлы из приватного бакета отдаём по временным подписанным ссылкам.
const crypto = require('crypto');
const { parseUserIds, storagePathFromUrl } = require('./telegram-bot-core');

const STORAGE_BUCKET = 'photos';
const SIGNED_URL_TTL = 60 * 60; // 1 час
const INIT_DATA_MAX_AGE = 24 * 60 * 60; // initData старше суток не принимаем

// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
function validateInitData(initData, botToken, { maxAgeSeconds = INIT_DATA_MAX_AGE, now = Date.now() } = {}) {
  if (!initData || typeof initData !== 'string') return null;

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) return null;
  params.delete('hash');

  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expected = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest();
  const given = Buffer.from(hash, 'hex');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;

  const authDate = Number(params.get('auth_date'));
  if (!authDate || now / 1000 - authDate > maxAgeSeconds) return null;

  try {
    const user = JSON.parse(params.get('user') || 'null');
    return user && user.id ? user : null;
  } catch {
    return null;
  }
}

async function fetchAllRows(supabase) {
  const rows = [];
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabase
      .from('updates')
      .select('*')
      .order('id', { ascending: false })
      .range(from, from + pageSize - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return rows;
}

function parseCollection(text) {
  if (!text || !text.trim().startsWith('{')) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && Array.isArray(parsed.items) ? parsed : null;
  } catch {
    return null;
  }
}

// Заменяет ссылки на файлы нашего бакета подписанными; остальное оставляет как есть
async function signRows(supabase, rows, ttl = SIGNED_URL_TTL) {
  const paths = new Set();
  const collect = url => {
    const path = storagePathFromUrl(url);
    if (path) paths.add(path);
  };

  rows.forEach(row => {
    collect(row.image_url);
    parseCollection(row.command_text)?.items.forEach(item => collect(item?.url));
  });

  const signed = new Map();
  const list = Array.from(paths);
  for (let i = 0; i < list.length; i += 500) {
    const chunk = list.slice(i, i + 500);
    const { data, error } = await supabase.storage.from(STORAGE_BUCKET).createSignedUrls(chunk, ttl);
    if (error) throw error;
    (data || []).forEach(item => {
      if (item.signedUrl && !item.error) signed.set(item.path, item.signedUrl);
    });
  }

  const sign = url => {
    const path = storagePathFromUrl(url);
    return (path && signed.get(path)) || url;
  };

  return rows.map(row => {
    const collection = parseCollection(row.command_text);
    return {
      ...row,
      image_url: sign(row.image_url),
      command_text: collection
        ? JSON.stringify({ ...collection, items: collection.items.map(item => (item ? { ...item, url: sign(item.url) } : item)) })
        : row.command_text,
    };
  });
}

// ---------- загрузка из Mini App ----------

const MAX_UPLOAD_SIZE = 50 * 1024 * 1024; // лимит Supabase free на один файл
const MAX_FILES_PER_UPLOAD = 30;
const UPLOAD_TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
};
const UPLOAD_PATH_RE = /^\d{10,16}_app_[a-z0-9]{12}\.(jpg|png|webp|gif|mp4|webm|mov|mkv)$/;
const VIDEO_URL_RE = /\.(mp4|webm|mov|m4v|mkv)(\?|#|$)/i;

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function randomName() {
  return crypto.randomBytes(16).toString('hex').slice(0, 12);
}

function cleanCaption(value) {
  return typeof value === 'string' ? value.trim().slice(0, 1000) : '';
}

function itemsFromRow(row) {
  const collection = parseCollection(row.command_text);
  if (collection) {
    return collection.items
      .filter(item => item && item.url)
      .map(item => ({ url: item.url, type: item.type === 'video' || VIDEO_URL_RE.test(item.url) ? 'video' : 'photo' }));
  }
  if (!row.image_url) return [];
  return [{ url: row.image_url, type: VIDEO_URL_RE.test(row.image_url) ? 'video' : 'photo' }];
}

function captionFromRow(row) {
  const collection = parseCollection(row.command_text);
  const text = collection ? collection.caption : row.command_text;
  if (!text || /^(Фото|Відео) без підпису$/.test(text) || /^Колекція з \d+ файлів$/.test(text)) return '';
  return text;
}

function collectionPayload({ caption, items }) {
  return JSON.stringify({
    collectionId: `app-${Date.now()}-${randomName().slice(0, 6)}`,
    caption: caption || `Колекція з ${items.length} файлів`,
    items,
  });
}

function createGalleryApi({ supabase, botToken, allowedUserIds }) {
  const allowed = parseUserIds(allowedUserIds);
  const bucket = () => supabase.storage.from(STORAGE_BUCKET);

  // Каждый обработчик возвращает { status, body } — server.js сам пишет ответ
  function guard(handler) {
    return async (initData, body) => {
      const user = validateInitData(initData, botToken);
      if (!user) return { status: 401, body: { error: 'unauthorized' } };
      if (!allowed.has(String(user.id))) return { status: 403, body: { error: 'forbidden', userId: user.id } };
      try {
        return { status: 200, body: await handler(body || {}, user) };
      } catch (error) {
        if (error instanceof ApiError) return { status: error.status, body: { error: error.message } };
        throw error;
      }
    };
  }

  async function insertRow(payload) {
    const { data, error } = await supabase.from('updates').insert([payload]).select('id').single();
    if (error) throw error;
    return data.id;
  }

  // GET /api/gallery
  const list = guard(async () => {
    const rows = await fetchAllRows(supabase);
    return { rows: await signRows(supabase, rows), expiresIn: SIGNED_URL_TTL };
  });

  // POST /api/uploads {files:[{type,size}]} → ссылки для прямой загрузки в Storage
  const createUploads = guard(async ({ files }) => {
    if (!Array.isArray(files) || files.length === 0) throw new ApiError(400, 'Не вибрано жодного файлу.');
    if (files.length > MAX_FILES_PER_UPLOAD) throw new ApiError(400, `Можна до ${MAX_FILES_PER_UPLOAD} файлів за раз.`);

    files.forEach((file, index) => {
      if (!UPLOAD_TYPES[String(file && file.type).toLowerCase()]) {
        throw new ApiError(400, `Файл №${index + 1}: такий формат не підтримується (${(file && file.type) || 'невідомий'}).`);
      }
      if (!(Number(file.size) > 0) || Number(file.size) > MAX_UPLOAD_SIZE) {
        throw new ApiError(400, `Файл №${index + 1}: завеликий, максимум 50 МБ.`);
      }
    });

    const uploads = [];
    for (const file of files) {
      const path = `${Date.now()}_app_${randomName()}.${UPLOAD_TYPES[file.type.toLowerCase()]}`;
      const { data, error } = await bucket().createSignedUploadUrl(path);
      if (error) throw error;
      uploads.push({ path, signedUrl: data.signedUrl });
    }
    return { uploads };
  });

  // POST /api/records {caption, asCollection, paths:[...]} → записи на сайте
  const createRecords = guard(async ({ caption, asCollection, paths }) => {
    if (!Array.isArray(paths) || paths.length === 0) throw new ApiError(400, 'Немає файлів.');
    if (paths.length > MAX_FILES_PER_UPLOAD) throw new ApiError(400, 'Забагато файлів.');
    if (paths.some(path => typeof path !== 'string' || !UPLOAD_PATH_RE.test(path))) throw new ApiError(400, 'Невірний файл.');

    // Проверяем, что файлы действительно загружены
    const { data: found, error } = await bucket().createSignedUrls(paths, 60);
    if (error) throw error;
    const ok = (found || []).filter(item => item.signedUrl && !item.error).length;
    if (ok !== paths.length) throw new ApiError(400, 'Деякі файли не завантажилися. Спробуй ще раз.');

    const text = cleanCaption(caption);
    const items = paths.map(path => ({
      url: bucket().getPublicUrl(path).data.publicUrl,
      type: VIDEO_URL_RE.test(path) ? 'video' : 'photo',
    }));

    if (asCollection && items.length > 1) {
      const cover = items.find(item => item.type === 'photo') || items[0];
      const id = await insertRow({ command_text: collectionPayload({ caption: text, items }), image_url: cover.url });
      return { ids: [id] };
    }

    const ids = [];
    for (const item of items) {
      const fallback = item.type === 'video' ? 'Відео без підпису' : 'Фото без підпису';
      ids.push(await insertRow({ command_text: text || fallback, image_url: item.url }));
    }
    return { ids };
  });

  // POST /api/collections {caption, ids:[...]} → объединяет записи в одну коллекцию
  const mergeIntoCollection = guard(async ({ caption, ids }) => {
    if (!Array.isArray(ids) || ids.length < 2) throw new ApiError(400, 'Вибери щонайменше два елементи.');
    if (ids.length > 200) throw new ApiError(400, 'Забагато елементів.');
    const uniqueIds = Array.from(new Set(ids.map(String)));
    if (uniqueIds.some(id => !/^[\w-]{1,64}$/.test(id))) throw new ApiError(400, 'Невірний елемент.');

    const { data: rows, error } = await supabase
      .from('updates')
      .select('id, created_at, command_text, image_url')
      .in('id', uniqueIds);
    if (error) throw error;
    if (!rows || rows.length !== uniqueIds.length) throw new ApiError(409, 'Деякі елементи вже видалено. Онови галерею.');

    const byId = new Map(rows.map(row => [String(row.id), row]));
    const ordered = uniqueIds.map(id => byId.get(id));
    const items = ordered.flatMap(itemsFromRow);
    if (items.length < 2) throw new ApiError(400, 'У колекції має бути щонайменше два файли.');

    const text = cleanCaption(caption) || ordered.map(captionFromRow).find(Boolean) || '';
    const cover = items.find(item => item.type === 'photo') || items[0];
    // Дата коллекции — самая свежая из объединённых, чтобы она не прыгнула в «сьогодні»
    const createdAt = ordered.map(row => row.created_at).filter(Boolean).sort().at(-1);

    const id = await insertRow({
      command_text: collectionPayload({ caption: text, items }),
      image_url: cover.url,
      ...(createdAt ? { created_at: createdAt } : {}),
    });

    // Файлы остаются: они теперь внутри коллекции. Удаляем только старые записи.
    const { error: deleteError } = await supabase.from('updates').delete().in('id', uniqueIds);
    if (deleteError) {
      console.error('Коллекция создана, но старые записи не удалены:', deleteError);
      return { id, warning: 'Колекцію створено, але старі записи не прибрано.' };
    }
    return { id };
  });

  return { list, createUploads, createRecords, mergeIntoCollection };
}

module.exports = { createGalleryApi, validateInitData, signRows, UPLOAD_PATH_RE };
