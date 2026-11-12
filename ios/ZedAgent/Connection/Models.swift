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
  var title: String?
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

struct UsageInfo: Codable, Equatable {
  struct Cost: Codable, Equatable {
    let amount: Double
    let currency: String
  }

  let used: Int?
  let size: Int?
  let cost: Cost?

  init(used: Int? = nil, size: Int? = nil, cost: Cost? = nil) {
    self.used = used
    self.size = size
    self.cost = cost
  }

  /// Live `usage_update` payload (session/update) → UsageInfo.
  init?(dict: [String: Any]) {
    let used = dict["used"] as? Int
    let size = dict["size"] as? Int
    guard used != nil || size != nil else { return nil }
    var cost: Cost?
    if let c = dict["cost"] as? [String: Any], let amount = c["amount"] as? Double {
      cost = Cost(amount: amount, currency: c["currency"] as? String ?? "USD")
    }
    self.init(used: used, size: size, cost: cost)
  }

  var text: String {
    let usedK = used.map { Double($0) / 1000 }
    let sizeM = size.map { Double($0) / 1_000_000 }
    var parts: [String] = []
    if let usedK, let sizeM { parts.append(String(format: "%.1fk / %.0fM токенов", usedK, sizeM)) }
    if let cost, cost.amount > 0 { parts.append(String(format: "$%.4f", cost.amount)) }
    return parts.joined(separator: " · ")
  }

  /// Context fill ratio 0…1 (nil when the window size is unknown).
  var fill: Double? {
    guard let size, size > 0, let used else { return nil }
    return min(1, Double(used) / Double(size))
  }
}

struct AvailableCommand: Codable, Identifiable {
  let name: String
  let description: String?
  var id: String { name }
}

// MARK: - Transcript items (mirror packages/daemon/src/transcript.ts)

/// Subagent marker: the item was produced by a child (task tool) session.
struct SubagentTag: Codable, Equatable {
  var sessionId: String?
  var title: String?
  var agent: String?
  var depth: Int?

  /// Badge text: task title when known, else the agent name, else "субагент".
  var label: String {
    if let title, !title.isEmpty { return title }
    if let agent, !agent.isEmpty { return agent }
    return "субагент"
  }
}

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
  var update: String?
  var images: [TranscriptImage]?
  var subagent: SubagentTag?

  var id: String { key }

  struct LocationRef: Codable, Equatable {
    let path: String?
  }

  /// Image attached to a message (ACP `ImageContent`: base64 + mimeType).
  struct TranscriptImage: Codable, Equatable {
    let data: String
    let mimeType: String
  }

  enum CodingKeys: String, CodingKey {
    case kind, key, role, messageId, text, toolCallId, name, title, toolKind
    case status, locations, rawInput, rawOutput, sessionUpdate, update, images, subagent
  }

  init(
    kind: String,
    key: String,
    role: String? = nil,
    messageId: String? = nil,
    text: String? = nil,
    toolCallId: String? = nil,
    name: String? = nil,
    title: String? = nil,
    toolKind: String? = nil,
    status: String? = nil,
    locations: [LocationRef]? = nil,
    rawInput: String? = nil,
    rawOutput: String? = nil,
    sessionUpdate: String? = nil,
    update: String? = nil,
    images: [TranscriptImage]? = nil,
    subagent: SubagentTag? = nil
  ) {
    self.kind = kind
    self.key = key
    self.role = role
    self.messageId = messageId
    self.text = text
    self.toolCallId = toolCallId
    self.name = name
    self.title = title
    self.toolKind = toolKind
    self.status = status
    self.locations = locations
    self.rawInput = rawInput
    self.rawOutput = rawOutput
    self.sessionUpdate = sessionUpdate
    self.update = update
    self.images = images
    self.subagent = subagent
  }

  /// The daemon sends `rawInput`/`rawOutput`/`update` as arbitrary JSON
  /// (objects, arrays, strings) — decode anything into a display string.
  /// Regression fix: a tool_call with an object `rawInput` used to fail the
  /// whole transcript response decode → "empty" history chats.
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    func lenient(_ key: CodingKeys) -> String? {
      guard let v = try? c.decode(LenientJSON.self, forKey: key) else { return nil }
      return v.text
    }
    kind = try c.decode(String.self, forKey: .kind)
    key = try c.decode(String.self, forKey: .key)
    role = try? c.decode(String.self, forKey: .role)
    messageId = try? c.decode(String.self, forKey: .messageId)
    text = try? c.decode(String.self, forKey: .text)
    toolCallId = try? c.decode(String.self, forKey: .toolCallId)
    name = try? c.decode(String.self, forKey: .name)
    title = try? c.decode(String.self, forKey: .title)
    toolKind = try? c.decode(String.self, forKey: .toolKind)
    status = try? c.decode(String.self, forKey: .status)
    locations = try? c.decode([LocationRef].self, forKey: .locations)
    rawInput = lenient(.rawInput)
    rawOutput = lenient(.rawOutput)
    sessionUpdate = try? c.decode(String.self, forKey: .sessionUpdate)
    update = lenient(.update)
    images = try? c.decode([TranscriptImage].self, forKey: .images)
    subagent = try? c.decode(SubagentTag.self, forKey: .subagent)
  }

  func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(kind, forKey: .kind)
    try c.encode(key, forKey: .key)
    try c.encodeIfPresent(role, forKey: .role)
    try c.encodeIfPresent(messageId, forKey: .messageId)
    try c.encodeIfPresent(text, forKey: .text)
    try c.encodeIfPresent(toolCallId, forKey: .toolCallId)
    try c.encodeIfPresent(name, forKey: .name)
    try c.encodeIfPresent(title, forKey: .title)
    try c.encodeIfPresent(toolKind, forKey: .toolKind)
    try c.encodeIfPresent(status, forKey: .status)
    try c.encodeIfPresent(locations, forKey: .locations)
    try c.encodeIfPresent(rawInput, forKey: .rawInput)
    try c.encodeIfPresent(rawOutput, forKey: .rawOutput)
    try c.encodeIfPresent(sessionUpdate, forKey: .sessionUpdate)
    try c.encodeIfPresent(update, forKey: .update)
    try c.encodeIfPresent(images, forKey: .images)
    try c.encodeIfPresent(subagent, forKey: .subagent)
  }
}

