// Тесты бота без сети: Telegram API и Supabase подменены заглушками.
// Запуск: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { Telegram } = require('telegraf');
const { createTelegramBotCore, describeRecord, storagePathFromUrl, parseUserIds } = require('../lib/telegram-bot-core');

const OWNER = 111;
const STRANGER = 222;
const PUBLIC_BASE = 'https://x.supabase.co/storage/v1/object/public/photos/';

// ---------- поддельный Supabase (только то, что использует бот) ----------
function createFakeSupabase({ rows = [], failUpload = false } = {}) {
  const db = { updates: rows.map(row => ({ ...row })) };
  const storage = { uploaded: [], removed: [] };
  let nextId = 1000;

  function query(table) {
    const state = { action: 'select', filters: [], order: null, limit: null, range: null, mode: 'many' };
    const builder = {
      select() { return builder; },
      insert(payloads) { state.action = 'insert'; state.payloads = payloads; return builder; },
      delete() { state.action = 'delete'; return builder; },
      eq(column, value) { state.filters.push([column, value]); return builder; },
      order(column, { ascending }) { state.order = [column, ascending]; return builder; },
      limit(n) { state.limit = n; return builder; },
      range(from, to) { state.range = [from, to]; return builder; },
      single() { state.mode = 'single'; return builder; },
      maybeSingle() { state.mode = 'maybe'; return builder; },
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    };

    const matches = row => state.filters.every(([c, v]) => String(row[c]) === String(v));

    function run() {
      const list = db[table];
      if (state.action === 'insert') {
        // как в реальной базе: колонки media_type нет
        if (state.payloads.some(p => 'media_type' in p)) {
          return { data: null, error: { message: "column 'media_type' does not exist" } };
        }
        const inserted = state.payloads.map(p => ({ id: nextId++, created_at: new Date().toISOString(), ...p }));
        list.push(...inserted);
        return { data: state.mode === 'single' ? inserted[0] : inserted, error: null };
      }
      if (state.action === 'delete') {
        const removed = list.filter(matches);
        db[table] = list.filter(row => !matches(row));
        return { data: removed, error: null };
      }
      let result = list.filter(matches);
      if (state.order) {
        const [c, asc] = state.order;
        result = result.slice().sort((a, b) => (a[c] < b[c] ? -1 : 1) * (asc ? 1 : -1));
      }
      if (state.range) result = result.slice(state.range[0], state.range[1] + 1);
      if (state.limit != null) result = result.slice(0, state.limit);
      if (state.mode === 'maybe') return { data: result[0] ?? null, error: null };
      return { data: result, error: null };
    }

    return builder;
  }

  storage.from = () => ({
    upload: async (name, body, opts) => {
      if (failUpload) return { error: { message: 'boom' } };
      storage.uploaded.push({ name, size: body.byteLength, contentType: opts.contentType });
      return { error: null };
    },
    getPublicUrl: name => ({ data: { publicUrl: PUBLIC_BASE + name } }),
    remove: async paths => {
      storage.removed.push(...paths);
      return { error: null };
    },
  });

  return { db, storage, from: table => query(table) };
}

// ---------- поддельный Telegram ----------
function setup({ env = {}, rows, failUpload } = {}) {
  const supabase = createFakeSupabase({ rows, failUpload });
  const fetchCalls = [];
  const bot = createTelegramBotCore(
    { BOT_TOKEN: '123:FAKE', ALLOWED_USER_IDS: String(OWNER), SITE_URL: 'https://site.example', ...env },
    {
      supabase,
      mediaGroupTimeout: 50,
      fetch: async url => { fetchCalls.push(url); return { ok: true, arrayBuffer: async () => new ArrayBuffer(10) }; },
    }
  );
  bot.botInfo = { id: 1, is_bot: true, username: 'test_bot', first_name: 'Test' };

  const calls = [];
  let messageId = 500;
  // Telegraf создаёт новый экземпляр Telegram на каждый апдейт, поэтому подменяем прототип
  Telegram.prototype.callApi = async (method, payload) => {
    calls.push({ method, payload });
    if (method === 'getFile') {
      if (payload.file_id === 'TOO_BIG') {
        const err = new Error('400: Bad Request: file is too big');
        err.description = 'Bad Request: file is too big';
        throw err;
      }
      return { file_id: payload.file_id, file_path: `photos/${payload.file_id}.jpg` };
    }
    if (method === 'sendMessage') return { message_id: messageId++, chat: { id: payload.chat_id }, text: payload.text };
    return true;
  };

  let updateId = 1;
  let msgId = 1;
  const from = id => ({ id, is_bot: false, first_name: 'U' });
  const send = (userId, fields) =>
    bot.handleUpdate({
      update_id: updateId++,
      message: { message_id: msgId++, date: 1, chat: { id: userId, type: 'private' }, from: from(userId), ...fields },
    });
  const press = (userId, data) =>
    bot.handleUpdate({
      update_id: updateId++,
      callback_query: {
        id: String(updateId),
        from: from(userId),
        chat_instance: '1',
        data,
        message: { message_id: 900, date: 1, chat: { id: userId, type: 'private' }, text: 'x' },
      },
    });

  const texts = () => calls.filter(c => c.method === 'sendMessage' || c.method === 'editMessageText').map(c => c.payload.text);
  const lastCall = method => calls.filter(c => c.method === method).at(-1);

  return { bot, supabase, calls, texts, lastCall, send, press, fetchCalls };
}

