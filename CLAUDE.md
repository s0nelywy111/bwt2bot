# bwt2bot

Telegram-бот (Node.js, Telegraf): принимает фото, видео и медиагруппы, кладёт файлы в Supabase Storage (бакет `photos`) и пишет запись в таблицу `updates`. Галерея в `public/` — Telegram Mini App: её отдаёт тот же `server.js`, данные она берёт из `GET /api/gallery` (сервер проверяет подпись initData и `ALLOWED_USER_IDS`, ссылки на файлы — подписанные на 1 час). Ключей Supabase на сайте нет.

## Устройство
- `lib/telegram-bot-core.js` — вся логика бота (общая для всех хостингов): доступ по списку, загрузка медиа и альбомов (свой сборщик альбомов, включая документы), сообщение-статус, команды /last /delete /stats /id /help. Второй аргумент `deps` ({supabase, fetch, mediaGroupTimeout}) — для тестов.
- `server.js` — основной запуск (Render): HTTP-сервер, webhook `/telegram/<секрет>`, `/health`, `/keepalive` (пинг Supabase). Также отдаёт `public/` и `/api/gallery`; при старте ставит меню команд и кнопку «Галерея» (`setChatMenuButton`), если `PUBLIC_URL`/`RENDER_EXTERNAL_URL` начинается с https.
- `lib/gallery-api.js` — проверка initData и выдача записей с подписанными ссылками.
- `supabase/close-access.sql` — закрытие бакета и RLS на `updates` (выполняется вручную в SQL Editor). Без `PUBLIC_URL`/`RENDER_EXTERNAL_URL` работает через polling.
- `render.yaml` — blueprint для Render (free web service).
- `.github/workflows/keepalive.yml` — раз в 2 дня пингует Supabase (иначе бесплатный проект засыпает через 7 дней) и, если задана переменная репозитория `BOT_URL`, будит бота.
- `api/bot.js` (Vercel), `netlify/functions/bot.js` (Netlify) — старые варианты деплоя, тонкие обёртки над core.
- `main.py`, `venv/` — старый эксперимент на aiogram, не используется.

## Переменные окружения
`BOT_TOKEN`, `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`; необязательно `WEBHOOK_SECRET`, `PUBLIC_URL`, `PORT`,
`ALLOWED_USER_IDS` (id через запятую: кто может загружать и удалять; пусто = загружать могут все, удалять никто), `SITE_URL` (кнопка «Відкрити сайт»).

## Команды
- `npm start` — запуск сервера.
- `npm test` — тесты бота (`test/bot.test.js`): Telegram и Supabase подменены заглушками, сеть не нужна. Telegraf создаёт новый `Telegram` на каждый апдейт, поэтому в тестах подменяется `Telegram.prototype.callApi`.
- Проверка Mini App в браузере без Telegram: запустить `server.js` с `BOT_TOKEN=123:FAKE`, `PUBLIC_URL=https://local.test`, `ALLOWED_USER_IDS=111` и открыть `http://localhost:PORT/#tgWebAppData=<initData, подписанные фейковым токеном>&tgWebAppVersion=8.0` (как в `test/gallery.test.js`). `telegram-web-app.js` кеширует initData в sessionStorage. Сервисного ключа локально нет (в `.env` только `BOT_TOKEN`).
- Локально: `PUBLIC_URL` не задавать, тогда бот уйдёт в polling и **снимет webhook** с прода. Тестить с реальным токеном только когда это не мешает.
