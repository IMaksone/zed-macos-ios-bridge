import Foundation
import SwiftUI

/// Connection settings persisted between launches.
struct ConnectionSettings: Codable, Equatable {
  var baseURL: String
  var token: String

  var isConfigured: Bool {
    !baseURL.trimmingCharacters(in: .whitespaces).isEmpty && !token.trimmingCharacters(in: .whitespaces).isEmpty
  }

  static let storageKey = "ZedAgent.connection"

  static func load() -> ConnectionSettings {
    if let data = UserDefaults.standard.data(forKey: storageKey),
      let settings = try? JSONDecoder().decode(ConnectionSettings.self, from: data)
    {
      return settings
    }
    return ConnectionSettings(baseURL: "", token: "")
  }

  func save() {
    if let data = try? JSONEncoder().encode(self) {
      UserDefaults.standard.set(data, forKey: Self.storageKey)
    }
  }
}

/// Central store: merges REST snapshots with the live /stream event flow.
@MainActor
final class Store: ObservableObject {
  @Published var settings: ConnectionSettings {
    didSet { if persistsSettings { settings.save() } }
  }
  @Published var connected = false
  @Published var projects: [Project] = []
  @Published var permissions: [PermissionRequest] = []
  @Published var elicitations: [ElicitationRequest] = []
  @Published var lastError: String?

  var api: ApiClient { ApiClient(baseURL: normalizedURL, token: settings.token) }

  private var stream: StreamClient?
  private var updateHandlers: [String: (DaemonEvent) -> Void] = [:]

  /// UI tests inject fixed settings (ios/UITests) and must not touch the
  /// saved ones, so every launch starts from the same state.
  private let persistsSettings = ProcessInfo.processInfo.environment["UITEST_BASE_URL"] == nil

  nonisolated static func launchSettings() -> ConnectionSettings {
    let env = ProcessInfo.processInfo.environment
    if let baseURL = env["UITEST_BASE_URL"] {
      return ConnectionSettings(baseURL: baseURL, token: env["UITEST_TOKEN"] ?? "")
    }
    return .load()
  }

  init(settings: ConnectionSettings = Store.launchSettings()) {
    self.settings = settings
  }

  var normalizedURL: URL {
    var s = settings.baseURL.trimmingCharacters(in: .whitespaces)
    if !s.hasPrefix("http://") && !s.hasPrefix("https://") { s = "http://" + s }
    return URL(string: s) ?? URL(string: "http://127.0.0.1:8787")!
  }

  // MARK: lifecycle

  func connect() {
    guard settings.isConfigured else { return }
    stream?.stop()
    let client = StreamClient(url: api.webSocketURL)
    client.onStateChange = { [weak self] up in
      Task { @MainActor in
        self?.connected = up
        if up { await self?.refreshAll() }
      }
    }
    client.onEvent = { [weak self] event in
      Task { @MainActor in self?.handle(event) }
    }
    stream = client
    client.start()
    Task { await refreshAll() }
  }

  func disconnect() {
    stream?.stop()
    stream = nil
    connected = false
  }

  // MARK: live events

