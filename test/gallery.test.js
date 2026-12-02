// Тесты API галереи (Mini App): подпись initData, доступ, подписанные ссылки.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { createGalleryApi, validateInitData } = require('../lib/gallery-api');
const { createFakeSupabase } = require('./fake-supabase');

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

const sampleRows = () => [
  { id: 3, created_at: '2026-12-01T10:00:00Z', command_text: JSON.stringify({ collectionId: 'c', caption: 'Альбом', items: [{ url: `${BASE}a%201.jpg`, type: 'photo' }, { url: `${BASE}b.mp4`, type: 'video' }] }), image_url: `${BASE}a%201.jpg` },
  { id: 2, created_at: '2026-11-20T10:00:00Z', command_text: 'Фото', image_url: `${BASE}p.jpg` },
  { id: 1, created_at: '2026-11-10T10:00:00Z', command_text: 'Відео без підпису', image_url: `${BASE}v.mov` },
  { id: 0, created_at: '2026-11-01T10:00:00Z', command_text: 'Чуже', image_url: 'https://elsewhere.example/x.jpg' },
];

function setup(allowedUserIds = '111, 333') {
  const supabase = createFakeSupabase({ rows: sampleRows(), files: ['a 1.jpg', 'b.mp4', 'p.jpg', 'v.mov'] });
  const api = createGalleryApi({ supabase, botToken: TOKEN, allowedUserIds });
  return { supabase, api, me: makeInitData() };
}

test('все методы API: без initData — 401, чужой — 403 с его id, пустой список — закрыто', async () => {
  const { api } = setup();
  for (const method of ['list', 'createUploads', 'createRecords', 'mergeIntoCollection']) {
    assert.equal((await api[method](undefined, {})).status, 401, method);
    const denied = await api[method](makeInitData({ userId: 222 }), {});
    assert.equal(denied.status, 403, method);
    assert.equal(denied.body.userId, 222);
  }
  assert.equal((await setup('').api.list(makeInitData())).status, 403);
});

test('list: записи с подписанными ссылками, чужие ссылки не трогаем', async () => {
  const { api, me } = setup();
  const ok = await api.list(me);
  assert.equal(ok.status, 200);
  const [collection, photo, , other] = ok.body.rows;
  assert.match(photo.image_url, /\/object\/sign\/photos\/p\.jpg\?token=read$/);
  assert.equal(photo.command_text, 'Фото');
  assert.equal(other.image_url, 'https://elsewhere.example/x.jpg');
  const parsed = JSON.parse(collection.command_text);
  assert.equal(parsed.caption, 'Альбом');
  assert.ok(parsed.items.every(item => item.url.includes('/object/sign/')));
  assert.match(parsed.items[1].url, /b\.mp4\?token/, 'сайт узнаёт видео по расширению перед ?');
});

test('createUploads: проверка формата, размера и количества; выдаёт ссылки', async () => {
  const { api, me } = setup();
  assert.match((await api.createUploads(me, { files: [] })).body.error, /Не вибрано/);
  assert.match((await api.createUploads(me, { files: [{ type: 'image/heic', size: 10 }] })).body.error, /не підтримується \(image\/heic\)/);
  assert.match((await api.createUploads(me, { files: [{ type: 'video/mp4', size: 60 * 1024 * 1024 }] })).body.error, /завеликий/);
  assert.equal((await api.createUploads(me, { files: Array(31).fill({ type: 'image/jpeg', size: 1 }) })).status, 400);

  const ok = await api.createUploads(me, { files: [{ type: 'image/jpeg', size: 100 }, { type: 'video/quicktime', size: 100 }] });
  assert.equal(ok.status, 200);
  const [a, b] = ok.body.uploads;
  assert.match(a.path, /^\d+_app_[a-z0-9]{12}\.jpg$/);
  assert.match(b.path, /\.mov$/);
  assert.match(a.signedUrl, /\/object\/upload\/sign\/photos\/.+\?token=/);
});

test('createRecords: отдельные записи или одна коллекция; незагруженный файл и чужой путь — отказ', async () => {
  const { api, me, supabase } = setup();
  const { body } = await api.createUploads(me, { files: [{ type: 'image/png', size: 1 }, { type: 'video/mp4', size: 1 }] });
  const paths = body.uploads.map(u => u.path);

  assert.match((await api.createRecords(me, { paths })).body.error, /не завантажилися/, 'файлы ещё не залиты');
  assert.equal((await api.createRecords(me, { paths: ['../secret.jpg'] })).status, 400);
  assert.equal((await api.createRecords(me, { paths: ['p.jpg'] })).status, 400, 'только пути, выданные приложением');

  paths.forEach(path => supabase.storage.files.set(path, { contentType: 'x' }));
  const before = supabase.db.updates.length;

  const single = await api.createRecords(me, { paths, caption: '  Море  ' });
  assert.equal(single.status, 200);
  assert.equal(single.body.ids.length, 2);
  const added = supabase.db.updates.slice(before);
  assert.deepEqual(added.map(r => r.command_text), ['Море', 'Море']);
  assert.ok(added[0].image_url.startsWith(BASE) && added[0].image_url.endsWith('.png'), 'формат как у бота: публичный URL');

  const noCaption = await api.createRecords(me, { paths: [paths[1]] });
  assert.equal(supabase.db.updates.find(r => r.id === noCaption.body.ids[0]).command_text, 'Відео без підпису');

  const col = await api.createRecords(me, { paths, caption: 'Поїздка', asCollection: true });
  const row = supabase.db.updates.find(r => r.id === col.body.ids[0]);
  const parsed = JSON.parse(row.command_text);
  assert.equal(parsed.caption, 'Поїздка');
  assert.deepEqual(parsed.items.map(i => i.type), ['photo', 'video']);
  assert.equal(row.image_url, parsed.items[0].url);
  assert.ok(!('media_type' in row));
});

test('mergeIntoCollection: объединяет фото, видео и коллекцию по порядку, старые записи удаляются, файлы остаются', async () => {
  const { api, me, supabase } = setup();
  assert.equal((await api.mergeIntoCollection(me, { ids: [2] })).status, 400);
  assert.equal((await api.mergeIntoCollection(me, { ids: [2, 99] })).status, 409);

  const res = await api.mergeIntoCollection(me, { ids: ['2', '3', '1'], caption: '' });
  assert.equal(res.status, 200);
  assert.deepEqual(supabase.db.updates.map(r => r.id).sort(), [0, res.body.id].sort());

  const row = supabase.db.updates.find(r => r.id === res.body.id);
  const parsed = JSON.parse(row.command_text);
  assert.deepEqual(parsed.items.map(i => decodeURIComponent(i.url.slice(BASE.length))), ['p.jpg', 'a 1.jpg', 'b.mp4', 'v.mov']);
  assert.deepEqual(parsed.items.map(i => i.type), ['photo', 'photo', 'video', 'video']);
  assert.equal(parsed.caption, 'Фото', 'подпись берётся из первого элемента с настоящей подписью');
  assert.equal(row.created_at, '2026-12-01T10:00:00Z', 'дата — самая свежая из объединённых');
  assert.equal(supabase.storage.removed.length, 0, 'файлы не удаляются');

  const named = setup();
  const r2 = await named.api.mergeIntoCollection(named.me, { ids: [1, 2], caption: 'Літо' });
  assert.equal(JSON.parse(named.supabase.db.updates.find(r => r.id === r2.body.id).command_text).caption, 'Літо');
});
