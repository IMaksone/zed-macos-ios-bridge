import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// Chat: transcript + composer + attachments + config pickers + stop + permission banner.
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

  // config pickers (model / effort / mode)
  @State private var config = SessionConfig()

  // attachments
  @State private var attachments: [DraftAttachment] = []
  @State private var photoItems: [PhotosPickerItem] = []
  @State private var showFileImporter = false
  @FocusState private var composerFocused: Bool

  /// Composer buttons match the single-line field height (~22pt body line + 2×10pt padding).
  private let composerButtonSide: CGFloat = 42

  private var status: String { transcript.status }
  private var busy: Bool { status == "busy" || status == "waiting_permission" }
  private var openPermission: PermissionRequest? {
    store.permissions.first { $0.sessionId == sessionId }
  }
  /// ACP v1 `toolCall` can be missing from a stale daemon snapshot — derive
  /// the details from the last not-yet-completed tool call in the transcript.
  private var fallbackToolCall: PermissionRequest.ToolCall? {
    guard openPermission?.toolCall == nil else { return nil }
    let toolItems = transcript.items.filter { $0.kind == "tool_call" }
    guard
      let pending = toolItems.last(where: { ($0.status ?? "pending") == "pending" })
        ?? toolItems.last(where: { $0.status != "completed" })
    else { return nil }
    return PermissionRequest.ToolCall(item: pending)
  }
  private var openElicitation: ElicitationRequest? {
    store.elicitations.first { $0.sessionId == sessionId }
  }

  var body: some View {
    VStack(spacing: 0) {
      if let elicitation = openElicitation {
        ElicitationBanner(elicitation: elicitation)
      }
      if let permission = openPermission {
        PermissionBanner(permission: permission, fallbackToolCall: fallbackToolCall)
      }
      if let error, !error.isEmpty {
        ErrorBanner(text: error)
      }

      ScrollViewReader { proxy in
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 10) {
            ForEach(transcript.items) { item in
              TranscriptItemView(item: item)
                .id(item.key)
            }
          }
          .padding()
        }
        .defaultScrollAnchor(.bottom)
        .scrollDismissesKeyboard(.interactively)
        .onTapGesture { composerFocused = false }
        .onChange(of: transcript.items.last?.key) { _, key in
          if autoScroll, let key { proxy.scrollTo(key, anchor: .bottom) }
        }
        .refreshable {
          // Pull-to-refresh: full reload from the daemon (history + live cache),
          // without yanking the user to the bottom.
          autoScroll = false
          await reload()
          await reloadConfig()
          autoScroll = true
        }
      }

      contextBar
      composer
    }
    .navigationTitle(viewTitle ?? title ?? sessionId.prefix(14).description)
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) {
        ConfigPickersMenu(config: config, busy: busy) { configId, value in
          Task { await applyConfig(configId: configId, value: value) }
        }
      }
    }
    .task { await load() }
    .onDisappear { store.unsubscribe(sessionId: sessionId) }
  }

  // MARK: context usage

  @ViewBuilder
  private var contextBar: some View {
    if let fill = transcript.usage?.fill {
      let usage = transcript.usage
      VStack(spacing: 2) {
        ProgressView(value: fill)
          .tint(fill > 0.9 ? .red : fill > 0.75 ? .orange : .green)
        HStack(spacing: 6) {
          Text("контекст \(Int((fill * 100).rounded()))%")
            .font(.caption2)
            .foregroundStyle(.tertiary)
          if let text = usage?.text, !text.isEmpty {
            Text(text)
              .font(.caption2)
              .foregroundStyle(.tertiary)
          }
          Spacer()
        }
      }
      .padding(.horizontal, 12)
      .padding(.top, 6)
    }
  }

  // MARK: composer

  private var composer: some View {
    VStack(spacing: 8) {
      if !attachments.isEmpty {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 8) {
            ForEach(attachments) { att in
              AttachmentChip(att: att) {
                attachments.removeAll { $0.id == att.id }
              }
            }
          }
          .padding(.horizontal, 12)
        }
      }

      HStack(alignment: .center, spacing: 10) {
        Menu {
          Button {
            showFileImporter = true
          } label: {
            Label("Файл", systemImage: "paperclip")
          }
          PhotosPicker(selection: $photoItems, matching: .images) {
            Label("Фото", systemImage: "photo")
          }
        } label: {
          Image(systemName: "plus")
            .font(.title2)
            .frame(width: composerButtonSide, height: composerButtonSide)
            .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .disabled(busy || sending)

        TextField("Сообщение…", text: $draft, axis: .vertical)
          .textFieldStyle(.plain)
          .lineLimit(1...6)
          .submitLabel(.send)
          .keyboardType(.default)
          .autocorrectionDisabled()
          .focused($composerFocused)
          .accessibilityIdentifier("chat.composer")
          .padding(.horizontal, 14)
          .padding(.vertical, 10)
          .background(Color(.tertiarySystemFill), in: inputShape)
          .onSubmit { Task { await send() } }

        if busy {
          Button {
            Task { await stop() }
          } label: {
            Image(systemName: "stop.fill")
              .frame(width: composerButtonSide, height: composerButtonSide)
              .contentShape(Rectangle())
          }
          .buttonStyle(.bordered)
          .tint(.red)
          .labelStyle(.iconOnly)
          .help("Остановить ход")
        } else {
          Button {
            Task { await send() }
          } label: {
            Group {
              if sending {
                ProgressView()
              } else {
                Image(systemName: "arrow.up.circle.fill")
                  .font(.title)
              }
            }
            .frame(width: composerButtonSide, height: composerButtonSide)
            .contentShape(Rectangle())
          }
          .buttonStyle(.borderless)
          .accessibilityIdentifier("chat.send")
          .disabled(
            (draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && attachments.isEmpty)
              || sending)
        }
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 8)
    }
    .background(.bar)
    .onChange(of: photoItems) { _, items in
      guard !items.isEmpty else { return }
      let current = items
      photoItems = []
      Task { await importPhotos(current) }
    }
    .fileImporter(isPresented: $showFileImporter, allowedContentTypes: [.item], allowsMultipleSelection: false) { result in
      if case .success(let urls) = result, let url = urls.first {
        importFile(url)
      }
    }
  }

  /// Capsule for one line, rounding smoothly as the input grows.
  private var inputShape: some InsettableShape {
    RoundedRectangle(cornerRadius: 20, style: .continuous)
  }

  // MARK: lifecycle

  private func load() async {
    store.subscribe(sessionId: sessionId) { event in
      handle(event)
    }
    await reload()
    await reloadConfig()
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

  private func reloadConfig() async {
    do {
      let response = try await store.api.sessionConfig(sessionId: sessionId)
      config = SessionConfig(options: response.configOptions, favorites: response.favorites ?? [:])
    } catch {
      // config is optional UX — keep silent
    }
  }

  /// Live updates from WS: merge locally; on turn end refetch the authoritative snapshot.
  private func handle(_ event: DaemonEvent) {
    switch event.type {
    case "session/update":
      if let update = event.update {
        transcript.apply(update: update, child: event.childTag)
      }
    case "session/status":
      let newStatus = event.raw["status"] as? String ?? transcript.status
      transcript.status = newStatus
      if newStatus == "idle" {
        Task { await reload() }
      }
    case "session/config":
      if let raw = event.raw["configOptions"] as? [[String: Any]],
        let data = try? JSONSerialization.data(withJSONObject: raw),
        let options = try? JSONDecoder().decode([ConfigOption].self, from: data)
      {
        config.options = options
      }
    case "bridge/hello":
      // Bridge (re)connected: live events may have been missed — resync.
      Task { await reload() }
    default:
      break
    }
  }

  // MARK: config pickers

  private func applyConfig(configId: String, value: String) async {
    do {
      let options = try await store.api.setConfig(sessionId: sessionId, configId: configId, value: value)
      if !options.isEmpty { config.options = options }
    } catch {
      self.error = error.localizedDescription
    }
  }

  // MARK: sending

  private func send() async {
    let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty || !attachments.isEmpty, !busy else { return }
    sending = true
    defer { sending = false }
    do {
      var prompt: [[String: Any]] = []
      if !text.isEmpty { prompt.append(["type": "text", "text": text]) }
      var sentImages: [TranscriptItem.TranscriptImage] = []
      for att in attachments {
        switch att.payload {
        case .image(let data, let mimeType):
          prompt.append([
            "type": "image",
            "data": data.base64EncodedString(),
            "mimeType": mimeType,
          ])
          sentImages.append(TranscriptItem.TranscriptImage(data: data.base64EncodedString(), mimeType: mimeType))
        case .file(let url, let name):
          let ref = try await upload(url: url, name: name)
          prompt.append(["type": "resource_link", "uri": ref.uri, "name": name])
        }
      }
      try await store.api.send(sessionId: sessionId, prompt: prompt)

      draft = ""
      attachments = []
      transcript.status = "busy"
      transcript.apply(update: [
        "sessionUpdate": "user_message_chunk",
        "messageId": "local-\(UUID().uuidString)",
        "content": ["type": "text", "text": text],
      ])
      for image in sentImages {
        transcript.apply(update: [
          "sessionUpdate": "user_message_chunk",
          "messageId": "local-\(UUID().uuidString)",
          "content": ["type": "image", "data": image.data, "mimeType": image.mimeType],
        ])
      }
    } catch {
      self.error = error.localizedDescription
      if case ApiError.http(409, _) = error {
        transcript.status = "busy"
      }
    }
  }

  private func upload(url: URL, name: String) async throws -> FileRef {
    let scoped = url.startAccessingSecurityScopedResource()
    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
    let data = try Data(contentsOf: url)
    return try await store.api.uploadFile(name: name, data: data)
  }

  private func stop() async {
    do {
      try await store.api.cancel(sessionId: sessionId)
    } catch {
      self.error = error.localizedDescription
    }
  }

  // MARK: attachment import

  private func importPhotos(_ items: [PhotosPickerItem]) async {
    for item in items {
      guard let data = try? await item.loadTransferable(type: Data.self) else { continue }
      if let image = UIImage(data: data)?.downscaled(maxSide: 2048),
        let jpeg = image.jpegData(compressionQuality: 0.75)
      {
        attachments.append(DraftAttachment(payload: .image(jpeg, "image/jpeg")))
      } else {
        attachments.append(DraftAttachment(payload: .image(data, "application/octet-stream")))
      }
    }
  }

  private func importFile(_ url: URL) {
    let name = url.lastPathComponent
    attachments.append(DraftAttachment(payload: .file(url, name)))
  }
}