  private func handle(_ event: DaemonEvent) {
    switch event.type {
    case "daemon/hello":
      if let projects = (event.raw["projects"] as? [[String: Any]]) {
        let data = (try? JSONSerialization.data(withJSONObject: projects)) ?? Data()
        self.projects = (try? JSONDecoder().decode([Project].self, from: data)) ?? []
      }
      if let permissions = (event.raw["permissions"] as? [[String: Any]]) {
        let data = (try? JSONSerialization.data(withJSONObject: permissions)) ?? Data()
        self.permissions = (try? JSONDecoder().decode([PermissionRequest].self, from: data)) ?? []
      }
      if let elicitations = (event.raw["elicitations"] as? [[String: Any]]) {
        let data = (try? JSONSerialization.data(withJSONObject: elicitations)) ?? Data()
        self.elicitations = (try? JSONDecoder().decode([ElicitationRequest].self, from: data)) ?? []
      }
    case "elicitation/requested":
      if let data = try? JSONSerialization.data(withJSONObject: event.raw),
        let elicitation = try? JSONDecoder().decode(ElicitationRequest.self, from: data)
      {
        elicitations.removeAll { $0.id == elicitation.id }
        elicitations.append(elicitation)
      }
    case "elicitation/responded":
      if let requestId = event.raw["requestId"] {
        let key = (requestId as? String) ?? String(describing: requestId)
        elicitations.removeAll { $0.id == key }
      }
    case "session/added":
      guard var session = event.session else { return }
      let bridgeId = event.bridgeId ?? ""
      if let pidx = projects.firstIndex(where: { $0.id == bridgeId }) {
        // Merge like the daemon registry does: the added event rarely carries
        // a title (ACP never sends one), so keep the title we already have.
        if session.title == nil,
          let existing = projects[pidx].sessions?.first(where: { $0.sessionId == session.sessionId })
        {
          session.title = existing.title
        }
        let rest = (projects[pidx].sessions ?? []).filter { $0.sessionId != session.sessionId }
        projects[pidx].sessions = rest + [session]
      }
    case "session/status":
      applyStatus(sessionId: event.sessionId ?? "", status: event.raw["status"] as? String ?? "")
    case "permission/requested":
      var dict: [String: Any] = [
        "requestId": event.raw["requestId"] ?? "",
        "bridgeId": event.raw["bridgeId"] ?? "",
        "sessionId": event.raw["sessionId"] ?? "",
        "createdAt": Date().timeIntervalSince1970,
      ]
      if let options = event.raw["options"] { dict["options"] = options }
      if let toolCall = event.raw["toolCall"] { dict["toolCall"] = toolCall }
      if let data = try? JSONSerialization.data(withJSONObject: dict),
        let permission = try? JSONDecoder().decode(PermissionRequest.self, from: data)
      {
        permissions.removeAll { $0.id == permission.id }
        permissions.append(permission)
      }
    case "permission/responded":
      if let requestId = event.raw["requestId"] {
        let key = (requestId as? String) ?? String(describing: requestId)
        permissions.removeAll { $0.id == key }
      }
    case "bridge/hello", "bridge/exit":
      Task { await refreshProjects() }
    default:
      break
    }

    // fan out to open chat views
    if let sessionId = event.sessionId, let handler = updateHandlers[sessionId] {
      handler(event)
    }
    if event.type == "bridge/hello" || event.type == "bridge/exit" {
      for handler in updateHandlers.values { handler(event) }
    }
  }

  private func applyStatus(sessionId: String, status: String) {
    guard !sessionId.isEmpty else { return }
    for pidx in projects.indices {
      if let sidx = projects[pidx].sessions?.firstIndex(where: { $0.sessionId == sessionId }) {
        projects[pidx].sessions?[sidx].status = status
      }
    }
  }

  // MARK: subscriptions for chat views

  func subscribe(sessionId: String, handler: @escaping (DaemonEvent) -> Void) {
    updateHandlers[sessionId] = handler
  }

  func unsubscribe(sessionId: String) {
    updateHandlers.removeValue(forKey: sessionId)
  }

  // MARK: REST

  func refreshAll() async {
    await refreshProjects()
    await refreshPermissions()
    await refreshElicitations()
  }

  func refreshProjects() async {
    do {
      projects = try await api.projects()
      lastError = nil
    } catch {
      lastError = error.localizedDescription
    }
  }

  func refreshPermissions() async {
    do {
      permissions = try await api.permissions()
    } catch {
      // tolerate: WS still pushes fresh ones
    }
  }

  func refreshElicitations() async {
    do {
      elicitations = try await api.elicitations()
    } catch {
      // tolerate: WS still pushes fresh ones
    }
  }

  func respondElicitation(_ elicitation: ElicitationRequest, action: String, content: [String: Any]? = nil) async {
    do {
      try await api.respondElicitation(requestId: elicitation.id, action: action, content: content)
      elicitations.removeAll { $0.id == elicitation.id }
    } catch {
      lastError = error.localizedDescription
      await refreshElicitations()
    }
  }

  func respond(_ permission: PermissionRequest, optionId: String) async {
    do {
      try await api.respond(requestId: permission.id, optionId: optionId)
      permissions.removeAll { $0.id == permission.id }
    } catch {
      lastError = error.localizedDescription
      await refreshPermissions()
    }
  }

  // MARK: pairing (zedagent://pair?host=...&token=...)

  func handlePairingURL(_ url: URL) {
    guard url.scheme == "zedagent", url.host == "pair" else { return }
    let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
    let host = comps?.queryItems?.first(where: { $0.name == "host" })?.value
    let token = comps?.queryItems?.first(where: { $0.name == "token" })?.value
    guard let host, !host.isEmpty, let token, !token.isEmpty else {
      lastError = "Некорректная ссылка пейринга"
      return
    }
    settings = ConnectionSettings(baseURL: host, token: token)
    lastError = nil
    connect()
  }
}
