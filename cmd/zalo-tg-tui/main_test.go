package main

import (
	"strings"
	"testing"

	"github.com/charmbracelet/lipgloss"
)

func TestSelectedActivityRowsDoNotFillViewportWidth(t *testing.T) {
	m := selectedRowsTestModel()

	const viewportWidth = 80
	rows := m.buildActivityRows(viewportWidth)
	if len(rows) != 3 {
		t.Fatalf("expected 3 rows, got %d", len(rows))
	}

	for i, row := range rows {
		if strings.Contains(row.rendered, "\n") {
			t.Fatalf("selected row %d contains a newline: %q", i, row.rendered)
		}
		if width := lipgloss.Width(row.rendered); width >= viewportWidth-1 {
			t.Fatalf("selected row %d reaches viewport edge: width=%d viewport=%d", i, width, viewportWidth)
		}
	}

	m.rows = rows
	text := m.selectedText()
	if !strings.Contains(text, "loading saved credentials") ||
		!strings.Contains(text, "menu synchronized") ||
		!strings.Contains(text, "Loaded 34 contact names") {
		t.Fatalf("selected text did not include full row content: %q", text)
	}
}

func TestCopySelectionClearsHighlightLikeOpenCode(t *testing.T) {
	m := selectedRowsTestModel()
	m.width = 100
	m.height = 20
	m.activity.Width = 80
	m.activity.Height = 10
	m.rows = m.buildActivityRows(80)

	cmd := m.copySelection()
	if cmd == nil {
		t.Fatal("expected clipboard command")
	}
	if m.selection.has || m.selection.active {
		t.Fatalf("copy should clear selection, got %#v", m.selection)
	}
	if m.clipboard == "" {
		t.Fatal("expected OSC52 clipboard fallback to be queued in view")
	}
	if !strings.HasPrefix(m.toast, "copied 3 lines") {
		t.Fatalf("unexpected toast: %q", m.toast)
	}
}

func selectedRowsTestModel() model {
	return model{
		state: serviceState{
			Events: []activityEvent{
				{Time: "03:15:19", Label: "ZALO LOGIN", Message: "loading saved credentials…", Tone: "info"},
				{Time: "03:15:19", Label: "COMMANDS", Message: "menu synchronized", Tone: "success"},
				{Time: "03:15:20", Label: "ZALO", Message: "Loaded 34 contact names (34 aliases, 618 friends)", Tone: "muted"},
			},
		},
		selection: selectionState{has: true, anchor: 0, cursor: 2},
	}
}

func TestFrameFitsTerminal(t *testing.T) {
	for _, w := range []int{40, 56, 80, 108, 160} {
		for _, docs := range []bool{false, true} {
			m := selectedRowsTestModel()
			m.width, m.height = w, 14
			m.state.Bridge, m.state.Telegram, m.state.Zalo = "starting", "waiting", "waiting"
			m.state.Version = "1.0.0"
			m.selection = selectionState{}
			m.state.Events[0].Message = strings.Repeat("Dữ liệu 世界 ", 15)
			m.showDocs = docs
			m.markdownFor = map[int]string{}
			for i := 0; i < w; i++ {
				m.markdownFor[i] = "Scroll with j/k"
			}
			m.layout()
			frame := m.View()
			if lipgloss.Width(frame) > w || lipgloss.Height(frame) != 14 || !strings.Contains(frame, "^C stop") {
				t.Fatalf("width %d docs %v, got %dx%d\n%s", w, docs, lipgloss.Width(frame), lipgloss.Height(frame), frame)
			}
			if !docs && w == 80 {
				t.Log("\n" + frame)
			}
			if docs && !strings.Contains(frame, "Scroll with j/k") {
				t.Fatal("help hidden")
			}
			if !docs && !strings.Contains(strings.Split(frame, "\n")[activityViewportTop()], "Dữ") {
				t.Fatal("mouse row mismatch")
			}
		}
	}
}