// MARK: - config pickers menu

/// Toolbar menu: model (favorites only) / reasoning effort / agent + extra options.
struct ConfigPickersMenu: View {
  let config: SessionConfig
  let busy: Bool
  let onSelect: (String, String) -> Void

  private var model: ConfigOption? { config.option("model") }
  private var effort: ConfigOption? { config.option("effort") }
  private var mode: ConfigOption? { config.option("mode") }

  private var hasAny: Bool { !config.options.isEmpty }

  /// "zai-coding-plan/glm-5.3" → "glm-5.3" (display names come from options when present).
  static func shortName(of value: String) -> String {
    let parts = value.split(separator: "/")
    return parts.last.map(String.init) ?? value
  }

  private var currentModelName: String? {
    guard let model, let current = model.currentValue else { return nil }
    if let name = model.options.first(where: { $0.value == current })?.name { return name }
    return Self.shortName(of: current)
  }

  var body: some View {
    Menu {
      if !hasAny {
        Text("Конфигурация появится после")
        Text("перезапуска панели агента в Zed")
      } else {
        if let model {
          ConfigOptionSection(
            title: "Модель", icon: "sparkles", option: model, values: config.modelValues(for: model),
            busy: busy, onSelect: onSelect)
        }
        if let effort {
          ConfigOptionSection(
            title: "Размышления", icon: "brain", option: effort, values: effort.options,
            busy: busy, onSelect: onSelect)
        }
        if let mode {
          ConfigOptionSection(
            title: "Агент", icon: "person.crop.square", option: mode, values: mode.options,
            busy: busy, onSelect: onSelect)
        }
        ForEach(config.pickers.filter { !["model", "effort", "mode"].contains($0.key) }) { extra in
          ConfigOptionSection(
            title: extra.label, icon: "slider.horizontal.3", option: extra, values: extra.options,
            busy: busy, onSelect: onSelect)
        }
      }
    } label: {
      HStack(spacing: 4) {
        Image(systemName: "sparkles")
        if let name = currentModelName {
          Text(name)
            .font(.caption)
            .lineLimit(1)
        }
      }
      .foregroundStyle(.primary)
    }
  }
}

