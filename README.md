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

| Этап | Что                                               | Статус                                                                                                                                                                            |
| ---- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Разведка трафика: логгер-прокси + probe           | 🔶 ядро готово (`acp-log`, `scripts/probe-agent.mjs`), реальные ответы агента сняты ([docs/stage0-findings.md](docs/stage0-findings.md)); осталась сессия в самом Zed (`use-log`) |
| 1    | Прозрачный прокси: tee, реестр, статусы busy/idle | ✅ `acp-proxy` + dev-daemon, покрыто тестами incl. e2e                                                                                                                            |
| 2    | Daemon: REST/WS, инъекции, гонка разрешений, ntfy | 🔶 ядро готово: registry, bridge↔daemon протокол, инъекции, гонка разрешений; REST/WS — дальше                                                                                    |
| 3    | iOS-приложение                                    | ⬜                                                                                                                                                                                |
| 4    | Упаковка: pkg, launchd, QR-pairing                | ⬜                                                                                                                                                                                |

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

## Этап 1: прозрачный прокси + dev-daemon

```bash
./scripts/setup.sh use-proxy
./scripts/setup.sh daemon        # в другом терминале; поток событий + ручные команды
```

В dev-daemon можно отправлять команды в bridge:

```
ping
{"cmd":{"type":"cmd/prompt","id":"c1","sessionId":"<sessId>","prompt":[{"type":"text","text":"привет из телефона"}]}}
{"cmd":{"type":"cmd/session/new","id":"c2"}}
{"cmd":{"type":"cmd/session/list","id":"c3","cwd":"/path/to/project"}}
{"cmd":{"type":"cmd/permission/respond","id":"c4","requestId":"<permId>","update":{"outcome":{"outcome":"selected","optionId":"once"}}}}
```

Ответы приходят как события `cmd/result`. Инъекции `session/prompt` видны в UI
Zed live (агент стримит `session/update` в общий канал); ответ на инъекцию
гасится — Zed не видит чужих id.

## Разработка

```bash
pnpm install
pnpm build     # tsc для всех пакетов
pnpm test      # юнит + e2e (mock-агент + фейковый daemon через unix socket)
```

Env-переопределения: `ZOR_STATE_DIR` (по умолчанию `~/.zed-opencode-remote`),
`ZOR_SOCK`, `ZOR_LOG_DIR`, `ZOR_OPENCODE_BIN`.

## Известные ограничения (план §8)

- Новые треды с телефона появляются в Zed через Import Threads, не live.
- `session/load` из прокси на активную в Zed сессию — вне MVP.
- Пуши MVP — ntfy self-hosted; APNs — после MVP.
