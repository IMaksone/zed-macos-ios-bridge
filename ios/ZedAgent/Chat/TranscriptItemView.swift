import SwiftUI

/// v2 transcript renderer (plan §6.5): messages, thoughts, tool calls,
/// raw kinds (plan/retry/compaction), child-session prefixes, usage.
struct TranscriptItemView: View {
  let item: TranscriptItem

  var body: some View {
    switch item.kind {
    case "message":
      MessageView(item: item)
    case "tool_call":
      ToolCallView(item: item)
    default:
      RawItemView(item: item)
    }
  }
}

private struct MessageView: View {
  let item: TranscriptItem

  /// Agent messages collapse to a short preview; tapping the bubble or the
  /// side chevron toggles. State survives streaming/reloads because item
  /// keys (`m:<messageId>`) are stable and the list identifies views by them.
  @State private var expanded = false

  private static let collapsedLines = 3

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      if item.role == "thought" {
        VStack(alignment: .leading, spacing: 4) {
          if let tag = item.subagent {
            SubagentBadge(tag: tag, compact: true)
          }
          HStack(alignment: .top, spacing: 6) {
            Image(systemName: "brain")
              .font(.caption2)
            Text(item.text ?? "")
              .font(.caption)
              .foregroundStyle(.secondary)
              .lineLimit(collapsed ? Self.collapsedLines : nil)
            Spacer(minLength: 0)
            if collapsible {
              Button {
                toggleExpanded()
              } label: {
                Image(systemName: expanded ? "chevron.up" : "chevron.down")
                  .font(.footnote.weight(.semibold))
                  .foregroundStyle(.secondary)
                  .frame(width: 28, height: 28)
                  .contentShape(Rectangle())
              }
              .buttonStyle(.borderless)
              .accessibilityLabel(expanded ? "Свернуть размышления" : "Развернуть размышления")
            }
          }
          .padding(8)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(.quaternary.opacity(0.4), in: RoundedRectangle(cornerRadius: 8))
          .onTapGesture {
            guard collapsible else { return }
            toggleExpanded()
          }
        }
      } else {
        let mine = item.role == "user"
        HStack(alignment: .bottom, spacing: 6) {
          if mine { Spacer(minLength: 40) }
          VStack(alignment: .leading, spacing: 6) {
            if let tag = item.subagent {
              SubagentBadge(tag: tag, compact: false)
            }
            if let images = item.images, !images.isEmpty {
              messageImages(images)
            }
            if let text = item.text, !text.isEmpty {
              Text(text)
                .font(mine ? .body : .callout)
                .textSelection(.enabled)
                .lineLimit(collapsed ? Self.collapsedLines : nil)
            }
          }
          .padding(10)
          .background(
            mine ? Color.accentColor.opacity(0.18) : Color(.secondarySystemBackground),
            in: RoundedRectangle(cornerRadius: 12)
          )
          .foregroundStyle(.primary)
          .onTapGesture {
            guard collapsible else { return }
            toggleExpanded()
          }
          if !mine {
            if collapsible {
              Button {
                toggleExpanded()
              } label: {
                Image(systemName: expanded ? "chevron.up" : "chevron.down")
                  .font(.footnote.weight(.semibold))
                  .foregroundStyle(.secondary)
                  .frame(width: 28, height: 28)
                  .contentShape(Rectangle())
              }
              .buttonStyle(.borderless)
              .accessibilityLabel(expanded ? "Свернуть сообщение" : "Развернуть сообщение")
            }
            Spacer(minLength: collapsible ? 10 : 40)
          }
        }
      }
    }
  }

  /// Collapse only agent messages/thoughts that clearly overflow the preview (≈3 lines).
  private var collapsible: Bool {
    guard item.role != "user", let text = item.text else { return false }
    return text.count > 160 || text.components(separatedBy: "\n").count > Self.collapsedLines
  }

  private var collapsed: Bool { collapsible && !expanded }

  private func toggleExpanded() {
    withAnimation(.easeInOut(duration: 0.2)) { expanded.toggle() }
  }

  @ViewBuilder
  private func messageImages(_ images: [TranscriptItem.TranscriptImage]) -> some View {
    ForEach(Array(images.enumerated()), id: \.offset) { _, image in
      if let data = Data(base64Encoded: image.data), let ui = UIImage(data: data) {
        Image(uiImage: ui)
          .resizable()
          .scaledToFit()
          .frame(maxWidth: 240, maxHeight: 240)
          .clipShape(RoundedRectangle(cornerRadius: 10))
      }
    }
  }
}

