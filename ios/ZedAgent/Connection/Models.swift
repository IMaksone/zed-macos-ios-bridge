import Foundation

// MARK: - REST DTOs (mirror packages/daemon/src/api.ts)

struct ProjectsResponse: Codable {
  let projects: [Project]
}

struct Project: Codable, Identifiable, Equatable {
  let id: String
  let cwd: String
  let pid: Int
  let connectedAt: Double
  var sessions: [SessionInfo]?

  var name: String {
    (cwd as NSString).lastPathComponent
  }
}

struct SessionInfo: Codable, Identifiable, Equatable {
  let sessionId: String
  let title: String?
  let cwd: String?
  var status: String
  let origin: String

  var id: String { sessionId }
  var isBusy: Bool { status == "busy" || status == "waiting_permission" }
}

struct ThreadsResponse: Codable {
  struct ProjectRef: Codable {
    let id: String
    let cwd: String
  }

  struct LiveThread: Codable, Identifiable {
    let sessionId: String
    let title: String?
    let cwd: String?
    let status: String
    let origin: String

    var id: String { sessionId }
    var isBusy: Bool { status == "busy" || status == "waiting_permission" }
  }

  struct History: Codable {
    struct Item: Codable, Identifiable {
      let sessionId: String
      let cwd: String?
      let title: String?
      let updatedAt: String?

      var id: String { sessionId }
    }

    let sessions: [Item]
    let nextCursor: String?
  }

  let project: ProjectRef
  let live: [LiveThread]
  let history: History?
  let historyError: String?
}

struct CreateThreadResponse: Codable {
  struct Thread: Codable {
    let sessionId: String
    let cwd: String?
  }

  let thread: Thread
}

struct TranscriptResponse: Codable {
  let sessionId: String
  let title: String?
  let updatedAt: Double
  let status: String
  let items: [TranscriptItem]
  let usage: UsageInfo?
  let commands: [AvailableCommand]?
}

struct UsageInfo: Codable {
  struct Cost: Codable {
    let amount: Double
    let currency: String
  }

  let used: Int?
  let size: Int?
  let cost: Cost?

  var text: String {
    let usedK = used.map { Double($0) / 1000 }
    let sizeM = size.map { Double($0) / 1_000_000 }
    var parts: [String] = []
    if let usedK, let sizeM { parts.append(String(format: "%.1fk / %.0fM токенов", usedK, sizeM)) }
    if let cost, cost.amount > 0 { parts.append(String(format: "$%.4f", cost.amount)) }
    return parts.joined(separator: " · ")
  }
}

struct AvailableCommand: Codable, Identifiable {
  let name: String
  let description: String?
  var id: String { name }
}

// MARK: - Transcript items (mirror packages/daemon/src/transcript.ts)

struct TranscriptItem: Codable, Identifiable, Equatable {
  let kind: String // "message" | "tool_call" | "raw"
  let key: String
  let role: String? // user | agent | thought
  let messageId: String?
  var text: String?
  let toolCallId: String?
  var name: String?
  var title: String?
  var toolKind: String?
  var status: String?
  var locations: [LocationRef]?
  var rawInput: String?
  var rawOutput: String?
  var sessionUpdate: String?
  let update: TranscriptionJSON?

  var id: String { key }

  struct LocationRef: Codable, Equatable {
    let path: String?
  }

  /// A raw JSON value decoded lazily for `raw` items (plan/retry/compaction/…).
  struct TranscriptionJSON: Codable, Equatable {
    let value: String

    init(from decoder: Decoder) throws {
      let container = try decoder.singleValueContainer()
      if let raw = try? container.decode(String.self) {
        value = raw
      } else if let data = try? container.decode(Data.self) {
        value = String(data: data, encoding: .utf8) ?? ""
      } else {
        value = "{}"
      }
    }

    func encode(to encoder: Encoder) throws {
      var container = encoder.singleValueContainer()
      try container.encode(value)
    }
  }
}

struct Transcript {
  var items: [TranscriptItem] = []
  var usage: UsageInfo?
  var status: String = "idle"

