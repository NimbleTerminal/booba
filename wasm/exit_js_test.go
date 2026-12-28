//go:build js && wasm

package wasm

import (
	"strings"
	"syscall/js"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
)

// quitModel renders one line and quits one frame after it learns the window
// size; on js the renderer needs that size before it paints anything.
type quitModel struct{}

type quitNow struct{}

func (quitModel) Init() tea.Cmd { return nil }
func (quitModel) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch msg.(type) {
	case tea.WindowSizeMsg:
		return quitModel{}, tea.Sequence(
			tea.Println("farewell from the model"),
			tea.Tick(20*time.Millisecond, func(time.Time) tea.Msg { return quitNow{} }),
		)
	case quitNow:
		return quitModel{}, tea.Quit
	}
	return quitModel{}, nil
}
func (quitModel) View() tea.View { return tea.NewView("farewell from the model") }

// TestRunPublishesExitToJavaScript pins the contract the browser adapter
// relies on: once the program has returned no Go function can be called, so
// Run must hand the unread output to JavaScript and flag the exit first.
func TestRunPublishesExitToJavaScript(t *testing.T) {
	global := js.Global()
	global.Set("bubbletea_exited", true) // stale value from an earlier program
	global.Set("bubbletea_final", "stale")

	p := NewProgram(quitModel{})
	if global.Get("bubbletea_exited").Truthy() {
		t.Fatal("NewProgram must reset bubbletea_exited")
	}
	if global.Get("bubbletea_final").Truthy() {
		t.Fatal("NewProgram must clear bubbletea_final")
	}

	global.Call("bubbletea_resize", 80, 24)
	if _, err := p.Run(); err != nil {
		t.Fatalf("Run: %v", err)
	}

	exited := global.Get("bubbletea_exited")
	if exited.Type() != js.TypeBoolean || !exited.Bool() {
		t.Fatalf("bubbletea_exited = %v, want true", exited)
	}
	final := global.Get("bubbletea_final")
	if final.Type() != js.TypeString {
		t.Fatalf("bubbletea_final has type %v, want string", final.Type())
	}
	if !strings.Contains(final.String(), "farewell from the model") {
		t.Fatalf("bubbletea_final = %q, want the final frame", final.String())
	}
}

// TestSupersededProgramDoesNotPublishExit covers a page that starts a second
// program while the first still runs (a Restart button). The second NewProgram
// takes over the bridge, so the first program's later exit must not flip
// bubbletea_exited or replace bubbletea_final under the program that is live.
func TestSupersededProgramDoesNotPublishExit(t *testing.T) {
	global := js.Global()
	first := NewProgram(quitModel{})
	global.Call("bubbletea_resize", 80, 24)
	NewProgram(quitModel{}) // supersedes first on the bridge

	if _, err := first.Run(); err != nil {
		t.Fatalf("Run: %v", err)
	}

	if global.Get("bubbletea_exited").Truthy() {
		t.Fatal("a superseded program must not set bubbletea_exited")
	}
	if final := global.Get("bubbletea_final"); final.Truthy() {
		t.Fatalf("a superseded program must not publish bubbletea_final, got %q", final.String())
	}
}

// A page that wraps bubbletea_read, to time or log it, is still reading this
// program. Its exit must reach the page like any other: the runtime is gone
// once Run returns, so output that is not handed over in bubbletea_final is
// lost, and nothing else tells the page that the program ended.
func TestRunPublishesExitWhenReadIsWrapped(t *testing.T) {
	global := js.Global()
	p := NewProgram(quitModel{})
	global.Call("eval", `(() => {
		const read = globalThis.bubbletea_read;
		globalThis.bubbletea_read = () => read();
	})()`)
	installNotify(t, `() => { (globalThis.__notified ??= []).push(globalThis.bubbletea_exited === true); }`)

	global.Call("bubbletea_resize", 80, 24)
	if _, err := p.Run(); err != nil {
		t.Fatalf("Run: %v", err)
	}

	if exited := global.Get("bubbletea_exited"); exited.Type() != js.TypeBoolean || !exited.Bool() {
		t.Fatalf("bubbletea_exited = %v, want true", exited)
	}
	if final := global.Get("bubbletea_final").String(); !strings.Contains(final, "farewell from the model") {
		t.Fatalf("bubbletea_final = %q, want the final frame", final)
	}
	calls := notified(t)
	if len(calls) == 0 || !calls[len(calls)-1].Bool() {
		t.Fatalf("the exit was not announced: %d notifications, none after bubbletea_exited was set", len(calls))
	}
}

func TestRunWaitsForPendingBoobaTerminalInit(t *testing.T) {
	global := js.Global()
	var resolveGate js.Value
	executor := js.FuncOf(func(_ js.Value, args []js.Value) any {
		resolveGate = args[0]
		return nil
	})
	defer executor.Release()

	gate := global.Get("Promise").New(executor)
	set := global.Get("Set").New()
	set.Call("add", gate)
	global.Set("__boobaPendingInits", set)
	defer global.Set("__boobaPendingInits", js.Undefined())

	// Let the initialization check see the pending promise, then finish
	// opening on the next turn. The host connects in its await continuation.
	connected := false
	connect := js.FuncOf(func(js.Value, []js.Value) any {
		global.Call("bubbletea_resize", 127, 41)
		connected = true
		return nil
	})
	defer connect.Release()
	gate.Call("then", connect)
	settle := js.FuncOf(func(js.Value, []js.Value) any {
		set.Call("delete", gate)
		resolveGate.Invoke()
		return nil
	})
	defer settle.Release()
	open := js.FuncOf(func(js.Value, []js.Value) any {
		global.Call("setTimeout", settle, 0)
		return nil
	})
	defer open.Release()

	p := NewProgram(sizeModel{onInit: func() {
		if !connected {
			t.Error("Model.Init ran before the terminal connected")
		}
	}})
	global.Call("setTimeout", open, 0)
	model, err := p.Run()
	if err != nil {
		t.Fatal(err)
	}
	want := tea.WindowSizeMsg{Width: 127, Height: 41}
	if got := model.(sizeModel).sizes; len(got) != 1 || got[0] != want {
		t.Fatalf("initial sizes = %v, want [%v]", got, want)
	}
}
