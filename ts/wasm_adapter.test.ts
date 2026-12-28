import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BoobaWasmAdapter } from './adapter.js';

// The WASM bridge is three functions the Go program registers on window.
// Once the Go program returns, the runtime is gone: calling any of them
// throws "Go program has already exited". booba's wasm package announces
// the exit first by setting window.bubbletea_exited and handing the unread
// output over as window.bubbletea_final.
const w = window as any;
const BRIDGE = ['bubbletea_read', 'bubbletea_write', 'bubbletea_resize', 'bubbletea_exited', 'bubbletea_final',
    'bubbletea_push', 'bubbletea_notify'];

function installBridge(read: () => string): void {
    w.bubbletea_read = read;
    w.bubbletea_write = vi.fn();
    w.bubbletea_resize = vi.fn();
}

describe('BoobaWasmAdapter program exit', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); for (const k of BRIDGE) delete w[k]; });

    it('delivers the final output once, reports disconnected, and stops polling', () => {
        const read = vi.fn().mockReturnValueOnce('frame').mockReturnValue('');
        installBridge(read);
        const adapter = new BoobaWasmAdapter(10);
        const onData = vi.fn();
        const onState = vi.fn();
        adapter.connect(onData, onState);
        vi.advanceTimersByTime(10);
        expect(onData).toHaveBeenCalledWith('frame');

        w.bubbletea_final = '\r\nSee you later!\r\n';
        w.bubbletea_exited = true;
        vi.advanceTimersByTime(10);
        expect(onData).toHaveBeenLastCalledWith('\r\nSee you later!\r\n');
        expect(onState).toHaveBeenLastCalledWith('disconnected', 'Program exited');

        const readsSoFar = read.mock.calls.length;
        const dataSoFar = onData.mock.calls.length;
        vi.advanceTimersByTime(200);
        expect(read.mock.calls.length).toBe(readsSoFar);
        expect(onData.mock.calls.length).toBe(dataSoFar);
        expect(onState.mock.calls.filter(c => c[0] === 'disconnected')).toHaveLength(1);
    });

    it('treats a bridge call that throws as the program having exited', () => {
        const read = vi.fn(() => { throw new Error('Go program has already exited'); });
        installBridge(read);
        const adapter = new BoobaWasmAdapter(10);
        const onState = vi.fn();
        adapter.connect(vi.fn(), onState);
        expect(() => vi.advanceTimersByTime(10)).not.toThrow();
        expect(onState).toHaveBeenLastCalledWith('disconnected', 'Program exited');
        const readsSoFar = read.mock.calls.length;
        vi.advanceTimersByTime(200);
        expect(read.mock.calls.length).toBe(readsSoFar);
    });

    it('ignores writes and resizes after the program has exited', () => {
        installBridge(vi.fn().mockReturnValue(''));
        const adapter = new BoobaWasmAdapter(10);
        adapter.connect(vi.fn(), vi.fn());
        w.bubbletea_exited = true;
        vi.advanceTimersByTime(10);
        adapter.boobaWrite('q');
        adapter.boobaResize(80, 24);
        expect(w.bubbletea_write).not.toHaveBeenCalled();
        expect(w.bubbletea_resize).not.toHaveBeenCalled();
    });
});

// A stand-in for the Go half of the bridge. Output collects in a buffer that
// bubbletea_read returns and empties. A program built with a booba that pushes
// sets window.bubbletea_push and calls window.bubbletea_notify, if the page
// registered one, after each write and after publishing its exit; an older
// program does neither.
function startProgram(opts: { push: boolean }) {
    const out: string[] = [];
    const read = vi.fn(() => out.splice(0).join(''));
    installBridge(read);
    if (opts.push) w.bubbletea_push = true;
    const notify = () => { if (opts.push) w.bubbletea_notify?.(); };
    return {
        read,
        write(data: string) { out.push(data); notify(); },
        /** Output that no notification announces. */
        writeUnannounced(data: string) { out.push(data); },
        /** Publishes the exit; after it, as in Go, the runtime is gone. */
        exit(final: string) { w.bubbletea_final = final; w.bubbletea_exited = true; notify(); this.die(); },
        /** The runtime is gone: every bridge function throws from now on. */
        die() {
            const gone = () => { throw new Error('Go program has already exited'); };
            read.mockImplementation(gone);
            w.bubbletea_write.mockImplementation(gone);
            w.bubbletea_resize.mockImplementation(gone);
        },
    };
}

/** Lets queued microtasks run. Timers stay where they are. */
async function microtasks(): Promise<void> {
    for (let i = 0; i < 5; i++) await Promise.resolve();
}

function connectAdapter(pollMs: number) {
    const adapter = new BoobaWasmAdapter(pollMs);
    const onData = vi.fn();
    const onState = vi.fn();
    adapter.connect(onData, onState);
    return { adapter, onData, onState };
}

