# Состояние (2026-12-01)

## Сделано и проверено
- `server.js`: локально с фейковым токеном проверены `/health` (200), `/keepalive` (реальный запрос в Supabase, 200), webhook без секрета → 403, с секретом → 200.
- Запрос keepalive к Supabase REST с anon-ключом работает (`updates?select=id&limit=1` → 200).
- `node_modules` убран из git-индекса (в `.gitignore` была опечатка `node_moduls`).

## Сделано, но не проверено
- `render.yaml` и деплой на Render (нужен аккаунт пользователя).
- GitHub Actions `keepalive.yml` ещё ни разу не запускался (после пуша — запустить вручную во вкладке Actions).
- Реальная работа бота с настоящим токеном через webhook на Render.

## Дальше
1. Закоммитить и запушить.
2. Render → New → Blueprint → репозиторий → ввести `BOT_TOKEN`, `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`.
3. После деплоя бот сам ставит webhook на Render (старый Netlify/Vercel webhook перезапишется).
4. GitHub → Settings → Secrets and variables → Actions → Variables: `BOT_URL` = адрес сервиса на Render.

## Ловушки
- Render free засыпает через 15 мин без входящих запросов; webhook от Telegram его будит (первый ответ ~30–60 с). Поэтому только webhook, не polling.
- GitHub отключает cron в публичном репо после 60 дней без коммитов — workflow сам делает пустой коммит раз в ~50 дней.
