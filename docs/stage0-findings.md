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