const photo = (id, size = 1000) => [{ file_id: `${id}_small`, file_unique_id: 's', width: 90, height: 90, file_size: 10 }, { file_id: id, file_unique_id: 'u', width: 800, height: 600, file_size: size }];

// ---------- тесты ----------

test('чужой пользователь получает отказ со своим id, загрузки нет', async () => {
  const t = setup();
  await t.send(STRANGER, { photo: photo('P1') });
  assert.match(t.texts()[0], /приватний бот/);
  assert.match(t.texts()[0], /222/);
  assert.equal(t.supabase.storage.uploaded.length, 0);
  assert.equal(t.supabase.db.updates.length, 0);
});

test('без ALLOWED_USER_IDS загружать могут все, но удалять никто', async () => {
  const t = setup({ env: { ALLOWED_USER_IDS: '' } });
  await t.send(STRANGER, { photo: photo('P1') });
  assert.equal(t.supabase.db.updates.length, 1);
  await t.send(STRANGER, { text: '/delete', entities: [{ type: 'bot_command', offset: 0, length: 7 }] });
  assert.match(t.texts().at(-1), /ALLOWED_USER_IDS/);
  assert.equal(t.supabase.db.updates.length, 1);
});

test('фото: одно сообщение-статус, потом правка в «готово» с кнопками сайта и удаления', async () => {
  const t = setup();
  await t.send(OWNER, { photo: photo('P1'), caption: 'Мій <кіт>' });

  const sends = t.calls.filter(c => c.method === 'sendMessage');
  assert.equal(sends.length, 1, 'только одно новое сообщение');
  assert.match(sends[0].payload.text, /Завантажую фото/);

  const edit = t.lastCall('editMessageText');
  assert.match(edit.payload.text, /Фото на сайті/);
  assert.match(edit.payload.text, /Мій &lt;кіт&gt;/);
  const buttons = edit.payload.reply_markup.inline_keyboard[0];
  assert.equal(buttons[0].url, 'https://site.example');
  assert.equal(buttons[1].callback_data, 'del:1000');

  const row = t.supabase.db.updates[0];
  assert.equal(row.command_text, 'Мій <кіт>');
  assert.ok(row.image_url.startsWith(PUBLIC_BASE) && row.image_url.endsWith('.jpg'));
  assert.equal(t.supabase.storage.uploaded[0].contentType, 'image/jpeg');
});

test('файл больше 20 МБ — понятный отказ без скачивания', async () => {
  const t = setup();
  await t.send(OWNER, { video: { file_id: 'V1', file_unique_id: 'v', width: 1, height: 1, duration: 1, mime_type: 'video/mp4', file_size: 50 * 1024 * 1024 } });
  assert.match(t.texts()[0], /завеликий \(50\.0 МБ\)/);
  assert.equal(t.fetchCalls.length, 0);
  assert.equal(t.supabase.db.updates.length, 0);
});

test('Telegram ответил «file is too big» — статус превращается в понятную ошибку', async () => {
  const t = setup();
  await t.send(OWNER, { photo: [{ file_id: 'TOO_BIG', file_unique_id: 'u', width: 1, height: 1 }] });
  assert.match(t.lastCall('editMessageText').payload.text, /❌ Файл завеликий/);
});