/// Any JSON scalar/container decoded into a compact display string.
struct LenientJSON: Codable, Equatable {
  let text: String

  init(from decoder: Decoder) throws {
    let c = try decoder.singleValueContainer()
    if let s = try? c.decode(String.self) {
      text = s
    } else if let b = try? c.decode(Bool.self) {
      text = b ? "true" : "false"
    } else if let n = try? c.decode(Double.self) {
      text = n.truncatingRemainder(dividingBy: 1) == 0 ? String(Int(n)) : String(n)
    } else if let arr = try? c.decode([LenientJSON].self) {
      text = "[" + arr.map(\.text).joined(separator: ", ") + "]"
    } else if let obj = try? c.decode([String: LenientJSON].self) {
      text = obj
        .sorted { $0.key < $1.key }
        .map { "\($0.key): \($0.value.text)" }
        .joined(separator: "\n")
    } else {
      text = ""
    }
  }

  func encode(to encoder: Encoder) throws {
    var c = encoder.singleValueContainer()
    try c.encode(text)
  }
}

struct Transcript {
  var items: [TranscriptItem] = []
  var usage: UsageInfo?
  var status: String = "idle"

  /// Port of the daemon TranscriptCache merge logic (stage 0 findings:
  /// dedup by messageId / toolCallId, chunks concatenate). `child` tags new
  /// items as produced by a subagent (task tool) session.
  mutating func apply(update: [String: Any], child: SubagentTag? = nil) {
    guard let kind = update["sessionUpdate"] as? String else { return }
    switch kind {
    case "user_message_chunk", "agent_message_chunk", "agent_thought_chunk":
      let messageId = (update["messageId"] as? String) ?? "anon:\(items.count)"
      let key = "m:\(messageId)"
      let chunk = textOf(update["content"])
      let image = imageOf(update["content"])
      if let idx = items.firstIndex(where: { $0.key == key }) {
        items[idx].text = (items[idx].text ?? "") + chunk
        if let image { items[idx].images = (items[idx].images ?? []) + [image] }
      } else {
        let role = kind == "user_message_chunk" ? "user" : kind == "agent_message_chunk" ? "agent" : "thought"
        items.append(
          TranscriptItem(
            kind: "message", key: key, role: role, messageId: messageId, text: chunk, toolCallId: nil,
            name: nil, title: nil, toolKind: nil, status: nil, locations: nil, rawInput: nil,
            rawOutput: nil, sessionUpdate: nil, update: nil,
            images: image.map { [$0] }, subagent: child))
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
            rawOutput: pretty(update["rawOutput"]), sessionUpdate: nil, update: nil, images: nil,
            subagent: child))
      }
    case "usage_update":
      usage = UsageInfo(dict: update) ?? usage
    default:
      break // commands/unknown — refreshed from REST at turn end
    }
  }

  private func textOf(_ content: Any?) -> String {
    guard let dict = content as? [String: Any] else { return "" }
    return dict["text"] as? String ?? ""
  }

  private func imageOf(_ content: Any?) -> TranscriptItem.TranscriptImage? {
    guard let dict = content as? [String: Any], dict["type"] as? String == "image",
      let data = dict["data"] as? String, let mimeType = dict["mimeType"] as? String
    else { return nil }
    return TranscriptItem.TranscriptImage(data: data, mimeType: mimeType)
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

// MARK: - Session config (model / effort / mode pickers)

/// `GET /threads/:id/config` — ACP v2 configOptions + Zed favorites.
struct SessionConfigResponse: Codable {
  let sessionId: String
  var configOptions: [ConfigOption]
  let favorites: [String: [String]]?
}

/// `GET /projects/:id/config` — options from a live session + Zed defaults/favorites.
struct ProjectConfigResponse: Codable {
  let projectId: String
  var configOptions: [ConfigOption]
  let defaults: [String: String]?
  let favorites: [String: [String]]?
}

/// One config option (opencode sends `id`, ACP v2 schema calls it `configId`).
struct ConfigOption: Codable, Identifiable, Equatable {
  let key: String
  let name: String?
  let type: String?
  let currentValue: String?
  let options: [ConfigOptionValue]

  var id: String { key }
  var label: String { name ?? key }

  enum CodingKeys: String, CodingKey {
    case configId, id, name, type, currentValue, options
  }

  init(key: String, name: String? = nil, type: String? = nil, currentValue: String? = nil, options: [ConfigOptionValue] = []) {
    self.key = key
    self.name = name
    self.type = type
    self.currentValue = currentValue
    self.options = options
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    key = (try? c.decode(String.self, forKey: .configId)) ?? (try? c.decode(String.self, forKey: .id)) ?? ""
    name = try? c.decode(String.self, forKey: .name)
    type = try? c.decode(String.self, forKey: .type)
    currentValue = try? c.decode(String.self, forKey: .currentValue)
    options = (try? c.decode([ConfigOptionValue].self, forKey: .options)) ?? []
  }

  func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(key, forKey: .configId)
    try c.encodeIfPresent(name, forKey: .name)
    try c.encodeIfPresent(type, forKey: .type)
    try c.encodeIfPresent(currentValue, forKey: .currentValue)
    try c.encode(options, forKey: .options)
  }
}

