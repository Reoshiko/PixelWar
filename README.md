# PixelWar

PixelWar — совместное пиксельное полотно 128×128 в духе r/place. Участники входят по никнейму, выбирают цвет и закрашивают пиксель раз в заданный интервал. Изменения передаются подключённым игрокам в реальном времени.

## Возможности

- 16 цветов, масштабирование и перемещение полотна, координаты указателя.
- Серверные сессии в HttpOnly cookie с сохранением после перезагрузки; никнеймы уникальны без учёта регистра.
- Cooldown на Redis, общий для экземпляров backend.
- PostgreSQL хранит пользователей, сессии, актуальные пиксели и историю изменений.
- WebSocket-обновления через Redis Pub/Sub, версии пикселей защищают от старых и повторных событий.
- Таблица лидеров, счётчики и индикатор онлайн-подключения.
- `/healthz` для проверки процесса и `/readyz` для PostgreSQL/Redis.

## Архитектура и стек

Backend — Python 3.12+, FastAPI, Pydantic Settings, SQLAlchemy Async, asyncpg, Alembic, redis-py и Uvicorn. Frontend — React, TypeScript, Vite, HTML Canvas. PostgreSQL — источник постоянных данных; Redis — распределённый cooldown, Pub/Sub и временные heartbeat-ключи.

Frontend обращается к REST API по относительным URL `/api/v1/...`, а WebSocket открывает на `/ws`, используя `ws` для HTTP-страницы и `wss` для HTTPS-страницы. Отдельная `VITE_API_URL` не нужна: браузер использует тот же origin, с которого загружен frontend. Поэтому смена домена не требует пересборки frontend. В dev-режиме Vite проксирует `/api`, `/healthz`, `/readyz` и `/ws` на backend; адрес backend для этой локальной прокси задаётся через `VITE_BACKEND_TARGET`.

```text
backend/app/       API, модели, конфигурация и realtime
backend/migrations/ Alembic-миграции
backend/tests/     unit и интеграционные API-тесты
frontend/src/      интерфейс и canvas-механика
tests/e2e/         browser end-to-end tests
```

Инфраструктурные конфигурации в репозитории намеренно отсутствуют: их самостоятельно создают участники учебного задания.

## Требования

