# ZedAgent (iOS) — этап 3

SwiftUI-приложение (iOS 17+): проекты → треды → чат; отправка сообщений,
стоп хода, создание тредов, approve/deny разрешений с diff-просмотром;
рендер child-sessions / usage / retry / компакции.

**Зависимости:** URLSession WebSocket, Swift Concurrency. Сеть — Tailscale
(HTTPS/WSS + bearer-токен, QR-pairing). Схема REST/WS API демона — план §5.

Стартуем после завершения этапа 2 (REST/WS API демона).
