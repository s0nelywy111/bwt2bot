// Тесты API галереи (Mini App): подпись initData, доступ, подписанные ссылки.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { createGalleryApi, validateInitData } = require('../lib/gallery-api');

const TOKEN = '123:FAKE';
const BASE = 'https://x.supabase.co/storage/v1/object/public/photos/';

// Делает initData так же, как Telegram
function makeInitData({ userId = 111, authDate = Math.floor(Date.now() / 1000), token = TOKEN } = {}) {
  const params = new URLSearchParams({
    query_id: 'AAA',
    user: JSON.stringify({ id: userId, first_name: 'Тест' }),
    auth_date: String(authDate),
  });
  const check = Array.from(params.entries()).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  params.set('hash', crypto.createHmac('sha256', secret).update(check).digest('hex'));
  return params.toString();
}

function fakeSupabase(rows) {
  const signedCalls = [];
  return {
    signedCalls,
    from: () => {
      const b = {
        select: () => b,
        order: () => b,
        range: (from, to) => Promise.resolve({ data: rows.slice(from, to + 1), error: null }),
      };
      return b;
    },
    storage: {
      from: () => ({
        createSignedUrls: async (paths, ttl) => {
          signedCalls.push({ paths, ttl });
          return { data: paths.map(path => ({ path, signedUrl: `https://x.supabase.co/storage/v1/object/sign/photos/${encodeURIComponent(path)}?token=T`, error: null })), error: null };
        },
      }),
    },
  };
}

test('validateInitData: правильная подпись принимается, подделка и старая — нет', () => {
  assert.equal(validateInitData(makeInitData(), TOKEN).id, 111);
  assert.equal(validateInitData(makeInitData({ token: '999:OTHER' }), TOKEN), null, 'подпись чужим токеном');
  const tampered = makeInitData().replace('%22id%22%3A111', '%22id%22%3A112');
  assert.notEqual(tampered, makeInitData());
  assert.equal(validateInitData(tampered, TOKEN), null, 'подменённый user');
  assert.equal(validateInitData(makeInitData({ authDate: Math.floor(Date.now() / 1000) - 2 * 86400 }), TOKEN), null, 'старше суток');
  assert.equal(validateInitData('', TOKEN), null);
  assert.equal(validateInitData('hash=zz', TOKEN), null);
});

test('API: без initData — 401, чужой — 403 с его id, свой — записи с подписанными ссылками', async () => {
  const rows = [
    { id: 2, command_text: JSON.stringify({ collectionId: 'c', caption: 'Альбом', items: [{ url: `${BASE}a%201.jpg`, type: 'photo' }, { url: `${BASE}b.mp4`, type: 'video' }] }), image_url: `${BASE}a%201.jpg` },
    { id: 1, command_text: 'Фото', image_url: `${BASE}p.jpg` },
    { id: 0, command_text: 'Чужое', image_url: 'https://elsewhere.example/x.jpg' },
  ];
  const supabase = fakeSupabase(rows);
  const api = createGalleryApi({ supabase, botToken: TOKEN, allowedUserIds: '111, 333' });

  assert.equal((await api(undefined)).status, 401);
  const denied = await api(makeInitData({ userId: 222 }));
  assert.equal(denied.status, 403);
  assert.equal(denied.body.userId, 222);

  const ok = await api(makeInitData());
  assert.equal(ok.status, 200);
  assert.equal(supabase.signedCalls[0].ttl, 3600);
  assert.deepEqual(supabase.signedCalls[0].paths.sort(), ['a 1.jpg', 'b.mp4', 'p.jpg']);

  const [collection, photo, other] = ok.body.rows;
  assert.match(photo.image_url, /\/object\/sign\/photos\/p\.jpg\?token=T$/);
  assert.equal(photo.command_text, 'Фото');
  assert.equal(other.image_url, 'https://elsewhere.example/x.jpg', 'чужие ссылки не трогаем');
  const items = JSON.parse(collection.command_text).items;
  assert.equal(JSON.parse(collection.command_text).caption, 'Альбом');
  assert.ok(items.every(item => item.url.includes('/object/sign/')));
  assert.match(items[1].url, /b\.mp4\?token/, 'сайт узнаёт видео по расширению перед ?');
});

test('API: пустой ALLOWED_USER_IDS — галерея закрыта для всех', async () => {
  const api = createGalleryApi({ supabase: fakeSupabase([]), botToken: TOKEN, allowedUserIds: '' });
  assert.equal((await api(makeInitData())).status, 403);
});

