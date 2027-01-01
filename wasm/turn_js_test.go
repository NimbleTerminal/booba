//go:build js && wasm

package wasm

import (
	"syscall/js"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
)

// busyModel ticks every 5 ms and works for 20 ms per tick, as a program does
// whose frames take longer to draw than the time between them.
type busyModel struct{ ticks int }

type busyTick struct{}

func (busyModel) Init() tea.Cmd { return func() tea.Msg { return busyTick{} } }

func (m busyModel) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	if _, ok := msg.(busyTick); !ok {
		return m, nil
	}
	m.ticks++
	if m.ticks == 20 {
		return m, tea.Quit
	}
	draw := func() tea.Msg {
		for start := time.Now(); time.Since(start) < 20*time.Millisecond; {
		}
		return nil
	}
	return m, tea.Batch(draw, tea.Tick(5*time.Millisecond, func(time.Time) tea.Msg { return busyTick{} }))
}

func (busyModel) View() tea.View { return tea.NewView("") }

// A program that always has a tick due must still let the page run, or the
// browser tab freezes.
func TestBusyProgramLetsThePageRun(t *testing.T) {
	turns := 0
	running := true
	var onTimer js.Func
	onTimer = js.FuncOf(func(js.Value, []js.Value) any {
		turns++
		if running {
			js.Global().Call("setTimeout", onTimer, 0)
		}
		return nil
	})
	defer func() {
		running = false
		yieldToEventLoop(t) // Let the last timer fire before releasing it.
		yieldToEventLoop(t)
		onTimer.Release()
	}()
	p := NewProgram(busyModel{})
	js.Global().Call("setTimeout", onTimer, 0)
	if _, err := p.Run(); err != nil {
		t.Fatal(err)
	}
	// Node runs the page's timers about once in two of the program's waits, so
	// some 10 times here. A starved page gets no turn at all.
	if turns < 5 {
		t.Fatalf("the page ran %d times during 20 busy ticks, want at least 5", turns)
	}
}

// The filter may hold a message only when the page has waited too long. It asks
// for the page's next turn only after the last one, so a new request tells
// whether it waited.
func TestPageTurnsWaitOnlyForAStarvedPage(t *testing.T) {
	turns := &pageTurns{}
	defer turns.close()
	filter := func() (asked bool) {
		t.Helper()
		before := turns.next
		if got := turns.filter(nil, busyTick{}); got != (busyTick{}) {
			t.Fatalf("filter changed the message to %v", got)
		}
		return turns.next != before
	}
	if !filter() {
		t.Fatal("the first message did not ask the page for a turn")
	}
	turns.asked = time.Now().Add(time.Hour) // The page has all the time it needs.
	if filter() {
		t.Fatal("the filter waited for a page that was not starved")
	}
	turns.asked = time.Now().Add(-time.Hour)
	if !filter() {
		t.Fatal("the filter did not wait for a starved page")
	}
}