struct ConfigOptionValue: Codable, Identifiable, Equatable {
  let value: String
  let name: String?
  let desc: String?

  var id: String { value }
  var label: String { name ?? value }

  enum CodingKeys: String, CodingKey {
    case value, name
    case desc = "description"
  }
}

/// Client-side view model over SessionConfigResponse.
struct SessionConfig: Equatable {
  var options: [ConfigOption] = []
  var favorites: [String: [String]] = [:]

  func option(_ key: String) -> ConfigOption? {
    options.first { $0.key == key }
  }

  /// Known pickers (model/effort/mode) + any other select option the agent adds.
  var pickers: [ConfigOption] {
    let known = ["model", "effort", "mode"]
    let head = known.compactMap { option($0) }
    let tail = options.filter { !known.contains($0.key) && $0.type != "boolean" }
    return head + tail
  }

  /// Model values shown: favorites from Zed settings (+ the current value).
  /// Falls back to the full list when Zed has no favorites yet.
  func modelValues(for option: ConfigOption) -> [ConfigOptionValue] {
    guard option.key == "model" else { return option.options }
    let favs = Set(favorites["model"] ?? [])
    if favs.isEmpty { return option.options }
    var values = option.options.filter { favs.contains($0.value) }
    if let current = option.currentValue, !values.contains(where: { $0.value == current }) {
      values.append(contentsOf: option.options.filter { $0.value == current })
    }
    return values
  }

  /// Build the picker model for a NEW thread: real session options when the
  /// bridge supplies them, else a model-only option from Zed favorites/defaults.
  static func newThread(_ response: ProjectConfigResponse) -> SessionConfig {
    var options = response.configOptions
    if !options.contains(where: { $0.key == "model" && !$0.options.isEmpty }) {
      let defaults = response.defaults ?? [:]
      var values = response.favorites?["model"] ?? []
      if let dm = defaults["model"], !values.contains(dm) { values.insert(dm, at: 0) }
      if !values.isEmpty {
        options.append(
          ConfigOption(
            key: "model", name: "Модель", type: "select",
            currentValue: defaults["model"] ?? values.first,
            options: values.map { ConfigOptionValue(value: $0, name: nil, desc: nil) }))
      }
    }
    return SessionConfig(options: options, favorites: response.favorites ?? [:])
  }
}

