# ZedAgent (iOS)

SwiftUI-приложение (iOS 17+): проекты → треды → чат поверх REST/WS API демона.

## Что умеет (этап 3)

- **Проекты** — мосты (= воркспейсы Zed) со счётчиком занятых тредов; зелёная/красная точка — состояние WS.
- **Треды** — активные (live, статусы «занят/ждёт разрешения/свободен») + история (`session/list`); создание треда кнопкой `+` (инъекция `session/new`).
- **Чат** — транскрипт v2: сообщения, мысли (thought), tool calls со статусами и путями, usage-футер; композер, «Стоп» на время хода; live-доставку через WS (`session/update` мерджится локально по `messageId`/`toolCallId`, в конце хода — авторитетный рефетч).
- **Разрешения** — баннер с опциями прямо в чате + секция на главном экране; гонка безопасна (брокер на стороне моста).
- **Настройки** — адрес демона + токен, проверка соединения (`/health`).

## Разработка

```bash
brew install xcodegen          # если ещё нет
cd ios && xcodegen generate    # регенерация ZedAgent.xcodeproj после правки project.yml
open ZedAgent.xcodeproj        # далее Cmd+R (симулятор или устройство)
```

CLI-сборка без Xcode GUI:

```bash
xcodebuild -project ZedAgent.xcodeproj -scheme ZedAgent \
  -destination 'platform=iOS Simulator,name=iPhone 16 Pro' build
```

## Подключение к демону

- Симулятор: `http://127.0.0.1:8787` работает из коробки (общий loopback хоста).
- Физический iPhone: демон должен слушать интерфейс tailnet/LAN
  (`ZOR_HTTP_HOST=0.0.0.0 pnpm --filter @zor/daemon start`) и в настройках
  приложения указывается Tailscale-имя/адрес мака. Токен — из
  `~/.zed-opencode-remote/config.json`.

  ⚠️ HTTP без TLS сейчас разрешён через NSAppTransportSecurity (dev). На этапе 4
  переедем на Tailscale-сертификаты (https/wss) и запретим произвольный трафик.

## Структура

```
ZedAgent/
├── ZedAgentApp.swift            # точка входа (настройки ↔ проекты)
├── Connection/
│   ├── Models.swift             # DTO под REST + мердж транскрипта (порт daemon-логики)
│   ├── ApiClient.swift          # REST (bearer)
│   ├── StreamClient.swift       # WS /stream: reconnect 2s→30s, ping 20s
│   └── Store.swift              # @MainActor стор: REST-снапшоты + live-события
├── Threads/                     # ProjectsView, ThreadListView
├── Chat/                        # ChatView (баннер разрешений, композер), TranscriptItemView
└── Settings/SettingsView.swift  # адрес + токен + проверка
```
