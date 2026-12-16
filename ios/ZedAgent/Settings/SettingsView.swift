import SwiftUI

/// Server URL + token entry (QR pairing arrives in stage 4).
struct SettingsView: View {
  @EnvironmentObject var store: Store
  @State private var draftURL = ""
  @State private var draftToken = ""
  @State private var checkResult: String?
  @State private var checking = false

  var body: some View {
    Form {
      Section {
        TextField("Адрес демона", text: $draftURL)
          .accessibilityIdentifier("settings.url")
          .keyboardType(.URL)
          .autocorrectionDisabled()
          .textInputAutocapitalization(.never)
          .placeholder(when: draftURL.isEmpty) {
            Text("http://192.168.1.10:8787").foregroundStyle(.tertiary)
        }
        SecureField("Токен", text: $draftToken)
          .accessibilityIdentifier("settings.token")
          .autocorrectionDisabled()
          .textInputAutocapitalization(.never)
      } header: {
        Text("Подключение")
      } footer: {
        Text(
          "Адрес и токен демона на маке: ~/.zed-opencode-remote/config.json. Для доступа через интернет включите Tailscale на обоих устройствах и используйте https://<mac>.<tailnet>.ts.net:8787 (сервер — tailnet-IP из 'tailscale ip -4')."
        )
        .font(.caption)
      }

      Section {
        Button {
          Task { await check() }
        } label: {
          if checking { ProgressView() } else { Text("Проверить соединение") }
        }
        .accessibilityIdentifier("settings.check")
        .disabled(draftURL.isEmpty || checking)

        if let checkResult {
          Label(checkResult, systemImage: checkResult.hasPrefix("OK") ? "checkmark.circle" : "xmark.circle")
            .foregroundStyle(checkResult.hasPrefix("OK") ? .green : .red)
            .font(.callout)
        }
      }

      Section {
        Button("Сохранить и подключиться") {
          store.settings = ConnectionSettings(baseURL: draftURL, token: draftToken)
          store.connect()
        }
        .accessibilityIdentifier("settings.save")
        .disabled(draftURL.trimmingCharacters(in: .whitespaces).isEmpty || draftToken.isEmpty)

        if let error = store.lastError {
          Text(error).font(.caption).foregroundStyle(.red)
        }
      }
    }
    .navigationTitle("Настройки")
    .onAppear {
      draftURL = store.settings.baseURL
      draftToken = store.settings.token
    }
  }

  private func check() async {
    checking = true
    defer { checking = false }
    let api = ApiClient(baseURL: normalized(draftURL), token: draftToken)
    do {
      let health = try await api.health()
      checkResult = "OK — демонов отвечает, мостов: \(health.bridges)"
    } catch {
      checkResult = error.localizedDescription
    }
  }

  private func normalized(_ s: String) -> URL {
    var value = s.trimmingCharacters(in: .whitespaces)
    if !value.hasPrefix("http://") && !value.hasPrefix("https://") { value = "http://" + value }
    return URL(string: value) ?? URL(string: "http://127.0.0.1:8787")!
  }
}

extension View {
  func placeholder(when shouldShow: Bool, @ViewBuilder placeholder: () -> some View) -> some View {
    ZStack(alignment: .leading) {
      placeholder().opacity(shouldShow ? 1 : 0)
      self
    }
  }
}
