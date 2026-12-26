'use strict';

const express = require('express');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const { z } = require('zod');
const net = require('node:net');
const { Pool, types } = require('pg');

// ---------- Postgres ----------
// pg по умолчанию отдаёт NUMERIC и BIGINT строками (чтобы не терять точность).
// Наши суммы и id безопасно помещаются в JS number, а фронтенд ждёт числа.
types.setTypeParser(1700, (v) => parseFloat(v)); // NUMERIC
types.setTypeParser(20, (v) => parseInt(v, 10));  // BIGINT

// Параметры подключения берутся из переменных окружения PGHOST/PGUSER/PGPASSWORD/...
const pool = new Pool({
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  statement_timeout: 5_000, // ни один запрос не висит дольше 5 секунд
});

// ---------- Приложение ----------
const app = express();
const PORT = Number(process.env.PORT) || 3000;

// Мы за nginx: доверяем ровно одному прокси, чтобы req.ip был IP клиента,
// а не 172.x.x.x контейнера nginx. Иначе rate limit резал бы всех сразу.
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use(helmet());
app.use(express.json({ limit: '10kb' })); // большие тела запросов не принимаем

// Общий лимит: 120 запросов в минуту с одного IP
app.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: 'draft-7', legacyHeaders: false }));

// Отдельный строгий лимит на запись посещений (публичный эндпоинт)
const visitsLimiter = rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false });

// ---------- Валидация ----------
const money = z.number().finite().min(-1e9).max(1e9);
const currency = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/);

const entrySchema = z
  .object({
    date: z.string().trim().min(1).max(40),
    room: z.string().trim().min(1).max(50),
    currency: currency.optional(),          // старый формат первой записи
    accountCurrency: currency.optional(),
    depositCurrency: currency.optional(),
    rate: z.number().finite().positive().max(1e6).nullable().optional(),
    beforeOrig: money,
    sentOrig: money,
    afterOrig: money,
    beforeUSD: money,
    sentUSD: money,
    afterUSD: money,
    commission: money,
  })
  .transform((e) => ({
    ...e,
    accountCurrency: e.accountCurrency ?? e.currency,
    depositCurrency: e.depositCurrency ?? e.currency,
  }))
  .refine((e) => e.accountCurrency && e.depositCurrency, {
    message: 'accountCurrency and depositCurrency are required',
  });

const idSchema = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);

const visitSchema = z.object({
  page: z.string().trim().max(200).optional(),
  userAgent: z.string().max(500).optional(),
});

function badRequest(res, error) {
  return res.status(400).json({ error: 'Invalid input', details: error.issues.map((i) => i.path.join('.') + ': ' + i.message) });
}

// Строка БД -> объект в том же формате, что был в JSON-файле
const ENTRY_COLUMNS = `
  id, date_label AS "date", room,
  account_currency AS "accountCurrency", deposit_currency AS "depositCurrency",
  rate, before_orig AS "beforeOrig", sent_orig AS "sentOrig", after_orig AS "afterOrig",
  before_usd AS "beforeUSD", sent_usd AS "sentUSD", after_usd AS "afterUSD", commission`;

// ---------- ENTRIES ----------
app.get('/entries', async (req, res) => {
  const { rows } = await pool.query(`SELECT ${ENTRY_COLUMNS} FROM entries ORDER BY id`);
  res.json(rows);
});

app.post('/entries', async (req, res) => {
  const parsed = entrySchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, parsed.error);
  const e = parsed.data;

  // Параметризованный запрос: значения идут отдельно от SQL ($1, $2, ...),
  // поэтому SQL-инъекция невозможна в принципе.
  const { rows } = await pool.query(
    `INSERT INTO entries (date_label, room, account_currency, deposit_currency, rate,
                          before_orig, sent_orig, after_orig, before_usd, sent_usd, after_usd, commission)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     RETURNING ${ENTRY_COLUMNS}`,
    [e.date, e.room, e.accountCurrency, e.depositCurrency, e.rate ?? null,
     e.beforeOrig, e.sentOrig, e.afterOrig, e.beforeUSD, e.sentUSD, e.afterUSD, e.commission]
  );
  res.status(201).json(rows[0]);
});