describe('BoobaWasmAdapter with a program that pushes', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); for (const k of BRIDGE) delete w[k]; });

    it('delivers output when the program notifies, without waiting for a poll', async () => {
        const program = startProgram({ push: true });
        const { onData } = connectAdapter(10);
        await microtasks();

        program.write('frame');
        await microtasks();

        expect(onData.mock.calls).toEqual([['frame']]);
    });

    it('reads once for several writes, after the notify calls have returned', async () => {
        const program = startProgram({ push: true });
        const { onData } = connectAdapter(10);
        await microtasks();
        program.read.mockClear();

        program.write('one ');
        program.write('two ');
        program.write('three');
        // A read from inside notify would re-enter Go while it is writing.
        expect(program.read).not.toHaveBeenCalled();
        await microtasks();

        expect(program.read).toHaveBeenCalledTimes(1);
        expect(onData.mock.calls).toEqual([['one two three']]);
    });

    it('delivers output written before it connected without waiting for a poll', async () => {
        const program = startProgram({ push: true });
        program.write('first frame');

        const { onData } = connectAdapter(10);
        await microtasks();

        expect(onData.mock.calls).toEqual([['first frame']]);
    });

    it('polls only as a slow safety net', async () => {
        const program = startProgram({ push: true });
        connectAdapter(10);
        await microtasks();
        program.read.mockClear();

        vi.advanceTimersByTime(1000);

        // Polling every 10 ms would be 100 reads.
        expect(program.read.mock.calls.length).toBeLessThanOrEqual(10);
    });

    it('delivers output whose notification was lost, then polls at pollMs', async () => {
        const program = startProgram({ push: true });
        const { onData } = connectAdapter(10);
        await microtasks();

        program.writeUnannounced('lost');
        vi.advanceTimersByTime(1000);
        expect(onData.mock.calls).toEqual([['lost']]);

        // Push failed once, so it is not relied on again.
        program.writeUnannounced('next');
        vi.advanceTimersByTime(10);
        expect(onData).toHaveBeenLastCalledWith('next');
    });

    it('sees the exit when notified', async () => {
        const program = startProgram({ push: true });
        const { onData, onState } = connectAdapter(10);
        await microtasks();

        program.exit('\r\nSee you later!\r\n');
        await microtasks();

        expect(onData.mock.calls).toEqual([['\r\nSee you later!\r\n']]);
        expect(onState).toHaveBeenLastCalledWith('disconnected', 'Program exited');

        program.read.mockClear();
        vi.advanceTimersByTime(2000);
        expect(program.read).not.toHaveBeenCalled();
        expect(w.bubbletea_notify).toBeUndefined();
    });

    it('does not call into a program that has announced its exit', async () => {
        const program = startProgram({ push: true });
        const { adapter, onData, onState } = connectAdapter(10);
        await microtasks();

        program.exit('bye');
        // The exit is acted on in a microtask. Input and a resize sent in the
        // same turn as the key that made the program quit come before it.
        expect(() => adapter.boobaWrite('x')).not.toThrow();
        expect(() => adapter.boobaResize(80, 24)).not.toThrow();
        expect(w.bubbletea_write).not.toHaveBeenCalled();
        expect(w.bubbletea_resize).not.toHaveBeenCalled();

        await microtasks();
        expect(onData.mock.calls).toEqual([['bye']]);
        expect(onState).toHaveBeenLastCalledWith('disconnected', 'Program exited');
    });

    it.each([
        ['input', (adapter: BoobaWasmAdapter) => adapter.boobaWrite('x')],
        ['a resize', (adapter: BoobaWasmAdapter) => adapter.boobaResize(80, 24)],
    ])('takes %s that the bridge refuses as a sign that the program is gone', async (_name, send) => {
        const program = startProgram({ push: true });
        const { adapter, onState } = connectAdapter(10);
        await microtasks();

        program.die(); // without announcing it
        expect(() => send(adapter)).not.toThrow();
        await microtasks(); // no timer has fired

        expect(onState).toHaveBeenLastCalledWith('disconnected', 'Program exited');
    });

    it('connects to a program that has already exited', async () => {
        const program = startProgram({ push: true });
        program.exit('bye');

        const adapter = new BoobaWasmAdapter(10);
        const onData = vi.fn();
        const states: string[] = [];
        // BoobaTerminal sends the terminal's size as soon as it is told 'connected'.
        expect(() => adapter.connect(onData, (state) => {
            states.push(state);
            if (state === 'connected') adapter.boobaResize(80, 24);
        })).not.toThrow();
        await microtasks();

        expect(onData.mock.calls).toEqual([['bye']]);
        expect(states).toEqual(['connected', 'disconnected']);
    });

    it('keeps relying on push when a timer fires before a notified read has run', async () => {
        const program = startProgram({ push: true });
        const { onData } = connectAdapter(10);
        await microtasks();

        // A browser runs the queued read before any timer. Fake timers, as
        // here, run back to back: the write at 200 ms is announced, and the
        // safety poll at 250 ms reads it before the queued read gets to.
        setTimeout(() => program.write('frame'), 200);
        vi.advanceTimersByTime(300);
        await microtasks();
        expect(onData.mock.calls).toEqual([['frame']]);

        program.read.mockClear();
        vi.advanceTimersByTime(1000);
        expect(program.read.mock.calls.length).toBeLessThanOrEqual(10);
    });

    it('polls at pollMs when that is longer than the safety interval', async () => {
        const program = startProgram({ push: true });
        connectAdapter(500);
        await microtasks();
        program.read.mockClear();

        vi.advanceTimersByTime(1000);

        expect(program.read).toHaveBeenCalledTimes(2);
    });

    it('notices at the safety poll a program that died without announcing it', async () => {
        const program = startProgram({ push: true });
        const { onState } = connectAdapter(10);
        await microtasks();

        program.read.mockImplementation(() => { throw new Error('Go program has already exited'); });
        vi.advanceTimersByTime(1000);

        expect(onState).toHaveBeenLastCalledWith('disconnected', 'Program exited');
    });

    it('delivers nothing for a notification with nothing to read', async () => {
        startProgram({ push: true });
        const { onData, onState } = connectAdapter(10);
        await microtasks();

        w.bubbletea_notify();
        await microtasks();

        expect(onData).not.toHaveBeenCalled();
        expect(onState.mock.calls).toEqual([['connected', 'Connected']]);
    });

    it('starts on the first notification from a program that appears after connect', async () => {
        const { onData, onState } = connectAdapter(10);
        expect(onState).not.toHaveBeenCalled();

        const program = startProgram({ push: true });
        program.write('first frame');
        await microtasks();

        expect(onState.mock.calls).toEqual([['connected', 'Connected']]);
        expect(onData.mock.calls).toEqual([['first frame']]);

        // The wait for the program is over: it neither connects again nor times out.
        vi.advanceTimersByTime(6000);
        expect(onState.mock.calls).toEqual([['connected', 'Connected']]);
    });

    it('keeps waiting when notified before any program exists', async () => {
        const { onState } = connectAdapter(10);

        w.bubbletea_notify();
        await microtasks();

        expect(onState).not.toHaveBeenCalled();
    });

    it('stops waiting for a program when disconnected', async () => {
        const { adapter, onState } = connectAdapter(10);
        adapter.disconnect();

        const program = startProgram({ push: true });
        program.writeUnannounced('for the next adapter');
        vi.advanceTimersByTime(1000);

        expect(onState).not.toHaveBeenCalled();
        expect(program.read).not.toHaveBeenCalled();
    });

    it('stops listening and reading when disconnected', async () => {
        const program = startProgram({ push: true });
        const { adapter, onData } = connectAdapter(10);
        await microtasks();
        program.read.mockClear();

        program.write('unread'); // queues a read
        adapter.disconnect();
        await microtasks();
        vi.advanceTimersByTime(1000);

        expect(w.bubbletea_notify).toBeUndefined();
        expect(program.read).not.toHaveBeenCalled();
        expect(onData).not.toHaveBeenCalled();
    });

    it('leaves the registration of an adapter that connected after it', async () => {
        const program = startProgram({ push: true });
        const first = connectAdapter(10);
        const second = connectAdapter(10);
        await microtasks();

        first.adapter.disconnect();
        program.write('frame');
        await microtasks();

        expect(second.onData.mock.calls).toEqual([['frame']]);
    });
});

