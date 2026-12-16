import { Cause, Data, Effect, Either, Exit, Fiber, type Scope } from 'effect';
import mockOutput from '../../../examples/example_uart.txt?raw';
import { DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS, openBridgeTransport } from '$lib/bridge/client';
import {
	DEFAULT_BRIDGE_URL,
	parseBridgeUrl,
	redactBridgeUrl,
	withBridgeToken,
	type BridgeTarget
} from '$lib/bridge/protocol';
import { parseSystemRdl } from '$lib/rdl/parser';
import type { RdlError, RdlWarning, RegisterMap } from '$lib/rdl/types';
import { RegisterDumpAssembler } from '$lib/registers/dump';
import type { RegisterSnapshot } from '$lib/registers/types';
import {
	choosePort,
	getBrowserSerial,
	listAuthorizedPorts,
	openSerialPort,
	type SerialConnection,
	type SerialFailure
} from '$lib/serial';
import {
	getBrowserStorage,
	loadSettings,
	MAX_POLL_INTERVAL_MS,
	MIN_POLL_INTERVAL_MS,
	PersistenceError,
	saveSettings,
	type MonitorSettings,
	type TransportMode
} from './persistence';
import {
	createSerialSnapshotTransport,
	DEFAULT_RESPONSE_TIMEOUT_MS,
	RawLogBuffer,
	type MonitorTransportError,
	type SnapshotTransport
} from './protocol';

export const DEFAULT_POLL_INTERVAL_MS = 1_000;

export type ConnectionStatus =
	| 'unsupported'
	| 'disconnected'
	| 'connecting'
	| 'connected'
	| 'disconnecting';

export interface PortOption {
	readonly port: SerialPort;
	readonly info: SerialPortInfo;
}

export class RdlFileReadError extends Data.TaggedError('RdlFileReadError')<{
	readonly message: string;
	readonly cause?: unknown;
}> {}

export class UnexpectedMonitorError extends Data.TaggedError('UnexpectedMonitorError')<{
	readonly message: string;
	readonly cause?: unknown;
}> {}

export type MonitorErrorView =
	| SerialFailure
	| MonitorTransportError
	| PersistenceError
	| RdlError
	| RdlFileReadError
	| UnexpectedMonitorError;

export interface MonitorView {
	readonly status: ConnectionStatus;
	readonly transportMode: TransportMode;
	readonly serialSupported: boolean;
	readonly bridgeUrl: string;
	readonly bridgeToken: string;
	readonly bridgeTarget: BridgeTarget | null;
	readonly ports: readonly PortOption[];
	readonly selectedPort: SerialPort | null;
	readonly paused: boolean;
	readonly polling: boolean;
	readonly intervalMs: number;
	readonly watchlist: readonly number[];
	readonly snapshot: RegisterSnapshot | null;
	readonly previousSnapshot: RegisterSnapshot | null;
	readonly snapshotAt: number | null;
	readonly selectedAddress: number | null;
	readonly rawLog: string;
	readonly rdlSource: string;
	readonly rdlFileName: string;
	readonly registerMap: RegisterMap | null;
	readonly rdlWarnings: readonly RdlWarning[];
	readonly rdlError: MonitorErrorView | null;
	readonly error: MonitorErrorView | null;
}

export type MonitorAction =
	| { readonly type: 'set-transport-mode'; readonly mode: TransportMode }
	| { readonly type: 'set-bridge-url'; readonly url: string }
	| { readonly type: 'set-bridge-token'; readonly token: string }
	| { readonly type: 'refresh-ports' }
	| { readonly type: 'choose-port' }
	| { readonly type: 'select-port'; readonly port: SerialPort | null }
	| { readonly type: 'connect'; readonly port?: SerialPort }
	| { readonly type: 'disconnect' }
	| { readonly type: 'set-paused'; readonly paused: boolean }
	| { readonly type: 'refresh' }
	| { readonly type: 'set-interval'; readonly intervalMs: number }
	| { readonly type: 'set-watchlist'; readonly addresses: readonly number[] }
	| { readonly type: 'set-rdl-source'; readonly source: string; readonly fileName: string }
	| { readonly type: 'load-rdl-file'; readonly file: File }
	| { readonly type: 'clear-rdl' }
	| { readonly type: 'select-address'; readonly address: number | null }
	| { readonly type: 'clear-log' };

