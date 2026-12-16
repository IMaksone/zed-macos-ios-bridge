import XCTest

/// Smoke UI tests against the mock daemon (ios/UITests/mock-daemon.mjs).
/// Each test resets the mock, so they are order-independent, but they share one
/// mock instance and must not run in parallel.
@MainActor
final class ZedAgentUITests: XCTestCase {
  /// Tool call waiting for the user's decision (served by GET /permissions).
  private static let pendingPermission: [String: Any] = [
    "requestId": "perm-1",
    "bridgeId": "bridge-1",
    "sessionId": "ses_live_alpha",
    "createdAt": 1_700_000_000_000,
    "options": [
      ["optionId": "allow_once", "name": "Allow once", "kind": "allow_once"],
      ["optionId": "reject_once", "name": "Reject", "kind": "reject_once"],
    ],
    "toolCall": [
      "title": "Edit ApiClient.swift",
      "name": "edit",
      "kind": "edit",
      "rawInput": ["path": "ios/ZedAgent/Connection/ApiClient.swift"],
      "locations": [["path": "ios/ZedAgent/Connection/ApiClient.swift"]],
    ],
  ]

  private var app: XCUIApplication!

  override func setUp() async throws {
    continueAfterFailure = false
    Mock.control("reset", body: ["permissions": [Self.pendingPermission]])
    app = XCUIApplication()
    app.launchEnvironment = [
      "UITEST_BASE_URL": Mock.baseURL,
      "UITEST_TOKEN": Mock.token,
    ]
  }

  override func tearDown() async throws {
    app?.terminate()
  }

  // MARK: helpers

  /// First element whose label contains `text` ("Эхо: …" lives inside merged cells,
  /// so an exact-type query is not enough).
  private func element(containing text: String) -> XCUIElement {
    app.descendants(matching: .any)
      .matching(NSPredicate(format: "label CONTAINS %@", text))
      .firstMatch
  }

  /// Waits for `text` on screen; on timeout logs what is visible (CI triage).
  @discardableResult
  private func wait(forText text: String, timeout: TimeInterval = 10, file: StaticString = #filePath, line: UInt = #line) -> Bool {
    let found = element(containing: text).waitForExistence(timeout: timeout)
    if !found {
      let visible = app.staticTexts.allElementsBoundByIndex.map(\.label).filter { !$0.isEmpty }
      XCTFail("\"\(text)\" not found within \(timeout)s; visible texts: \(visible)", file: file, line: line)
    }
    return found
  }

