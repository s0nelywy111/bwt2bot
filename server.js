// Запуск бота как обычного веб-сервиса (Render и любой хостинг с Node.js).
// Telegram присылает обновления на webhook, поэтому бот работает и на бесплатном
// Render, который засыпает без входящих запросов: запрос от Telegram его будит.
const http = require('http');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { createTelegramBotCore, setBotCommands } = require('./lib/telegram-bot-core');

try {
  require('fs')
    .readFileSync('.env', 'utf8')
    .split(/\r?\n/)
    .forEach(line => {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (match && !process.env[match[1]]) process.env[match[1]] = match[2];
    });
} catch {
  // .env нужен только локально, на Render переменные задаются в панели
}

const required = ['BOT_TOKEN', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY'];
const missing = required.filter(name => !process.env[name]);
if (missing.length) {
  console.error(`Не заданы переменные окружения: ${missing.join(', ')}`);
  process.exit(1);
}

const PORT = Number(process.env.PORT) || 10000;
// Render сам задаёт RENDER_EXTERNAL_URL, например https://bwt2bot.onrender.com
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
// Секретный путь и заголовок, чтобы чужие не слали боту поддельные апдейты
const WEBHOOK_SECRET =
  process.env.WEBHOOK_SECRET ||
  crypto.createHash('sha256').update(process.env.BOT_TOKEN).digest('hex').slice(0, 32);
const WEBHOOK_PATH = `/telegram/${WEBHOOK_SECRET}`;

const bot = createTelegramBotCore(process.env);
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

// Лёгкий запрос в базу: считается активностью и не даёт Supabase уйти в паузу
async function pingSupabase() {
  const { error } = await supabase.from('updates').select('id').limit(1);
  if (error) throw error;
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];

  if (req.method === 'GET' && (url === '/' || url === '/health')) {
    return send(res, 200, 'OK');
  }

  if (req.method === 'GET' && url === '/keepalive') {
    try {
      await pingSupabase();
      return send(res, 200, 'Supabase OK');
    } catch (error) {
      console.error('Supabase ping error:', error);
      return send(res, 500, 'Supabase error');
    }
  }

  if (req.method === 'POST' && url === WEBHOOK_PATH) {
    if (req.headers['x-telegram-bot-api-secret-token'] !== WEBHOOK_SECRET) {
      return send(res, 403, 'Forbidden');
    }

    let raw = '';
    req.on('data', chunk => (raw += chunk));
    req.on('end', async () => {
      // Отвечаем Telegram сразу, чтобы он не слал апдейт повторно,
      // пока мы долго качаем видео в хранилище
      send(res, 200, 'OK');
      try {
        await bot.handleUpdate(JSON.parse(raw));
      } catch (error) {
        console.error('Update handling error:', error);
      }
    });
    return;
  }

  send(res, 404, 'Not found');
});

server.listen(PORT, async () => {
  console.log(`Сервер слушает порт ${PORT}`);

  setBotCommands(bot).catch(error => console.error('Не удалось задать меню команд:', error.message));

  if (!PUBLIC_URL) {
    // Локальный запуск без публичного адреса: работаем через long polling
    try {
      await bot.telegram.deleteWebhook();
      bot.launch().catch(error => console.error('Polling error:', error));
      console.log('PUBLIC_URL не задан, бот запущен в режиме polling');
    } catch (error) {
      console.error('Не удалось запустить polling:', error.message);
    }
    return;
  }

  try {
    await bot.telegram.setWebhook(`${PUBLIC_URL}${WEBHOOK_PATH}`, {
      secret_token: WEBHOOK_SECRET,
      drop_pending_updates: false,
    });
    console.log(`Webhook установлен на ${PUBLIC_URL}/telegram/***`);
  } catch (error) {
    console.error('Не удалось установить webhook:', error);
  }
});

process.once('SIGINT', () => process.exit(0));
process.once('SIGTERM', () => process.exit(0));
