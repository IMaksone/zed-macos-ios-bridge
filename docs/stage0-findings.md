# Находки этапа 0: разведка реального ACP-трафика

Дата: 2026-10-30. Источник: `scripts/probe-agent.mjs` через `packages/bridge/dist/bin/acp-log.js`
против реального `opencode acp` (v2). Логи: nd-JSON, строки `{t, dir, msg}`.

## Подтверждено (план §2 — верно)

- Транспорт: nd-JSON поверх stdio, JSON-RPC 2.0, `protocolVersion: 1`.
- Агент завершается при закрытии stdin (прокси корректно проксирует EOF, exit code 0).
- `session/list` возвращает `{sessions: [{sessionId, cwd, title, updatedAt}], nextCursor}` —
  пагинация через `nextCursor` подтверждена.

## Реальные capabilities агента (`initialize` → result)

```json
{
  "protocolVersion": 1,
  "agentCapabilities": {
    "loadSession": true,
    "mcpCapabilities": { "http": true, "sse": false },
    "promptCapabilities": { "embeddedContext": true, "image": true },
    "sessionCapabilities": {
      "additionalDirectories": {},
      "close": {},
      "delete": {},
      "fork": {},
      "list": {},
      "resume": {}
    },
    "_meta": { "opencode/child-session-updates": true }
  },
  "authMethods": [{ "description": "Run `opencode auth login` …" }]
}
```

Новое против плана: `mcpCapabilities` (http=true, sse=false), `promptCapabilities`
(embeddedContext, image) и `_meta["opencode/child-session-updates"]` — видимо,
флаг «стримить ли апдейты дочерних сессий»; учесть при рендерере транскрипта.

## ⚠️ `session/new` требует `mcpServers` (важно для инъекций)

Без `mcpServers` агент отвечает ошибкой:

```json
{
  "code": -32602,
  "message": "Invalid params",
  "data": { "mcpServers": { "_errors": ["Required value is missing"] } }
}
```

С `"mcpServers": {}` — успех. Инъекция `cmd/session/new` в прокси всегда
подставляет `mcpServers` (последние от Zed, иначе `{}`).

## `session/new` → result несёт configOptions (v2)

```json
{ "sessionId": "ses_…", "configOptions": [ { "id": "model", "name": "Model",
  "category": "model", "type": "select", "currentValue": "…", "options": [...] } ] }
```

Это данные для селекторов модель/агент — на телефоне рендерить отсюда
(в ACP-канале это же приходит как `config_option_update`).

## Форма `session/update` (v2-дискриминатор)

Апдейты различаются полем `update.sessionUpdate`:

```json
{"method":"session/update","params":{"sessionId":"ses_…","update":{
  "sessionUpdate":"available_commands_update",
  "availableCommands":[{"name":"init",...},{"name":"review",...},{"name":"compact",...}]}}}
```

Значения, замеченные в дикой природе: `available_commands_update`; из доков
v2 также: текст/чанки, tool_call (статусы), plan, usage_update,
retry-статусы, компакция. Транскрипт-рендерер (телефон) строится по
дискриминатору `sessionUpdate`.

## Осталось снять в реальной сессии Zed (`use-log`)

- capabilities Зеда в `initialize` (есть ли `elicitation.form`, terminal, auth).
- Форма `session/request_permission` с diff-контентом + реальные optionId.
- Поведение при переоткрытии треда (`session/load`).
- `session/prompt`/`session/cancel` в живой сессии, `_meta["opencode/child-session"]`.
- Сколько процессов `opencode acp` поднимает Zed на воркспейсы (process-модель).

---

# Этап 0 завершён: реальная сессия Zed (2026-10-30, 18:44)

Лог: `~/.zed-opencode-remote/logs/log-2026-10-30T15-44-02-086Z-79643.ndjson`
(570 строк; Zed 1.26.2 + OpenCode 2.1.4; сессия включала `session/load` нашего
же чата и живой ход через прокси).

## Capabilities Зеда — риск §10 снят

```json
{
  "fs": { "readTextFile": true, "writeTextFile": true },
  "terminal": true,
  "session": { "compaction": {}, "configOptions": { "boolean": {} }, "notices": {} },
  "auth": { "terminal": true },
  "elicitation": { "form": {}, "url": {} },
  "_meta": { "terminal_output": true, "terminal-auth": true }
}
```