private struct ConfigOptionSection: View {
  let title: String
  let icon: String
  let option: ConfigOption
  let values: [ConfigOptionValue]
  let busy: Bool
  let onSelect: (String, String) -> Void

  var body: some View {
    Section(title) {
      if values.isEmpty {
        Text("Нет значений").foregroundStyle(.secondary)
      }
      ForEach(values) { value in
        optionButton(value)
      }
    }
  }

  private func optionButton(_ value: ConfigOptionValue) -> some View {
    let isSelected: Bool = option.currentValue == value.value
    return Button {
      onSelect(option.key, value.value)
    } label: {
      HStack {
        if isSelected {
          Label(value.label, systemImage: "checkmark")
        } else {
          Text(value.label)
        }
      }
    }
    .disabled(busy || isSelected)
  }
}

// MARK: - attachments

struct DraftAttachment: Identifiable {
  let id = UUID()
  var payload: Payload

  enum Payload {
    case image(Data, String) // jpeg data + mime
    case file(URL, String) // url + display name
  }

  var name: String {
    switch payload {
    case .image: return "Фото"
    case .file(_, let name): return name
    }
  }
}

struct AttachmentChip: View {
  let att: DraftAttachment
  let onRemove: () -> Void

  var body: some View {
    HStack(spacing: 6) {
      switch att.payload {
      case .image(let data, _):
        if let ui = UIImage(data: data) {
          Image(uiImage: ui)
            .resizable()
            .scaledToFill()
            .frame(width: 34, height: 34)
            .clipShape(RoundedRectangle(cornerRadius: 6))
        } else {
            Image(systemName: "photo")
        }
      case .file:
        Image(systemName: "doc")
          .foregroundStyle(.secondary)
      }
      Text(att.name)
        .font(.caption)
        .lineLimit(1)
        .frame(maxWidth: 120, alignment: .leading)
      Button(action: onRemove) {
        Image(systemName: "xmark.circle.fill")
          .foregroundStyle(.secondary)
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Убрать вложение")
    }
    .padding(6)
    .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 10))
  }
}

