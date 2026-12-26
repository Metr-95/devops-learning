#!/bin/bash
# Выполняется ОДИН раз — при первом создании базы (пустой volume).
# Создаёт роль приложения с минимальными правами.
set -eo pipefail   # без -u: если файл не исполняемый, entrypoint postgres его source-ит

# Защита от пустого пароля: если APP_DB_PASSWORD не задан — падаем
: "${APP_DB_PASSWORD:?APP_DB_PASSWORD is not set}"
: "${APP_DB_USER:=app_user}"

# Пароль передаём как psql-переменную (-v), а в SQL пишем :'app_pw' —
# psql сам экранирует значение. Никакой подстановки строк в SQL.
psql -v ON_ERROR_STOP=1 \
     -v app_user="$APP_DB_USER" \
     -v app_pw="$APP_DB_PASSWORD" \
     -v db="$POSTGRES_DB" \
     --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-'EOSQL'
	-- Роль приложения: только логин, никаких CREATEDB/CREATEROLE/SUPERUSER
	CREATE ROLE :"app_user" LOGIN PASSWORD :'app_pw';

	-- По умолчанию к базе может подключиться любая роль (PUBLIC) — закрываем
	REVOKE ALL ON DATABASE :"db" FROM PUBLIC;
	GRANT CONNECT ON DATABASE :"db" TO :"app_user";

	-- В схеме public приложение может пользоваться объектами, но не создавать их
	REVOKE ALL ON SCHEMA public FROM PUBLIC;
	GRANT USAGE ON SCHEMA public TO :"app_user";

	-- Таблицы, которые postgres создаст ПОЗЖЕ (02-schema.sql), автоматически
	-- получат для app_user только работу с данными: SELECT/INSERT/UPDATE/DELETE.
	-- Никаких DROP, ALTER, TRUNCATE.
	ALTER DEFAULT PRIVILEGES IN SCHEMA public
	  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"app_user";
	ALTER DEFAULT PRIVILEGES IN SCHEMA public
	  GRANT USAGE, SELECT ON SEQUENCES TO :"app_user";
EOSQL
