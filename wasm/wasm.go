//go:build js && wasm

// Package wasm provides a bridge for running BubbleTea programs in the browser.
//
// It registers JavaScript functions on window (bubbletea_read, bubbletea_write,
// bubbletea_resize) that booba's BoobaWasmAdapter calls to shuttle data between
// the ntwebterm terminal emulator and the Go program.
//
// Output:
//
// The program's output collects in a buffer that bubbletea_read returns and
// empties. So that the page need not poll for it, NewProgram sets
// window.bubbletea_push to true, and after every write to the buffer the
// program calls window.bubbletea_notify, if the page has registered a function
// there. The call passes no data and comes after the buffer is unlocked, so the
// function may call bubbletea_read itself; BoobaWasmAdapter instead reads in a
// microtask, which runs once Go next yields to the event loop, so everything
// written until then (a frame written in pieces) is one read. A page that
// registers nothing still gets all output by polling bubbletea_read.
//
// NewProgram also stores an opaque value in window.bubbletea_program to mark
// which program the bridge belongs to. A program that a later NewProgram has
// superseded neither notifies nor announces its exit. Pages must leave that
// value alone; they may wrap the bridge functions.
//
// Program exit:
//
// Once the Go program returns, no Go function can be called from JavaScript
// again, so [Program.Run] announces the exit before that happens: it stores the
// unread output in window.bubbletea_final and sets window.bubbletea_exited to
// true, then calls window.bubbletea_notify. The adapter delivers that final
// frame, stops polling, and reports the session as disconnected. NewProgram
// resets both values.
//
// Busy programs:
//
// The page can run only while the Go program is idle. A program that takes
// longer to draw a frame than the time between its ticks is never idle, which
// would freeze the tab, so the program NewProgram returns holds a message back
// when the page has waited too long for a turn. It does so in a Bubble Tea
// message filter: a program that passes its own tea.WithFilter replaces it, and
// must then leave the page time itself.
//
// Environment synthesis:
//
// During package initialization (before any consumer code runs), this package
// sets TERM_PROGRAM=ghostty, COLORTERM=truecolor, and CLICOLOR_FORCE=1 in the
// Go environment, unless they're already set. This allows libraries that detect
// terminal capabilities via environment variables to discover that the rendering
// target (ntwebterm) supports advanced features like Kitty graphics protocol
// and truecolor output, and ensures color output is not disabled. Consumers can
// override these values with os.Setenv before calling Run if needed.
//
// Startup ordering:
//
// Prefer awaiting BoobaTerminal.init() before calling go.run(instance) and
// booba.connectWasm() (compiling app.wasm in parallel with booba.init()).
// For backwards compatibility with existing host pages that call go.run()
// before awaiting booba.init(), [Program.Run] also automatically waits for any
// in-flight BoobaTerminal.init() call registered in the same turn to settle
// before starting Bubble Tea's Init() loop, preventing early Kitty graphics
// and cell-geometry probes from timing out during cold WebGPU initialization.
//
// Usage:
//
//	//go:build js && wasm
//	package main
//
//	import "nimbleterminal.dev/booba/wasm"
//
//	func main() {
//	    wasm.Run(initialModel())
//	}
package wasm

import (
	"bytes"
	"sync"
	"syscall/js"

	tea "charm.land/bubbletea/v2"
)

// Program wraps a BubbleTea program for the browser.
type Program struct {
	tea *tea.Program
	*tea.Program
	fromJS     *syncBuffer
	toJS       *syncBuffer
	writeFunc  js.Func
	readFunc   js.Func
	resizeFunc js.Func
	resizes    chan tea.WindowSizeMsg
	turns      *pageTurns
	// token is this program's mark in window.bubbletea_program.
	token js.Value
}

