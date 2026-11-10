import Foundation

enum ApiError: LocalizedError {
  case badURL
  case http(Int, String)
  case network(Error)
  case decoding(Error)

  var errorDescription: String? {
    switch self {
    case .badURL: return "Некорректный адрес сервера"
    case .http(let code, let message): return "HTTP \(code): \(message)"
    case .network(let err): return err.localizedDescription
    case .decoding(let err): return "Разбор ответа: \(err.localizedDescription)"
    }
  }
}

/// REST client for the daemon (plan §5).
struct ApiClient {
  var baseURL: URL
  var token: String

  init(baseURL: URL, token: String) {
    self.baseURL = baseURL
    self.token = token
  }

  var webSocketURL: URL {
    var comps = URLComponents(url: baseURL.resolvingSymlinksInPath(), resolvingAgainstBaseURL: false)!
    comps.scheme = comps.scheme == "https" ? "wss" : "ws"
    comps.path = "/stream"
    comps.queryItems = [URLQueryItem(name: "token", value: token)]
    return comps.url!
  }

  // MARK: endpoints

  func health() async throws -> HealthResponse {
    try await get("/health", auth: false)
  }

  func projects() async throws -> [Project] {
    let response: ProjectsResponse = try await get("/projects")
    return response.projects
  }

  func threads(projectId: String) async throws -> ThreadsResponse {
    try await get("/projects/\(projectId)/threads")
  }

  func createThread(
    projectId: String,
    config: [String: String]? = nil
  ) async throws -> CreateThreadResponse.Thread {
    var body: [String: Any] = [:]
    if let config { body["config"] = config }
    let response: CreateThreadResponse = try await post("/projects/\(projectId)/threads", body: body)
    return response.thread
  }

  func transcript(sessionId: String) async throws -> TranscriptResponse {
    try await get("/threads/\(sessionId)/messages")
  }

  func sessionConfig(sessionId: String) async throws -> SessionConfigResponse {
    try await get("/threads/\(sessionId)/config")
  }

  /// Project-level config for the "new thread" sheet (live session options + Zed defaults).
  func projectConfig(projectId: String) async throws -> ProjectConfigResponse {
    try await get("/projects/\(projectId)/config")
  }

  /// Set one config option (model/effort/mode); response carries fresh configOptions.
  func setConfig(sessionId: String, configId: String, value: String) async throws -> [ConfigOption] {
    struct SetConfigResponse: Codable {
      let applied: Bool?
      let result: ConfigOptionsPayload?
      struct ConfigOptionsPayload: Codable { let configOptions: [ConfigOption]? }
    }
    let response: SetConfigResponse = try await post(
      "/threads/\(sessionId)/config", body: ["configId": configId, "value": value])
    return response.result?.configOptions ?? []
  }

  func send(sessionId: String, text: String) async throws {
    let _: SendAck = try await post("/threads/\(sessionId)/message", body: ["text": text])
  }

  /// Mixed-content prompt: text blocks, inline images (base64) and resource links.
  func send(sessionId: String, prompt: [[String: Any]]) async throws {
    let _: SendAck = try await post("/threads/\(sessionId)/message", body: ["prompt": prompt])
  }

  /// Upload a file to the Mac; returns the path to reference via resource_link.
  func uploadFile(name: String, data: Data) async throws -> FileRef {
    var comps = URLComponents(
      url: baseURL.appendingPathComponent("/files"), resolvingAgainstBaseURL: false)!
    comps.queryItems = [URLQueryItem(name: "name", value: name)]
    var request = URLRequest(url: comps.url!)
    request.httpMethod = "POST"
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
    request.httpBody = data
    let response: UploadResponse = try await run(request)
    return response.file
  }

  func cancel(sessionId: String) async throws {
    let _: SendAck = try await post("/threads/\(sessionId)/cancel", body: [:])
  }

  func permissions() async throws -> [PermissionRequest] {
    let response: PermissionsResponse = try await get("/permissions")
    return response.permissions
  }

  func elicitations() async throws -> [ElicitationRequest] {
    let response: ElicitationsResponse = try await get("/elicitations")
    return response.elicitations
  }

  /// Answer an agent question: `accept` (with form content) or `decline`.
  func respondElicitation(requestId: String, action: String, content: [String: Any]? = nil) async throws {
    var body: [String: Any] = ["action": action]
    if let content { body["content"] = content }
    let _: Ack = try await post("/elicitations/\(requestId)/respond", body: body)
  }

  func respond(requestId: String, optionId: String) async throws {
    let _: Ack = try await post("/permissions/\(requestId)/respond", body: ["optionId": optionId])
  }

  struct SendAck: Codable {
    let sent: Bool
    let sessionId: String?
  }

  struct Ack: Codable {
    let answered: Bool?
  }

  // MARK: plumbing

  private func get<T: Decodable>(_ path: String, auth: Bool = true) async throws -> T {
    var request = URLRequest(url: baseURL.appendingPathComponent(path))
    if auth { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    return try await run(request)
  }

  private func post<T: Decodable>(_ path: String, body: [String: Any]) async throws -> T {
    var request = URLRequest(url: baseURL.appendingPathComponent(path))
    request.httpMethod = "POST"
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONSerialization.data(withJSONObject: body)
    return try await run(request)
  }

  private func run<T: Decodable>(_ request: URLRequest) async throws -> T {
    let data: Data
    let response: URLResponse
    do {
      (data, response) = try await URLSession.shared.data(for: request)
    } catch {
      throw ApiError.network(error)
    }
    guard let http = response as? HTTPURLResponse else {
      throw ApiError.network(URLError(.badServerResponse))
    }
    guard (200..<300).contains(http.statusCode) else {
      let message = String(data: data, encoding: .utf8) ?? ""
      throw ApiError.http(http.statusCode, message.prefix(300).description)
    }
    do {
      return try JSONDecoder().decode(T.self, from: data)
    } catch {
      throw ApiError.decoding(error)
    }
  }
}
