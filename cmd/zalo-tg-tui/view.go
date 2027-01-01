package main

import (
	"fmt"
	"github.com/charmbracelet/lipgloss"
	"github.com/charmbracelet/x/ansi"
	"strings"
)

func (m model) View() string {
	if m.selectMode && m.frozenView != "" {
		return m.clipboard + m.frozenView
	}
	return m.clipboard + m.renderFrame()
}

func (m model) renderFrame() string {
	w := m.width - 4
	if w < 36 || m.height < 8 {
		return truncate("zalo-tg   resize to 40 × 8", max(0, m.width-1))
	}
	brand := lipgloss.NewStyle().Bold(true).Render("zalo-tg") + "  " + ui.muted.Render("v"+m.state.Version)
	counts := fmt.Sprintf("%d topics   %d users   %s", m.state.Topics, m.state.Users, uptime())
	if w < 56 {
		counts = uptime()
	}
	top := alignLine(w, brand, ui.muted.Render(counts))
	service := func(name, status string) string {
		if w < 50 && name == "Telegram" {
			name = "TG"
		}
		return name + " " + lipgloss.NewStyle().Foreground(statusColor(status)).Render(defaultString(status, "waiting"))
	}
	status := strings.Join([]string{service("Bridge", m.state.Bridge), service("Telegram", m.state.Telegram), service("Zalo", m.state.Zalo)}, "   ")
	rule := lipgloss.NewStyle().Foreground(ui.palette.border).Render(strings.Repeat("─", w))
	mode := "live"
	if !m.activity.AtBottom() {
		mode = fmt.Sprintf("%d%%  G live", int(100*m.activity.ScrollPercent()))
	}
	if m.selectMode {
		mode = "paused   s resume"
	}
	if m.selection.has {
		mode = "y copy   esc clear"
	}
	title := alignLine(m.activity.Width, "Activity", ui.muted.Render(mode))
	body := title + "\n" + m.activity.View()
	if m.showDocs {
		heading := "Help"
		if m.focus == paneDocs {
			heading = lipgloss.NewStyle().Bold(true).Foreground(ui.palette.cyan).Render(heading)
		}
		docs := alignLine(m.docs.Width, heading, ui.muted.Render("? close")) + "\n" + m.docs.View()
		if w >= 104 {
			body = lipgloss.JoinHorizontal(lipgloss.Top, body, "   ", docs)
		} else {
			body = docs
		}
	}
	footer := commandBar(w, "↑↓ scroll", "? help", "^C stop", "s select", "G live", "F1 keys")
	if m.showDocs && w >= 104 {
		footer = commandBar(w, "tab focus", "↑↓ scroll", "? close", "^C stop")
	}
	if m.toast != "" || m.flash != "" {
		footer = ui.muted.Render(defaultString(m.toast, m.flash))
	}
	if m.help.ShowAll {
		footer = m.help.View(m.keys)
	}
	if w < 50 {
		status = strings.Replace(status, "Bridge ", "", 1)
	}
	return lipgloss.NewStyle().Padding(0, 2).MaxWidth(m.width).MaxHeight(m.height).Render(
		strings.Join([]string{top, ansi.Truncate(status, w, "…"), rule, body, rule, footer}, "\n"))
}

func eventLine(event activityEvent, width int) string {
	level, color := toneLevel(event.Tone)
	prefix := ui.muted.Render(event.Time) + "  "
	if width >= 62 {
		prefix += lipgloss.NewStyle().Foreground(color).Render(padRight(level, 5)) + "  "
	}
	labelWidth := 11
	if width < 48 {
		labelWidth = 7
	}
	label := strings.ToLower(event.Label)
	prefix += lipgloss.NewStyle().Foreground(ui.palette.cyan).Render(padRight(truncate(label, labelWidth), labelWidth)) + "  "
	message := strings.Join(strings.Fields(ansi.Strip(event.Message)), " ")
	message = truncate(message, width-lipgloss.Width(prefix))
	if event.Tone == "error" || event.Tone == "warn" {
		message = lipgloss.NewStyle().Foreground(color).Render(message)
	}
	return prefix + message
}

func (m model) buildActivityRows(width int) []activityRow {
	if len(m.state.Events) == 0 {
		return []activityRow{{rendered: ui.muted.Render("Waiting for activity…")}}
	}

	rows := make([]activityRow, 0, len(m.state.Events)+2)
	for _, event := range m.state.Events {
		rows = append(rows, activityRow{
			rendered: eventLine(event, width),
			plain:    plainEvent(event),
		})
	}
	if m.err != nil {
		text := "TUI event stream error: " + m.err.Error()
		rows = append(rows, activityRow{
			rendered: lipgloss.NewStyle().Foreground(ui.palette.red).Render(truncate(text, width)),
			plain:    text,
		})
	}
	if m.quitting {
		text := "Closing bridge dashboard safely…"
		rows = append(rows, activityRow{
			rendered: lipgloss.NewStyle().Foreground(ui.palette.yellow).Render(text),
			plain:    text,
		})
	}
	start, end, selected := m.selection.bounds(len(rows))
	if selected {
		for i := start; i <= end; i++ {
			plain := truncate(rows[i].plain, max(1, width-4))
			rows[i].rendered = lipgloss.NewStyle().
				Foreground(ui.palette.ink).
				Background(ui.palette.selection).
				Render(plain)
		}
	}
	return rows
}

func renderActivityRows(rows []activityRow) string {
	lines := make([]string, 0, len(rows))
	for _, row := range rows {
		lines = append(lines, row.rendered)
	}
	return strings.Join(lines, "\n")
}

func plainEvent(event activityEvent) string {
	level, _ := toneLevel(event.Tone)
	message := strings.ReplaceAll(event.Message, "\n", " ↵ ")
	return fmt.Sprintf("%s  %-5s  %-14s  %s", event.Time, level, truncate(event.Label, 14), message)
}