// NewProgram creates a new BubbleTea program for the browser.
// It sets up the JavaScript bridge functions but does not start the program.
func NewProgram(model tea.Model, opts ...tea.ProgramOption) *Program {
	fromJS := newSyncBuffer()
	toJS := newSyncBuffer()

	turns := &pageTurns{}

	baseOpts := []tea.ProgramOption{
		tea.WithInput(fromJS),
		tea.WithOutput(toJS),
		tea.WithFilter(turns.filter),
	}

	teaProg := tea.NewProgram(model, append(baseOpts, opts...)...)

	p := &Program{
		tea:     teaProg,
		Program: teaProg,
		fromJS:  fromJS,
		toJS:    toJS,
		resizes: make(chan tea.WindowSizeMsg, 1),
		turns:   turns,
		token:   js.Global().Get("Object").New(),
	}

	toJS.onWrite = p.notify

	js.Global().Set("bubbletea_exited", false)
	js.Global().Set("bubbletea_final", "")
	js.Global().Set("bubbletea_program", p.token)
	js.Global().Set("bubbletea_push", true)

	p.writeFunc = js.FuncOf(func(_ js.Value, args []js.Value) any {
		if len(args) > 0 {
			p.fromJS.Write([]byte(args[0].String()))
		}
		return nil
	})
	js.Global().Set("bubbletea_write", p.writeFunc)

	p.readFunc = js.FuncOf(func(_ js.Value, _ []js.Value) any {
		data := p.toJS.ReadAndReset()
		if len(data) == 0 {
			return ""
		}
		return string(data)
	})
	js.Global().Set("bubbletea_read", p.readFunc)

	p.resizeFunc = js.FuncOf(func(_ js.Value, args []js.Value) any {
		if len(args) < 2 {
			return nil
		}
		w, h := args[0].Int(), args[1].Int()
		// WithWindowSize bypasses Bubble Tea's event-loop size checks.
		// Match its allocation limits and ignore hidden (zero-sized) hosts.
		if w <= 0 || h <= 0 || w > 4096 || h > 4096 || w*h > 1<<20 {
			return nil
		}
		// JS callbacks must return before the browser can settle init.
		// This is the sole producer. Replace any size still waiting for
		// delivery so even a stalled Update cannot back up the browser.
		select {
		case <-p.resizes:
		default:
		}
		p.resizes <- tea.WindowSizeMsg{Width: w, Height: h}
		return nil
	})
	js.Global().Set("bubbletea_resize", p.resizeFunc)

	return p
}

// Run starts the program and blocks until it exits. Before the bridge
// functions are released it publishes the exit to JavaScript (see the package
// documentation), because nothing in Go is callable once Run has returned.
func (p *Program) Run() (tea.Model, error) {
	defer p.turns.close()
	defer p.writeFunc.Release()
	defer p.readFunc.Release()
	defer close(p.resizes)
	defer p.resizeFunc.Release()

	waitForTerminalInit()
	// Bubble Tea sends its own startup WindowSizeMsg. Seed that message
	// and the renderer together instead of racing a synthetic 80x24.
	select {
	case size := <-p.resizes:
		tea.WithWindowSize(size.Width, size.Height)(p.Program)
	default:
	}

	// Only one sender may wait for Bubble Tea, preserving delivery order.
	// Run cancels blocked Sends on exit. Close the queue to wake an idle
	// sender as well.
	go func() {
		for size := range p.resizes {
			p.Send(size)
		}
	}()
	model, err := p.Program.Run()
	p.publishExit()
	return model, err
}

// waitForTerminalInit defers starting Bubble Tea until any in-flight
// BoobaTerminal.init() calls finish and connectWasm() attaches, so legacy
// pages that call go.run(instance) before awaiting booba.init() do not time
// out early terminal capability probes or race ghosttyKittySharedMemory setup.
func waitForTerminalInit() {
	global := js.Global()
	if global.Get("document").IsUndefined() && global.Get("__boobaPendingInits").IsUndefined() {
		return
	}
	ready := make(chan struct{})
	var finishFunc, settledFunc, checkFunc js.Func
	finishFunc = js.FuncOf(func(js.Value, []js.Value) any {
		close(ready)
		return nil
	})
	defer finishFunc.Release()
	settledFunc = js.FuncOf(func(js.Value, []js.Value) any {
		global.Call("setTimeout", finishFunc, 0)
		return nil
	})
	defer settledFunc.Release()
	checkFunc = js.FuncOf(func(js.Value, []js.Value) any {
		pending := global.Get("__boobaPendingInits")
		if pending.IsUndefined() || pending.IsNull() || pending.Get("size").Int() == 0 {
			close(ready)
			return nil
		}
		arr := global.Get("Array").Call("from", pending)
		global.Get("Promise").Call("allSettled", arr).Call("then", settledFunc)
		return nil
	})
	defer checkFunc.Release()

	global.Call("setTimeout", checkFunc, 0)
	<-ready
}

