import Foundation

/// One event from the daemon /stream (dict-based; routed by `type`).
struct DaemonEvent {
  let raw: [String: Any]

  var type: String { raw["type"] as? String ?? "" }
  var sessionId: String? { raw["sessionId"] as? String }
  var bridgeId: String? { raw["bridgeId"] as? String }

  var session: SessionInfo? {
    guard let s = raw["session"] as? [String: Any] else { return nil }
    return try? JSONDecoder().decode(SessionInfo.self, from: JSONSerialization.data(withJSONObject: s))
  }

  var update: [String: Any]? {
    raw["update"] as? [String: Any]
  }

  /// Subagent marker of session/update (child session that produced it).
  var childTag: SubagentTag? {
    let id = raw["childSessionId"] as? String
    guard id != nil
      || raw["childTitle"] != nil
      || raw["childDepth"] != nil
      || raw["childAgent"] != nil
    else { return nil }
    let depth = raw["childDepth"] as? Int
    return SubagentTag(
      sessionId: id,
      title: raw["childTitle"] as? String,
      agent: raw["childAgent"] as? String,
      depth: depth)
  }
}

/// WS /stream client with auto-reconnect (2s → 30s backoff) and ping keepalive.
final class StreamClient: NSObject, URLSessionWebSocketDelegate {
  var onEvent: ((DaemonEvent) -> Void)?
  var onStateChange: ((Bool) -> Void)?

  private var task: URLSessionWebSocketTask?
  private var session: URLSession!
  private var url: URL
  private var reconnectTimer: Timer?
  private var backoff: TimeInterval = 2
  private var stopped = false
  private var pingTimer: Timer?

  init(url: URL) {
    self.url = url
    super.init()
    self.session = URLSession(configuration: .default, delegate: self, delegateQueue: nil)
  }

  func start() {
    stopped = false
    connect()
  }

  func stop() {
    stopped = true
    task?.cancel(with: .goingAway, reason: nil)
    reconnectTimer?.invalidate()
    pingTimer?.invalidate()
    onStateChange?(false)
  }

  private func connect() {
    let task = session.webSocketTask(with: url)
    self.task = task
    task.resume()
    receive()
  }

  private func receive() {
    task?.receive { [weak self] result in
      guard let self else { return }
      switch result {
      case .failure:
        self.handleDisconnect()
      case .success(let message):
        switch message {
        case .string(let text):
          self.emit(text: text)
        case .data(let data):
          if let text = String(data: data, encoding: .utf8) { self.emit(text: text) }
        @unknown default:
          break
        }
        self.receive()
      }
    }
  }

  private func emit(text: String) {
    guard let data = text.data(using: .utf8),
      let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return }
    onEvent?(DaemonEvent(raw: raw))
  }

  private func handleDisconnect() {
    guard !stopped else { return }
    DispatchQueue.main.async { [weak self] in
      guard let self, !self.stopped else { return }
      self.onStateChange?(false)
      self.pingTimer?.invalidate()
      self.reconnectTimer?.invalidate()
      self.reconnectTimer = Timer.scheduledTimer(withTimeInterval: self.backoff, repeats: false) { [weak self] _ in
        self?.connect()
      }
      self.backoff = min(self.backoff * 1.7, 30)
    }
  }

  // MARK: URLSessionWebSocketDelegate

  func urlSession(_: URLSession, webSocketTask _: URLSessionWebSocketTask, didOpenWithProtocol _: String?) {
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.backoff = 2
      self.onStateChange?(true)
      self.pingTimer?.invalidate()
      self.pingTimer = Timer.scheduledTimer(withTimeInterval: 20, repeats: true) { [weak self] _ in
        self?.task?.sendPing { error in
          if error != nil { self?.handleDisconnect() }
        }
      }
    }
  }

  func urlSession(_: URLSession, task _: URLSessionTask, didCompleteWithError error: Error?) {
    if error != nil { handleDisconnect() }
  }
}
