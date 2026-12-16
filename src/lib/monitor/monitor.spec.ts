import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserMonitor } from './monitor.svelte';

const ROOT_DIR = resolve(process.cwd());
const BRIDGE_SCRIPT = join(ROOT_DIR, 'scripts', 'ogreg-bridge.ts');
const FPGARA_FIXTURE = join(ROOT_DIR, 'examples', 'fpgara_output.txt');

interface NodeWebSocketInit {
	readonly headers?: Record<string, string>;
}

type NodeWebSocketConstructor = new (url: string | URL, init?: NodeWebSocketInit) => WebSocket;
const NativeWebSocket = globalThis.WebSocket as unknown as NodeWebSocketConstructor;

interface RunningBridge {
	readonly url: string;
	readonly child: ChildProcess;
	readonly stop: () => Promise<void>;
}

const activeBridges: RunningBridge[] = [];
const tempDirs: string[] = [];

function stubWebSocketOrigin(origin: string): void {
	class OriginWebSocket extends (NativeWebSocket as unknown as typeof WebSocket) {
		constructor(url: string | URL) {
			const init = { headers: { origin } } as unknown as string[];
			super(url, init);
		}
	}
	vi.stubGlobal('WebSocket', OriginWebSocket);
}

function startTestBridge(extraArgs: readonly string[]): Promise<RunningBridge> {
	return new Promise((resolveReady, rejectReady) => {
		const child = spawn('bun', [BRIDGE_SCRIPT, ...extraArgs], {
			cwd: ROOT_DIR,
			stdio: ['ignore', 'pipe', 'pipe']
		});
		let stdoutBuffer = '';
		let stderrBuffer = '';
		let settled = false;

		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			child.kill();
			rejectReady(new Error(`Bridge did not start in time: ${stderrBuffer}`));
		}, 5_000);

		const stop = async () => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			const exited = new Promise<void>((resolveExit) => {
				child.once('exit', () => resolveExit());
			});
			child.kill('SIGTERM');
			await exited;
		};

		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (chunk: string) => {
			stderrBuffer += chunk;
		});
		child.stdout.on('data', (chunk: string) => {
			stdoutBuffer += chunk;
			const match = /^READY\s+(ws:\/\/127\.0\.0\.1:\d+)/m.exec(stdoutBuffer);
			if (!match || settled) return;
			settled = true;
			clearTimeout(timer);
			const handle: RunningBridge = { url: match[1], child, stop };
			activeBridges.push(handle);
			resolveReady(handle);
		});
		child.once('exit', (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			rejectReady(new Error(`Bridge exited early (${String(code)}): ${stderrBuffer}`));
		});
	});
}

function createFpgaraStub(): string {
	const dir = mkdtempSync(join(tmpdir(), 'regmon-monitor-bridge-'));
	tempDirs.push(dir);
	const stubPath = join(dir, 'ogreg-stub');
	writeFileSync(
		stubPath,
		`#!/usr/bin/env bun
import { readFileSync } from 'node:fs';
process.stdout.write(readFileSync(${JSON.stringify(FPGARA_FIXTURE)}, 'utf8'));
`,
		'utf8'
	);
	chmodSync(stubPath, 0o755);
	return stubPath;
}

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

afterEach(async () => {
	vi.unstubAllGlobals();
	while (activeBridges.length > 0) {
		const bridge = activeBridges.pop();
		if (bridge) await bridge.stop();
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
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

	it('connects over OGP Bridge with an in-memory token, populates snapshot, and reacts to unexpected server close', async () => {
		const stub = createFpgaraStub();
		const bridge = await startTestBridge([
			'--host',
			'10.0.0.5',
			'--slot',
			'4',
			'--listen-port',
			'0',
			'--token',
			'mem-secret',
			'--ogreg-bin',
			stub
		]);

		const storage = createMemoryStorage();
		stubBrowser(storage);
		stubWebSocketOrigin('http://localhost:5173');

		const monitor = new BrowserMonitor();
		monitor.dispatch({ type: 'set-paused', paused: true });
		monitor.dispatch({ type: 'set-bridge-url', url: bridge.url });
		monitor.dispatch({ type: 'set-bridge-token', token: 'mem-secret' });

		const savedBeforeConnect = storage.getItem('regmon.monitor.v1') ?? '';
		expect(savedBeforeConnect).not.toContain('mem-secret');

		monitor.dispatch({ type: 'connect' });
		await waitFor(() => monitor.view.status === 'connected');
		expect(monitor.view.bridgeTarget).toEqual({ host: '10.0.0.5', port: 5253, slot: 4 });

		monitor.dispatch({ type: 'refresh' });
		await waitFor(() => monitor.view.snapshot?.[0x00] === 0x2e && !monitor.view.polling);
		expect(monitor.view.snapshot?.[0x07]).toBe(0x43);
		expect(monitor.view.rawLog).toContain('00: 2e 00 07 00');

		await bridge.stop();
		await waitFor(() => monitor.view.status === 'disconnected');
		expect(monitor.view.bridgeTarget).toBeNull();
		expect(monitor.view.error?._tag).toBe('TransportError');

		monitor.close();
	});

	it('clears stale snapshot, previousSnapshot, and rawLog when starting a new connection', async () => {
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
		controlled.emitDump(0x30);
		await waitFor(() => monitor.view.snapshot?.[0] === 0x30 && !monitor.view.polling);
		expect(monitor.view.rawLog.length).toBeGreaterThan(0);

		monitor.dispatch({ type: 'disconnect' });
		await waitFor(() => monitor.view.status === 'disconnected');

		monitor.dispatch({ type: 'connect' });
		await waitFor(() => monitor.view.status === 'connected');
		expect(monitor.view.snapshot).toBeNull();
		expect(monitor.view.previousSnapshot).toBeNull();
		expect(monitor.view.snapshotAt).toBeNull();
		expect(monitor.view.rawLog).toBe('');

		monitor.close();
	});

	it('strips query tokens from bridgeUrl before saving and preserves failed RDL source on restore', () => {
		const storage = createMemoryStorage();
		storage.setItem(
			'regmon.monitor.v1',
			JSON.stringify({
				intervalMs: 1_000,
				watchlist: [],
				rdlSource: 'addrmap broken {',
				rdlFileName: 'saved-broken.rdl',
				transportMode: 'bridge',
				bridgeUrl: 'ws://127.0.0.1:8765?token=old-secret'
			})
		);
		stubBrowser(storage);

		const monitor = new BrowserMonitor();
		expect(monitor.view.bridgeUrl).toBe('ws://127.0.0.1:8765');
		expect(monitor.view.rdlError?._tag).toBe('RdlError');
		expect(monitor.view.registerMap).toBeNull();
		expect(monitor.view.rdlSource).toBe('addrmap broken {');
		expect(monitor.view.rdlFileName).toBe('saved-broken.rdl');

		monitor.dispatch({ type: 'set-bridge-url', url: 'ws://127.0.0.1:9200?token=pasted-secret' });
		monitor.dispatch({ type: 'set-interval', intervalMs: 500 });

		const persisted = storage.getItem('regmon.monitor.v1') ?? '';
		expect(persisted).not.toContain('pasted-secret');
		expect(persisted).not.toContain('old-secret');
		expect(persisted).toContain('ws://127.0.0.1:9200');
		expect(persisted).toContain('addrmap broken {');
		expect(persisted).toContain('saved-broken.rdl');

		monitor.close();
	});
});