// MARK: - Elicitations (agent questions)

/// Arbitrary JSON captured into plain plist values (for requestedSchema).
struct JSONValue: Codable, Equatable {
  let value: Any

  init(_ any: Any) { value = any }

  init(from decoder: Decoder) throws {
    let c = try decoder.singleValueContainer()
    if let v = try? c.decode(Bool.self) { value = v }
    else if let v = try? c.decode(Int.self) { value = v }
    else if let v = try? c.decode(Double.self) { value = v }
    else if let v = try? c.decode(String.self) { value = v }
    else if let v = try? c.decode([JSONValue].self) { value = v.map(\.value) }
    else if let v = try? c.decode([String: JSONValue].self) { value = v.mapValues(\.value) }
    else { value = NSNull() }
  }

  func encode(to encoder: Encoder) throws {
    var c = encoder.singleValueContainer()
    if let v = value as? Bool { try c.encode(v) }
    else if let v = value as? Int { try c.encode(v) }
    else if let v = value as? Double { try c.encode(v) }
    else if let v = value as? String { try c.encode(v) }
    else if let v = value as? [Any] { try c.encode(v.map { JSONValue($0) }) }
    else if let v = value as? [String: Any] { try c.encode(v.mapValues { JSONValue($0) }) }
    else { try c.encodeNil() }
  }

  static func == (l: JSONValue, r: JSONValue) -> Bool {
    String(describing: l.value) == String(describing: r.value)
  }
}

/// One `elicitation/create` request (agent question) waiting for an answer.
struct ElicitationRequest: Codable, Identifiable {
  struct Choice: Equatable {
    let value: String
    let label: String
  }

  /** Parsed `requestedSchema` subset we can render as a form. */
  struct Schema: Equatable {
    struct Property: Equatable, Identifiable {
      enum Kind: Equatable {
        case choice([Choice])
        case text
        case number
        case boolean
      }

      let key: String
      let title: String
      let kind: Kind
      let required: Bool
      var id: String { key }
    }

    let properties: [Property]
    let required: Set<String>
  }

  // requestId arrives as string or number — normalize to string id
  let requestIdValue: String
  let bridgeId: String
  let sessionId: String
  let mode: String?
  let message: String?
  let url: String?
  let toolCallId: String?
  let createdAt: Double
  let schema: Schema?

  var id: String { requestIdValue }

  enum CodingKeys: String, CodingKey {
    case requestIdValue = "requestId"
    case bridgeId, sessionId, mode, message, url, toolCallId, createdAt
    case requestedSchema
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
    mode = try? c.decode(String.self, forKey: .mode)
    message = try? c.decode(String.self, forKey: .message)
    url = try? c.decode(String.self, forKey: .url)
    toolCallId = try? c.decode(String.self, forKey: .toolCallId)
    createdAt = (try? c.decode(Double.self, forKey: .createdAt)) ?? 0
    if let raw = try? c.decode(JSONValue.self, forKey: .requestedSchema) {
      schema = Self.parseSchema(raw.value)
    } else {
      schema = nil
    }
  }

  func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(requestIdValue, forKey: .requestIdValue)
    try c.encode(bridgeId, forKey: .bridgeId)
    try c.encode(sessionId, forKey: .sessionId)
    try c.encodeIfPresent(mode, forKey: .mode)
    try c.encodeIfPresent(message, forKey: .message)
    try c.encodeIfPresent(url, forKey: .url)
    try c.encodeIfPresent(toolCallId, forKey: .toolCallId)
    try c.encode(createdAt, forKey: .createdAt)
  }

  /** Map a JSON-Schema-like dict to renderable form properties. */
  static func parseSchema(_ raw: Any) -> Schema? {
    guard let dict = raw as? [String: Any],
      let props = dict["properties"] as? [String: Any]
    else { return nil }
    let required = Set((dict["required"] as? [String]) ?? [])
    var properties: [Schema.Property] = []
    for (key, value) in props {
      guard let prop = value as? [String: Any] else { continue }
      let title = (prop["title"] as? String) ?? key
      let type = prop["type"] as? String
      var choices: [Choice] = []
      if let oneOf = prop["oneOf"] as? [[String: Any]] {
        for option in oneOf {
          if let const = option["const"] {
            choices.append(
              Choice(value: String(describing: const), label: (option["title"] as? String) ?? String(describing: const)))
          }
        }
      } else if let enums = prop["enum"] as? [Any] {
        choices = enums.map { Choice(value: String(describing: $0), label: String(describing: $0)) }
      }
      let kind: Schema.Property.Kind
      if !choices.isEmpty {
        kind = .choice(choices)
      } else if type == "boolean" {
        kind = .boolean
      } else if type == "number" || type == "integer" {
        kind = .number
      } else {
        kind = .text
      }
      properties.append(
        Schema.Property(key: key, title: title, kind: kind, required: required.contains(key)))
    }
    guard !properties.isEmpty else { return nil }
    return Schema(properties: properties, required: required)
  }
}

