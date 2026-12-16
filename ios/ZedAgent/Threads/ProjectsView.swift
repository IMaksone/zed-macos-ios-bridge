import SwiftUI

/// Projects list (one bridge = one Zed workspace).
struct ProjectsView: View {
  @EnvironmentObject var store: Store

  var body: some View {
    NavigationStack {
      List {
        if store.projects.isEmpty {
          HStack {
            Image(systemName: "tray")
            Text(store.connected ? "Нет проектов — откройте панель агента в Zed" : "Подключение…")
          }
          .foregroundStyle(.secondary)
        }
        ForEach(store.projects) { project in
          NavigationLink {
            ThreadListView(project: project)
          } label: {
            VStack(alignment: .leading, spacing: 4) {
              Label(project.name, systemImage: "folder")
                .font(.headline)
                .accessibilityIdentifier("project.name.\(project.id)")
              Text(project.cwd)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
              HStack(spacing: 6) {
                let busy = (project.sessions ?? []).filter(\.isBusy).count
                if busy > 0 {
                  Badge(text: "\(busy) занято", color: .orange)
                }
                Text("\((project.sessions ?? []).count) тредов")
                  .font(.caption2)
                  .foregroundStyle(.tertiary)
              }
            }
            .padding(.vertical, 2)
          }
        }

        if !store.permissions.isEmpty {
          Section("Ожидают разрешения") {
            ForEach(store.permissions) { permission in
              PermissionRow(permission: permission)
            }
          }
        }

        if !store.elicitations.isEmpty {
          Section("Вопросы агента") {
            ForEach(store.elicitations) { elicitation in
              NavigationLink {
                ChatView(sessionId: elicitation.sessionId, title: elicitation.message)
              } label: {
                Label(elicitation.message ?? "Вопрос агента", systemImage: "questionmark.bubble")
                  .font(.body)
                  .lineLimit(2)
                  .padding(.vertical, 2)
              }
            }
          }
        }
      }
      .navigationTitle("Zed Agent")
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          NavigationLink {
            SettingsView()
          } label: {
            Image(systemName: "gearshape")
        }
        }
        ToolbarItem(placement: .topBarLeading) {
          Circle()
            .fill(store.connected ? Color.green : Color.red)
            .frame(width: 10, height: 10)
            .help(store.connected ? "подключено" : "нет связи")
        }
      }
      .refreshable { await store.refreshAll() }
    }
  }
}

struct Badge: View {
  let text: String
  let color: Color

  var body: some View {
    Text(text)
      .font(.caption2)
      .padding(.horizontal, 6)
      .padding(.vertical, 2)
      .background(color.opacity(0.2), in: Capsule())
      .foregroundStyle(color)
  }
}