// MARK: - banners

struct ErrorBanner: View {
  let text: String

  var body: some View {
    HStack(spacing: 8) {
      Image(systemName: "exclamationmark.triangle.fill")
      Text(text)
        .font(.caption)
        .lineLimit(2)
      Spacer()
    }
    .padding(8)
    .background(Color.red.opacity(0.12))
    .foregroundStyle(.red)
  }
}

extension UIImage {
  /// Downscale so the longest side ≤ maxSide (keeps prompt payloads small).
  func downscaled(maxSide: CGFloat) -> UIImage {
    let longest = max(size.width, size.height)
    guard longest > maxSide else { return self }
    let scale = maxSide / longest
    let newSize = CGSize(width: size.width * scale, height: size.height * scale)
    let renderer = UIGraphicsImageRenderer(size: newSize)
    return renderer.image { _ in draw(in: CGRect(origin: .zero, size: newSize)) }
  }
}

// MARK: - elicitation banner (agent question)

/// Agent question (`elicitation/create`): message + dynamic form from the
/// JSON schema, answered with accept/decline (races Zed's own dialog).
struct ElicitationBanner: View {
  let elicitation: ElicitationRequest
  @EnvironmentObject var store: Store
  @State private var textValues: [String: String] = [:]
  @State private var boolValues: [String: Bool] = [:]
  @State private var sending = false

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: .top, spacing: 8) {
        Image(systemName: "questionmark.bubble.fill")
          .foregroundStyle(.mint)
        Text(elicitation.message ?? "Агент ждёт ответа")
          .font(.subheadline.weight(.semibold))
          .fixedSize(horizontal: false, vertical: true)
        Spacer()
      }

      if elicitation.mode == "url", let urlString = elicitation.url, let url = URL(string: urlString) {
        Link(destination: url) {
          Label(urlString, systemImage: "link")
            .lineLimit(1)
        }
      } else if let schema = elicitation.schema {
        ForEach(schema.properties) { property in
          field(property)
        }
      }

      HStack {
        Button {
          Task { await answer(accept: true) }
        } label: {
          if sending { ProgressView() } else { Text("Ответить") }
        }
        .buttonStyle(.borderedProminent)
        .controlSize(.small)
        .disabled(sending || !valid)

        Button("Отклонить") {
          Task { await answer(accept: false) }
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
        .disabled(sending)

        Spacer()
      }
    }
    .padding(10)
    .background(Color.mint.opacity(0.12))
    .onAppear { preselect() }
  }

  // MARK: fields

  /// Radio-style option row: full-width tap target, label wraps to as many lines as needed.
  private func choiceRow(
    _ property: ElicitationRequest.Schema.Property, choice: ElicitationRequest.Choice
  ) -> some View {
    let isSelected = textValues[property.key] == choice.value
    return Button {
      textValues[property.key] = choice.value
    } label: {
      HStack(alignment: .top, spacing: 10) {
        Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
          .font(.subheadline)
          .foregroundStyle(isSelected ? .mint : .secondary)
        Text(choice.label)
          .font(.subheadline)
          .foregroundStyle(.primary)
          .multilineTextAlignment(.leading)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 0)
      }
      .padding(.vertical, 2)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(isSelected ? .isSelected : [])
  }

  @ViewBuilder
  private func field(_ property: ElicitationRequest.Schema.Property) -> some View {
    switch property.kind {
    case .choice(let choices):
      VStack(alignment: .leading, spacing: 6) {
        Text(property.title)
          .font(.caption)
          .foregroundStyle(.secondary)
          .fixedSize(horizontal: false, vertical: true)
        ForEach(choices, id: \.value) { choice in
          choiceRow(property, choice: choice)
        }
      }
    case .boolean:
      Toggle(property.title, isOn: boolBinding(property))
    case .text:
      VStack(alignment: .leading, spacing: 2) {
        Text(property.title).font(.caption).foregroundStyle(.secondary)
        TextField(property.title, text: textBinding(property))
          .textFieldStyle(.roundedBorder)
      }
    case .number:
      VStack(alignment: .leading, spacing: 2) {
        Text(property.title).font(.caption).foregroundStyle(.secondary)
        TextField(property.title, text: textBinding(property))
          .keyboardType(.decimalPad)
          .textFieldStyle(.roundedBorder)
      }
    }
  }

  private func textBinding(_ property: ElicitationRequest.Schema.Property) -> Binding<String> {
    Binding(
      get: { textValues[property.key] ?? "" },
      set: { textValues[property.key] = $0 }
    )
  }

  private func boolBinding(_ property: ElicitationRequest.Schema.Property) -> Binding<Bool> {
    Binding(
      get: { boolValues[property.key] ?? false },
      set: { boolValues[property.key] = $0 }
    )
  }

  /// Sensible defaults: first choice preselected.
  private func preselect() {
    guard let schema = elicitation.schema else { return }
    for property in schema.properties {
      if case .choice(let choices) = property.kind, let first = choices.first {
        if textValues[property.key] == nil { textValues[property.key] = first.value }
      }
    }
  }

  private var valid: Bool {
    guard let schema = elicitation.schema else { return true }
    for property in schema.properties where property.required {
      switch property.kind {
      case .choice:
        if textValues[property.key] == nil { return false }
      case .text:
        if (textValues[property.key] ?? "").isEmpty { return false }
      case .number:
        if Double(textValues[property.key] ?? "") == nil { return false }
      case .boolean:
        break // toggles always have a value
      }
    }
    return true
  }

  private func answer(accept: Bool) async {
    sending = true
    defer { sending = false }
    if !accept {
      await store.respondElicitation(elicitation, action: "decline")
      return
    }
    var content: [String: Any] = [:]
    if let schema = elicitation.schema {
      for property in schema.properties {
        switch property.kind {
        case .choice:
          if let v = textValues[property.key] { content[property.key] = v }
        case .text:
          if let v = textValues[property.key], !v.isEmpty { content[property.key] = v }
        case .number:
          if let v = textValues[property.key], let d = Double(v) { content[property.key] = d }
        case .boolean:
          if let v = boolValues[property.key] { content[property.key] = v }
        }
      }
    }
    await store.respondElicitation(
      elicitation, action: "accept", content: elicitation.schema != nil ? content : nil)
  }
}

