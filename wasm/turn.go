//go:build js && wasm

package wasm

import (
	"syscall/js"
	"time"

	tea "charm.land/bubbletea/v2"
)

// pageTurnLimit is how long the page may wait for a turn before the program
// waits for the page instead: about one frame of a 60 Hz display.
const pageTurnLimit = 16 * time.Millisecond

// pageTurns makes sure that a busy program lets the page run.
//
// Go returns to the browser's event loop only when no goroutine can run, and
// it fires its own timers before it looks. A program that ticks every 50 ms
// and takes 60 ms to draw always has a tick due when a frame ends, so it never
// goes idle, and the tab freezes: no input, no painting, no page timers.
//
// Work in a Bubble Tea program starts with a message, so that is where this
// waits. It keeps one message posted to the page. If the page has not received
// it within pageTurnLimit, the program's next message is held until it has:
// with the program's loop waiting, Go runs out of work and the page runs. A
// program that leaves the page time anyway never waits.
//
// The zero value is ready to use.
type pageTurns struct {
	// Two MessageChannels, used in turn. Node delivers a message posted from a
	// port's own handler before it goes back to its event loop, so with one
	// channel a busy program would still starve the page's timers there.
	channels [2]js.Value
	next     int
	onTurn   js.Func
	turned   chan struct{}
	asked    time.Time
}

// filter is a Bubble Tea message filter. It changes no message, and runs on
// the program's own loop, one message at a time.
func (t *pageTurns) filter(_ tea.Model, msg tea.Msg) tea.Msg {
	if t.turned == nil {
		t.open()
		t.ask()
		return msg
	}
	select {
	case <-t.turned:
	default:
		if time.Since(t.asked) < pageTurnLimit {
			return msg
		}
		<-t.turned
	}
	t.ask()
	return msg
}

func (t *pageTurns) open() {
	t.turned = make(chan struct{}, 1)
	t.onTurn = js.FuncOf(func(js.Value, []js.Value) any {
		t.turned <- struct{}{} // Never blocks: only one message is out at a time.
		return nil
	})
	// Browsers slow setTimeout down in a hidden tab, but not messages.
	for i := range t.channels {
		t.channels[i] = js.Global().Get("MessageChannel").New()
		t.channels[i].Get("port1").Set("onmessage", t.onTurn)
	}
}

func (t *pageTurns) ask() {
	t.asked = time.Now()
	t.channels[t.next].Get("port2").Call("postMessage", js.Null())
	t.next = 1 - t.next
}

// close drops a message still on its way: once the Go program has exited, the
// page could not deliver it.
func (t *pageTurns) close() {
	if t.turned == nil {
		return
	}
	for _, channel := range t.channels {
		port := channel.Get("port1")
		port.Set("onmessage", js.Null())
		port.Call("close")
	}
	t.onTurn.Release()
}
