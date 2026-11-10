# zed-macos-ios-bridge

Удалённое управление OpenCode-чатами внутри стокового Zed (ACP) с полной
live-синхронизацией: macOS-утилита (TypeScript) + нативное iOS-приложение (SwiftUI).

**Полный план: [`../zed-opencode-remote-plan.md`](../zed-opencode-remote-plan.md)**

```
Zed UI ◀──▶ [bridge: tee + inject] ◀──▶ opencode acp (ACP v1, nd-JSON, stdio)
                  │
                  ▼ Unix socket
               daemon (HTTP/WSS) ◀── Tailscale ──▶ iPhone (SwiftUI)
```

## Статус по этапам (план §9)

| Этап | Что                                               | Статус                                                             |
| ---- | ------------------------------------------------- | ------------------------------------------------------------------ |
| 0    | Разведка трафика: логгер-прокси + probe           | ✅ [docs/stage0-findings.md](docs/stage0-findings.md)              |
| 1    | Прозрачный прокси: tee, реестр, статусы busy/idle | ✅ `acp-proxy`, покрыто тестами incl. e2e                          |
| 2    | Daemon: REST/WS, инъекции, гонка разрешений, ntfy | ✅ принят вживую: тред с «телефона», live-транскрипт, смена модели |
| 3    | iOS-приложение                                    | ✅ ZedAgent собран, live-проверен в симуляторе против демона       |
| 4    | Упаковка: bundles, launchd, QR-pairing, TLS       | ✅ esbuild-бандлы, launchd-агент, `zedagent://` QR, HTTPS/WSS      |

## Устройство

```
packages/
├── shared/   # типы ACP wire-протокола + схема событий bridge→daemon + пути
├── bridge/   # acp-proxy (прозрачный прокси) и acp-log (логгер этапа 0)
│   ├── src/rpc.ts        # nd-JSON framing, JSON-RPC parse/serialize, id-аллокатор
│   ├── src/pipe.ts       # spawn + байт-прозрачный пайп с line-tap/фильтром
│   ├── src/observe.ts    # статусная машина сессий (idle/busy/waiting_permission)
│   ├── src/inject.ts     # инъекции с приватным id-пространством + гашение ответов
│   ├── src/permbroker.ts # гонка разрешений (первый ответ выигрывает)
│   ├── src/link.ts       # подключение к daemon (unix socket, reconnect)
│   └── src/proxy.ts      # композиция всего выше
└── daemon/   # реестр bridge-инстансов + dev-сервер (REST/WS — этап 2)
scripts/
├── setup.sh          # install / use-log / use-proxy / daemon / revert / status
├── zed-config.mjs    # правка agent_servers.OpenCode (с бэкапом) + врапперы
└── probe-agent.mjs   # прогон агента без Zed (этап 0)
ios/                  # SwiftUI-приложение (этап 3)
```

События bridge → daemon и команды daemon → bridge: `packages/shared/src/events.ts`.

## Быстрый старт (этап 0: снять реальный трафик)

```bash
./scripts/setup.sh            # pnpm install + build + врапперы ~/.local/bin/acp-*
./scripts/setup.sh use-log    # Zed → acp-log (бэкап настроек создаётся автоматически)
```

1. В Zed откройте агент-панель с OpenCode и прогоните реальную сессию:
   сообщение, tool call, разрешение прав.
2. Логи: `~/.zed-opencode-remote/logs/*.ndjson` — каждая строка
   `{"t":..., "dir":"z2a|a2z|stderr|meta", "msg":...}`.
3. Сверьте с `dev: open acp logs` в Zed (наш stderr дублируется туда).
4. Зафиксируйте capabilities Zed в `initialize` и фактические имена методов
   (п.4 §12 плана).
5. `./scripts/setup.sh revert` — вернуть стоковый `opencode acp`.

Прогон агента без Zed (быстрая проверка протокола):

```bash
node scripts/probe-agent.mjs --cwd "$PWD"
node scripts/probe-agent.mjs --prompt "что угодно"   # реальный ход агента
```

## Этапы 1–2: прозрачный прокси + daemon (REST/WS)

```bash
./scripts/setup.sh use-proxy            # Zed → acp-proxy
./scripts/setup.sh daemon               # интерактивно (TTY): REPL для команд
# или в фоне:
nohup node packages/daemon/dist/src/main.js >> ~/.zed-opencode-remote/daemon.log 2>&1 &
```

Daemon (по умолчанию `127.0.0.1:8787`, токен в `~/.zed-opencode-remote/config.json`):