interface ActiveTransport {
	readonly transport: SnapshotTransport;
	readonly serialConnection?: SerialConnection;
	readonly bridgeTarget: BridgeTarget | null;
	readonly waitUntilClosed?: Effect.Effect<void, MonitorErrorView>;
}

const initialView: MonitorView = {
	status: 'disconnected',
	transportMode: 'serial',
	serialSupported: false,
	bridgeUrl: DEFAULT_BRIDGE_URL,
	bridgeToken: '',
	bridgeTarget: null,
	ports: [],
	selectedPort: null,
	paused: false,
	polling: false,
	intervalMs: DEFAULT_POLL_INTERVAL_MS,
	watchlist: [],
	snapshot: null,
	previousSnapshot: null,
	snapshotAt: null,
	selectedAddress: null,
	rawLog: '',
	rdlSource: '',
	rdlFileName: '',
	registerMap: null,
	rdlWarnings: [],
	rdlError: null,
	error: null
};

function immutableView(view: MonitorView): MonitorView {
	return Object.freeze({
		...view,
		ports: Object.freeze([...view.ports]),
		watchlist: Object.freeze([...view.watchlist]),
		rdlWarnings: Object.freeze([...view.rdlWarnings])
	});
}

function errorFromCause(cause: Cause.Cause<MonitorErrorView>): MonitorErrorView | null {
	if (Cause.isInterruptedOnly(cause)) return null;
	const failure = Cause.failureOption(cause);
	if (failure._tag === 'Some') return failure.value;
	const squashed = Cause.squash(cause);
	const message = squashed instanceof Error ? squashed.message : Cause.pretty(cause);
	return new UnexpectedMonitorError({ message, cause: squashed });
}

function normalizeWatchlist(addresses: readonly number[]): readonly number[] {
	const result: number[] = [];
	for (const address of addresses) {
		if (Number.isInteger(address) && address >= 0 && address <= 0xff && !result.includes(address)) {
			result.push(address);
		}
	}
	return result;
}

function clampInterval(intervalMs: number): number {
	if (!Number.isFinite(intervalMs)) return DEFAULT_POLL_INTERVAL_MS;
	return Math.max(MIN_POLL_INTERVAL_MS, Math.min(MAX_POLL_INTERVAL_MS, Math.round(intervalMs)));
}

export class BrowserMonitor {
	private _view = $state.raw<MonitorView>(immutableView(initialView));
	private readonly rawLog = new RawLogBuffer();
	private readonly serial: Serial | undefined;
	private readonly storage: Storage | undefined;
	private connection: SerialConnection | undefined;
	private transport: SnapshotTransport | undefined;
	private connectionFiber: Fiber.RuntimeFiber<void, never> | undefined;
	private disconnecting: Promise<void> | undefined;
	private pollTimer: ReturnType<typeof setTimeout> | undefined;
	private generation = 0;
	private rdlLoadGeneration = 0;
	private closed = false;
	private refreshQueued = false;
	private persistedBridgeUrl = DEFAULT_BRIDGE_URL;
	private readonly serialChange = () => this.refreshPorts();

	constructor() {
		if (typeof window === 'undefined') {
			this.serial = undefined;
			this.storage = undefined;
			return;
		}

		this.serial = 'serial' in navigator ? navigator.serial : undefined;
		const serialSupported = this.serial !== undefined;
		this.patch({ serialSupported });

		const storageResult = Effect.runSync(Effect.either(getBrowserStorage()));
		if (Either.isRight(storageResult)) {
			this.storage = storageResult.right;
		} else {
			this.storage = undefined;
			this.patch({ error: storageResult.left });
		}

		if (import.meta.env.DEV) this.loadDevelopmentFixture();
		const restoredMode = this.restore();
		const transportMode: TransportMode = restoredMode ?? (serialSupported ? 'serial' : 'bridge');
		this.patch({ transportMode, status: this.idleStatus(transportMode) });

		if (!this.serial) return;

		this.serial.addEventListener('connect', this.serialChange);
		this.serial.addEventListener('disconnect', this.serialChange);
		this.refreshPorts();
	}

	get view(): MonitorView {
		return this._view;
	}