  /// Waits until no element on screen contains `text` (a dismissed banner).
  private func wait(forTextGone text: String, timeout: TimeInterval) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
      if !element(containing: text).exists { return true }
      RunLoop.main.run(until: Date().addingTimeInterval(0.1))
    }
    return false
  }

  private func launchOnProjects() {
    app.launch()
    XCTAssertTrue(app.staticTexts["project.name.bridge-1"].waitForExistence(timeout: 15))
  }

  private func openChat(thread title: String) {
    app.launch()
    app.staticTexts["project.name.bridge-1"].tap()
    let row = app.staticTexts["thread.row.\(title)"]
    XCTAssertTrue(row.waitForExistence(timeout: 10))
    row.tap()
  }

  /// Multiline composer: a text view once it grows, a text field for one line.
  private func composer() -> XCUIElement {
    let view = app.textViews["chat.composer"]
    if view.waitForExistence(timeout: 5) { return view }
    return app.textFields["chat.composer"]
  }

  // MARK: tests

  func testSettingsCheckConnection() {
    // Empty token → the settings screen. The URL field is prefilled from the
    // launch environment, so only the token is typed.
    app.launchEnvironment["UITEST_TOKEN"] = ""
    app.launch()

    let url = app.textFields["settings.url"]
    XCTAssertTrue(url.waitForExistence(timeout: 10))
    XCTAssertEqual(url.value as? String, Mock.baseURL)

    // The token goes in through the paste menu: typing into a SecureField drops
    // all letters on the simulator (only punctuation survives).
    let token = app.secureTextFields["settings.token"]
    token.tap()
    sleep(1)
    UIPasteboard.general.string = Mock.token
    token.press(forDuration: 1.2)
    let paste = app.descendants(matching: .any)
      .matching(NSPredicate(format: "label IN %@", ["Paste", "Вставить"]))
      .firstMatch
    XCTAssertTrue(paste.waitForExistence(timeout: 5), "paste menu did not appear")
    paste.tap()
    sleep(1)

    app.buttons["settings.check"].tap()
    XCTAssertTrue(wait(forText: "OK — демонов отвечает, мостов: 1"))

    app.buttons["settings.save"].tap()
    XCTAssertTrue(app.staticTexts["project.name.bridge-1"].waitForExistence(timeout: 10))
  }

  func testProjectsListShowsProjectAndConnectsStream() {
    launchOnProjects()
    XCTAssertTrue(app.staticTexts["/Users/dev/zed-macos-ios-bridge"].waitForExistence(timeout: 5))
    XCTAssertTrue(Mock.awaitStreamClients(1))
  }

  func testThreadListShowsLiveAndHistory() {
    app.launch()
    app.staticTexts["project.name.bridge-1"].tap()

    XCTAssertTrue(app.staticTexts["thread.row.Рефакторинг API"].waitForExistence(timeout: 10))
    XCTAssertTrue(element(containing: "свободен").waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["thread.row.Старый тред"].waitForExistence(timeout: 10))
  }

  func testCreateThreadOpensNewChat() {
    app.launch()
    app.staticTexts["project.name.bridge-1"].tap()

    let plus = app.buttons["plus"]
    XCTAssertTrue(plus.waitForExistence(timeout: 10))
    plus.tap()
    let confirm = app.buttons["Создать"]
    XCTAssertTrue(confirm.waitForExistence(timeout: 10))
    confirm.tap()

    XCTAssertTrue(composer().waitForExistence(timeout: 10))

    // The daemon got the create call; the new thread arrived over WS as session/added.
    let requests = Mock.control("requests")["requests"] as? [[String: Any]] ?? []
    XCTAssertTrue(
      requests.contains {
        $0["method"] as? String == "POST" && $0["path"] as? String == "/projects/bridge-1/threads"
      })
  }

  func testChatSendStreamsAgentReply() {
    openChat(thread: "Рефакторинг API")

    XCTAssertTrue(element(containing: "Привет из мока").waitForExistence(timeout: 10))
    XCTAssertTrue(Mock.awaitStreamClients(1))

    let message = "привет из ui-теста"
    let field = composer()
    field.tap()
    field.typeText(message)
    app.buttons["chat.send"].tap()

    // The user message is rendered locally; the reply streams over the WS.
    XCTAssertTrue(element(containing: message).waitForExistence(timeout: 10))
    let reply = element(containing: "Эхо: \(message)")
    XCTAssertTrue(reply.waitForExistence(timeout: 15))

    // The turn ends → the app refetches the transcript; the mock still has it.
    sleep(2)
    XCTAssertTrue(reply.exists)
  }

  func testPermissionBannerAllowOnce() {
    app.launch()
    // The pending permission is listed on the projects screen…
    XCTAssertTrue(wait(forText: "Ожидают разрешения"))
    app.staticTexts["project.name.bridge-1"].tap()
    let row = app.staticTexts["thread.row.Рефакторинг API"]
    XCTAssertTrue(row.waitForExistence(timeout: 10))
    row.tap()

    // …and as a banner in the thread's chat (merged element: match by contained text).
    XCTAssertTrue(wait(forText: "Агент ждёт разрешения"))
    XCTAssertTrue(wait(forText: "Edit ApiClient.swift"))

    app.buttons["Разрешить один раз"].tap()
    XCTAssertTrue(wait(forTextGone: "Агент ждёт разрешения", timeout: 10))
  }
}

private enum Mock {
  /// The simulator shares the host loopback, so the mock is reachable directly.
  static let baseURL = ProcessInfo.processInfo.environment["UITEST_BASE_URL"] ?? "http://127.0.0.1:8799"
  static let token = "uitest-token"

  /// Calls the mock control API synchronously (the test runs on the main thread,
  /// the completion arrives on a background queue).
  @discardableResult
  static func control(_ path: String, body: [String: Any]? = nil) -> [String: Any] {
    var request = URLRequest(url: URL(string: "\(baseURL)/__control/\(path)")!)
    if let body {
      request.httpMethod = "POST"
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try? JSONSerialization.data(withJSONObject: body)
    }
    let done = XCTestExpectation(description: "control \(path)")
    var payload: [String: Any] = [:]
    URLSession.shared.dataTask(with: request) { data, _, _ in
      if let data, let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        payload = object
      }
      done.fulfill()
    }.resume()
    _ = XCTWaiter().wait(for: [done], timeout: 10)
    return payload
  }

  /// Waits until the mock reports at least `minimum` connected /stream clients.
  static func awaitStreamClients(_ minimum: Int) -> Bool {
    let deadline = Date().addingTimeInterval(15)
    while Date() < deadline {
      if ((control("status")["wsClients"] as? Int) ?? 0) >= minimum { return true }
      RunLoop.main.run(until: Date().addingTimeInterval(0.25))
    }
    return false
  }
}
