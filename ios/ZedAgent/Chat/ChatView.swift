import SwiftUI

/// Chat: transcript + composer + stop + permission banner.
struct ChatView: View {
  let sessionId: String
  let title: String?

  @EnvironmentObject var store: Store
  @State private var transcript = Transcript()
  @State private var viewTitle: String?
  @State private var draft = ""
  @State private var sending = false
  @State private var error: String?
  @State private var autoScroll = true

  private var status: String { transcript.status }
  private var busy: Bool { status == "busy" || status == "waiting_permission" }
  private var openPermission: PermissionRequest? {
    store.permissions.first { $0.sessionId == sessionId }
  }

  var body: some View {
    VStack(spacing: 0) {
      if let permission = openPermission {
        PermissionBanner(permission: permission)
      }

      ScrollViewReader { proxy in
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 10) {
            ForEach(transcript.items) { item in
              TranscriptItemView(item: item)
                .id(item.key)
            }
            if let usage = transcript.usage, !usage.text.isEmpty {
              Text(usage.text)
                .font(.caption2)
                .foregroundStyle(.tertiary)
                .frame(maxWidth: .infinity, alignment: .trailing)
            }
          }
          .padding()
        }
        .defaultScrollAnchor(.bottom)
        .onChange(of: transcript.items.last?.key) { _, key in
          if autoScroll, let key { proxy.scrollTo(key, anchor: .bottom) }
        }
      }

      composer
    }
    .navigationTitle(viewTitle ?? title ?? sessionId.prefix(14).description)
    .navigationBarTitleDisplayMode(.inline)
    .task { await load() }
    .onDisappear { store.unsubscribe(sessionId: sessionId) }
  }

  private var composer: some View {
    HStack(alignment: .bottom, spacing: 8) {
      TextField("Сообщение…", text: $draft, axis: .vertical)
        .textFieldStyle(.roundedBorder)
        .lineLimit(1...5)
        .onSubmit { Task { await send() } }

      if busy {
        Button {
          Task { await stop() }
        } label: {
          Image(systemName: "stop.fill")
            .padding(10)
            .background(Color.red.opacity(0.15), in: Circle())
        }
        .foregroundStyle(.red)
        .disabled(status != "busy" && status != "waiting_permission")
        .help("Остановить ход")
      } else {
        Button {
          Task { await send() }
        } label: {
          if sending { ProgressView() } else { Image(systemName: "arrow.up.circle.fill").font(.title2) }
        }
        .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || sending)
      }
    }
    .padding(10)
    .background(.bar)
  }

  private func load() async {
    store.subscribe(sessionId: sessionId) { event in
      handle(event)
    }
    await reload()
  }

  private func reload() async {
    do {
      let response = try await store.api.transcript(sessionId: sessionId)
      transcript = Transcript(items: response.items, usage: response.usage, status: response.status)
      if let t = response.title { viewTitle = t }
      error = nil
    } catch {
      self.error = error.localizedDescription
    }
  }

  /// Live updates from WS: merge locally; on turn end refetch the authoritative snapshot.
  private func handle(_ event: DaemonEvent) {
    switch event.type {
    case "session/update":
      if let update = event.update {
        transcript.apply(update: update)
      }
    case "session/status":
      let newStatus = event.raw["status"] as? String ?? transcript.status
      transcript.status = newStatus
      if newStatus == "idle" {
        Task { await reload() }
      }
    default:
      break
    }
  }

  private func send() async {
    let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty, !busy else { return }
    sending = true
    defer { sending = false }
    do {
      try await store.api.send(sessionId: sessionId, text: text)
      draft = ""
      transcript.status = "busy"
      transcript.apply(update: [
        "sessionUpdate": "user_message_chunk",
        "messageId": "local-\(UUID().uuidString)",
        "content": ["type": "text", "text": text],
      ])
    } catch {
      self.error = error.localizedDescription
      if case ApiError.http(409, _) = error {
        transcript.status = "busy"
      }
    }
  }

  private func stop() async {
    do {
      try await store.api.cancel(sessionId: sessionId)
    } catch {
      self.error = error.localizedDescription
    }
  }
}

// MARK: - permission banner

struct PermissionBanner: View {
  let permission: PermissionRequest
  @EnvironmentObject var store: Store

  var body: some View {
    VStack(spacing: 8) {
      HStack(spacing: 8) {
        Image(systemName: "hand.raised.fill")
        Text("Агент ждёт разрешения")
          .font(.subheadline.weight(.semibold))
        Spacer()
      }
      HStack {
        ForEach(permission.options ?? []) { option in
          Button(option.name ?? option.id) {
            Task { await store.respond(permission, optionId: option.id) }
          }
          .buttonStyle(.borderedProminent)
          .tint(tint(for: option.id))
          .controlSize(.small)
        }
        Button("Отклонить") {
          Task {
            await store.respond(permission, optionId: "reject")
          }
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
      }
    }
    .padding(10)
    .background(Color.orange.opacity(0.12))
  }

  private func tint(for id: String) -> Color {
    id == "reject" ? .red : .accentColor
  }
}

struct PermissionRow: View {
  let permission: PermissionRequest
  @EnvironmentObject var store: Store

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(permission.sessionId)
        .font(.caption.monospaced())
        .foregroundStyle(.secondary)
      HStack {
        ForEach(permission.options ?? []) { option in
          Button(option.name ?? option.id) {
            Task { await store.respond(permission, optionId: option.id) }
          }
          .buttonStyle(.bordered)
          .controlSize(.mini)
        }
      }
    }
    .padding(.vertical, 2)
  }
}