| Метод                                                     | Назначение                                                                             |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `GET /health`                                             | liveness (без auth)                                                                    |
| `GET /projects`                                           | проекты (bridge-инстансы) с их live-тредами                                            |
| `GET /projects/:id/threads`                               | live + история (`session/list`)                                                        |
| `POST /projects/:id/threads`                              | создать тред с телефона (`{"config":{"model":"…","effort":"…","mode":"…"}}`)           |
| `GET /threads/:id/messages`                               | кэшированный транскрипт (дедуп по messageId/toolCallId)                                |
| `GET /projects/:id/config`                                | конфиг проекта: options живой сессии + дефолты/избранное Zed (лист создания треда)     |
| `GET /threads/:id/config`                                 | configOptions сессии (model/effort/mode) + избранное из настроек Zed                   |
| `POST /threads/:id/config`                                | сменить опцию (`{"configId":"model","value":"…"}`), ответ несёт свежие options         |
| `POST /threads/:id/message`                               | сообщение: `{"text":"…"}` или `{"prompt":[{type:"text"\|"image"\|"resource_link"}]}`   |
| `POST /threads/:id/cancel`                                | стоп хода                                                                              |
| `POST /files?name=…`                                      | загрузить файл на мак (binary body, ≤25МБ) → `file://` для `resource_link`             |
| `GET /permissions` / `POST /permissions/:reqId/respond`   | гонка разрешений (`{"optionId":"once"}`)                                               |
| `GET /elicitations` / `POST /elicitations/:reqId/respond` | вопросы агента (`elicitation/create`): `{"action":"accept","content":{…}}` / `decline` |
| `WS /stream?token=…`                                      | живые события (первое — `daemon/hello` со снапшотом)                                   |

```bash
TOKEN=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.env.HOME+"/.zed-opencode-remote/config.json","utf8")).token)')
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8787/projects
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"text":"привет из телефона"}' http://127.0.0.1:8787/threads/<sessId>/message
```

### Селекторы модель / размышления / агент

`session/new|load|set_config_option` несут `configOptions` (id `model` / `effort` /
`mode`) — мост собирает их целиком и шлёт демону (`session/config`), телефон
рендерит селекторы в тулбаре чата. Список моделей фильтруется по ⭐-избранному
из `~/.config/zed/settings.json`
(`agent_servers.OpenCode.favorite_config_option_values.model`; пока избранного
нет — показывается весь список). Тред, созданный с телефона, стартует с
указанным конфигом (значения телефона > последняя конфигурация Zed > дефолт
агента).

### Вложения

- **Фото** — инлайн ACP `ImageContent` (base64, телефон даунскейлит до ~2048px
  JPEG): `{"prompt":[{"type":"text","text":"…"},{"type":"image","data":"…","mimeType":"image/jpeg"}]}`.
- **Файлы** — сначала `POST /files` (демон кладёт в `~/.zed-opencode-remote/uploads/`,
  чистка старше 7 дней), затем `{"type":"resource_link","uri":"file://…","name":"…"}` —
  агент читает файл сам (`promptCapabilities.embeddedContext`).

### Видимость тредов с телефона в Zed

Стоковый Zed показывает в списке чатов только свою локальную БД. Тред,
созданный с телефона, появляется в Zed через панель агента → **Import Threads**
(Zed сам вызывает `session/list` и импортирует; проверено по исходникам
zed v1.26.2). В приложении такие треды помечены 📱.

Пуши (ntfy, self-hosted): `ZOR_NTFY_URL=https://ntfy.example.com` (+ `ZOR_NTFY_TOPIC`) —
приходят «Требуется разрешение» и «Ход завершён».

Env демона: `ZOR_SOCK`, `ZOR_HTTP_HOST`, `ZOR_HTTP_PORT`, `ZOR_TOKEN`,
`ZOR_NTFY_URL`, `ZOR_NTFY_TOPIC`, `ZOR_NO_AUTH=1` (dev).

## Разработка

```bash
pnpm install
pnpm build     # tsc для всех пакетов
pnpm test      # юнит + e2e (mock-агент + фейковый daemon через unix socket)
```

Env-переопределения: `ZOR_STATE_DIR` (по умолчанию `~/.zed-opencode-remote`),
`ZOR_SOCK`, `ZOR_LOG_DIR`, `ZOR_OPENCODE_BIN`.

## Этап 3: iOS-приложение (ZedAgent)

SwiftUI (iOS 17+), без сторонних зависимостей: проекты → треды → чат, композер,
«Стоп», баннер разрешений, рендер thought/tool/usage, WS live-обновления с
реконнектом. Подробнее — [ios/README.md](ios/README.md).

```bash
cd ios && xcodegen generate && open ZedAgent.xcodeproj   # Cmd+R
```