app.put('/entries/:id', async (req, res) => {
  const id = idSchema.safeParse(req.params.id);
  if (!id.success) return badRequest(res, id.error);
  const parsed = entrySchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, parsed.error);
  const e = parsed.data;

  const { rows } = await pool.query(
    `UPDATE entries SET
       date_label = $2, room = $3, account_currency = $4, deposit_currency = $5, rate = $6,
       before_orig = $7, sent_orig = $8, after_orig = $9,
       before_usd = $10, sent_usd = $11, after_usd = $12, commission = $13
     WHERE id = $1
     RETURNING ${ENTRY_COLUMNS}`,
    [id.data, e.date, e.room, e.accountCurrency, e.depositCurrency, e.rate ?? null,
     e.beforeOrig, e.sentOrig, e.afterOrig, e.beforeUSD, e.sentUSD, e.afterUSD, e.commission]
  );
  if (rows.length === 0) return res.status(404).json({ error: 'Not found' });
  res.json(rows[0]);
});

app.delete('/entries/:id', async (req, res) => {
  const id = idSchema.safeParse(req.params.id);
  if (!id.success) return badRequest(res, id.error);
  await pool.query('DELETE FROM entries WHERE id = $1', [id.data]);
  res.json({ ok: true });
});

// ---------- VISITS ----------
const MAX_VISITS = 500;

async function lookupGeo(ip) {
  const geo = { country: '—', city: '—', org: '—' };
  // В URL ipinfo попадает только настоящий IP-адрес — не произвольная строка
  if (!net.isIP(ip)) return geo;
  try {
    const r = await fetch(`https://ipinfo.io/${encodeURIComponent(ip)}/json`, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) return geo;
    const d = await r.json();
    geo.country = String(d.country || '—').slice(0, 100);
    geo.city = String(d.city || '—').slice(0, 100);
    geo.org = String(d.org || '—').slice(0, 200);
  } catch {
    /* геолокация необязательна — молча пропускаем */
  }
  return geo;
}

app.post('/visits', visitsLimiter, async (req, res) => {
  const parsed = visitSchema.safeParse(req.body ?? {});
  if (!parsed.success) return badRequest(res, parsed.error);

  const ip = (req.ip || 'unknown').replace(/^::ffff:/, '').slice(0, 45);
  const geo = await lookupGeo(ip);

  await pool.query(
    `INSERT INTO visits (ip, country, city, org, page, user_agent) VALUES ($1,$2,$3,$4,$5,$6)`,
    [ip, geo.country, geo.city, geo.org, parsed.data.page || '/stats.html', parsed.data.userAgent || '']
  );
  // Храним только последние 500 посещений, как и раньше
  await pool.query(
    `DELETE FROM visits WHERE id NOT IN (SELECT id FROM visits ORDER BY id DESC LIMIT $1)`,
    [MAX_VISITS]
  );
  res.json({ ok: true });
});

app.get('/visits', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id,
            to_char(created_at AT TIME ZONE 'UTC', 'DD.MM.YYYY, HH24:MI:SS') AS "date",
            ip, country, city, org, page, user_agent AS "userAgent"
       FROM visits ORDER BY id DESC`
  );
  res.json(rows);
});

// ---------- Health check (для Docker и Uptime Kuma) ----------
app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok' });
  } catch {
    res.status(503).json({ status: 'db_unavailable' });
  }
});

// ---------- Ошибки ----------
app.use((req, res) => res.status(404).json({ error: 'Not found' }));

// Express 5 сам ловит ошибки async-обработчиков и передаёт сюда.
// Клиенту — общий текст, подробности — только в логи (docker logs).
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Payload too large' });
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

// ---------- Запуск и корректная остановка ----------
const server = app.listen(PORT, () => console.log(`API listening on port ${PORT}`));

function shutdown(signal) {
  console.log(`${signal} received, shutting down`);
  server.close(() => pool.end().then(() => process.exit(0)));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
