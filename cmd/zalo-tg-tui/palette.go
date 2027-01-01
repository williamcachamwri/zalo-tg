package main

import (
	"github.com/charmbracelet/lipgloss"
	"time"
)

type palette struct {
	ink, muted, border, selection, cyan, green, yellow, red lipgloss.Color
}

var ui = struct {
	palette palette
	muted   lipgloss.Style
}{
	palette: palette{ink: "255", muted: "245", border: "240", selection: "24", cyan: "37", green: "35", yellow: "172", red: "167"},
	muted:   lipgloss.NewStyle().Foreground(lipgloss.Color("245")),
}
var startedAt = time.Now()