Симулятор ходит на `http://127.0.0.1:8787` напрямую; физический iPhone — через
Tailscale по `https://<mac>.<tailnet>.ts.net:8787` (см. раздел
«Удалённый доступ через интернет») и QR-пейринг `./scripts/setup.sh qr --host=…`
(камера телефона откроет приложение с готовыми настройками через схему `zedagent://`).

## Этап 4: упаковка (bundles, launchd, QR, TLS)

**Установка одним скриптом** (после `git clone` на маке с node+pnpm):

```bash
./scripts/setup.sh install          # deps + build + esbuild-бандлы + врапперы
./scripts/setup.sh use-proxy        # Zed → acp-proxy
./scripts/setup.sh daemon-install   # демон как launchd-агент: автозапуск, KeepAlive
./scripts/setup.sh qr               # QR для телефона (или brew install qrencode)
```

- **Бандлы** (`pnpm bundle` → `bundles/*.js`): node_modules вшиты, на рантайме
  нужен только node; врапперы `~/.local/bin/acp-*` и launchd указывают на бандлы.
- **launchd**: `com.imaksone.zed-opencode-remote` — RunAtLoad + KeepAlive, логи в
  `~/.zed-opencode-remote/daemon.log` (`daemon-uninstall` — убрать).
- **QR-pairing**: `zedagent://pair?host=…&token=…` — камера iPhone открывает
  приложение с готовыми настройками (URL-схема зарегистрирована в приложении).
- **HTTPS/WSS**: положить сертификаты (например, `tailscale cert`) и указать в
  `config.json` поля `tlsCert`/`tlsKey` (или env `ZOR_TLS_CERT`/`ZOR_TLS_KEY`);
  телефон подключается по `https://<mac>.<tailnet>.ts.net:8787`. Альтернатива
  без правок демона — `tailscale serve --bg https / http://127.0.0.1:8787`.
- **Bruteforce-защита**: 10 неудачных авторизаций с одного IP за 60 c → HTTP 429
  на 5 минут (env `ZOR_AUTH_FAIL_LIMIT`, `ZOR_AUTH_BLOCK_SEC`). Покрывает и
  HTTP-роуты, и WS-апгрейд.
- **Ротация токена**: `./scripts/setup.sh rotate-token` — новый токен в
  `config.json` + напоминание перезапустить демон и перепаять iPhone.

## Удалённый доступ через интернет (Tailscale)

Модель безопасности: **порт демона не публикуется** — он достижим только
устройствами из приватного tailnet (WireGuard), поверх — TLS и bearer-токен.
Подключаться строго по DNS-имени `ts.net`, не по IP (сертификат выписан на имя).

1. **Tailscale**: на Mac — CLI-вариант (`brew install tailscale && sudo brew
   services start tailscale && tailscale up`), на iPhone — приложение из App
   Store, тот же аккаунт. В админке включить **MagicDNS** и отключить key
   expiry для обоих устройств. Вариант из Mac App Store не подходит — нет CLI
   для `tailscale cert`.
2. **Сертификат**: `tailscale cert <mac>.<tailnet>.ts.net` → файлы `.crt`/`.key`
   положить в `~/.zed-opencode-remote/certs/` (`chmod 600 *.key`). Продление
   (~90 дней): `ZOR_TS_HOSTNAME=<mac>.<tailnet>.ts.net ./scripts/renew-cert.sh`
   (можно повесить на launchd/cron с недельным интервалом).
3. **Привязка демона к tailnet-IP**: `httpHost` в `config.json` → `tailscale
   ip -4` (адрес 100.x.y.z, **не** `0.0.0.0` — так демон недостижим из LAN и
   интернета вообще), затем `launchctl kickstart -k
   gui/$(id -u)/com.imaksone.zed-opencode-remote`.
4. **ACL** (если в tailnet есть другие устройства/пользователи): grant
   `tag:phone → tag:mac tcp/8787` в админке; для однопользовательского tailnet
   достаточно шага 3.
5. **QR-пейринг**: `./scripts/setup.sh qr --host=https://<mac>.<tailnet>.ts.net:8787`.
6. **Проверка**: Safari на iPhone (с включённым Tailscale) —
   `https://<mac>.<tailnet>.ts.net:8787/health` без предупреждений о сертификате.

ntfy поверх интернета: при использовании публичного `ntfy.sh` задайте случайный
`ZOR_NTFY_TOPIC` — топик по умолчанию угадываем, и пуши сможет читать любой
подписавшийся.

## Известные ограничения (план §8)

- Новые треды с телефона появляются в Zed через Import Threads, не live.
- `session/load` из прокси на активную в Zed сессию — вне MVP.
- Пуши MVP — ntfy self-hosted; APNs — после MVP.
