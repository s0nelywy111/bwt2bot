-- Закрывает галерею от посторонних. Выполнить один раз в Supabase → SQL Editor,
-- ПОСЛЕ того как новая версия бота работает на Render и галерея открывается в Telegram.
-- Бот и Mini App ходят в базу сервисным ключом, на них это не влияет.

-- 1. Файлы: бакет photos больше не отдаёт файлы по публичным ссылкам,
--    только по временным подписанным ссылкам, которые выдаёт сервер бота.
update storage.buckets set public = false where id = 'photos';

-- 2. Таблица updates: включить RLS и убрать все политики, чтобы anon-ключ
--    (он лежит в открытом репозитории) ничего не мог прочитать или записать.
alter table public.updates enable row level security;

do $$
declare p record;
begin
  for p in select policyname from pg_policies where schemaname = 'public' and tablename = 'updates' loop
    execute format('drop policy %I on public.updates', p.policyname);
  end loop;
end $$;

-- Проверка: должно вернуть public = false и пустой список политик
select id, public from storage.buckets where id = 'photos';
select policyname from pg_policies where schemaname = 'public' and tablename = 'updates';