	dispatch(action: MonitorAction): void {
		if (this.closed) return;
		switch (action.type) {
			case 'set-transport-mode':
				this.setTransportMode(action.mode);
				break;
			case 'set-bridge-url':
				this.setBridgeUrl(action.url);
				break;
			case 'set-bridge-token':
				this.setBridgeToken(action.token);
				break;
			case 'refresh-ports':
				this.refreshPorts();
				break;
			case 'choose-port':
				this.choosePort();
				break;
			case 'select-port':
				this.patch({ selectedPort: action.port });
				break;
			case 'connect':
				this.connect(action.port ?? this._view.selectedPort);
				break;
			case 'disconnect':
				this.disconnect();
				break;
			case 'set-paused':
				this.setPaused(action.paused);
				break;
			case 'refresh':
				this.manualRefresh();
				break;
			case 'set-interval':
				this.patch({ intervalMs: clampInterval(action.intervalMs) });
				this.persist();
				break;
			case 'set-watchlist':
				this.patch({ watchlist: normalizeWatchlist(action.addresses) });
				this.persist();
				break;
			case 'set-rdl-source':
				this.setRdlSource(action.source, action.fileName);
				break;
			case 'load-rdl-file':
				this.loadRdlFile(action.file);
				break;
			case 'clear-rdl':
				this.rdlLoadGeneration += 1;
				this.patch({
					rdlSource: '',
					rdlFileName: '',
					registerMap: null,
					rdlWarnings: [],
					rdlError: null
				});
				this.persist();
				break;
			case 'select-address':
				this.selectAddress(action.address);
				break;
			case 'clear-log':
				this.patch({ rawLog: this.rawLog.clear() });
		}
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.serial?.removeEventListener('connect', this.serialChange);
		this.serial?.removeEventListener('disconnect', this.serialChange);
		this.disconnect();
	}

	private patch(patch: Partial<MonitorView>): void {
		this._view = immutableView({ ...this._view, ...patch });
	}

	private idleStatus(mode: TransportMode = this._view.transportMode): ConnectionStatus {
		return mode === 'serial' && !this.serial ? 'unsupported' : 'disconnected';
	}

	private isSessionActive(): boolean {
		return (
			this._view.status === 'connecting' ||
			this._view.status === 'connected' ||
			this._view.status === 'disconnecting' ||
			this.disconnecting !== undefined
		);
	}

	private setTransportMode(mode: TransportMode): void {
		if (this.isSessionActive() || mode === this._view.transportMode) return;
		this.patch({
			transportMode: mode,
			status: this.idleStatus(mode),
			bridgeTarget: null,
			error: null
		});
		this.persist();
	}

	private setBridgeUrl(url: string): void {
		if (this._view.transportMode === 'bridge' && this.isSessionActive()) return;
		this.patch({ bridgeUrl: url });
		const parsed = Effect.runSync(Effect.either(parseBridgeUrl(url)));
		if (Either.isRight(parsed)) {
			this.persistedBridgeUrl = redactBridgeUrl(parsed.right);
			this.persist();
		}
	}

	private setBridgeToken(token: string): void {
		if (this._view.transportMode === 'bridge' && this.isSessionActive()) return;
		this.patch({ bridgeToken: token });
	}

	private setPaused(paused: boolean): void {
		this.patch({ paused });
		if (paused) this.clearPollTimer();
		else this.schedulePoll(0);
	}

	private selectAddress(address: number | null): void {
		if (address === null) {
			this.patch({ selectedAddress: null });
			return;
		}
		if (!Number.isFinite(address)) return;
		this.patch({ selectedAddress: Math.max(0, Math.min(0xff, Math.round(address))) });
	}

	private loadDevelopmentFixture(): void {
		const assembler = new RegisterDumpAssembler();
		const snapshot = assembler.push(`${mockOutput}\n`)[0];
		if (!snapshot) return;
		this.patch({
			snapshot,
			snapshotAt: Date.now(),
			rawLog: this.rawLog.append(mockOutput)
		});
	}

	private run<A>(effect: Effect.Effect<A, MonitorErrorView>, success?: (value: A) => void): void {
		void Effect.runPromiseExit(effect).then((exit) => {
			if (this.closed) return;
			if (exit._tag === 'Success') {
				success?.(exit.value);
				return;
			}
			const error = errorFromCause(exit.cause);
			if (error) this.patch({ error });
		});
	}

