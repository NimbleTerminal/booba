package bubblehelp

import (
	"charm.land/bubbles/v2/key"
	"encoding/json"
	"nimbleterminal.dev/booba/actions"
	"strings"
	"testing"
)

type keymap struct {
	short []key.Binding
	full  [][]key.Binding
}

func (k keymap) ShortHelp() []key.Binding  { return k.short }
func (k keymap) FullHelp() [][]key.Binding { return k.full }
func TestHelpIdentityAndGroups(t *testing.T) {
	open := key.NewBinding(key.WithKeys("enter"), key.WithHelp("enter", "Open"))
	nav := key.NewBinding(key.WithKeys("up", "down"), key.WithHelp("↑/↓", "Navigate"))
	disabled := key.NewBinding(key.WithKeys("d"), key.WithHelp("d", "Delete"), key.WithDisabled())
	bad := key.NewBinding(key.WithKeys("ctrl+x enter"), key.WithHelp("x enter", "Macro"))
	km := keymap{[]key.Binding{open, disabled}, [][]key.Binding{{nav, open}, {bad, disabled}}}
	s, diag, err := Snapshot(km, "app", "list", 1, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if len(s.Actions) != 2 || len(s.Full) != 1 || s.Short[0] != s.Full[0][1] || len(s.Actions[1].Keys) != 2 || len(diag) != 1 {
		t.Fatalf("snapshot=%+v diagnostics=%+v", s, diag)
	}
	km.short = []key.Binding{nav, open}
	next, _, err := Snapshot(km, "app", "list", 2, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if next.Short[1] != s.Short[0] {
		t.Fatal("identity changed on reorder")
	}
}
func TestOverridesAndDisabled(t *testing.T) {
	binding := key.NewBinding(key.WithKeys("up", "k"), key.WithHelp("↑/k", "\x1b[31mMove up\x1b[0m"), key.WithDisabled())
	km := keymap{short: []key.Binding{binding}}
	s, _, err := Snapshot(km, "app", "list", 1, Options{IncludeDisabled: true, Customize: func(_ key.Binding, a *actions.Action) error { a.ID = "up"; p := 0; a.Preferred = &p; return nil }})
	if err != nil {
		t.Fatal(err)
	}
	a := s.Actions[0]
	if a.Enabled || a.Label != "Move up" || a.ID != "up" || a.Preferred == nil {
		t.Fatalf("%+v", a)
	}
}

func TestCompactIDsAndStatusLimit(t *testing.T) {
	bindings := []key.Binding{}
	for _, k := range "abcdefghijk" {
		bindings = append(bindings, key.NewBinding(key.WithKeys(string(k)), key.WithHelp(string(k), "Action "+string(k))))
	}
	km := keymap{bindings, [][]key.Binding{bindings}}
	s, _, err := Snapshot(km, "app", "list", 1, Options{})
	if err != nil {
		t.Fatal(err)
	}
	for _, a := range s.Actions {
		if len(a.ID) != 8 {
			t.Fatalf("expected eight-character ID, got %q", a.ID)
		}
	}
	if _, err := actions.EncodeProgramStatus(s, actions.ProgramStatus{Summary: "list"}); err != nil {
		t.Fatal(err)
	}
	// Each label is valid on its own, but the combined status is too large.
	_, _, err = Snapshot(km, "app", "list", 1, Options{Customize: func(_ key.Binding, a *actions.Action) error {
		a.Label = strings.Repeat("x", 200)
		return nil
	}})
	if err == nil || !strings.Contains(err.Error(), "2048") {
		t.Fatalf("expected OSC limit error, got %v", err)
	}
}

func TestStatusSummaryByteBoundary(t *testing.T) {
	binding := key.NewBinding(key.WithKeys("a"), key.WithHelp("a", "Action"))
	km := keymap{short: []key.Binding{binding}}
	// Repeated references and JSON escaping must count toward the decoded limit.
	for n := 1; n < 20; n++ {
		km.short = append(km.short, key.NewBinding(key.WithKeys("b"), key.WithHelp("b", strings.Repeat("界", n))))
	}
	s, _, _ := Snapshot(km, "app", "list", 1, Options{})
	data, err := json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	remaining := actions.MaxStatusMessageBytes - len(actions.MessageMarker) - len(data)
	// Use a smaller map if the fixture already exceeds the wire limit.
	for remaining < 1 || remaining > 255 {
		km.short = km.short[:len(km.short)-1]
		s, _, _ = Snapshot(km, "app", "list", 1, Options{})
		data, _ = json.Marshal(s)
		remaining = actions.MaxStatusMessageBytes - len(actions.MessageMarker) - len(data)
	}
	if _, _, err := Snapshot(km, "app", "list", 1, Options{Summary: strings.Repeat("x", remaining)}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := Snapshot(km, "app", "list", 1, Options{Summary: strings.Repeat("x", remaining+1)}); err == nil {
		t.Fatal("accepted oversized summary plus snapshot")
	}
}

func TestCompactOptionFitsLargeMapAndPreservesIdentity(t *testing.T) {
	var primary, more []key.Binding
	for _, pair := range [][2]string{
		{"left", "Rotate left"}, {"right", "Rotate right"}, {"up", "Tilt up"}, {"down", "Tilt down"}, {"n", "Next place"},
		{"w", "Map north"}, {"s", "Map south"}, {"a", "Map west"}, {"d", "Map east"}, {"+", "Camera closer"}, {"-", "Camera farther"},
		{"[", "Map zoom out"}, {"]", "Map zoom in"}, {"p", "Previous place"}, {"0", "Reset camera"}, {"r", "Auto rotate"}, {"o", "Projection"}, {"g", "Graphics"},
	} {
		b := key.NewBinding(key.WithKeys(pair[0]), key.WithHelp(pair[0], pair[1]))
		if len(primary) < 5 {
			primary = append(primary, b)
		} else {
			more = append(more, b)
		}
	}
	// Distinct multi-key hint ("↑/↓") must be preserved under Compact.
	nav := key.NewBinding(key.WithKeys("pageup", "pagedown"), key.WithHelp("PgUp/PgDn", "Elevation"))
	more = append(more, nav)

	km := keymap{short: primary, full: [][]key.Binding{primary, more}}
	if _, _, err := Snapshot(km, "map", "mapview3d", 1, Options{Summary: "Explore a textured 3D map"}); err == nil {
		t.Fatal("expected uncompacted 19-action map to exceed 2048-byte OSC 7501 budget")
	}

	s1, diag, err := Snapshot(km, "map", "mapview3d", 1, Options{Compact: true, Summary: "Explore a textured 3D map"})
	if err != nil || len(diag) != 0 {
		t.Fatalf("Compact snapshot failed: err=%v diag=%+v", err, diag)
	}
	if err := s1.Validate(); err != nil {
		t.Fatalf("Compact snapshot invalid: %v", err)
	}
	var sawEmptyHint, sawDistinctHint bool
	for _, a := range s1.Actions {
		if len(a.ID) > 4 {
			t.Fatalf("expected compact ID <= 4 chars, got %q", a.ID)
		}
		if len(a.Keys) == 1 && a.Hint == "" {
			sawEmptyHint = true
		}
		if a.Hint == "PgUp/PgDn" {
			sawDistinctHint = true
		}
	}
	if !sawEmptyHint || !sawDistinctHint {
		t.Fatalf("Compact hint handling mismatch: sawEmpty=%v sawDistinct=%v", sawEmptyHint, sawDistinctHint)
	}

	// Reordering bindings must preserve every action's generated compact ID.
	reordered := keymap{short: []key.Binding{primary[2], primary[0]}, full: [][]key.Binding{more, primary}}
	s2, _, err := Snapshot(reordered, "map", "mapview3d", 2, Options{Compact: true, Summary: "Explore a textured 3D map"})
	if err != nil {
		t.Fatal(err)
	}
	if s2.Short[0] != s1.Short[2] || s2.Short[1] != s1.Short[0] {
		t.Fatalf("Compact IDs changed on reorder: s1.Short=%v s2.Short=%v", s1.Short, s2.Short)
	}
}
