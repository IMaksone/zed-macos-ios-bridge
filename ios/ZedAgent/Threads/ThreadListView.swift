import SwiftUI

/// Threads of one project: live (from the bridge) + history (session/list).
struct ThreadListView: View {
  let project: Project
  @EnvironmentObject var store: Store
  @State private var history: ThreadsResponse.History?
  @State private var historyError: String?
  @State private var showCreate = false
  @State private var createdThread: CreatedNav?

  struct CreatedNav: Identifiable, Hashable {
    let sessionId: String
    let title: String?
    var id: String { sessionId }
  }

  var body: some View {
    List {
      Section {
        if liveSessions.isEmpty {
          Text("Нет открытых тредов").foregroundStyle(.secondary)
        }
        ForEach(liveSessions) { session in
          NavigationLink {
            ChatView(sessionId: session.sessionId, title: liveTitle(for: session))
          } label: {
            ThreadRow(
              title: liveTitle(for: session), status: session.status,
              origin: session.origin, dateText: nil)
          }
        }
      } header: {
        Text("Активные")
      } footer: {
        if liveSessions.contains(where: { $0.origin == "remote" }) {
          Text("📱 — треды, созданные с телефона. В Zed они появляются через панель агента → Import Threads (Zed не показывает чужие треды автоматически).")
            .font(.caption2)
        }
      }

      Section("История") {
        if let historyError {
          Text(historyError).font(.caption).foregroundStyle(.secondary)
        } else if history != nil {
          ForEach(historySessions) { item in
            NavigationLink {
              ChatView(sessionId: item.sessionId, title: item.title)
            } label: {
              ThreadRow(
                title: item.title, status: nil, origin: "zed",
                dateText: Self.relativeDateText(item.updatedAt))
            }
          }
        } else {
          Text("Загрузка…").foregroundStyle(.secondary)
        }
      }
    }
    .navigationTitle(project.name)
    .toolbar {
      Button {
        showCreate = true
      } label: {
        Image(systemName: "plus")
      }
    }
    .sheet(isPresented: $showCreate) {
      CreateThreadSheet(project: project) { sessionId, title in
        createdThread = CreatedNav(sessionId: sessionId, title: title)
        Task { await store.refreshProjects() }
      }
    }
    .navigationDestination(item: $createdThread) { nav in
      ChatView(sessionId: nav.sessionId, title: nav.title)
    }
    .task { await loadHistory() }
    .refreshable {
      await store.refreshProjects()
      await loadHistory()
    }
  }

  // MARK: sorting & dates

  /// Newest created first: the store (and the daemon registry) append new
  /// sessions at the end, so a plain reversal keeps fresh threads on top.
  private var liveSessions: [SessionInfo] {
    Array((project.sessions ?? []).reversed())
  }

  /// History without live duplicates, most recent activity first. Items with
  /// no parseable `updatedAt` keep their relative order at the bottom.
  private var historySessions: [ThreadsResponse.History.Item] {
    guard let history else { return [] }
    let liveIds = Set(liveSessions.map(\.sessionId))
    return history.sessions
      .filter { !liveIds.contains($0.sessionId) }
      .enumerated()
      .sorted { a, b in
        let left = Self.parseDate(a.element.updatedAt) ?? .distantPast
        let right = Self.parseDate(b.element.updatedAt) ?? .distantPast
        if left != right { return left > right }
        return a.offset < b.offset // stable for equal/missing dates
      }
      .map(\.element)
  }

  private static let iso8601 = ISO8601DateFormatter()
  private static let iso8601Fractional: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
  }()
  private static let relativeFormatter: RelativeDateTimeFormatter = {
    let formatter = RelativeDateTimeFormatter()
    formatter.unitsStyle = .abbreviated
    return formatter
  }()

  private static func parseDate(_ string: String?) -> Date? {
    guard let string else { return nil }
    return iso8601.date(from: string) ?? iso8601Fractional.date(from: string)
  }

  /// "2 ч назад"-style caption for history rows (ACP `updatedAt`, ISO 8601).
  private static func relativeDateText(_ string: String?) -> String? {
    guard let date = parseDate(string) else { return nil }
    return relativeFormatter.localizedString(for: date, relativeTo: Date())
  }

  private func loadHistory() async {
    do {
      let response = try await store.api.threads(projectId: project.id)
      history = response.history
      historyError = response.historyError
    } catch {
      historyError = error.localizedDescription
    }
  }

  /// Live sessions never receive a title over ACP: fall back to the history
  /// list (session/list), which is the authoritative title source. Re-renders
  /// automatically once `history` loads.
  private func liveTitle(for session: SessionInfo) -> String? {
    session.title ?? history?.sessions.first { $0.sessionId == session.sessionId }?.title
  }
}