struct ElicitationsResponse: Codable {
  let elicitations: [ElicitationRequest]
}

// MARK: - File uploads (resource_link attachments)

struct UploadResponse: Codable {
  let file: FileRef
}

struct FileRef: Codable, Equatable {
  let name: String
  let path: String
  let uri: String
  let size: Int
}

// MARK: - Permissions

struct PermissionsResponse: Codable {
  let permissions: [PermissionRequest]
}

struct PermissionRequest: Codable, Identifiable, Equatable {
  struct Option: Codable, Identifiable, Equatable {
    /// ACP v1 kind hint: how the option should be presented.
    enum Kind: String, Codable {
      case allowOnce = "allow_once"
      case allowAlways = "allow_always"
      case rejectOnce = "reject_once"
    }

    var id: String { optionId }
    /// ACP v1 sends `optionId`; pre-v1 agents sent `id`.
    let optionId: String
    let name: String?
    let kind: Kind?

    enum CodingKeys: String, CodingKey {
      case optionId
      case name
      case kind
    }

    init(optionId: String, name: String?, kind: Kind? = nil) {
      self.optionId = optionId
      self.name = name
      self.kind = kind
    }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      if let s = try? c.decode(String.self, forKey: .optionId) {
        optionId = s
      } else if let legacy = try? decoder.container(
        keyedBy: LegacyCodingKeys.self
      ).decode(String.self, forKey: .id) {
        optionId = legacy
      } else {
        optionId = ""
      }
      name = try? c.decode(String.self, forKey: .name)
      kind = try? c.decode(Kind.self, forKey: .kind)
    }

    func encode(to encoder: Encoder) throws {
      var c = encoder.container(keyedBy: CodingKeys.self)
      try c.encode(optionId, forKey: .optionId)
      try c.encode(name, forKey: .name)
      try c.encode(kind, forKey: .kind)
    }

    private enum LegacyCodingKeys: String, CodingKey {
      case id
    }

    /// Reject either by ACP kind or by the conventional ids.
    var isReject: Bool {
      if kind == .rejectOnce { return true }
      return ["reject", "reject_once", "rejectOnce"].contains(optionId)
    }
  }

  /// ACP v1 `session/request_permission` params.toolCall — what is being permitted.
  struct ToolCall: Codable, Equatable {
    let title: String?
    let name: String?
    let kind: String?
    /// Raw tool input (arbitrary JSON) kept as-is for pretty display.
    let rawInput: JSONValue?
    let locations: [TranscriptItem.LocationRef]?

    var displayName: String? { title ?? name }
  }

  // requestId arrives as string or number — normalize to string id
  let requestIdValue: String
  let bridgeId: String
  let sessionId: String
  let options: [Option]?
  let toolCall: ToolCall?
  let createdAt: Double

  var id: String { requestIdValue }

  enum CodingKeys: String, CodingKey {
    case requestIdValue = "requestId"
    case bridgeId
    case sessionId
    case options
    case toolCall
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
    toolCall = try? c.decode(ToolCall.self, forKey: .toolCall)
    createdAt = try c.decode(Double.self, forKey: .createdAt)
  }

  func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(requestIdValue, forKey: .requestIdValue)
    try c.encode(bridgeId, forKey: .bridgeId)
    try c.encode(sessionId, forKey: .sessionId)
    try c.encode(options, forKey: .options)
    try c.encode(toolCall, forKey: .toolCall)
    try c.encode(createdAt, forKey: .createdAt)
  }
}

// MARK: - Health

struct HealthResponse: Codable {
  let ok: Bool
  let bridges: Int
}

extension PermissionRequest.ToolCall {
  /// Fallback source: the agent emits a pending `tool_call` update right
  /// before `session/request_permission`, so the transcript knows the
  /// details even when the daemon snapshot lacks the ACP v1 `toolCall`.
  init?(item: TranscriptItem) {
    guard item.title != nil || item.name != nil || item.rawInput != nil else { return nil }
    self.init(
      title: item.title, name: item.name, kind: item.toolKind,
      rawInput: item.rawInput.map { JSONValue($0) }, locations: item.locations)
  }
}
