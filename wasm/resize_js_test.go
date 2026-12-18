//go:build js && wasm

package wasm

import (
	"syscall/js"
	"testing"

	tea "charm.land/bubbletea/v2"
)

type sizeModel struct {
	sizes  []tea.WindowSizeMsg
	burst  bool
	onInit func()
}

func (m sizeModel) Init() tea.Cmd {
	if m.onInit != nil {
		m.onInit()
	}
	return nil
}

func (m sizeModel) View() tea.View { return tea.NewView("") }
func (m sizeModel) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	if size, ok := msg.(tea.WindowSizeMsg); ok {
		m.sizes = append(m.sizes, size)
		if m.burst {
			if len(m.sizes) == 1 {
				// No Send can complete while we're inside Update.
				for width := 114; width <= 300; width++ {
					js.Global().Call("bubbletea_resize", width, 38)
				}
			}
			if size.Width != 300 {
				return m, nil
			}
		}
		return m, tea.Quit
	}
	return m, nil
}

func TestResizeBurstWhileUpdating(t *testing.T) {
	p := NewProgram(sizeModel{burst: true})
	global := js.Global()
	global.Call("bubbletea_resize", 100, 30)
	global.Call("bubbletea_resize", 113, 37)
	global.Call("bubbletea_resize", 0, 0)
	global.Call("bubbletea_resize", 4096, 4096)
	model, err := p.Run()
	if err != nil {
		t.Fatal(err)
	}
	got := model.(sizeModel).sizes
	// At most one in flight and one pending in addition to the initial size.
	if len(got) < 2 || len(got) > 3 || got[0] != (tea.WindowSizeMsg{Width: 113, Height: 37}) ||
		got[len(got)-1] != (tea.WindowSizeMsg{Width: 300, Height: 38}) {
		t.Fatalf("unexpected resize sequence: %v", got)
	}
	for i := 1; i < len(got); i++ {
		if got[i].Width <= got[i-1].Width || got[i].Height != 38 {
			t.Fatalf("out-of-order resizes: %v", got)
		}
	}
}

func TestResizeDuringTerminalInit(t *testing.T) {
	global := js.Global()
	global.Set("__boobaPendingInits", global.Get("Set").New())
	defer global.Set("__boobaPendingInits", js.Undefined())

	p := NewProgram(sizeModel{})
	// Queue the adapter's initial resize ahead of waitForTerminalInit's
	// check. The JS event loop must be free to run that check afterwards.
	global.Call("setTimeout", global.Get("bubbletea_resize"), 0, 113, 37)
	model, err := p.Run()
	if err != nil {
		t.Fatal(err)
	}
	want := tea.WindowSizeMsg{Width: 113, Height: 37}
	if got := model.(sizeModel).sizes; len(got) != 1 || got[0] != want {
		t.Fatalf("initial sizes = %v, want [%v]", got, want)
	}
}
