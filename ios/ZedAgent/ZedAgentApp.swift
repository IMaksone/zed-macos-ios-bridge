import SwiftUI

@main
struct ZedAgentApp: App {
  @StateObject private var store = Store()

  var body: some Scene {
    WindowGroup {
      Group {
        if store.settings.isConfigured {
          ProjectsView()
        } else {
          NavigationStack { SettingsView() }
        }
      }
      .environmentObject(store)
      .task {
        if store.settings.isConfigured {
          store.connect()
        }
      }
    }
  }
}
