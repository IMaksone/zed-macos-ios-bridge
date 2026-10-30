import SwiftUI

/// Threads of one project: live (from the bridge) + history (session/list).
struct ThreadListView: View {
  let project: Project
  @EnvironmentObject var store: Store
  @State private var history: ThreadsResponse.History?
  @State private var historyError: String?
  @State private var creating = false
  @State private var createdSession: String?

  var body: some View {
    List {
      let live = project.sessions ?? []
      Section("Активные") {
        if live.isEmpty {
          Text("Нет открытых тредов").foregroundStyle(.secondary)
        }
        ForEach(live) { session in
          NavigationLink {
            ChatView(sessionId: session.sessionId, title: session.title)
          } label: {
            ThreadRow(title: session.title, sessionId: session.sessionId, status: session.status, origin: session.origin)
          }
        }
      }

      Section("История") {
        if let historyError {
          Text(historyError).font(.caption).foregroundStyle(.secondary)
        } else if let history {
          let liveIds = Set(live.map(\.sessionId))
          ForEach(history.sessions.filter { !liveIds.contains($0.sessionId) }) { item in
            NavigationLink {
              ChatView(sessionId: item.sessionId, title: item.title)
            } label: {
              ThreadRow(title: item.title, sessionId: item.sessionId, status: nil, origin: "zed")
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
        Task { await createThread() }
      } label: {
        if creating { ProgressView() } else { Image(systemName: "plus") }
      }
      .disabled(creating)
    }
    .task { await loadHistory() }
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

  private func createThread() async {
    creating = true
    defer { creating = false }
    do {
      let thread = try await store.api.createThread(projectId: project.id)
      createdSession = thread.sessionId
      await MainActor.run {
        // navigate by pushing via navigationDestination binding is overkill;
        // refresh project list and open via sheet-less link
      }
      await store.refreshProjects()
    } catch {
      store.lastError = error.localizedDescription
    }
  }
}

struct ThreadRow: View {
  let title: String?
  let sessionId: String
  let status: String?
  let origin: String

  var body: some View {
    VStack(alignment: .leading, spacing: 3) {
      HStack(spacing: 6) {
        Text(title ?? "Без названия")
          .font(.body)
          .lineLimit(1)
        if origin == "remote" {
          Image(systemName: "iphone")
            .font(.caption2)
            .foregroundStyle(.teal)
        }
      }
      HStack(spacing: 6) {
        Text(sessionId)
          .font(.caption2.monospaced())
          .foregroundStyle(.tertiary)
        switch status {
        case "busy": Badge(text: "занят", color: .orange)
        case "waiting_permission": Badge(text: "ждёт разрешения", color: .red)
        case "idle": Badge(text: "свободен", color: .green)
        default: EmptyView()
        }
      }
    }
    .padding(.vertical, 2)
  }
}
