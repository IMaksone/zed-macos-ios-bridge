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
| 3    | iOS-приложение                                    | 🔶 собрано, подключается в симуляторе; остался прогон на iPhone    |
| 4    | Упаковка: pkg, launchd, QR-pairing                | ⬜                                                                 |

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

| Метод                                                   | Назначение                                                                         |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `GET /health`                                           | liveness (без auth)                                                                |
| `GET /projects`                                         | проекты (bridge-инстансы) с их live-тредами                                        |
| `GET /projects/:id/threads`                             | live + история (`session/list`)                                                    |
| `POST /projects/:id/threads`                            | создать тред с телефона                                                            |
| `GET /threads/:id/messages`                             | кэшированный транскрипт (дедуп по messageId/toolCallId)                            |
| `POST /threads/:id/message`                             | отправить сообщение (`{"text":"..."}`, `wait:true` — ждать конца хода; busy → 409) |
| `POST /threads/:id/cancel`                              | стоп хода                                                                          |
| `GET /permissions` / `POST /permissions/:reqId/respond` | гонка разрешений (`{"optionId":"once"}`)                                           |
| `WS /stream?token=…`                                    | живые события (первое — `daemon/hello` со снапшотом)                               |

```bash
TOKEN=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.env.HOME+"/.zed-opencode-remote/config.json","utf8")).token)')
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8787/projects
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"text":"привет из телефона"}' http://127.0.0.1:8787/threads/<sessId>/message
```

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
Tailscale (поднять демон с `ZOR_HTTP_HOST=0.0.0.0`, в настройках приложения
указать tailnet-адрес мака и токен из `~/.zed-opencode-remote/config.json`).

## Известные ограничения (план §8)

- Новые треды с телефона появляются в Zed через Import Threads, не live.
- `session/load` из прокси на активную в Zed сессию — вне MVP.
- Пуши MVP — ntfy self-hosted; APNs — после MVP.