// MARK: - permission banner

/// `session/request_permission` (ACP v1): tool call details + typed options.
/// Allow options render as prominent buttons (wrapped), reject — red bordered.
struct PermissionBanner: View {
  let permission: PermissionRequest
  var fallbackToolCall: PermissionRequest.ToolCall? = nil
  @EnvironmentObject var store: Store
  @State private var showInput = false

  private var toolCall: PermissionRequest.ToolCall? {
    permission.toolCall ?? fallbackToolCall
  }

  private var allowOptions: [PermissionRequest.Option] {
    (permission.options ?? []).filter { !$0.isReject }
  }

  private var rejectOption: PermissionRequest.Option? {
    (permission.options ?? []).first { $0.isReject }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: .top, spacing: 8) {
        Image(systemName: "hand.raised.fill")
          .foregroundStyle(.orange)
        VStack(alignment: .leading, spacing: 2) {
          Text("Агент ждёт разрешения")
            .font(.subheadline.weight(.semibold))
          if let title = toolCall?.displayName, !title.isEmpty {
            Text(title)
              .font(.subheadline)
              .fixedSize(horizontal: false, vertical: true)
          }
          if let tool = toolCall?.name, !tool.isEmpty, tool != toolCall?.title {
            Text(tool)
              .font(.caption.monospaced())
              .foregroundStyle(.secondary)
          }
          if let paths = toolCall?.locations?.compactMap(\.path).filter({ !$0.isEmpty }),
            !paths.isEmpty
          {
            Text(paths.joined(separator: "\n"))
              .font(.caption2.monospaced())
              .foregroundStyle(.secondary)
              .lineLimit(3)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
        Spacer(minLength: 0)
      }

      if showInput, let preview = inputPreview {
        Text(preview)
          .font(.caption2.monospaced())
          .foregroundStyle(.secondary)
          .textSelection(.enabled)
          .frame(maxWidth: .infinity, alignment: .leading)
          .fixedSize(horizontal: false, vertical: true)
          .lineLimit(16)
          .padding(8)
          .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 8))
      }