  /// Port of the daemon TranscriptCache merge logic (stage 0 findings:
  /// dedup by messageId / toolCallId, chunks concatenate).
  mutating func apply(update: [String: Any]) {
    guard let kind = update["sessionUpdate"] as? String else { return }
    switch kind {
    case "user_message_chunk", "agent_message_chunk", "agent_thought_chunk":
      let messageId = (update["messageId"] as? String) ?? "anon:\(items.count)"
      let key = "m:\(messageId)"
      let chunk = textOf(update["content"])
      if let idx = items.firstIndex(where: { $0.key == key }) {
        items[idx].text = (items[idx].text ?? "") + chunk
      } else {
        let role = kind == "user_message_chunk" ? "user" : kind == "agent_message_chunk" ? "agent" : "thought"
        items.append(
          TranscriptItem(
            kind: "message", key: key, role: role, messageId: messageId, text: chunk, toolCallId: nil,
            name: nil, title: nil, toolKind: nil, status: nil, locations: nil, rawInput: nil,
            rawOutput: nil, sessionUpdate: nil, update: nil))
      }
    case "tool_call", "tool_call_update":
      let toolCallId = (update["toolCallId"] as? String) ?? "anon:\(items.count)"
      let key = "t:\(toolCallId)"
      if let idx = items.firstIndex(where: { $0.key == key }) {
        items[idx].name = update["name"] as? String ?? items[idx].name
        items[idx].title = update["title"] as? String ?? items[idx].title
        items[idx].toolKind = update["kind"] as? String ?? items[idx].toolKind
        items[idx].status = update["status"] as? String ?? items[idx].status
        items[idx].rawOutput = pretty(update["rawOutput"]) ?? items[idx].rawOutput
      } else {
        items.append(
          TranscriptItem(
            kind: "tool_call", key: key, role: nil, messageId: nil, text: nil, toolCallId: toolCallId,
            name: update["name"] as? String, title: update["title"] as? String,
            toolKind: update["kind"] as? String, status: update["status"] as? String,
            locations: nil, rawInput: pretty(update["rawInput"]),
            rawOutput: pretty(update["rawOutput"]), sessionUpdate: nil, update: nil))
      }
    default:
      break // usage/commands/unknown — refreshed from REST at turn end
    }
  }

  private func textOf(_ content: Any?) -> String {
    guard let dict = content as? [String: Any] else { return "" }
    return dict["text"] as? String ?? ""
  }

  private func pretty(_ value: Any?) -> String? {
    guard let value else { return nil }
    if let s = value as? String { return s }
    if JSONSerialization.isValidJSONObject(value),
      let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]),
      let s = String(data: data, encoding: .utf8)
    {
      return s
    }
    return String(describing: value)
  }
}

// MARK: - Permissions

struct PermissionsResponse: Codable {
  let permissions: [PermissionRequest]
}

struct PermissionRequest: Codable, Identifiable, Equatable {
  struct Option: Codable, Identifiable, Equatable {
    let id: String
    let name: String?
  }

  // requestId arrives as string or number — normalize to string id
  let requestIdValue: String
  let bridgeId: String
  let sessionId: String
  let options: [Option]?
  let createdAt: Double

  var id: String { requestIdValue }

  enum CodingKeys: String, CodingKey {
    case requestIdValue = "requestId"
    case bridgeId
    case sessionId
    case options
    case createdAt
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    if let s = try? c.decode(String.self, forKey: .requestIdValue) {
      requestIdValue = s
    } else if let n = try? c.decode(Int.self, forKey: .requestIdValue) {
      requestIdValue = String(n)
    } else {
      requestIdValue = ""
    }
    bridgeId = try c.decode(String.self, forKey: .bridgeId)
    sessionId = try c.decode(String.self, forKey: .sessionId)
    options = try? c.decode([Option].self, forKey: .options)
    createdAt = try c.decode(Double.self, forKey: .createdAt)
  }

  func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(requestIdValue, forKey: .requestIdValue)
    try c.encode(bridgeId, forKey: .bridgeId)
    try c.encode(sessionId, forKey: .sessionId)
    try c.encode(options, forKey: .options)
    try c.encode(createdAt, forKey: .createdAt)
  }
}

// MARK: - Health

struct HealthResponse: Codable {
  let ok: Bool
  let bridges: Int
}