	private restore(): TransportMode | undefined {
		if (!this.storage) return undefined;
		const result = Effect.runSync(Effect.either(loadSettings(this.storage)));
		if (Either.isLeft(result)) {
			this.patch({ error: result.left });
			return undefined;
		}
		const value = result.right;
		const bridgeUrl = value.bridgeUrl ?? DEFAULT_BRIDGE_URL;
		this.persistedBridgeUrl = bridgeUrl;
		this.patch({
			intervalMs: value.intervalMs ?? DEFAULT_POLL_INTERVAL_MS,
			watchlist: value.watchlist ?? [],
			bridgeUrl
		});
		if (value.rdlSource) {
			this.applyRdlSource(value.rdlSource, value.rdlFileName ?? '', false);
		}
		return value.transportMode;
	}

	private persist(): void {
		if (!this.storage) return;
		const settings: MonitorSettings = {
			intervalMs: this._view.intervalMs,
			watchlist: this._view.watchlist,
			rdlSource: this._view.rdlSource,
			rdlFileName: this._view.rdlFileName,
			transportMode: this._view.transportMode,
			bridgeUrl: this.persistedBridgeUrl
		};
		this.run(saveSettings(this.storage, settings));
	}

	private refreshPorts(): void {
		if (!this.serial) return;
		this.run(listAuthorizedPorts(this.serial), (ports) => {
			const currentPort = this._view.selectedPort;
			const selectedPort =
				currentPort !== null && ports.includes(currentPort) ? currentPort : (ports[0] ?? null);
			this.patch({
				ports: ports.map((port) => Object.freeze({ port, info: port.getInfo() })),
				selectedPort
			});
			if (this.connection && !ports.includes(this.connection.port)) this.disconnect();
		});
	}

	private choosePort(): void {
		if (!this.serial) {
			this.run(getBrowserSerial());
			return;
		}
		const selection = choosePort(this.serial).pipe(
			Effect.catchIf(
				(error) =>
					error.cause instanceof DOMException &&
					(error.cause.name === 'AbortError' || error.cause.name === 'NotFoundError'),
				() => Effect.succeed(null)
			)
		);
		this.run(selection, (port) => {
			if (!port) {
				this.patch({ error: null });
				return;
			}
			this.patch({ selectedPort: port });
			this.refreshPorts();
		});
	}

	private connect(port: SerialPort | null): void {
		if (this._view.status !== 'disconnected' || this.disconnecting) return;
		if (this._view.transportMode === 'bridge') {
			const bridgeUrl = withBridgeToken(this._view.bridgeUrl, this._view.bridgeToken);
			this.startConnection(
				openBridgeTransport(bridgeUrl).pipe(
					Effect.map((connection) => ({
						transport: connection,
						bridgeTarget: connection.target,
						waitUntilClosed: connection.closed
					}))
				)
			);
			return;
		}
		if (!port) return;
		this.patch({ selectedPort: port });
		this.startConnection(
			openSerialPort(port).pipe(
				Effect.map((connection) => ({
					transport: createSerialSnapshotTransport(connection),
					serialConnection: connection,
					bridgeTarget: null
				}))
			)
		);
	}

	private startConnection(
		acquire: Effect.Effect<ActiveTransport, MonitorErrorView, Scope.Scope>
	): void {
		const generation = ++this.generation;
		this.refreshQueued = false;
		this.rawLog.clear();
		this.patch({
			status: 'connecting',
			bridgeTarget: null,
			snapshot: null,
			previousSnapshot: null,
			snapshotAt: null,
			rawLog: '',
			error: null
		});

		const program = Effect.scoped(
			Effect.gen(this, function* () {
				const active = yield* acquire;
				if (this.closed || generation !== this.generation) return yield* Effect.interrupt;
				this.connection = active.serialConnection;
				this.transport = active.transport;
				this.patch({ status: 'connected', bridgeTarget: active.bridgeTarget });
				this.schedulePoll(0);
				return yield* active.waitUntilClosed ?? Effect.never;
			})
		).pipe(
			Effect.catchAllCause((cause) =>
				Effect.sync(() => {
					if (this.closed || generation !== this.generation) return;
					const error = errorFromCause(cause);
					if (error) this.patch({ error });
				})
			),
			Effect.ensuring(
				Effect.sync(() => {
					if (generation !== this.generation) return;
					this.refreshQueued = false;
					this.connection = undefined;
					this.transport = undefined;
					this.connectionFiber = undefined;
					this.clearPollTimer();
					this.patch({ status: this.idleStatus(), bridgeTarget: null, polling: false });
				})
			)
		);
		this.connectionFiber = Effect.runFork(program);
	}

