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

function createGalleryApi({ supabase, botToken, allowedUserIds }) {
  const allowed = parseUserIds(allowedUserIds);

  // Возвращает { status, body } — server.js сам пишет ответ
  return async function handleGalleryRequest(initData) {
    const user = validateInitData(initData, botToken);
    if (!user) return { status: 401, body: { error: 'unauthorized' } };
    if (!allowed.has(String(user.id))) return { status: 403, body: { error: 'forbidden', userId: user.id } };

    const rows = await fetchAllRows(supabase);
    return { status: 200, body: { rows: await signRows(supabase, rows), expiresIn: SIGNED_URL_TTL } };
  };
}

module.exports = { createGalleryApi, validateInitData, signRows };
