import { describe, expect, it, vi } from 'vitest';
vi.mock('@nimbleterminal/ntwebterm', () => import('./testing/ntwebterm_mock.js'));
import { BoobaTerminal, Key, KeyAction, Mods, type BoobaTerminalOptions, type KeyEvent } from './booba.js';

describe('BoobaTerminal theme bridge', () => {
    it('init() exposes the resolved theme colors as custom properties on the container', async () => {
        const container = document.createElement('div'); container.id = 'theme-bridge';
        document.body.append(container);
        vi.spyOn(console, 'log').mockImplementation(() => {});
        const booba = new BoobaTerminal('theme-bridge', { theme: { background: '#10151d', foreground: '#e4edf7' } });
        await booba.init();
        expect(container.style.getPropertyValue('--booba-background')).toBe('#10151d');
        expect(container.style.getPropertyValue('--booba-foreground')).toBe('#e4edf7');
        expect(container.style.outline).toBe('');
        expect(container.style.outlineStyle).toBe('');
        booba.dispose();
        container.remove();
    });

    it('init() preserves an explicit inline outline on the container', async () => {
        const container = document.createElement('div');
        container.id = 'theme-outline-custom';
        container.style.outline = '2px solid red';
        document.body.append(container);
        vi.spyOn(console, 'log').mockImplementation(() => {});
        const booba = new BoobaTerminal('theme-outline-custom');
        await booba.init();
        expect(container.style.outlineStyle).toBe('solid');
        expect(container.style.outlineColor).toBe('red');
        booba.dispose();
        container.remove();
    });

    it('preserves a partial outline without overriding stylesheet focus styles', async () => {
        const container = document.createElement('div');
        container.id = 'theme-outline-partial';
        container.style.setProperty('outline-color', 'blue', 'important');
        document.body.append(container);
        const booba = new BoobaTerminal(container.id);
        await booba.init();
        expect(container.style.outlineColor).toBe('blue');
        expect(container.style.getPropertyPriority('outline-color')).toBe('important');
        expect(container.style.outlineStyle).toBe('');
        booba.dispose();
        container.remove();
    });

    it('init() publishes __boobaPendingInits while opening and clears it when done', async () => {
        const container = document.createElement('div');
        container.id = 'pending-init-host';
        document.body.append(container);
        vi.spyOn(console, 'log').mockImplementation(() => {});
        const booba = new BoobaTerminal('pending-init-host');
        const p = booba.init();
        const pending = (globalThis as Record<string, unknown>).__boobaPendingInits as Set<Promise<void>>;
        expect(pending instanceof Set).toBe(true);
        expect(pending.size).toBe(1);
        await p;
        expect(pending.size).toBe(0);
        booba.dispose();
        container.remove();
    });
});


describe('BoobaTerminal font options', () => {
    it.each([{}, { fontFamily: undefined }])('uses the preferred local stack with %j', async options => {
        const container = document.createElement('div');
        container.id = 'font-default';
        document.body.append(container);
        const booba = new BoobaTerminal(container.id, options);
        try {
            await booba.init();
            expect(booba.term!.options.fontFamily).toBe('"JetBrains Mono", "Iosevka", "Cascadia Code", ui-monospace, monospace');
            expect(booba.term!.options.fontSize).toBe(15);
            expect(booba.term!.options.fontFaces).toBeUndefined();
        } finally {
            booba.dispose();
            container.remove();
        }
    });

    it.each([undefined, [], [{
        family: 'My Mono', src: ['local("My Mono")', 'url(/fonts/my-mono.woff2)'],
        weight: 400, style: 'normal', display: 'swap' as const,
    }]])('preserves caller font options and face identity (%j)', async fontFaces => {
        const container = document.createElement('div');
        container.id = 'font-override';
        document.body.append(container);
        const options: BoobaTerminalOptions = { fontFamily: 'My Mono, monospace', fontSize: 14, fontFaces };
        const booba = new BoobaTerminal(container.id, options);
        try {
            await booba.init();
            expect(booba.term!.options.fontFamily).toBe(options.fontFamily);
            expect(booba.term!.options.fontSize).toBe(14);
            expect(booba.term!.options.fontFaces).toBe(fontFaces);
            expect(options).toEqual({ fontFamily: 'My Mono, monospace', fontSize: 14, fontFaces });
        } finally {
            booba.dispose();
            container.remove();
        }
    });
});

describe('BoobaTerminal input and parsed-write hooks', () => {
    it('forwards macOptionIsMeta and sendKey, and subscribes to onWriteParsed lazily', async () => {
        const container = document.createElement('div');
        container.id = 'hooks-host';
        document.body.append(container);
        vi.spyOn(console, 'log').mockImplementation(() => {});
        const booba = new BoobaTerminal(container.id, { macOptionIsMeta: true });
        try {
            await booba.init();
            expect(booba.term!.options.macOptionIsMeta).toBe(true);
            expect(booba.term!.onWriteParsed).not.toHaveBeenCalled();

            const seen = vi.fn();
            booba.onWriteParsed = seen;
            expect(booba.term!.onWriteParsed).toHaveBeenCalledTimes(1);
            const emit = vi.mocked(booba.term!.onWriteParsed).mock.calls[0][0] as unknown as (data: string | Uint8Array) => void;
            emit('parsed');
            expect(seen).toHaveBeenCalledWith('parsed');

            booba.onWriteParsed = null;
            const keyEvent: KeyEvent = { key: Key.ARROW_UP, action: KeyAction.PRESS, mods: Mods.NONE };
            booba.sendKey(keyEvent);
            expect(booba.term!.sendKey).toHaveBeenCalledWith(keyEvent);
        } finally {
            booba.dispose();
            container.remove();
        }
    });
});
