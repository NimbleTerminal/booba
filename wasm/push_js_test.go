//go:build js && wasm

package wasm

import (
	"syscall/js"
	"testing"
	"time"
)

// installNotify evaluates script, registers the function it yields as the
// page's window.bubbletea_notify, and removes it again after the test. Each
// script records what it saw in globalThis.__notified.
func installNotify(t *testing.T, script string) {
	t.Helper()
	global := js.Global()
	global.Delete("__notified")
	global.Set("bubbletea_notify", global.Call("eval", script))
	t.Cleanup(func() {
		global.Delete("bubbletea_notify")
		global.Delete("__notified")
	})
}

// notified returns what the installed notify function recorded.
func notified(t *testing.T) []js.Value {
	t.Helper()
	list := js.Global().Get("__notified")
	if list.IsUndefined() {
		return nil
	}
	out := make([]js.Value, list.Length())
	for i := range out {
		out[i] = list.Index(i)
	}
	return out
}

// yieldToEventLoop returns once the JavaScript event loop has run: it waits
// for a timer callback, which only the event loop can call, and the event loop
// runs every queued microtask before it. A sleep is no substitute. Go returns
// to JavaScript only when no goroutine can run, so a sleep that ends while Go
// is still busy (a garbage collection, a slow machine) never lets the page run.
func yieldToEventLoop(t *testing.T) {
	t.Helper()
	ran := make(chan struct{})
	var cb js.Func
	cb = js.FuncOf(func(js.Value, []js.Value) any {
		close(ran)
		return nil
	})
	defer cb.Release()
	js.Global().Call("setTimeout", cb, 0)
	select {
	case <-ran:
	case <-time.After(2 * time.Second):
		t.Fatal("the JavaScript event loop never ran the timer")
	}
}

// writeOutput writes s the way Bubble Tea does: to the io.Writer that
// NewProgram passed to tea.WithOutput.
func writeOutput(t *testing.T, p *Program, s string) {
	t.Helper()
	if n, err := p.toJS.Write([]byte(s)); err != nil || n != len(s) {
		t.Fatalf("Write(%q) = %d, %v", s, n, err)
	}
}

// The page decides how to poll from this flag: without it a program is taken
// for one that never notifies.
func TestNewProgramAnnouncesPush(t *testing.T) {
	global := js.Global()
	global.Delete("bubbletea_push")
	NewProgram(quitModel{})
	push := global.Get("bubbletea_push")
	if push.Type() != js.TypeBoolean || !push.Bool() {
		t.Fatalf("bubbletea_push = %v, want true", push)
	}
}