describe('BoobaWasmAdapter with a program that does not push', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); for (const k of BRIDGE) delete w[k]; });

    it('polls at pollMs', async () => {
        const program = startProgram({ push: false });
        const { onData } = connectAdapter(10);
        await microtasks();
        program.read.mockClear();

        program.write('frame');
        vi.advanceTimersByTime(10);
        expect(onData.mock.calls).toEqual([['frame']]);

        vi.advanceTimersByTime(990);
        expect(program.read).toHaveBeenCalledTimes(100);
    });

    it('acts on an exit it learns of from input, without waiting for a poll', async () => {
        const program = startProgram({ push: false });
        const { adapter, onData, onState } = connectAdapter(10);
        await microtasks();

        program.exit('bye'); // sets the flag; this program does not notify
        adapter.boobaWrite('x');
        await microtasks(); // no timer has fired

        expect(w.bubbletea_write).not.toHaveBeenCalled();
        expect(onData.mock.calls).toEqual([['bye']]);
        expect(onState).toHaveBeenLastCalledWith('disconnected', 'Program exited');
    });

    it('goes back to pollMs when it replaces a program that pushed', async () => {
        startProgram({ push: true });
        const { onData } = connectAdapter(10);
        await microtasks();

        // Restarted with a build from before push: window.bubbletea_push is
        // left over from the first program, and nothing notifies any more.
        const old = startProgram({ push: false });
        old.write('first frame');
        vi.advanceTimersByTime(1000);
        expect(onData.mock.calls).toEqual([['first frame']]);

        old.write('second frame');
        vi.advanceTimersByTime(10);
        expect(onData).toHaveBeenLastCalledWith('second frame');
    });

    it('drops to the safety poll when a program that pushes replaces it', async () => {
        startProgram({ push: false });
        connectAdapter(10);
        await microtasks();
        vi.advanceTimersByTime(100);

        const program = startProgram({ push: true });
        vi.advanceTimersByTime(10); // the poll that finds the new program
        program.read.mockClear();
        vi.advanceTimersByTime(1000);

        expect(program.read.mock.calls.length).toBeLessThanOrEqual(10);
    });
});