- Python 3.12+ и [uv](https://docs.astral.sh/uv/).
- Node.js 20+ и npm.
- PostgreSQL 15+ и Redis 7+.
- Доступный одному домену frontend и backend маршрут; WebSocket Upgrade должен проходить через выбранный Gateway.

Backend слушает `APP_HOST:APP_PORT` (по умолчанию `127.0.0.1:8000`). Для локальной разработки PostgreSQL и Redis подключаются по значениям из `.env`. Необходимые сетевые порты хранилищ — порт PostgreSQL и порт Redis; наружу пользователям нужен только общий HTTP(S)-домен приложения.

## Конфигурация

Скопируйте `.env.example` в `backend/.env` и задайте значения своего окружения. Переменные окружения имеют приоритет над `.env`.

| Переменная | Назначение | Значение по умолчанию |
|---|---|---|
| `APP_HOST` | Адрес bind backend | `127.0.0.1` |
| `APP_PORT` | Порт backend | `8000` |
| `APP_ENV` | `development`, `test` или `production` | `development` |
| `LOG_LEVEL` | Уровень логирования | `INFO` |
| `DATABASE_URL` | SQLAlchemy URL с драйвером `postgresql+asyncpg` | обязательная |
| `REDIS_URL` | Redis URL | обязательная |
| `SESSION_SECRET` | Секрет HMAC для хеширования токенов | обязательная |
| `SESSION_TTL_SECONDS` | Срок жизни пользовательской сессии | `2592000` |
| `COOKIE_SECURE` | Устанавливать Secure cookie | `false`; в production включается автоматически |
| `CANVAS_WIDTH` | Ширина полотна (1–4096) | `128` |
| `CANVAS_HEIGHT` | Высота полотна (1–4096) | `128` |
| `PIXEL_COOLDOWN_SECONDS` | Интервал установки пикселя | `5` |
| `CORS_ORIGINS` | Список разрешённых браузерных origin | `[]` |

`VITE_BACKEND_TARGET` — необязательная переменная только для Vite dev server (по умолчанию `http://127.0.0.1:8000`). Она задаёт адрес backend, куда Vite проксирует локальные запросы. Это не URL API, встраиваемый в frontend: production-клиент продолжает отправлять относительные запросы на свой origin. Если Vite и backend запущены локально на других адресах/портах, установите, например, `VITE_BACKEND_TARGET=http://localhost:8000` перед `npm run dev`.

Не помещайте секреты в Git. В production задайте отдельный длинный `SESSION_SECRET` и включите HTTPS.

## Локальный запуск

В первом терминале из `backend/` скопируйте пример и укажите параметры своего окружения:

```sh
cp ../.env.example .env
# отредактируйте .env
set -a
. ./.env
set +a
uv sync --locked
uv run alembic upgrade head
uv run uvicorn app.main:app --host "$APP_HOST" --port "$APP_PORT"
```

Перед запуском миграции PostgreSQL должна быть создана база, а PostgreSQL и Redis должны быть доступны. Миграции не запускаются автоматически при старте приложения.

Во втором терминале из `frontend/`:

```sh
npm ci
npm run dev
```

Vite dev server уже проксирует `/api`, `/healthz`, `/readyz` и `/ws` на `VITE_BACKEND_TARGET` (по умолчанию `http://127.0.0.1:8000`). Поэтому в локальном режиме страница, REST API и WebSocket работают с одного origin без настройки `VITE_API_URL`.

В развёртывании собранный frontend и backend должны быть доступны через один публичный origin. Маршрутизатор должен направлять пути с префиксом `/api` и `/ws` на backend, а остальные пути — на frontend; для `/ws` необходимо поддерживать WebSocket Upgrade. Префикс `/api` нужно сохранить: backend ожидает, например, `/api/v1/config` и `/api/v1/pixels`. HTTPS на внешнем домене должен пропускать WSS-соединения. Такой маршрут позволяет браузеру использовать относительные URL и cookie сессии без знания адреса backend, имени Service или домена инфраструктуры. Конфигурации маршрутизатора в репозитории не поставляются.

## API

Все REST endpoints имеют префикс `/api/v1`.

- `POST /session` — создать/получить сессию по никнейму.
- `GET /session` — текущий игрок; требует cookie.
- `DELETE /session` — завершить сессию.
- `GET /canvas` — актуальное полотно и версии пикселей.
- `POST /pixels` — установить пиксель (`x`, `y`, `color`); при cooldown вернёт `429` и `Retry-After`.
- `GET /leaderboard` — десять игроков с наибольшим количеством установок.
- `GET /stats` — общее число установок, уникальные пиксели и онлайн-пользователи.
- `GET /config` — размеры, cooldown и палитра.
- `WS /ws` — snapshot при подключении и события пикселей.
- `GET /healthz` — процесс отвечает.
- `GET /readyz` — проверка PostgreSQL и Redis, `503` при недоступности.

Сессии передаются HttpOnly cookie. Для HTTP и WebSocket нужен общий origin, cookie и поддержка WebSocket Upgrade. Клиент отправляет REST-запросы на `/api/v1/...`, а WebSocket подключает на `/ws`; клиент автоматически переключается с `ws` на `wss` при HTTPS. При TLS браузер соединяется по HTTPS/WSS.

## Несколько экземпляров

Backend не хранит авторитетное состояние в памяти: сессии, история и полотно находятся в PostgreSQL, а cooldown атомарно резервируется в Redis. После commit изменения публикуются в Redis Pub/Sub. Подключённые экземпляры передают событие своим WebSocket-клиентам; версии позволяют клиентам игнорировать устаревшие сообщения. После переподключения клиент запрашивает актуальный snapshot через WebSocket и периодически сверяет REST-состояние. Redis — временная зависимость, удаление его данных не удаляет постоянные записи PostgreSQL.

При создании инфраструктуры обеспечьте общий доступ всех реплик к одной базе PostgreSQL и Redis, сохранность данных PostgreSQL, общий HTTP и WebSocket origin и доступность readiness/liveness маршрутов. Готовые инфраструктурные решения в репозитории не поставляются.

## Проверки

```sh
cd backend
uv sync --locked
uv run ruff check .
uv run ruff format --check .
uv run pytest
```

Интеграционные API-тесты используют реальные PostgreSQL и Redis. Перед их запуском выполните миграции и задайте `PIXELWAR_INTEGRATION=1`, `DATABASE_URL`, `REDIS_URL` и `SESSION_SECRET`. Скрипт `uv run --project backend python tests/e2e/multireplica.py` проверяет две реплики, Redis Pub/Sub, cooldown, переподключение, конкурентные записи и отказы хранилищ на выделенных тестовых сервисах.

```sh
cd frontend
npm ci
npm run lint
npm run format:check
npm run typecheck
npm test
npm run build
npm run test:e2e
```

## Учебная задача

Исходный код приложения готовит команды к самостоятельной работе с контейнеризацией, сетевой маршрутизацией через Kubernetes Gateway API, конфигурацией, секретами, health checks, миграциями и горизонтальным масштабированием. В этом репозитории намеренно нет контейнерных и оркестрационных конфигураций.