      if inputPreview != nil {
        Button(showInput ? "Скрыть параметры" : "Показать параметры") {
          showInput.toggle()
        }
        .font(.caption)
        .buttonStyle(.borderless)
      }

      if !(permission.options ?? []).isEmpty {
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 8) {
            ForEach(allowOptions) { option in
              allowButton(option)
            }
          }
          VStack(alignment: .leading, spacing: 8) {
            ForEach(allowOptions) { option in
              allowButton(option)
                .frame(maxWidth: .infinity)
            }
          }
        }
        Button(rejectOption.map(label(for:)) ?? "Отклонить") {
          Task {
            await store.respond(permission, optionId: rejectOption?.optionId ?? "reject")
          }
        }
        .buttonStyle(.bordered)
        .tint(.red)
        .controlSize(.small)
        .frame(maxWidth: .infinity)
      } else {
        // Legacy/no options — a plain reject is the only safe answer.
        Button("Отклонить") {
          Task { await store.respond(permission, optionId: "reject") }
        }
        .buttonStyle(.bordered)
        .tint(.red)
        .controlSize(.small)
        .frame(maxWidth: .infinity)
      }
    }
    .padding(10)
    .background(Color.orange.opacity(0.12))
  }

  private func allowButton(_ option: PermissionRequest.Option) -> some View {
    Button(label(for: option)) {
      Task { await store.respond(permission, optionId: option.optionId) }
    }
    .buttonStyle(.borderedProminent)
    .controlSize(.small)
  }

  /// Prefer the ACP kind semantics; fall back to the agent-provided name.
  private func label(for option: PermissionRequest.Option) -> String {
    switch option.kind {
    case .allowOnce: return "Разрешить один раз"
    case .allowAlways: return "Разрешить всегда"
    case .rejectOnce: return "Отклонить"
    case nil: return option.name ?? option.optionId
    }
  }

  /// Pretty tool input for the expandable preview (v1: object, pre-v1: JSON string).
  private var inputPreview: String? {
    guard let raw = toolCall?.rawInput else { return nil }
    if let string = raw.value as? String {
      let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else { return nil }
      return prettyJSON(trimmed.data(using: .utf8)) ?? trimmed
    }
    let object = raw.value as AnyObject
    if object.isEqual(NSNull.self) { return nil }
    if let data = try? JSONSerialization.data(withJSONObject: raw.value, options: [.prettyPrinted, .sortedKeys]),
      let text = String(data: data, encoding: .utf8)
    {
      return text == "{}" || text == "[]" ? nil : text
    }
    let description = String(describing: raw.value)
    return (description == "{}" || description.isEmpty) ? nil : description
  }

  private func prettyJSON(_ data: Data?) -> String? {
    guard let data,
      let obj = try? JSONSerialization.jsonObject(with: data),
      let pretty = try? JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys]),
      let text = String(data: pretty, encoding: .utf8)
    else { return nil }
    return text == "{}" ? nil : text
  }
}

struct PermissionRow: View {
  let permission: PermissionRequest
  @EnvironmentObject var store: Store

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(permission.toolCall?.displayName ?? "запрос разрешения")
        .font(.subheadline)
        .lineLimit(2)
      Text(permission.sessionId)
        .font(.caption2.monospaced())
        .foregroundStyle(.tertiary)
        .lineLimit(1)
      HStack {
        ForEach(permission.options ?? []) { option in
          Button(option.name ?? option.optionId) {
            Task { await store.respond(permission, optionId: option.optionId) }
          }
          .buttonStyle(.bordered)
          .tint(option.isReject ? .red : .accentColor)
          .controlSize(.mini)
        }
      }
    }
    .padding(.vertical, 2)
  }
}