// A call from Go into the page is synchronous, and a page function that calls
// bubbletea_read re-enters Go on the goroutine that is writing. The
// notification must therefore come after Write has released the buffer: under
// its lock, this read never returns and the writer is stuck for good, which
// is why the write runs on a goroutine the test can give up on.
func TestNotifyMayReadSynchronously(t *testing.T) {
	p := NewProgram(quitModel{})
	installNotify(t, `() => { (globalThis.__notified ??= []).push(bubbletea_read()); }`)

	written := make(chan error, 1)
	go func() {
		_, err := p.toJS.Write([]byte("hello"))
		written <- err
	}()
	select {
	case err := <-written:
		if err != nil {
			t.Fatalf("Write: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Write never returned: the read made from inside notify is waiting for a lock the writer holds")
	}

	got := notified(t)
	if len(got) != 1 || got[0].Type() != js.TypeString || got[0].String() != "hello" {
		t.Fatalf("reads made from inside notify = %v, want [hello]", got)
	}
}

// The adapter reads in a microtask, which cannot run while Go is still
// running. Everything written before Go next yields to the event loop (a
// frame Bubble Tea writes in pieces) is therefore one read, in order.
func TestWritesBeforeYieldingAreOneRead(t *testing.T) {
	p := NewProgram(quitModel{})
	installNotify(t, `(() => {
		let queued = false;
		globalThis.__notified = [];
		return () => {
			if (queued) return;
			queued = true;
			queueMicrotask(() => { queued = false; __notified.push(bubbletea_read()); });
		};
	})()`)

	writeOutput(t, p, "one ")
	writeOutput(t, p, "two ")
	writeOutput(t, p, "three")
	if got := notified(t); len(got) != 0 {
		t.Fatalf("the page read %v while Go was still writing", got)
	}

	yieldToEventLoop(t)

	got := notified(t)
	if len(got) != 1 || got[0].String() != "one two three" {
		t.Fatalf("reads = %v, want one read of %q", got, "one two three")
	}
}

// Output is announced while the program runs, and the exit is announced once
// bubbletea_exited is set, so the page does not wait for a poll to see either.
// The page registers its function before the program exists here; the test
// above registers it afterwards.
func TestRunNotifiesOutputAndThenExit(t *testing.T) {
	global := js.Global()
	installNotify(t, `() => { (globalThis.__notified ??= []).push(globalThis.bubbletea_exited === true); }`)

	p := NewProgram(quitModel{})
	if global.Get("bubbletea_notify").Type() != js.TypeFunction {
		t.Fatal("NewProgram must leave the page's bubbletea_notify in place")
	}
	global.Call("bubbletea_resize", 80, 24)
	if _, err := p.Run(); err != nil {
		t.Fatalf("Run: %v", err)
	}

	calls := notified(t)
	if len(calls) < 2 {
		t.Fatalf("got %d notifications, want output and then the exit", len(calls))
	}
	last := len(calls) - 1
	for i, sawExited := range calls {
		if sawExited.Bool() != (i == last) {
			t.Fatalf("notification %d of %d saw bubbletea_exited = %v; only the last may, and it must",
				i+1, len(calls), sawExited.Bool())
		}
	}
}

// A program that a later NewProgram has superseded on the bridge writes to a
// buffer no page reads. Its output and its exit must not wake the page that
// is now reading the live program.
func TestSupersededProgramDoesNotNotify(t *testing.T) {
	global := js.Global()
	first := NewProgram(quitModel{})
	global.Call("bubbletea_resize", 80, 24)
	second := NewProgram(quitModel{}) // supersedes first on the bridge
	installNotify(t, `() => { (globalThis.__notified ??= []).push(true); }`)

	if _, err := first.Run(); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if got := notified(t); len(got) != 0 {
		t.Fatalf("a superseded program notified the page %d times", len(got))
	}

	writeOutput(t, second, "live")
	if got := notified(t); len(got) != 1 {
		t.Fatalf("the live program notified %d times, want 1", len(got))
	}
}

// Pages wrap the bridge functions to time or log them. A wrapped
// bubbletea_read is still this program's, so its output is still announced:
// otherwise instrumenting a page would quietly turn push off.
func TestWrappedReadIsStillNotified(t *testing.T) {
	p := NewProgram(quitModel{})
	js.Global().Call("eval", `(() => {
		const read = globalThis.bubbletea_read;
		globalThis.bubbletea_read = () => read();
	})()`)
	installNotify(t, `() => { (globalThis.__notified ??= []).push(bubbletea_read()); }`)

	writeOutput(t, p, "hello")

	got := notified(t)
	if len(got) != 1 || got[0].String() != "hello" {
		t.Fatalf("reads through the wrapper from inside notify = %v, want [hello]", got)
	}
}

// Whatever the page has or has not put in window.bubbletea_notify, a write
// succeeds and its output stays in the buffer for bubbletea_read: an old page
// registers nothing and polls.
func TestWriteSurvivesAnyNotifyValue(t *testing.T) {
	global := js.Global()
	tests := []struct {
		name    string
		install func(t *testing.T)
	}{
		{"old page registers nothing", func(*testing.T) { global.Delete("bubbletea_notify") }},
		{"not a function", func(t *testing.T) {
			global.Set("bubbletea_notify", true)
			t.Cleanup(func() { global.Delete("bubbletea_notify") })
		}},
		{"function that throws", func(t *testing.T) {
			installNotify(t, `() => { (globalThis.__notified ??= []).push(true); throw new Error("page bug"); }`)
		}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			p := NewProgram(quitModel{})
			tt.install(t)

			writeOutput(t, p, "kept")

			if got := global.Call("bubbletea_read").String(); got != "kept" {
				t.Fatalf("bubbletea_read() = %q, want %q", got, "kept")
			}
		})
	}
}