**Zed рекламирует `elicitation.form` и `elicitation.url`** → вопросы агента
можно маршрутировать на телефон (v2, план §11).

## Элицитация вместо permissions (важно!)

В этой сессии агент «запроси доступ» через **`elicitation/create`** (форма),
а не `session/request_permission`:

```json
{
  "mode": "form",
  "sessionId": "…",
  "toolCallId": "call_…",
  "message": "Questions",
  "requestedSchema": {
    "type": "object",
    "properties": {
      "q0": {
        "type": "string",
        "title": "Доступ к файлам",
        "oneOf": [{ "const": "…", "title": "…", "description": "…" }]
      }
    }
  }
}
```

Ответ Zed: `{ "action": "accept", "content": { "q0": "…", "q1": "…" } }`.

Следствия:

- `elicitation/create` имеет тот же JSON-RPC контракт «ровно один ответ» →
  **брокер гонки (permbroker) переиспользуется для элицитаций** в v2.
- `session/request_permission` с diff-контентом не возник (не было write/execute
  инструментов) — добрать в coding-сессии на этапе 2.

## Фактические методы Zed → агент (z2a)

| Метод                       | Наблюдения                                                                                                             |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `initialize`                | capabilities выше; `clientInfo: zed 1.26.2`                                                                            |
| `session/new`               | `{cwd, mcpServers: []}` — **Zed всегда шлёт mcpServers** (пустой массив)                                               |
| `session/load`              | `{mcpServers: [], cwd, sessionId}` — reopen треда                                                                      |
| `session/prompt`            | `{sessionId, prompt:[{type:"text",text}]}`                                                                             |
| `session/set_config_option` | `{sessionId, configId, value}` — реальными были `model`, `effort`, `mode` (id из `configOptions` ответа `session/new`) |
| `initialized`               | notification                                                                                                           |

## `session/load` → полный replay транскрипта

После `session/load` агент переигрывает **весь транскрипт** потоком
`session/update` (~600 notification'ов: user_message_chunk,
agent_thought_chunk, tool_call/tool_call_update, agent_message_chunk).
Для кэша транскриптов демона: **дедуп по `messageId`/`toolCallId` обязателен**
(replay vs live), иначе задвоение.

## Словарь `sessionUpdate` (гистограмма реальной сессии)

| sessionUpdate               | Поля                                                                                             | Счёт                                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `agent_thought_chunk`       | `messageId` (суффикс `:reasoning:N`), `content{text}`                                            | 214                                                                                             |
| `tool_call_update`          | `toolCallId`, `status: in_progress                                                               | completed`, `locations[{path}]`, `content[{type:"content",content:{type:"text"}}]`, `rawOutput` | 162 |
| `tool_call`                 | `toolCallId`, `name`, `title`, `kind` (напр. `read`), `status: pending`, `locations`, `rawInput` | 149                                                                                             |
| `agent_message_chunk`       | `messageId`, `content{text}`                                                                     | 132                                                                                             |
| `usage_update`              | `used`, `size`, `cost{amount,currency}`                                                          | 3                                                                                               |
| `user_message_chunk`        | `messageId`, `content{text}`                                                                     | 2                                                                                               |
| `available_commands_update` | `availableCommands[{name,description}]`                                                          | 2                                                                                               |

Не возникли в этой сессии (ожидаются в coding-потоках): `plan`, retry-статусы,
компакция, `session/request_permission`.

## Ответ на `session/prompt`

```json
{
  "stopReason": "end_turn",
  "usage": {
    "inputTokens": 463,
    "outputTokens": 9,
    "totalTokens": 5067,
    "thoughtTokens": 51,
    "cachedReadTokens": 4544
  },
  "_meta": {}
}
```

→ на телефоне: статус хода + расход токенов.

## Process-модель

Один log-файл = один процесс `opencode acp` на окно Zed (один воркспейс).
Несколько воркспейсов → ожидаемо по процессу на каждый (прокси прозрачен,
не критично; подтвердить при случае).

## Выводы для кода (внесены)

- `RELAYED_METHODS` += `session/set_config_option`, `elicitation/create`.
- `cmd/session/new` всегда шлёт `mcpServers` (ранее найдено) — Zed шлёт `[]`.
- Элицитации: v2-фича, брокер гонки переиспользуется (план §11).
- Кэш транскрипта: дедуп по `messageId`/`toolCallId` (replay после `session/load`).