private struct ToolCallView: View {
  let item: TranscriptItem

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      if let tag = item.subagent {
        SubagentBadge(tag: tag, compact: true)
      }
      HStack(spacing: 6) {
        Image(systemName: icon)
          .foregroundStyle(color)
        VStack(alignment: .leading, spacing: 1) {
          Text(item.title ?? item.name ?? item.toolCallId ?? "tool")
            .font(.caption.weight(.medium))
            .lineLimit(1)
          if let path = item.locations?.first?.path {
            Text((path as NSString).lastPathComponent)
              .font(.caption2)
              .foregroundStyle(.tertiary)
              .lineLimit(1)
          }
        }
        Spacer()
        if let status = item.status {
          Badge(text: statusText(status), color: color)
        }
      }
      if let output = trimmed(item.rawOutput ?? item.text), !output.isEmpty {
        Text(output)
          .font(.caption2.monospaced())
          .foregroundStyle(.secondary)
          .lineLimit(6)
          .padding(6)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(.quaternary.opacity(0.3), in: RoundedRectangle(cornerRadius: 6))
      }
    }
    .padding(.vertical, 1)
  }

  private var icon: String {
    switch item.toolKind {
    case "read": return "doc.text"
    case "edit": return "pencil.line"
    case "delete": return "trash"
    case "execute": return "terminal"
    default: return "wrench.and.screwdriver"
    }
  }

  private var color: Color {
    switch item.status {
    case "pending": return .orange
    case "in_progress": return .blue
    case "completed", "success": return .green
    case "failed", "error": return .red
    default: return .secondary
    }
  }

  private func statusText(_ status: String) -> String {
    switch status {
    case "pending": return "ожидает"
    case "in_progress": return "выполняется"
    case "completed", "success": return "готово"
    case "failed", "error": return "ошибка"
    default: return status
    }
  }

  private func trimmed(_ s: String?) -> String? {
    guard let s else { return nil }
    let lines = s.split(separator: "\n", omittingEmptySubsequences: false)
    if lines.count > 6 { return lines.prefix(6).joined(separator: "\n") + "\n…" }
    return s
  }
}

private struct RawItemView: View {
  let item: TranscriptItem

  var body: some View {
    Label(title, systemImage: "sparkles")
      .font(.caption)
      .foregroundStyle(.secondary)
      .padding(6)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(.quaternary.opacity(0.3), in: RoundedRectangle(cornerRadius: 6))
  }

  private var title: String {
    switch item.sessionUpdate {
    case "plan": return "План обновлён"
    case "compaction", "session_compact": return "Компакция контекста"
    default: return item.sessionUpdate ?? "событие"
    }
  }
}

/// "🤖 git-manager · Коммит T2…" header for items produced by a subagent
/// (task tool child session).
private struct SubagentBadge: View {
  let tag: SubagentTag
  let compact: Bool

  var body: some View {
    HStack(spacing: 4) {
      Image(systemName: "person.2.fill")
        .font(.caption2)
      Text(label)
        .font(compact ? .caption2 : .caption)
        .lineLimit(1)
        .truncationMode(.tail)
    }
    .foregroundStyle(.teal)
    .padding(.horizontal, 6)
    .padding(.vertical, 2)
    .background(Color.teal.opacity(0.12), in: Capsule())
    .accessibilityLabel("Субагент: \(label)")
  }

  /// "title" when the task title is known, else agent name; agent is appended
  /// when both exist ("Коммит T2 · git-manager").
  private var label: String {
    switch (tag.title, tag.agent) {
    case (let title?, let agent?) where !title.isEmpty && !agent.isEmpty:
      return "\(title) · \(agent)"
    case (let title?, _) where !title.isEmpty:
      return title
    case (_, let agent?) where !agent.isEmpty:
      return agent
    default:
      return "субагент"
    }
  }
}
