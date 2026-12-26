-- Схема базы metr95. Выполняется один раз при первом создании базы.
-- Деньги храним в NUMERIC, а не в float: 0.1 + 0.2 в float = 0.30000000000000004,
-- а NUMERIC считает точно, как калькулятор.

-- Миллисекунды Unix-времени — так же, как Date.now() в старом коде,
-- чтобы id остались совместимы с фронтендом и старыми записями.
CREATE FUNCTION now_ms() RETURNS bigint
  LANGUAGE sql VOLATILE
  AS $$ SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint $$;

-- ===== Пополнения (калькулятор комиссий) =====
CREATE TABLE entries (
  id               bigint       PRIMARY KEY DEFAULT now_ms(),
  created_at       timestamptz  NOT NULL DEFAULT now(),
  date_label       text         NOT NULL CHECK (length(date_label) <= 40),  -- "27.07.2026, 22:27:26" от фронтенда
  room             text         NOT NULL CHECK (length(room) BETWEEN 1 AND 50),
  account_currency char(3)      NOT NULL CHECK (account_currency ~ '^[A-Z]{3}$'),
  deposit_currency char(3)      NOT NULL CHECK (deposit_currency ~ '^[A-Z]{3}$'),
  rate             numeric(14,6)     NULL CHECK (rate > 0),               -- курс; NULL если валюты совпадают
  before_orig      numeric(14,4) NOT NULL,
  sent_orig        numeric(14,4) NOT NULL,
  after_orig       numeric(14,4) NOT NULL,
  before_usd       numeric(14,2) NOT NULL,
  sent_usd         numeric(14,2) NOT NULL,
  after_usd        numeric(14,2) NOT NULL,
  commission       numeric(14,2) NOT NULL
);

CREATE INDEX entries_created_at_idx ON entries (created_at);

-- ===== Посещения страницы статистики =====
CREATE TABLE visits (
  id          bigint      PRIMARY KEY DEFAULT now_ms(),
  created_at  timestamptz NOT NULL DEFAULT now(),
  ip          text        NOT NULL CHECK (length(ip) <= 45),   -- 45 = максимальная длина IPv6
  country     text        NOT NULL DEFAULT '—' CHECK (length(country) <= 100),
  city        text        NOT NULL DEFAULT '—' CHECK (length(city) <= 100),
  org         text        NOT NULL DEFAULT '—' CHECK (length(org) <= 200),
  page        text        NOT NULL DEFAULT '/stats.html' CHECK (length(page) <= 200),
  user_agent  text        NOT NULL DEFAULT '' CHECK (length(user_agent) <= 500)
);
