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

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      if item.role == "thought" {
        Label {
          Text(item.text ?? "")
            .font(.caption)
            .foregroundStyle(.secondary)
        } icon: {
          Image(systemName: "brain")
            .font(.caption2)
        }
        .padding(8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.quaternary.opacity(0.4), in: RoundedRectangle(cornerRadius: 8))
      } else {
        let mine = item.role == "user"
        HStack {
          if mine { Spacer(minLength: 40) }
          Text(item.text ?? "")
            .font(mine ? .body : .callout)
            .padding(10)
            .background(
              mine ? Color.accentColor.opacity(0.18) : Color(.secondarySystemBackground),
              in: RoundedRectangle(cornerRadius: 12)
            )
            .foregroundStyle(mine ? .primary : .primary)
          if !mine { Spacer(minLength: 40) }
        }
      }
    }
  }
}

private struct ToolCallView: View {
  let item: TranscriptItem

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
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
