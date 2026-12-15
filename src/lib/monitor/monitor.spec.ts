import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserMonitor } from './monitor.svelte';

function makeDump(base: number): Uint8Array {
	const text = Array.from({ length: 16 }, (_, row) => {
		const offset = row * 16;
		const bytes = Array.from({ length: 16 }, (_, column) =>
			((base + offset + column) & 0xff).toString(16).padStart(2, '0')
		).join(' ');
		return `${offset.toString(16).padStart(2, '0')}: ${bytes}\r\n`;
	}).join('');
	return new TextEncoder().encode(text);
}

function createMemoryStorage(): Storage {
	const data = new Map<string, string>();
	return {
		get length() {
			return data.size;
		},
		clear() {
			data.clear();
		},
		getItem(key: string) {
			return data.get(key) ?? null;
		},
		key(index: number) {
			return Array.from(data.keys())[index] ?? null;
		},
		removeItem(key: string) {
			data.delete(key);
		},
		setItem(key: string, value: string) {
			data.set(key, value);
		}
	};
}

interface ControlledPort {
	readonly port: SerialPort;
	readonly openCount: () => number;
	readonly writeCount: () => number;
	readonly emitDump: (base: number) => void;
	readonly waitForWrite: (count: number) => Promise<void>;
	readonly holdClose: () => () => void;
}

function createControlledPort(): ControlledPort {
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	let readable!: ReadableStream<Uint8Array>;
	let writable!: WritableStream<Uint8Array>;
	let opens = 0;
	let writes = 0;
	let closeBlocker: Promise<void> | undefined;
	const writeListeners: Array<() => void> = [];

	const port = {
		get readable() {
			return readable;
		},
		get writable() {
			return writable;
		},
		getInfo: () => ({ usbVendorId: 0x1234, usbProductId: 0x5678 }),
		open: async () => {
			opens += 1;
			readable = new ReadableStream<Uint8Array>({
				start(nextController) {
					controller = nextController;
				}
			});
			writable = new WritableStream<Uint8Array>({
				write() {
					writes += 1;
					for (const notify of writeListeners.splice(0)) notify();
				}
			});
		},
		close: async () => {
			if (closeBlocker) await closeBlocker;
		}
	} as unknown as SerialPort;

	return {
		port,
		openCount: () => opens,
		writeCount: () => writes,
		emitDump: (base: number) => controller.enqueue(makeDump(base)),
		waitForWrite: (target: number) => {
			if (writes >= target) return Promise.resolve();
			return new Promise<void>((resolve) => {
				const check = () => {
					if (writes >= target) resolve();
					else writeListeners.push(check);
				};
				writeListeners.push(check);
			});
		},
		holdClose: () => {
			let release!: () => void;
			closeBlocker = new Promise<void>((resolve) => {
				release = () => {
					closeBlocker = undefined;
					resolve();
				};
			});
			return release;
		}
	};
}

function createFakeSerial(ports: readonly SerialPort[]): Serial {
	return {
		getPorts: async () => [...ports],
		requestPort: async () => ports[0],
		addEventListener: () => undefined,
		removeEventListener: () => undefined,
		dispatchEvent: () => false,
		onconnect: null,
		ondisconnect: null
	} as unknown as Serial;
}

async function waitFor(predicate: () => boolean): Promise<void> {
	const deadline = Date.now() + 2_000;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error('Condition timed out');
		await new Promise<void>((resolve) => setTimeout(resolve, 5));
	}
}