test('ошибка хранилища — понятный текст, запись не создаётся', async () => {
  const t = setup({ failUpload: true });
  await t.send(OWNER, { photo: photo('P1') });
  assert.match(t.lastCall('editMessageText').payload.text, /❌ Не вдалося зберегти файл у сховищі/);
  assert.equal(t.supabase.db.updates.length, 0);
});

test('фото файлом (png) принимается, heic и pdf — понятный отказ', async () => {
  const t = setup();
  await t.send(OWNER, { document: { file_id: 'D1', file_unique_id: 'd', file_name: 'a.png', mime_type: 'image/png', file_size: 100 } });
  assert.equal(t.supabase.db.updates.length, 1);
  assert.ok(t.supabase.db.updates[0].image_url.endsWith('.png'));

  await t.send(OWNER, { document: { file_id: 'D2', file_unique_id: 'd', file_name: 'a.heic', mime_type: 'image/heic', file_size: 100 } });
  assert.match(t.texts().at(-1), /HEIC браузери не показують/);
  await t.send(OWNER, { document: { file_id: 'D3', file_unique_id: 'd', file_name: 'doc.pdf', mime_type: 'application/pdf', file_size: 100 } });
  assert.match(t.texts().at(-1), /«doc\.pdf» не схожий/);
  assert.equal(t.supabase.db.updates.length, 1);
});

test('текст, неизвестная команда и стикер — подсказки', async () => {
  const t = setup();
  await t.send(OWNER, { text: 'привіт' });
  assert.match(t.texts().at(-1), /надішли фото чи відео/);
  await t.send(OWNER, { text: '/foo', entities: [{ type: 'bot_command', offset: 0, length: 4 }] });
  assert.ok(t.texts().some(x => /Не знаю такої команди/.test(x)));
  await t.send(OWNER, { sticker: { file_id: 'S', file_unique_id: 's', width: 1, height: 1, is_animated: false, is_video: false, type: 'regular' } });
  assert.match(t.texts().at(-1), /Такий тип повідомлень я не зберігаю/);
});

test('альбом: собирается в одну запись-коллекцию, прогресс в одном статусе, большой файл пропущен', async () => {
  const t = setup();
  const g = { media_group_id: 'G1' };
  await Promise.all([
    t.send(OWNER, { ...g, photo: photo('A1'), caption: 'Поїздка' }),
    t.send(OWNER, { ...g, video: { file_id: 'A2', file_unique_id: 'v', width: 1, height: 1, duration: 1, mime_type: 'video/quicktime', file_size: 100 } }),
    t.send(OWNER, { ...g, document: { file_id: 'A3', file_unique_id: 'd', file_name: 'x.jpg', mime_type: 'image/jpeg', file_size: 100 } }),
    t.send(OWNER, { ...g, photo: photo('A4', 30 * 1024 * 1024) }),
  ]);

  assert.equal(t.calls.filter(c => c.method === 'sendMessage').length, 1, 'один статус на весь альбом');
  assert.equal(t.supabase.db.updates.length, 1);
  const row = t.supabase.db.updates[0];
  const payload = JSON.parse(row.command_text);
  assert.equal(payload.collectionId, 'G1');
  assert.equal(payload.caption, 'Поїздка');
  assert.deepEqual(payload.items.map(i => i.type), ['photo', 'video', 'photo']);
  assert.ok(payload.items[1].url.endsWith('.mov'));
  assert.equal(row.image_url, payload.items[0].url);

  const final = t.lastCall('editMessageText').payload.text;
  assert.match(final, /Колекцію з 3 файлів на сайті/);
  assert.match(final, /Пропущено 1 з 4/);
  assert.match(final, /№4: завеликий/);
});

test('альбом от чужого — один отказ на весь альбом', async () => {
  const t = setup();
  await Promise.all([1, 2, 3].map(i => t.send(STRANGER, { media_group_id: 'G2', photo: photo(`B${i}`) })));
  assert.equal(t.calls.filter(c => c.method === 'sendMessage').length, 1);
});