// live reports whether this program still owns the bridge, going by the mark
// NewProgram left in window.bubbletea_program. The bridge functions themselves
// do not say: a page may have wrapped them, and a wrapped bubbletea_read still
// reads this program.
func (p *Program) live() bool {
	return js.Global().Get("bubbletea_program").Equal(p.token)
}

// publishExit hands the unread output to JavaScript and flags the exit. A
// program that a later NewProgram has superseded on the bridge stays silent:
// the flag and the final frame belong to whichever program is registered, and
// a stale exit would end the live program's session from under it.
func (p *Program) publishExit() {
	if !p.live() {
		return
	}
	global := js.Global()
	global.Set("bubbletea_final", string(p.toJS.ReadAndReset()))
	global.Set("bubbletea_exited", true)
	p.notify()
}

// notify tells the page that there is output to read, or an exit to see, by
// calling window.bubbletea_notify if the page has registered a function there.
// A superseded program stays silent: the page is reading another program's
// output.
//
// The call is synchronous, and a page function that calls back into Go runs on
// this goroutine, so notify must not be called with the output buffer locked:
// a bubbletea_read from inside it would then block for good. A page function
// that throws must not take the program down with it, so the panic that
// syscall/js raises for it is dropped; the output stays in the buffer for the
// page's next read.
func (p *Program) notify() {
	if !p.live() {
		return
	}
	fn := js.Global().Get("bubbletea_notify")
	if fn.Type() != js.TypeFunction {
		return
	}
	defer func() { _ = recover() }()
	fn.Invoke()
}

// TeaProgram returns the underlying *tea.Program for use with functions
// expecting the tea.Program type.
func (p *Program) TeaProgram() *tea.Program {
	return p.tea
}

// ReleaseTerminal is a no-op in the browser.
func (p *Program) ReleaseTerminal() error {
	return nil
}

// RestoreTerminal is a no-op in the browser.
func (p *Program) RestoreTerminal() error {
	return nil
}

// Run creates a BubbleTea program from the given model, registers the
// JavaScript bridge functions, and blocks until the program exits.
//
// Additional tea.ProgramOption values can be passed to configure the
// program (e.g., tea.WithMouseCellMotion(), tea.WithAltScreen()).
func Run(model tea.Model, opts ...tea.ProgramOption) error {
	_, err := NewProgram(model, opts...).Run()
	return err
}

// syncBuffer is a goroutine-safe buffer for bridging Go I/O with
// JavaScript's single-threaded reads.
type syncBuffer struct {
	mu   sync.Mutex
	cond *sync.Cond
	buf  bytes.Buffer
	// onWrite, if set, is called after each write that added data, once the
	// lock is released. Set it before the buffer is shared.
	onWrite func()
}

func newSyncBuffer() *syncBuffer {
	b := &syncBuffer{}
	b.cond = sync.NewCond(&b.mu)
	return b
}

func (b *syncBuffer) Read(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for b.buf.Len() == 0 {
		b.cond.Wait()
	}
	return b.buf.Read(p)
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	n, err := b.buf.Write(p)
	b.cond.Signal()
	b.mu.Unlock()
	if n > 0 && b.onWrite != nil {
		b.onWrite()
	}
	return n, err
}

// ReadAndReset returns all buffered data and resets the buffer.
// Returns nil if empty.
func (b *syncBuffer) ReadAndReset() []byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.buf.Len() == 0 {
		return nil
	}
	data := make([]byte, b.buf.Len())
	copy(data, b.buf.Bytes())
	b.buf.Reset()
	return data
}
