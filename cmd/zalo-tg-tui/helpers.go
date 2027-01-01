package main

import (
	"fmt"
	"github.com/charmbracelet/x/ansi"
	"strings"
	"time"

	"github.com/charmbracelet/lipgloss"
)

func alignLine(width int, left, right string) string {
	if right == "" {
		return left
	}
	space := width - lipgloss.Width(left) - lipgloss.Width(right)
	if space < 1 {
		return left
	}
	return left + strings.Repeat(" ", space) + right
}

func commandBar(width int, items ...string) string {
	if len(items) == 0 {
		return ""
	}
	separator := ui.muted.Render("  ·  ")
	line := ui.muted.Render(items[0])
	for _, item := range items[1:] {
		next := line + separator + ui.muted.Render(item)
		if lipgloss.Width(next) > width {
			break
		}
		line = next
	}
	return line
}

func statusColor(value string) lipgloss.Color {
	switch strings.ToLower(value) {
	case "online":
		return ui.palette.green
	case "error":
		return ui.palette.red
	case "stopping":
		return ui.palette.yellow
	default:
		return ui.palette.cyan
	}
}

func toneLevel(tone string) (string, lipgloss.Color) {
	switch tone {
	case "success":
		return "ok", ui.palette.green
	case "info":
		return "info", ui.palette.muted
	case "warn":
		return "warn", ui.palette.yellow
	case "error":
		return "error", ui.palette.red
	default:
		return "debug", ui.palette.muted
	}
}

func uptime() string {
	total := int(time.Since(startedAt).Seconds())
	hours := total / 3600
	minutes := (total % 3600) / 60
	seconds := total % 60
	return fmt.Sprintf("%02d:%02d:%02d", hours, minutes, seconds)
}

func defaultString(value, fallback string) string {
	if strings.TrimSpace(value) == "" {
		return fallback
	}
	return value
}

func truncate(value string, width int) string {
	if width <= 0 {
		return ""
	}
	if lipgloss.Width(value) <= width {
		return value
	}
	return ansi.Truncate(value, width, "…")
}

func padRight(value string, width int) string {
	current := lipgloss.Width(value)
	if current >= width {
		return value
	}
	return value + strings.Repeat(" ", width-current)
}

func plural(count int) string {
	if count == 1 {
		return ""
	}
	return "s"
}

func clamp(value, low, high int) int {
	return min(high, max(low, value))
}

func activityViewportTop() int {
	return 4
}
