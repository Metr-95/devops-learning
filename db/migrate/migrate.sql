-- Одноразовая миграция JSON -> Postgres.
-- Запуск (см. инструкцию): файлы entries.json и visits.json лежат в /tmp/import внутри контейнера db.
--   psql -v ON_ERROR_STOP=1 -U postgres -d metr95 -f /tmp/import/migrate.sql
--
-- Всё в одной транзакции: если сверка не сойдётся — ROLLBACK, база останется пустой.

\set ON_ERROR_STOP on

-- psql читает файл целиком в переменную (обратные кавычки = команда оболочки),
-- а :'entries_json' подставляет его как корректно экранированную строку.
\set entries_json `cat /tmp/import/entries.json`
\set visits_json  `cat /tmp/import/visits.json`

BEGIN;

-- Защита от повторного запуска: миграция только в пустые таблицы
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM entries) OR EXISTS (SELECT 1 FROM visits) THEN
    RAISE EXCEPTION 'Таблицы уже не пустые — миграция отменена';
  END IF;
END $$;

CREATE TEMP TABLE import_src (name text PRIMARY KEY, data jsonb NOT NULL) ON COMMIT DROP;
INSERT INTO import_src VALUES
  ('entries', :'entries_json'::jsonb),
  ('visits',  :'visits_json'::jsonb);

-- ===== entries =====
-- В самой первой записи было поле "currency" вместо accountCurrency/depositCurrency —
-- COALESCE берёт первое непустое значение.
INSERT INTO entries (id, created_at, date_label, room, account_currency, deposit_currency, rate,
                     before_orig, sent_orig, after_orig, before_usd, sent_usd, after_usd, commission)
SELECT
  (e->>'id')::bigint,
  to_timestamp((e->>'id')::bigint / 1000.0),            -- id = Date.now() в момент создания
  e->>'date',
  e->>'room',
  upper(COALESCE(e->>'accountCurrency', e->>'currency')),
  upper(COALESCE(e->>'depositCurrency', e->>'currency')),
  NULLIF(e->>'rate', '')::numeric,
  (e->>'beforeOrig')::numeric,
  (e->>'sentOrig')::numeric,
  (e->>'afterOrig')::numeric,
  (e->>'beforeUSD')::numeric,
  (e->>'sentUSD')::numeric,
  (e->>'afterUSD')::numeric,
  (e->>'commission')::numeric
FROM import_src s, jsonb_array_elements(s.data) AS e
WHERE s.name = 'entries';

-- ===== visits =====
INSERT INTO visits (id, created_at, ip, country, city, org, page, user_agent)
SELECT
  (v->>'id')::bigint,
  to_timestamp((v->>'id')::bigint / 1000.0),
  left(COALESCE(v->>'ip', 'unknown'), 45),
  left(COALESCE(v->>'country', '—'), 100),
  left(COALESCE(v->>'city', '—'), 100),
  left(COALESCE(v->>'org', '—'), 200),
  left(COALESCE(v->>'page', '/stats.html'), 200),
  left(COALESCE(v->>'userAgent', ''), 500)
FROM import_src s, jsonb_array_elements(s.data) AS v
WHERE s.name = 'visits';

-- ===== Сверка количества записей =====
DO $$
DECLARE
  json_entries int; db_entries int;
  json_visits  int; db_visits  int;
  json_comm numeric; db_comm numeric;
BEGIN
  SELECT jsonb_array_length(data) INTO json_entries FROM import_src WHERE name = 'entries';
  SELECT jsonb_array_length(data) INTO json_visits  FROM import_src WHERE name = 'visits';
  SELECT count(*) INTO db_entries FROM entries;
  SELECT count(*) INTO db_visits  FROM visits;

  -- Контрольная сумма: сумма комиссий должна совпасть до цента
  SELECT sum((e->>'commission')::numeric) INTO json_comm
    FROM import_src, jsonb_array_elements(data) e WHERE name = 'entries';
  SELECT sum(commission) INTO db_comm FROM entries;

  RAISE NOTICE 'entries: JSON=%  DB=%', json_entries, db_entries;
  RAISE NOTICE 'visits:  JSON=%  DB=%', json_visits,  db_visits;
  RAISE NOTICE 'sum(commission): JSON=%  DB=%', json_comm, db_comm;

  IF json_entries <> db_entries OR json_visits <> db_visits OR json_comm IS DISTINCT FROM db_comm THEN
    RAISE EXCEPTION 'Сверка НЕ сошлась — откат транзакции';
  END IF;
  RAISE NOTICE 'Сверка OK';
END $$;

COMMIT;
