const { Telegraf, Markup } = require('telegraf');
const { createClient } = require('@supabase/supabase-js');

const COLLECTION_PREFIX = '__COLLECTION__:';
// Bot API отдаёт ботам файлы только до 20 МБ (getFile)
const MAX_FILE_SIZE = 20 * 1024 * 1024;
const STORAGE_BUCKET = 'photos';
const LAST_LIMIT = 5;

const SUPPORTED_FORMATS_MESSAGE = [
  'Можеш надсилати:',
  '• фото (звичайне або файлом: jpg, png, webp, gif)',
  '• відео, гіфку, відеокружечок',
  '• відео як файл-документ',
  '• колекцію / медіагрупу з кількох фото або відео',
  '',
  'До фото і відео можна додати підпис — він збережеться на сайті.',
  'Максимальний розмір одного файлу — 20 МБ.',
].join('\n');

const COMMANDS = [
  { command: 'gallery', description: 'Відкрити галерею' },
  { command: 'last', description: 'Останні записи на сайті' },
  { command: 'delete', description: 'Видалити останній запис' },
  { command: 'stats', description: 'Статистика' },
  { command: 'help', description: 'Що можна надсилати' },
  { command: 'id', description: 'Мій Telegram id' },
];

const IMAGE_DOCUMENT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