	private disconnect(): void {
		this.generation += 1;
		this.clearPollTimer();
		this.refreshQueued = false;
		this.connection = undefined;
		this.transport = undefined;
		const fiber = this.connectionFiber;
		this.connectionFiber = undefined;
		if (!fiber) {
			if (!this.disconnecting) {
				this.patch({ status: this.idleStatus(), bridgeTarget: null, polling: false });
			}
			return;
		}
		this.patch({ status: 'disconnecting', polling: false });
		const teardown = Effect.runPromise(Fiber.interrupt(fiber)).then(() => {
			if (this.disconnecting !== teardown) return;
			this.disconnecting = undefined;
			if (this.closed) return;
			this.patch({ status: this.idleStatus(), bridgeTarget: null, polling: false });
		});
		this.disconnecting = teardown;
	}

	private manualRefresh(): void {
		if (!this.transport) return;
		if (this._view.polling) {
			this.refreshQueued = true;
			return;
		}
		this.clearPollTimer();
		this.poll();
	}

	private schedulePoll(delay: number): void {
		this.clearPollTimer();
		if (!this.transport || this._view.paused || this.closed) return;
		this.pollTimer = setTimeout(() => this.poll(), delay);
	}

	private clearPollTimer(): void {
		if (this.pollTimer !== undefined) clearTimeout(this.pollTimer);
		this.pollTimer = undefined;
	}

	private poll(): void {
		const transport = this.transport;
		if (!transport || this._view.polling) return;
		const timeoutMs =
			this._view.transportMode === 'bridge'
				? DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS
				: DEFAULT_RESPONSE_TIMEOUT_MS;
		this.patch({ polling: true });
		const request = transport.requestSnapshot({
			timeoutMs,
			onRawText: (text) => {
				if (this.closed || transport !== this.transport) return;
				this.patch({ rawLog: this.rawLog.append(text) });
			}
		});
		void Effect.runPromiseExit(request).then((exit) => {
			if (this.closed || transport !== this.transport) return;
			const retryImmediately = this.finishPoll(exit);
			this.scheduleNextPoll(retryImmediately);
		});
	}

	private finishPoll(exit: Exit.Exit<RegisterSnapshot, MonitorTransportError>): boolean {
		if (exit._tag === 'Success') {
			this.patch({
				previousSnapshot: this._view.snapshot,
				snapshot: exit.value.slice(),
				snapshotAt: Date.now(),
				polling: false,
				error: null
			});
			return false;
		}
		const error = errorFromCause(exit.cause);
		this.patch({ error, polling: false });
		return error?._tag === 'SerialReadError' && /framing error|buffer overrun/i.test(error.message);
	}

	private scheduleNextPoll(retryImmediately: boolean): void {
		if (this.refreshQueued) {
			this.refreshQueued = false;
			this.clearPollTimer();
			this.poll();
			return;
		}
		this.schedulePoll(retryImmediately ? 0 : this._view.intervalMs);
	}

	private setRdlSource(source: string, fileName: string): void {
		this.rdlLoadGeneration += 1;
		this.applyRdlSource(source, fileName, true);
	}

	private applyRdlSource(source: string, fileName: string, shouldPersist: boolean): void {
		const result = Effect.runSync(Effect.either(parseSystemRdl(source)));
		if (Either.isLeft(result)) {
			if (!shouldPersist) {
				this.patch({
					rdlSource: source,
					rdlFileName: fileName,
					rdlError: result.left
				});
				return;
			}
			this.patch({ rdlError: result.left });
			return;
		}
		this.patch({
			rdlSource: source,
			rdlFileName: fileName,
			registerMap: result.right,
			rdlWarnings: result.right.warnings,
			rdlError: null
		});
		if (shouldPersist) this.persist();
	}

	private loadRdlFile(file: File): void {
		const loadId = ++this.rdlLoadGeneration;
		const read = Effect.tryPromise({
			try: () => file.text(),
			catch: (cause) =>
				new RdlFileReadError({
					message: `Could not read '${file.name}': ${cause instanceof Error ? cause.message : String(cause)}`,
					cause
				})
		});
		void Effect.runPromiseExit(read).then((exit) => {
			if (this.closed || loadId !== this.rdlLoadGeneration) return;
			if (exit._tag === 'Success') {
				this.applyRdlSource(exit.value, file.name, true);
				return;
			}
			const rdlError = errorFromCause(exit.cause);
			if (rdlError) this.patch({ rdlError });
		});
	}
}