function stubBrowser(storage: Storage, serial?: Serial): void {
	vi.stubGlobal('window', { localStorage: storage });
	vi.stubGlobal('navigator', serial ? { serial } : {});
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('BrowserMonitor', () => {
	it('commits valid RDL atomically, preserves it on parse failure, and keeps rdlError across polls', async () => {
		const storage = createMemoryStorage();
		const controlled = createControlledPort();
		stubBrowser(storage, createFakeSerial([controlled.port]));

		const monitor = new BrowserMonitor();
		const validRdl = 'addrmap chip { reg { field {} EN[0]; } CTRL @ 0x00; };';

		monitor.dispatch({ type: 'set-rdl-source', source: validRdl, fileName: 'chip.rdl' });
		expect(monitor.view.registerMap?.name).toBe('chip');
		expect(monitor.view.rdlFileName).toBe('chip.rdl');
		expect(monitor.view.rdlError).toBeNull();

		monitor.dispatch({ type: 'set-rdl-source', source: 'addrmap broken {', fileName: 'bad.rdl' });
		expect(monitor.view.rdlError?._tag).toBe('RdlError');
		expect(monitor.view.registerMap?.name).toBe('chip');
		expect(monitor.view.rdlFileName).toBe('chip.rdl');

		monitor.dispatch({ type: 'set-paused', paused: true });
		await waitFor(() => monitor.view.selectedPort === controlled.port);
		monitor.dispatch({ type: 'connect' });
		await waitFor(() => monitor.view.status === 'connected');

		monitor.dispatch({ type: 'refresh' });
		await controlled.waitForWrite(1);
		controlled.emitDump(0x40);
		await waitFor(() => monitor.view.snapshot?.[0] === 0x40 && !monitor.view.polling);

		expect(monitor.view.error).toBeNull();
		expect(monitor.view.rdlError?._tag).toBe('RdlError');

		monitor.close();
	});

	it('handles load-rdl-file success and file read failures without losing valid RDL', async () => {
		const storage = createMemoryStorage();
		stubBrowser(storage);

		const monitor = new BrowserMonitor();
		const validFile = new File(
			['addrmap demo { reg { field {} BIT[8]; field {} OK[0]; } R @ 0x01; };'],
			'demo.rdl'
		);

		monitor.dispatch({ type: 'load-rdl-file', file: validFile });
		await waitFor(() => monitor.view.registerMap?.name === 'demo');
		expect(monitor.view.rdlWarnings).toHaveLength(1);
		expect(monitor.view.rdlError).toBeNull();

		const unreadableFile = {
			name: 'broken.rdl',
			text: () => Promise.reject(new Error('permission denied'))
		} as unknown as File;

		monitor.dispatch({ type: 'load-rdl-file', file: unreadableFile });
		await waitFor(() => monitor.view.rdlError?._tag === 'RdlFileReadError');
		expect(monitor.view.registerMap?.name).toBe('demo');
		expect(monitor.view.rdlFileName).toBe('demo.rdl');

		monitor.close();
	});

	it('persists settings without registerMap and rebuilds registerMap from rdlSource on restore', () => {
		const storage = createMemoryStorage();
		stubBrowser(storage);

		const first = new BrowserMonitor();
		const rdl = 'addrmap restored { reg { field {} RUN[0]; } CTRL @ 0x10; };';
		first.dispatch({ type: 'set-interval', intervalMs: 500 });
		first.dispatch({ type: 'set-watchlist', addresses: [0x10, 0x20, 0x10, 0x1ff] });
		first.dispatch({ type: 'set-rdl-source', source: rdl, fileName: 'restored.rdl' });
		first.dispatch({ type: 'set-bridge-url', url: 'ws://127.0.0.1:9123' });
		first.dispatch({ type: 'set-bridge-url', url: 'http://invalid.example' });
		first.close();

		const storedRaw = storage.getItem('regmon.monitor.v1');
		expect(storedRaw).not.toBeNull();
		expect(storedRaw).not.toContain('registerMap');
		expect(storedRaw).not.toContain('"filter"');

		const second = new BrowserMonitor();
		expect(second.view.intervalMs).toBe(500);
		expect(second.view.watchlist).toEqual([0x10, 0x20]);
		expect(second.view.rdlFileName).toBe('restored.rdl');
		expect(second.view.registerMap?.name).toBe('restored');
		expect(second.view.transportMode).toBe('bridge');
		expect(second.view.bridgeUrl).toBe('ws://127.0.0.1:9123');
		second.close();
	});

	it('defaults to bridge mode when Web Serial is absent and reports unsupported only in serial mode', () => {
		const throwingWindow = {};
		Object.defineProperty(throwingWindow, 'localStorage', {
			get() {
				throw new Error('storage blocked');
			}
		});
		vi.stubGlobal('window', throwingWindow);
		vi.stubGlobal('navigator', {});

		const monitor = new BrowserMonitor();
		expect(monitor.view.error?._tag).toBe('PersistenceError');
		expect(monitor.view.serialSupported).toBe(false);
		expect(monitor.view.transportMode).toBe('bridge');
		expect(monitor.view.status).toBe('disconnected');

		monitor.dispatch({ type: 'set-transport-mode', mode: 'serial' });
		expect(monitor.view.transportMode).toBe('serial');
		expect(monitor.view.status).toBe('unsupported');
		monitor.close();
	});

	it('blocks reconnect while disconnect teardown is still closing the port', async () => {
		const storage = createMemoryStorage();
		const controlled = createControlledPort();
		stubBrowser(storage, createFakeSerial([controlled.port]));

		const monitor = new BrowserMonitor();
		monitor.dispatch({ type: 'set-paused', paused: true });
		await waitFor(() => monitor.view.selectedPort === controlled.port);

		monitor.dispatch({ type: 'connect' });
		await waitFor(() => monitor.view.status === 'connected');
		expect(controlled.openCount()).toBe(1);

		const releaseClose = controlled.holdClose();
		monitor.dispatch({ type: 'disconnect' });
		expect(monitor.view.status).toBe('disconnecting');

		monitor.dispatch({ type: 'connect' });
		expect(monitor.view.status).toBe('disconnecting');
		expect(controlled.openCount()).toBe(1);

		releaseClose();
		await waitFor(() => monitor.view.status === 'disconnected');

		monitor.dispatch({ type: 'connect' });
		await waitFor(() => monitor.view.status === 'connected');
		expect(controlled.openCount()).toBe(2);

		monitor.close();
	});

	it('queues one manual refresh while a poll is in flight and runs it immediately after completion', async () => {
		const storage = createMemoryStorage();
		const controlled = createControlledPort();
		stubBrowser(storage, createFakeSerial([controlled.port]));

		const monitor = new BrowserMonitor();
		monitor.dispatch({ type: 'set-paused', paused: true });
		await waitFor(() => monitor.view.selectedPort === controlled.port);
		monitor.dispatch({ type: 'connect' });
		await waitFor(() => monitor.view.status === 'connected');

		monitor.dispatch({ type: 'refresh' });
		await controlled.waitForWrite(1);
		expect(monitor.view.polling).toBe(true);

		monitor.dispatch({ type: 'refresh' });
		expect(controlled.writeCount()).toBe(1);

		controlled.emitDump(0x20);
		await controlled.waitForWrite(2);
		controlled.emitDump(0x60);
		await waitFor(() => monitor.view.snapshot?.[0] === 0x60 && !monitor.view.polling);

		expect(monitor.view.previousSnapshot?.[0]).toBe(0x20);
		expect(controlled.writeCount()).toBe(2);

		monitor.close();
	});
});