function getFileExtension(mimeType, fallbackExtension = 'bin') {
  const normalizedMimeType = (mimeType || '').toLowerCase();

  if (normalizedMimeType === 'image/jpeg') return 'jpg';
  if (normalizedMimeType === 'image/png') return 'png';
  if (normalizedMimeType === 'image/webp') return 'webp';
  if (normalizedMimeType === 'image/gif') return 'gif';
  if (normalizedMimeType === 'video/mp4') return 'mp4';
  if (normalizedMimeType === 'video/webm') return 'webm';
  if (normalizedMimeType === 'video/quicktime') return 'mov';
  if (normalizedMimeType === 'video/x-matroska') return 'mkv';

  return fallbackExtension;
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function truncate(text, max = 60) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function formatSize(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} МБ`;
}

function formatDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('uk-UA', {
    timeZone: 'Europe/Kyiv',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function parseUserIds(value) {
  return new Set(
    String(value || '')
      .split(/[\s,;]+/)
      .map(item => item.trim())
      .filter(item => /^-?\d+$/.test(item))
  );
}

function isVideoUrl(url) {
  return /\.(mp4|webm|mov|m4v|mkv)(\?|#|$)/i.test(url || '');
}

// Разбирает запись из `updates` так же, как сайт: коллекция — JSON в command_text,
// видео — по расширению файла
function describeRecord(row) {
  const text = row.command_text || '';

  if (text.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && Array.isArray(parsed.items)) {
        const urls = parsed.items.map(item => item && item.url).filter(Boolean);
        return {
          type: 'collection',
          caption: parsed.caption || '',
          count: urls.length,
          urls: Array.from(new Set([...urls, row.image_url].filter(Boolean))),
        };
      }
    } catch {
      // не JSON — обычная подпись
    }
  }

  let caption = text;
  if (text.startsWith(COLLECTION_PREFIX)) {
    const encoded = text.slice(COLLECTION_PREFIX.length);
    caption = encoded.includes('|') ? encoded.slice(encoded.indexOf('|') + 1) : encoded;
  }

  return {
    type: isVideoUrl(row.image_url) ? 'video' : 'photo',
    caption,
    count: 1,
    urls: [row.image_url].filter(Boolean),
  };
}

const TYPE_ICONS = { photo: '📷', video: '🎬', collection: '🗂' };

function recordTitle(row) {
  const info = describeRecord(row);
  const suffix = info.type === 'collection' ? ` (${info.count} шт.)` : '';
  return `${TYPE_ICONS[info.type]} ${truncate(info.caption) || 'без підпису'}${suffix}`;
}

function storagePathFromUrl(url) {
  const marker = `/storage/v1/object/public/${STORAGE_BUCKET}/`;
  const index = String(url || '').indexOf(marker);
  if (index === -1) return null;
  return decodeURIComponent(url.slice(index + marker.length).split(/[?#]/)[0]);
}

// Ошибка, текст которой можно показать пользователю как есть
class UserFacingError extends Error {
  constructor(message) {
    super(message);
    this.userMessage = message;
  }
}

function createTelegramBotCore(env, deps = {}) {
  const bot = new Telegraf(env.BOT_TOKEN);
  const supabase = deps.supabase || createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_KEY);
  const fetchFn = deps.fetch || fetch;
  const mediaGroupTimeout = deps.mediaGroupTimeout ?? 1500;
  const allowedUserIds = parseUserIds(env.ALLOWED_USER_IDS);
  const siteUrl = String(env.SITE_URL || '').trim();
  const webAppUrl = String(env.WEBAPP_URL || '').trim();

  // Кнопка галереи: Mini App, если сервер знает свой https-адрес, иначе обычная ссылка
  function galleryButton() {
    if (webAppUrl) return Markup.button.webApp('🖼 Галерея', webAppUrl);
    if (siteUrl) return Markup.button.url('🌐 Відкрити сайт', siteUrl);
    return null;
  }

  const hasAccessList = allowedUserIds.size > 0;
  const canUpload = userId => !hasAccessList || allowedUserIds.has(String(userId));
  // Удалять можно только тем, кто явно в списке: без списка удаление выключено
  const canManage = userId => hasAccessList && allowedUserIds.has(String(userId));

  // ---------- доступ ----------

  const deniedGroups = new Set();

  bot.use(async (ctx, next) => {
    if (!ctx.from) return undefined;
    if (canUpload(ctx.from.id)) return next();

    if (ctx.callbackQuery) {
      return ctx.answerCbQuery('Немає доступу', { show_alert: true }).catch(() => {});
    }

    const groupId = ctx.message?.media_group_id;
    if (groupId) {
      const key = `${ctx.chat?.id}:${groupId}`;
      if (deniedGroups.has(key)) return undefined;
      deniedGroups.add(key);
      setTimeout(() => deniedGroups.delete(key), 60_000).unref?.();
    }

    if (!ctx.chat) return undefined;
    return ctx.reply(
      `🔒 Це приватний бот, завантажувати можуть лише його власники.\n\nТвій Telegram id: <code>${ctx.from.id}</code> — передай його власнику, щоб отримати доступ.`,
      { parse_mode: 'HTML' }
    );
  });

  // ---------- работа с файлами и базой ----------

  async function uploadTelegramMedia(ctx, details) {
    let fileLink;
    try {
      fileLink = await ctx.telegram.getFileLink(details.fileId);
    } catch (error) {
      if (/file is too big/i.test(error?.description || error?.message || '')) {
        throw new UserFacingError('Файл завеликий: Telegram віддає ботам файли лише до 20 МБ.');
      }
      throw new UserFacingError('Не вдалося отримати файл від Telegram. Спробуй ще раз.');
    }

    let arrayBuffer;
    try {
      const response = await fetchFn(fileLink.href);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      arrayBuffer = await response.arrayBuffer();
    } catch (error) {
      console.error('Не удалось скачать файл из Telegram:', error);
      throw new UserFacingError('Не вдалося скачати файл з Telegram. Спробуй ще раз.');
    }

    const fileName = `${Date.now()}_${details.fileId}.${details.extension}`;
    const { error: uploadError } = await supabase.storage
      .from(STORAGE_BUCKET)
      .upload(fileName, arrayBuffer, { contentType: details.contentType });

    if (uploadError) {
      console.error('Ошибка загрузки в Supabase Storage:', uploadError);
      throw new UserFacingError('Не вдалося зберегти файл у сховищі. Спробуй пізніше.');
    }

    const { data: publicData } = supabase.storage.from(STORAGE_BUCKET).getPublicUrl(fileName);
    return publicData.publicUrl;
  }

  // Возвращает описание медиа в сообщении, { error } если оно не подходит, или null
  function getMediaDetails(message) {
    if (message.photo) {
      const photo = message.photo[message.photo.length - 1];
      return {
        fileId: photo.file_id,
        fileSize: photo.file_size,
        contentType: 'image/jpeg',
        extension: 'jpg',
        mediaType: 'photo',
      };
    }

    const video = message.video || message.animation || message.video_note;
    if (video) {
      const mimeType = video.mime_type || 'video/mp4';
      return {
        fileId: video.file_id,
        fileSize: video.file_size,
        contentType: mimeType,
        extension: getFileExtension(mimeType, 'mp4'),
        mediaType: 'video',
      };
    }

    if (message.document) {
      const document = message.document;
      const mimeType = (document.mime_type || '').toLowerCase();

      if (mimeType.startsWith('video/')) {
        return {
          fileId: document.file_id,
          fileSize: document.file_size,
          contentType: mimeType,
          extension: getFileExtension(mimeType, 'mp4'),
          mediaType: 'video',
        };
      }

      if (IMAGE_DOCUMENT_TYPES.includes(mimeType)) {
        return {
          fileId: document.file_id,
          fileSize: document.file_size,
          contentType: mimeType,
          extension: getFileExtension(mimeType, 'jpg'),
          mediaType: 'photo',
        };
      }

      if (mimeType.startsWith('image/')) {
        return {
          error: `Формат ${mimeType.replace('image/', '').toUpperCase()} браузери не показують. Надішли це фото звичайним фото, а не файлом.`,
        };
      }

      return { error: `Файл «${document.file_name || 'без назви'}» не схожий на фото чи відео.` };
    }

    return null;
  }

  function checkSize(details) {
    if (details.fileSize && details.fileSize > MAX_FILE_SIZE) {
      return `Файл завеликий (${formatSize(details.fileSize)}). Telegram віддає ботам файли лише до 20 МБ — стисни відео або розріж на частини.`;
    }
    return null;
  }

  async function saveMediaRecord({ commandText, mediaUrl, mediaType }) {
    const basePayload = { command_text: commandText, image_url: mediaUrl };
    // Колонки media_type в таблице сейчас нет: первая попытка падает, вторая проходит
    const payloads = mediaType ? [{ ...basePayload, media_type: mediaType }, basePayload] : [basePayload];

    let lastError = null;
    for (const payload of payloads) {
      const { data, error } = await supabase.from('updates').insert([payload]).select('id').single();
      if (!error) return data?.id ?? null;
      lastError = error;
    }

    console.error('Ошибка записи в таблицу updates:', lastError);
    throw new UserFacingError('Файл збережено, але не вдалося додати запис на сайт. Спробуй пізніше.');
  }

  async function getLastRecords(limit) {
    const { data, error } = await supabase
      .from('updates')
      .select('id, created_at, command_text, image_url')
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) throw error;
    return data || [];
  }

  async function getRecord(id) {
    const { data, error } = await supabase
      .from('updates')
      .select('id, created_at, command_text, image_url')
      .eq('id', id)
      .maybeSingle();
    if (error) throw error;
    return data;
  }

  // ---------- сообщение-статус ----------

  async function createStatus(ctx, text) {
    const message = await ctx.reply(text, { reply_parameters: { message_id: ctx.message.message_id, allow_sending_without_reply: true } });
    let lastText = text;

    return {
      async update(newText, extra = {}) {
        if (newText === lastText && !extra.reply_markup) return;
        lastText = newText;
        try {
          await ctx.telegram.editMessageText(ctx.chat.id, message.message_id, undefined, newText, extra);
        } catch (error) {
          if (!/message is not modified/i.test(error?.description || '')) {
            console.error('Не удалось обновить статус:', error?.description || error);
          }
        }
      },
    };
  }

  function doneKeyboard(recordId) {
    const buttons = [];
    const gallery = galleryButton();
    if (gallery) buttons.push(gallery);
    if (recordId != null) buttons.push(Markup.button.callback('🗑 Видалити', `del:${recordId}`));
    return buttons.length ? Markup.inlineKeyboard([buttons]).reply_markup : undefined;
  }

  function doneText(title, caption, note) {
    const lines = [`✅ <b>${title}</b>`];
    if (caption) lines.push(`«${escapeHtml(truncate(caption, 200))}»`);
    if (note) lines.push('', note);
    return lines.join('\n');
  }

  function errorText(error) {
    return `❌ ${error?.userMessage || 'Сталася непередбачена помилка. Спробуй ще раз.'}`;
  }

  // ---------- обработка медиа ----------

  const LABELS = {
    photo: { loading: 'фото', done: 'Фото на сайті!', empty: 'Фото без підпису' },
    video: { loading: 'відео', done: 'Відео на сайті!', empty: 'Відео без підпису' },
  };

  async function handleSingleMedia(ctx, message, details) {
    const sizeError = checkSize(details);
    if (sizeError) {
      await ctx.reply(`❌ ${sizeError}`);
      return;
    }

    const label = LABELS[details.mediaType];
    const status = await createStatus(ctx, `⏳ Завантажую ${label.loading}…`);

    try {
      const mediaUrl = await uploadTelegramMedia(ctx, details);
      const recordId = await saveMediaRecord({
        commandText: message.caption || label.empty,
        mediaUrl,
        mediaType: details.mediaType,
      });

      await status.update(doneText(label.done, message.caption), {
        parse_mode: 'HTML',
        reply_markup: doneKeyboard(recordId),
      });
    } catch (error) {
      console.error('Ошибка обработки медиа:', error);
      await status.update(errorText(error));
    }
  }

  async function handleMediaGroup(ctx, messages) {
    const usable = [];
    const problems = [];

    messages.forEach((message, index) => {
      const details = getMediaDetails(message);
      if (!details) {
        problems.push(`№${index + 1}: непідтримуваний тип`);
      } else if (details.error) {
        problems.push(`№${index + 1}: ${details.error}`);
      } else if (checkSize(details)) {
        problems.push(`№${index + 1}: завеликий (${formatSize(details.fileSize)}, ліміт 20 МБ)`);
      } else {
        usable.push({ ...details, number: index + 1 });
      }
    });

    if (usable.length === 0) {
      await ctx.reply(`❌ У колекції немає файлів, які можна завантажити.\n${problems.join('\n')}`);
      return;
    }

    const total = usable.length;
    const status = await createStatus(ctx, `⏳ Завантажую колекцію: 0/${total}…`);

    try {
      const uploaded = [];
      for (const details of usable) {
        try {
          const url = await uploadTelegramMedia(ctx, details);
          uploaded.push({ url, type: details.mediaType });
        } catch (error) {
          console.error('Ошибка загрузки элемента коллекции:', error);
          problems.push(`№${details.number}: ${error?.userMessage || 'не вдалося завантажити'}`);
        }
        await status.update(`⏳ Завантажую колекцію: ${uploaded.length}/${total}…`);
      }

      if (uploaded.length === 0) {
        throw new UserFacingError(`Не вдалося завантажити жодного файлу.\n${problems.join('\n')}`);
      }

      const captionFromUser = messages.find(item => item.caption)?.caption;
      const caption = captionFromUser || `Колекція з ${uploaded.length} файлів`;
      const cover = uploaded.find(item => item.type === 'photo') || uploaded[0];
      const collectionId = messages[0].media_group_id;

      const recordId = await saveMediaRecord({
        commandText: JSON.stringify({ collectionId, caption, items: uploaded }),
        mediaUrl: cover.url,
        mediaType: 'collection',
      });

      const note = problems.length
        ? `⚠️ Пропущено ${messages.length - uploaded.length} з ${messages.length}:\n${escapeHtml(problems.join('\n'))}`
        : null;

      await status.update(doneText(`Колекцію з ${uploaded.length} файлів на сайті!`, captionFromUser, note), {
        parse_mode: 'HTML',
        reply_markup: doneKeyboard(recordId),
      });
    } catch (error) {
      console.error('Ошибка обработки коллекции:', error);
      await status.update(errorText(error));
    }
  }

  // Собираем альбом: Telegram присылает каждый файл альбома отдельным апдейтом.
  // Все вызовы, кроме последнего, возвращают null; последний — весь альбом.
  const pendingGroups = new Map();

  function collectMediaGroup(message) {
    const key = `${message.chat.id}:${message.media_group_id}`;
    let entry = pendingGroups.get(key);
    if (!entry) {
      entry = { messages: [], finish: null };
      pendingGroups.set(key, entry);
    }

    if (entry.finish) entry.finish(false);
    entry.messages.push(message);

    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(true), mediaGroupTimeout);
      entry.finish = isLast => {
        clearTimeout(timer);
        resolve(isLast);
      };
    }).then(isLast => {
      if (!isLast) return null;
      pendingGroups.delete(key);
      return entry.messages.slice().sort((a, b) => a.message_id - b.message_id);
    });
  }

  // ---------- команды ----------

  async function sendHelp(ctx) {
    const lines = [`Привіт! Просто надішли медіа і додай опис — воно з'явиться на сайті.`, '', SUPPORTED_FORMATS_MESSAGE, '', 'Команди:'];
    COMMANDS.forEach(item => lines.push(`/${item.command} — ${item.description.toLowerCase()}`));
    if (!webAppUrl && siteUrl) lines.push('', `Сайт: ${siteUrl}`);
    const gallery = galleryButton();
    await ctx.reply(lines.join('\n'), {
      link_preview_options: { is_disabled: true },
      ...(gallery ? { reply_markup: Markup.inlineKeyboard([[gallery]]).reply_markup } : {}),
    });
  }

  bot.start(sendHelp);
  bot.help(sendHelp);

  bot.command('gallery', async ctx => {
    const gallery = galleryButton();
    if (!gallery) {
      await ctx.reply('Галерея ще не налаштована: на сервері не задано PUBLIC_URL або SITE_URL.');
      return;
    }
    await ctx.reply('Галерея відкривається прямо в Telegram і доступна лише своїм 🔒', {
      reply_markup: Markup.inlineKeyboard([[gallery]]).reply_markup,
    });
  });

  bot.command('id', ctx => ctx.reply(`Твій Telegram id: <code>${ctx.from.id}</code>`, { parse_mode: 'HTML' }));

  bot.command('last', async ctx => {
    try {
      const rows = await getLastRecords(LAST_LIMIT);
      if (rows.length === 0) {
        await ctx.reply('На сайті поки нічого немає.');
        return;
      }

      const lines = rows.map(
        (row, index) =>
          `${index + 1}. <a href="${escapeHtml(row.image_url)}">${escapeHtml(recordTitle(row))}</a>\n    ${formatDate(row.created_at)}`
      );

      const extra = { parse_mode: 'HTML', link_preview_options: { is_disabled: true } };
      if (canManage(ctx.from.id)) {
        extra.reply_markup = Markup.inlineKeyboard([
          rows.map((row, index) => Markup.button.callback(`🗑 ${index + 1}`, `del:${row.id}`)),
        ]).reply_markup;
      }

      await ctx.reply(`🕘 <b>Останні записи</b>\n\n${lines.join('\n')}`, extra);
    } catch (error) {
      console.error('Ошибка /last:', error);
      await ctx.reply('❌ Не вдалося отримати записи. Спробуй пізніше.');
    }
  });

  async function askDeleteConfirmation(ctx, row) {
    const info = describeRecord(row);
    const files = info.urls.filter(storagePathFromUrl).length;
    await ctx.reply(
      `Видалити з сайту?\n\n${escapeHtml(recordTitle(row))}\n${formatDate(row.created_at)}\nФайлів у сховищі: ${files}\n\nЦе не можна скасувати.`,
      {
        parse_mode: 'HTML',
        reply_markup: Markup.inlineKeyboard([
          [Markup.button.callback('✅ Так, видалити', `delok:${row.id}`), Markup.button.callback('Скасувати', 'delno')],
        ]).reply_markup,
      }
    );
  }

  const manageDisabledText = 'Видалення вимкнено: власник бота має вказати свій id у змінній ALLOWED_USER_IDS.';

  bot.command('delete', async ctx => {
    if (!canManage(ctx.from.id)) {
      await ctx.reply(`🔒 ${hasAccessList ? 'Видаляти записи можуть лише власники бота.' : manageDisabledText}`);
      return;
    }

    try {
      const arg = (ctx.payload || '').trim();
      const row = arg ? await getRecord(arg) : (await getLastRecords(1))[0];
      if (!row) {
        await ctx.reply(arg ? `Запис ${arg} не знайдено.` : 'На сайті поки нічого немає.');
        return;
      }
      await askDeleteConfirmation(ctx, row);
    } catch (error) {
      console.error('Ошибка /delete:', error);
      await ctx.reply('❌ Не вдалося знайти запис. Перевір id або спробуй пізніше.');
    }
  });

  bot.command('stats', async ctx => {
    try {
      const rows = [];
      const pageSize = 1000;
      for (let from = 0; ; from += pageSize) {
        const { data, error } = await supabase
          .from('updates')
          .select('created_at, command_text, image_url')
          .order('created_at', { ascending: true })
          .range(from, from + pageSize - 1);
        if (error) throw error;
        rows.push(...(data || []));
        if (!data || data.length < pageSize) break;
      }

      if (rows.length === 0) {
        await ctx.reply('На сайті поки нічого немає.');
        return;
      }

      const counts = { photo: 0, video: 0, collection: 0, collectionFiles: 0 };
      const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
      let lastWeek = 0;

      rows.forEach(row => {
        const info = describeRecord(row);
        counts[info.type] += 1;
        if (info.type === 'collection') counts.collectionFiles += info.count;
        if (new Date(row.created_at).getTime() >= weekAgo) lastWeek += 1;
      });

      const lines = [
        '📊 <b>Статистика</b>',
        '',
        `Записів на сайті: <b>${rows.length}</b>`,
        `📷 Фото: ${counts.photo}`,
        `🎬 Відео: ${counts.video}`,
        `🗂 Колекцій: ${counts.collection} (файлів у них: ${counts.collectionFiles})`,
        '',
        `За останні 7 днів: ${lastWeek}`,
        `Перший запис: ${formatDate(rows[0].created_at)}`,
        `Останній запис: ${formatDate(rows[rows.length - 1].created_at)}`,
      ];
      await ctx.reply(lines.join('\n'), { parse_mode: 'HTML' });
    } catch (error) {
      console.error('Ошибка /stats:', error);
      await ctx.reply('❌ Не вдалося порахувати статистику. Спробуй пізніше.');
    }
  });

  // ---------- кнопки удаления ----------

  bot.action(/^del:(.+)$/, async ctx => {
    if (!canManage(ctx.from.id)) {
      await ctx.answerCbQuery(hasAccessList ? 'Немає доступу' : manageDisabledText, { show_alert: true });
      return;
    }
    await ctx.answerCbQuery().catch(() => {});

    try {
      const row = await getRecord(ctx.match[1]);
      if (!row) {
        await ctx.reply('Цей запис уже видалено.');
        return;
      }
      await askDeleteConfirmation(ctx, row);
    } catch (error) {
      console.error('Ошибка поиска записи для удаления:', error);
      await ctx.reply('❌ Не вдалося знайти запис. Спробуй пізніше.');
    }
  });

  bot.action('delno', async ctx => {
    await ctx.answerCbQuery('Скасовано').catch(() => {});
    await ctx.editMessageText('Скасовано, нічого не видалено.').catch(() => {});
  });

  bot.action(/^delok:(.+)$/, async ctx => {
    if (!canManage(ctx.from.id)) {
      await ctx.answerCbQuery(hasAccessList ? 'Немає доступу' : manageDisabledText, { show_alert: true });
      return;
    }
    await ctx.answerCbQuery().catch(() => {});

    try {
      const row = await getRecord(ctx.match[1]);
      if (!row) {
        await ctx.editMessageText('Цей запис уже видалено.').catch(() => {});
        return;
      }

      const { data: deleted, error } = await supabase.from('updates').delete().eq('id', row.id).select('id');
      if (error) throw error;
      if (!deleted || deleted.length === 0) {
        await ctx.editMessageText('Цей запис уже видалено.').catch(() => {});
        return;
      }

      // Сначала убираем запись (чтобы на сайте не было битых картинок), потом файлы
      const paths = describeRecord(row).urls.map(storagePathFromUrl).filter(Boolean);
      let filesNote = '';
      if (paths.length) {
        const { error: removeError } = await supabase.storage.from(STORAGE_BUCKET).remove(paths);
        if (removeError) {
          console.error('Не удалось удалить файлы из Storage:', removeError);
          filesNote = '\n⚠️ Запис прибрано, але файли в сховищі видалити не вдалося.';
        } else {
          filesNote = `\nФайлів прибрано зі сховища: ${paths.length}`;
        }
      }

      await ctx.editMessageText(`🗑 Видалено з сайту: ${escapeHtml(recordTitle(row))}${filesNote}`, { parse_mode: 'HTML' });
    } catch (error) {
      console.error('Ошибка удаления записи:', error);
      await ctx.editMessageText('❌ Не вдалося видалити запис. Спробуй пізніше.').catch(() => {});
    }
  });

  // ---------- все остальные сообщения ----------

  bot.on('message', async ctx => {
    const message = ctx.message;

    if (message.media_group_id && (message.photo || message.video || message.document)) {
      const group = await collectMediaGroup(message);
      if (group) await handleMediaGroup(ctx, group);
      return;
    }

    const details = getMediaDetails(message);
    if (details && !details.error) {
      await handleSingleMedia(ctx, message, details);
      return;
    }

    if (details?.error) {
      await ctx.reply(`❌ ${details.error}`);
      return;
    }

    if (message.text?.startsWith('/')) {
      await ctx.reply('Не знаю такої команди. Ось що я вмію:');
      await sendHelp(ctx);
      return;
    }

    if (message.text) {
      await ctx.reply(`Щоб додати щось на сайт, надішли фото чи відео, а текст напиши в підписі до нього.\n\n${SUPPORTED_FORMATS_MESSAGE}`);
      return;
    }

    await ctx.reply(`Такий тип повідомлень я не зберігаю.\n\n${SUPPORTED_FORMATS_MESSAGE}`);
  });

  bot.catch((error, ctx) => {
    console.error(`Ошибка при обработке апдейта ${ctx?.update?.update_id}:`, error);
  });

  return bot;
}

// Меню команд (кнопка «/») и кнопка «Галерея» слева от поля ввода
async function setBotCommands(bot, webAppUrl) {
  await bot.telegram.setMyCommands(COMMANDS);
  await bot.telegram.setChatMenuButton({
    menuButton: webAppUrl
      ? { type: 'web_app', text: 'Галерея', web_app: { url: webAppUrl } }
      : { type: 'commands' },
  });
}

function createTelegramBotHandler(env) {
  const bot = createTelegramBotCore(env);

  return async event => {
    if (event.httpMethod !== 'POST') {
      return { statusCode: 405, body: 'Метод не дозволений' };
    }

    try {
      await bot.handleUpdate(JSON.parse(event.body));
      return { statusCode: 200, body: 'Гаразд' };
    } catch (error) {
      return { statusCode: 500, body: 'Помилка' };
    }
  };
}

module.exports = {
  createTelegramBotCore,
  createTelegramBotHandler,
  setBotCommands,
  describeRecord,
  storagePathFromUrl,
  parseUserIds,
};