/// New-thread sheet: model / reasoning effort / agent pickers before the first message.
struct CreateThreadSheet: View {
  let project: Project
  let onCreated: (String, String?) -> Void

  @EnvironmentObject var store: Store
  @Environment(\.dismiss) private var dismiss
  @State private var config = SessionConfig()
  @State private var loading = true
  @State private var selected: [String: String] = [:]
  @State private var creating = false
  @State private var error: String?

  private var model: ConfigOption? { config.option("model") }
  private var effort: ConfigOption? { config.option("effort") }
  private var mode: ConfigOption? { config.option("mode") }

  var body: some View {
    NavigationStack {
      Form {
        Section {
          if loading {
            HStack { ProgressView(); Text("Загрузка конфигурации…").foregroundStyle(.secondary) }
          } else if let error {
            Text(error).font(.caption).foregroundStyle(.red)
          } else {
            if let model {
              Picker("Модель", selection: binding(model)) {
                ForEach(config.modelValues(for: model)) { value in
                  Text(display(value, in: model)).tag(value.value)
                }
            }
            .pickerStyle(.menu)
            }
            if let effort, !effort.options.isEmpty {
              Picker("Размышления", selection: binding(effort)) {
                ForEach(effort.options) { value in
                  Text(value.label).tag(value.value)
                }
            }
            .pickerStyle(.menu)
            }
            if let mode, !mode.options.isEmpty {
              Picker("Агент", selection: binding(mode)) {
                ForEach(mode.options) { value in
                  Text(value.label).tag(value.value)
                }
            }
            .pickerStyle(.menu)
            }
          }
        } header: {
          Text("Новый тред")
        } footer: {
          Text("Модель — только избранные из настроек Zed. Остальное можно сменить в чате.")
            .font(.caption2)
        }

        if creating {
          Section { HStack { ProgressView(); Text("Создание…") } }
        }
      }
      .navigationTitle(project.name)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Отмена") { dismiss() }
        }
        ToolbarItem(placement: .confirmationAction) {
          Button("Создать") { Task { await create() } }
            .disabled(loading || creating || error != nil)
        }
      }
    }
    .task { await load() }
  }

  private func load() async {
    do {
      let response = try await store.api.projectConfig(projectId: project.id)
      config = SessionConfig.newThread(response)
      for option in config.pickers {
        selected[option.key] = option.currentValue
      }
      loading = false
    } catch {
      // no config yet (bridge on old code / no live session) — create with defaults
      config = SessionConfig()
      self.error = nil
      loading = false
    }
  }

  private func binding(_ option: ConfigOption) -> Binding<String> {
    Binding(
      get: { selected[option.key] ?? option.currentValue ?? "" },
      set: { selected[option.key] = $0 }
    )
  }

  private func display(_ value: ConfigOptionValue, in option: ConfigOption) -> String {
    if let name = value.name { return name }
    return ConfigPickersMenu.shortName(of: value.value)
  }

  private func create() async {
    creating = true
    defer { creating = false }
    do {
      let configPayload = selected.filter { _, value in !value.isEmpty }
      let thread = try await store.api.createThread(projectId: project.id, config: configPayload)
      dismiss()
      onCreated(thread.sessionId, nil)
    } catch {
      self.error = error.localizedDescription
    }
  }
}

struct ThreadRow: View {
  let title: String?
  let status: String?
  let origin: String
  /// Relative activity time ("2 ч назад") for history rows; live rows show a status badge instead.
  let dateText: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 3) {
      HStack(spacing: 6) {
        Text(title ?? "Без названия")
          .font(.body)
          .lineLimit(1)
          .accessibilityIdentifier("thread.row.\(title ?? "Без названия")")
        if origin == "remote" {
          Image(systemName: "iphone")
            .font(.caption2)
            .foregroundStyle(.teal)
        }
      }
      switch status {
      case "busy": Badge(text: "занят", color: .orange)
      case "waiting_permission": Badge(text: "ждёт разрешения", color: .red)
      case "idle": Badge(text: "свободен", color: .green)
      default:
        if let dateText {
          Text(dateText)
            .font(.caption2)
            .foregroundStyle(.tertiary)
        }
      }
    }
    .padding(.vertical, 2)
  }
}