const sampleRows = () => [
  { id: 1, created_at: '2026-11-01T10:00:00Z', command_text: 'Старе фото', image_url: `${PUBLIC_BASE}old.jpg` },
  { id: 2, created_at: '2026-11-20T10:00:00Z', command_text: 'Відео', image_url: `${PUBLIC_BASE}v.mp4` },
  {
    id: 3,
    created_at: '2026-12-01T10:00:00Z',
    command_text: JSON.stringify({ collectionId: 'c', caption: 'Альбом', items: [{ url: `${PUBLIC_BASE}a%201.jpg`, type: 'photo' }, { url: `${PUBLIC_BASE}b.mp4`, type: 'video' }] }),
    image_url: `${PUBLIC_BASE}a%201.jpg`,
  },
];

test('/last: последние записи по убыванию, кнопки удаления только у владельца', async () => {
  const t = setup({ rows: sampleRows() });
  await t.send(OWNER, { text: '/last', entities: [{ type: 'bot_command', offset: 0, length: 5 }] });
  const call = t.lastCall('sendMessage');
  assert.match(call.payload.text, /1\. .*Альбом \(2 шт\.\)[\s\S]*2\. .*Відео[\s\S]*3\. .*Старе фото/);
  assert.deepEqual(call.payload.reply_markup.inline_keyboard[0].map(b => b.callback_data), ['del:3', 'del:2', 'del:1']);

  const open = setup({ rows: sampleRows(), env: { ALLOWED_USER_IDS: '' } });
  await open.send(STRANGER, { text: '/last', entities: [{ type: 'bot_command', offset: 0, length: 5 }] });
  assert.equal(open.lastCall('sendMessage').payload.reply_markup, undefined);
});

test('/stats считает типы так же, как сайт', async () => {
  const t = setup({ rows: sampleRows() });
  await t.send(OWNER, { text: '/stats', entities: [{ type: 'bot_command', offset: 0, length: 6 }] });
  const text = t.lastCall('sendMessage').payload.text;
  assert.match(text, /Записів на сайті: <b>3<\/b>/);
  assert.match(text, /Фото: 1/);
  assert.match(text, /Відео: 1/);
  assert.match(text, /Колекцій: 1 \(файлів у них: 2\)/);
});

test('/delete → подтверждение → удаление записи и файлов коллекции', async () => {
  const t = setup({ rows: sampleRows() });
  await t.send(OWNER, { text: '/delete', entities: [{ type: 'bot_command', offset: 0, length: 7 }] });
  const confirm = t.lastCall('sendMessage');
  assert.match(confirm.payload.text, /Видалити з сайту\?[\s\S]*Альбом[\s\S]*Файлів у сховищі: 2/);
  assert.equal(confirm.payload.reply_markup.inline_keyboard[0][0].callback_data, 'delok:3');
  assert.equal(t.supabase.db.updates.length, 3, 'до подтверждения ничего не удалено');

  await t.press(STRANGER, 'delok:3');
  assert.equal(t.supabase.db.updates.length, 3, 'чужой не может нажать «удалить»');

  await t.press(OWNER, 'delok:3');
  assert.deepEqual(t.supabase.db.updates.map(r => r.id), [1, 2]);
  assert.deepEqual(t.supabase.storage.removed.sort(), ['a 1.jpg', 'b.mp4']);
  assert.match(t.lastCall('editMessageText').payload.text, /Видалено з сайту[\s\S]*Файлів прибрано зі сховища: 2/);

  await t.press(OWNER, 'delok:3');
  assert.match(t.lastCall('editMessageText').payload.text, /уже видалено/);
});

test('кнопка «Видалити» под загрузкой и «Скасувати»', async () => {
  const t = setup({ rows: sampleRows() });
  await t.press(OWNER, 'del:2');
  assert.match(t.lastCall('sendMessage').payload.text, /Видалити з сайту\?[\s\S]*Відео/);
  await t.press(OWNER, 'delno');
  assert.match(t.lastCall('editMessageText').payload.text, /Скасовано/);
  assert.equal(t.supabase.db.updates.length, 3);
});

test('вспомогательные функции', () => {
  assert.deepEqual([...parseUserIds(' 1, 2;3 abc ')], ['1', '2', '3']);
  assert.equal(storagePathFromUrl(`${PUBLIC_BASE}x%20y.jpg?t=1`), 'x y.jpg');
  assert.equal(storagePathFromUrl('https://other.site/a.jpg'), null);
  assert.equal(describeRecord({ command_text: '__COLLECTION__:k|Назва', image_url: 'a.mp4' }).type, 'video');
});
