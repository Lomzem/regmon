import { Cause, Effect, Exit, Fiber, type Scope } from 'effect';
import {
	DEFAULT_OGP_PORT,
	canonicalTargetKey,
	decodeSnapshotBase64,
	validateDeviceTarget,
	type DeviceTarget,
	type StreamEvent
} from '$lib/contracts/device-api';
import { FrameStore } from './frame.svelte';
import { LogStore } from './log.svelte';
import { ServerClientError, fetchDeviceSnapshot, openDeviceStream } from './server-client';
import {
	choosePort,
	classifySerialError,
	formatSerialPortLabel,
	isRecoverableSerialError,
	isSerialSelectionCancelled,
	listAuthorizedPorts,
	openSerialPort,
	type SerialConnection,
	type SerialFailure
} from './serial';
import { DEFAULT_SERIAL_TIMEOUT_MS, requestSerialSnapshot } from './serial-request';
import {
	DEFAULT_POLL_INTERVAL_MS,
	type DeviceSessionConfig,
	type DeviceSessionOptions,
	type PollIntervalMs,
	type SerialPortOption,
	type SessionError,
	type SessionStatus,
	type SnapshotPayload,
	type TransportMode
} from './types';

function resolveSerialApi(options?: DeviceSessionOptions): Serial | null {
	if (options?.serial !== undefined) return options.serial;
	if (typeof navigator !== 'undefined' && 'serial' in navigator && navigator.serial) {
		return navigator.serial;
	}
	return null;
}

function readInitialSearch(options?: DeviceSessionOptions): string {
	if (options?.initialUrlSearch !== undefined) return options.initialUrlSearch;
	if (typeof window !== 'undefined') return window.location.search;
	return '';
}

function parseTargetFromSearch(search: string): DeviceTarget | null {
	if (search.trim().length === 0) return null;
	const params = new URLSearchParams(search);
	return validateDeviceTarget({
		host: params.get('host'),
		port: params.get('port'),
		slot: params.get('slot')
	});
}

export function formatTargetSearch(target: DeviceTarget): string {
	const params = new URLSearchParams();
	params.set('host', target.host);
	if (target.port !== DEFAULT_OGP_PORT) {
		params.set('port', String(target.port));
	}
	params.set('slot', String(target.slot));
	return `?${params.toString()}`;
}

function syncBrowserTargetUrl(target: DeviceTarget): void {
	if (typeof window === 'undefined' || typeof window.history?.replaceState !== 'function') {
		return;
	}
	const nextSearch = formatTargetSearch(target);
	if (window.location.search === nextSearch) return;
	const nextUrl = `${window.location.pathname}${nextSearch}${window.location.hash}`;
	Effect.runSync(
		Effect.ignore(Effect.try(() => window.history.replaceState(window.history.state, '', nextUrl)))
	);
}

function errorFromServerFailure(cause: unknown): {
	readonly error: SessionError;
	readonly raw?: string;
} {
	if (cause instanceof ServerClientError) {
		return {
			error: { code: cause.code, ...(cause.detail ? { detail: cause.detail } : {}) },
			raw: cause.raw
		};
	}
	return { error: { code: 'disconnected' } };
}

function errorFromSerialCause(cause: Cause.Cause<SerialFailure>): SessionError | null {
	if (Cause.isInterruptedOnly(cause)) return null;
	const failure = Cause.failureOption(cause);
	if (failure._tag === 'Some') {
		return classifySerialError(failure.value);
	}
	return { code: 'read-failed' };
}

function isSelectionCancelCause(cause: Cause.Cause<SerialFailure>): boolean {
	const failure = Cause.failureOption(cause);
	return (
		failure._tag === 'Some' &&
		failure.value._tag === 'SerialSelectionError' &&
		isSerialSelectionCancelled(failure.value)
	);
}

function classifySerialPollCause(cause: Cause.Cause<SerialFailure>): {
	readonly error: SessionError | null;
	readonly recoverable: boolean;
} {
	if (Cause.isInterruptedOnly(cause)) return { error: null, recoverable: false };
	const failure = Cause.failureOption(cause);
	if (failure._tag !== 'Some') return { error: { code: 'read-failed' }, recoverable: false };
	return {
		error: classifySerialError(failure.value),
		recoverable: isRecoverableSerialError(failure.value)
	};
}

export class DeviceSession {
	readonly frame = new FrameStore();
	readonly log = new LogStore();
	private _autoConnect = false;

	get autoConnect(): boolean {
		return this._autoConnect;
	}

	mode = $state<TransportMode>('network');
	status = $state<SessionStatus>({ kind: 'idle' });
	paused = $state(false);
	rawLogEnabled = $state(false);
	intervalMs = $state<PollIntervalMs>(DEFAULT_POLL_INTERVAL_MS);
	serialSupported = $state(false);
	ports = $state<SerialPortOption[]>([]);
	selectedPortIndex = $state(-1);
	host = $state('');
	port = $state(String(DEFAULT_OGP_PORT));
	slot = $state('1');
	connectedTarget = $state<DeviceTarget | null>(null);
	connected = $state(false);

	private serial: Serial | null;
	private readonly explicitSerial: Serial | null | undefined;
	private readonly explicitUrlSearch: string | undefined;
	private browserInitialized = false;
	private readonly apiBaseUrl: string | undefined;
	private readonly requestTimeoutMs: number;
	private readonly onConfigCommit?: (config: DeviceSessionConfig) => void;
	private networkAbort: AbortController | null = null;
	private refreshAbort: AbortController | null = null;
	private activeSerial: SerialConnection | null = null;
	private activeSerialPort: SerialPort | null = null;
	private suppressAutoPortSelect = false;
	private connectionFiber: Fiber.RuntimeFiber<void, never> | undefined;
	private pollFiber: Fiber.RuntimeFiber<void, never> | undefined;
	private pollTimer: ReturnType<typeof setTimeout> | undefined;
	private generation = 0;
	private streamGeneration = 0;
	private lastTargetKey: string | null = null;
	private lastEtag: string | null = null;
	private refreshQueued = false;
	private disposed = false;
	private readonly handleSerialChange = () => {
		void this.refreshPorts();
	};

	constructor(options: DeviceSessionOptions = {}) {
		this.explicitSerial = options.serial;
		this.explicitUrlSearch = options.initialUrlSearch;
		this.apiBaseUrl = options.apiBaseUrl;
		this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_SERIAL_TIMEOUT_MS;
		this.onConfigCommit = options.onConfigCommit;
		this.intervalMs = options.initialIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

		if (options.deferBrowserInit) {
			this.serial = null;
			this.serialSupported = false;
			this.mode = 'network';
			this.host = options.initialHost ?? '';
			this.port = options.initialPort?.trim() || String(DEFAULT_OGP_PORT);
			this.slot = options.initialSlot?.trim() || '1';
			this._autoConnect = false;
			return;
		}

		this.serial = resolveSerialApi(options);
		this.serialSupported = this.serial !== null;

		const urlTarget = parseTargetFromSearch(readInitialSearch(options));
		if (urlTarget !== null) {
			this.mode = 'network';
			this.host = urlTarget.host;
			this.port = String(urlTarget.port);
			this.slot = String(urlTarget.slot);
			this._autoConnect = true;
		} else {
			const preferredMode = options.initialMode ?? 'network';
			this.mode = preferredMode === 'serial' && this.serialSupported ? 'serial' : 'network';
			this.host = options.initialHost ?? '';
			this.port = options.initialPort?.trim() || String(DEFAULT_OGP_PORT);
			this.slot = options.initialSlot?.trim() || '1';
			this._autoConnect = false;
		}

		this.browserInitialized = true;
		if (this.serial) {
			this.serial.addEventListener('connect', this.handleSerialChange);
			this.serial.addEventListener('disconnect', this.handleSerialChange);
			void this.refreshPorts();
		}

		if (this._autoConnect) {
			this.connect();
		}
	}

	initBrowser(saved?: {
		readonly transportMode?: TransportMode;
		readonly intervalMs?: PollIntervalMs;
		readonly host?: string;
		readonly port?: string;
		readonly slot?: string;
	}): void {
		if (this.disposed || this.browserInitialized) return;
		this.browserInitialized = true;

		const serialApi = resolveSerialApi({ serial: this.explicitSerial });
		this.serial = serialApi;
		this.serialSupported = serialApi !== null;
		if (saved?.intervalMs !== undefined) {
			this.intervalMs = saved.intervalMs;
		}

		const search = readInitialSearch({ initialUrlSearch: this.explicitUrlSearch });
		const urlTarget = parseTargetFromSearch(search);
		if (urlTarget !== null) {
			this.mode = 'network';
			this.host = urlTarget.host;
			this.port = String(urlTarget.port);
			this.slot = String(urlTarget.slot);
			this._autoConnect = true;
		} else if (saved) {
			const preferredMode = saved.transportMode ?? 'network';
			this.mode = preferredMode === 'serial' && this.serialSupported ? 'serial' : 'network';
			this.host = saved.host ?? '';
			this.port = saved.port?.trim() || String(DEFAULT_OGP_PORT);
			this.slot = saved.slot?.trim() || '1';
		}

		if (this.serial) {
			this.serial.addEventListener('connect', this.handleSerialChange);
			this.serial.addEventListener('disconnect', this.handleSerialChange);
			void this.refreshPorts();
		}

		if (urlTarget !== null) {
			this.connect();
		}
	}

	setMode(next: TransportMode): void {
		if (this.disposed || this.connected || this.status.kind === 'connecting') return;
		const resolved: TransportMode = next === 'serial' && !this.serialSupported ? 'network' : next;
		if (this.mode === resolved) return;
		this.mode = resolved;
		this.status = { kind: 'idle' };
		this.connectedTarget = null;
		this.emitConfigCommit();
	}

	setHost(value: string): void {
		if (this.disposed) return;
		this.host = value;
	}

	setPort(value: string): void {
		if (this.disposed) return;
		this.port = value;
	}

	setSlot(value: string): void {
		if (this.disposed) return;
		this.slot = value;
	}

	commitTargetConfig(): void {
		if (this.disposed) return;
		this.emitConfigCommit();
	}

	setIntervalMs(next: PollIntervalMs): void {
		if (this.disposed || this.intervalMs === next) return;
		this.intervalMs = next;
		this.emitConfigCommit();
		if (this.mode === 'network') {
			this.restartNetworkStreamIfActive();
			return;
		}
		if (this.connected && !this.paused && !this.pollFiber) {
			this.scheduleSerialPoll(this.generation, next);
		}
	}

	setRawLogEnabled(enabled: boolean): void {
		if (this.disposed || this.rawLogEnabled === enabled) return;
		this.rawLogEnabled = enabled;
		if (this.mode === 'network') {
			this.restartNetworkStreamIfActive();
		}
	}

	setPaused(next: boolean): void {
		if (this.disposed || this.paused === next) return;
		if (!this.connected) {
			this.paused = false;
			return;
		}
		if (this.mode === 'network') {
			this.setNetworkPaused(next);
			return;
		}
		this.setSerialPaused(next);
	}

	togglePaused(): void {
		this.setPaused(!this.paused);
	}

	selectPort(index: number): void {
		if (this.disposed || this.connected || this.status.kind === 'connecting') return;
		this.selectedPortIndex = index >= 0 && index < this.ports.length ? index : -1;
		this.activeSerialPort = null;
		this.suppressAutoPortSelect = false;
	}

	async refreshPorts(): Promise<void> {
		if (!this.serial || this.disposed) return;
		const exit = await Effect.runPromiseExit(listAuthorizedPorts(this.serial));
		if (this.disposed || Exit.isFailure(exit)) return;
		this.applyPortList(exit.value);
	}

	async addPort(): Promise<void> {
		if (!this.serial || this.disposed || this.connected || this.status.kind === 'connecting') {
			return;
		}
		const exit = await Effect.runPromiseExit(choosePort(this.serial));
		if (this.disposed) return;
		if (Exit.isFailure(exit)) {
			if (isSelectionCancelCause(exit.cause)) return;
			const error = errorFromSerialCause(exit.cause);
			if (error) this.status = { kind: 'error', error };
			return;
		}
		this.suppressAutoPortSelect = false;
		await this.refreshPorts();
		const index = this.ports.findIndex((entry) => entry.port === exit.value);
		if (index >= 0) {
			this.selectedPortIndex = index;
			this.activeSerialPort = null;
		}
	}

	connect(): void {
		if (this.disposed || this.connected || this.status.kind === 'connecting') return;
		if (this.mode === 'network') {
			this.connectNetwork();
			return;
		}
		this.connectSerial();
	}

	retry(): void {
		if (this.disposed) return;
		if (this.mode === 'network') {
			this.retryNetwork();
			return;
		}
		if (this.connected) {
			this.refresh();
			return;
		}
		this.connectSerial();
	}

	refreshNow(): void {
		this.refresh();
	}

	refresh(): void {
		if (this.disposed) return;
		if (this.mode === 'network') {
			this.refreshNetwork();
			return;
		}
		if (!this.connected) return;
		if (this.pollFiber) {
			this.refreshQueued = true;
			return;
		}
		this.clearPollTimer();
		this.triggerSerialPoll(this.generation);
	}

	cancel(): Promise<void> {
		return this.disconnect();
	}

	disconnect(): Promise<void> {
		this.generation += 1;
		this.streamGeneration += 1;
		this.abortNetworkHandles();
		this.clearPollTimer();
		this.refreshQueued = false;
		this.activeSerial = null;
		this.activeSerialPort = null;
		this.connected = false;
		this.paused = false;
		this.connectedTarget = null;
		this.lastEtag = null;
		this.status = { kind: 'idle' };

		const activePoll = this.pollFiber;
		const activeConnection = this.connectionFiber;
		this.pollFiber = undefined;
		this.connectionFiber = undefined;
		return this.interruptFibers(activePoll, activeConnection);
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.serial?.removeEventListener('connect', this.handleSerialChange);
		this.serial?.removeEventListener('disconnect', this.handleSerialChange);
		this.log.dispose();
		void this.disconnect();
	}

	private emitConfigCommit(): void {
		this.onConfigCommit?.({
			transportMode: this.mode,
			intervalMs: this.intervalMs,
			host: this.host,
			port: this.port,
			slot: this.slot
		});
	}

	private abortNetworkHandles(): void {
		const streamAbort = this.networkAbort;
		this.networkAbort = null;
		streamAbort?.abort();

		const refreshAbort = this.refreshAbort;
		this.refreshAbort = null;
		refreshAbort?.abort();
	}

	private connectNetwork(): void {
		const target = validateDeviceTarget({
			host: this.host,
			port: this.port,
			slot: this.slot
		});
		if (target === null) {
			this.status = { kind: 'error', error: { code: 'invalid-target' } };
			return;
		}

		this.host = target.host;
		this.port = String(target.port);
		this.slot = String(target.slot);
		syncBrowserTargetUrl(target);
		this.emitConfigCommit();

		const nextKey = canonicalTargetKey(target);
		if (this.lastTargetKey !== nextKey) {
			this.frame.reset();
			this.log.clear();
			this.lastEtag = null;
			this.lastTargetKey = nextKey;
		}

		const generation = ++this.generation;
		this.paused = false;
		this.connected = false;
		this.connectedTarget = target;
		this.status = { kind: 'connecting' };
		this.startNetworkStream(generation, target);
	}

	private retryNetwork(): void {
		const target =
			this.connectedTarget ??
			validateDeviceTarget({ host: this.host, port: this.port, slot: this.slot });
		if (target === null) {
			this.status = { kind: 'error', error: { code: 'invalid-target' } };
			return;
		}
		if (!this.connected) {
			this.connectNetwork();
			return;
		}
		this.paused = false;
		this.status = { kind: 'connecting' };
		this.startNetworkStream(this.generation, target);
	}

	private refreshNetwork(): void {
		const target = this.connectedTarget;
		if (!target) {
			if (this.status.kind === 'error') this.retryNetwork();
			return;
		}
		if (this.status.kind === 'error') {
			this.retryNetwork();
			return;
		}
		if (!this.connected) return;

		const generation = this.generation;
		const previousRefresh = this.refreshAbort;
		previousRefresh?.abort();
		const controller = new AbortController();
		this.refreshAbort = controller;

		void fetchDeviceSnapshot(target, {
			fresh: true,
			etag: this.lastEtag ?? undefined,
			signal: controller.signal,
			baseUrl: this.apiBaseUrl
		}).then(
			(result) => {
				if (this.disposed || generation !== this.generation || controller.signal.aborted) return;
				if (this.refreshAbort === controller) this.refreshAbort = null;
				this.lastEtag = result.etag;
				if (!result.unchanged) {
					this.frame.commit(result.values, result.capturedAt);
				} else {
					this.frame.capturedAt = result.capturedAt;
				}
				if (!this.paused) {
					this.status = { kind: 'connected' };
				}
			},
			(cause: unknown) => {
				if (this.disposed || generation !== this.generation || controller.signal.aborted) return;
				if (this.refreshAbort === controller) this.refreshAbort = null;
				const { error, raw } = errorFromServerFailure(cause);
				if (raw && raw.length > 0) this.log.append(raw);
				this.status = { kind: 'error', error };
			}
		);
	}

	private setNetworkPaused(next: boolean): void {
		const target = this.connectedTarget;
		if (!target) return;
		this.paused = next;
		if (next) {
			this.streamGeneration += 1;
			const currentAbort = this.networkAbort;
			this.networkAbort = null;
			currentAbort?.abort();
			this.status = { kind: 'paused' };
			return;
		}
		this.status = { kind: 'connecting' };
		this.startNetworkStream(this.generation, target);
	}

	private restartNetworkStreamIfActive(): void {
		if (!this.connected || this.paused || this.networkAbort === null || !this.connectedTarget) {
			return;
		}
		this.startNetworkStream(this.generation, this.connectedTarget);
	}

	private startNetworkStream(generation: number, target: DeviceTarget): void {
		const streamGen = ++this.streamGeneration;
		const previous = this.networkAbort;
		const controller = new AbortController();
		this.networkAbort = controller;
		previous?.abort();

		void openDeviceStream(target, {
			intervalMs: this.intervalMs,
			includeRaw: this.rawLogEnabled,
			signal: controller.signal,
			baseUrl: this.apiBaseUrl,
			onEvent: (event) => {
				if (
					this.disposed ||
					generation !== this.generation ||
					streamGen !== this.streamGeneration
				) {
					return;
				}
				this.handleStreamEvent(event);
			}
		}).then(
			() => {
				if (this.networkAbort === controller) this.networkAbort = null;
			},
			(cause: unknown) => {
				if (this.networkAbort === controller) this.networkAbort = null;
				if (
					this.disposed ||
					generation !== this.generation ||
					streamGen !== this.streamGeneration ||
					controller.signal.aborted
				) {
					return;
				}
				const { error, raw } = errorFromServerFailure(cause);
				if (raw && raw.length > 0) this.log.append(raw);
				this.connected = false;
				this.paused = false;
				this.status = { kind: 'error', error };
			}
		);
	}

	private handleStreamEvent(event: StreamEvent): void {
		if (event.type === 'snapshot') {
			const values = decodeSnapshotBase64(event.data);
			if (values === null) {
				this.status = { kind: 'error', error: { code: 'protocol' } };
				return;
			}
			this.frame.commit(values, event.capturedAt);
			if (event.raw && event.raw.length > 0) {
				this.log.append(event.raw);
			}
			this.connected = true;
			if (!this.paused) this.status = { kind: 'connected' };
			return;
		}

		if (event.type === 'tick') {
			this.frame.capturedAt = event.capturedAt;
			this.connected = true;
			if (!this.paused) this.status = { kind: 'connected' };
			return;
		}

		if (event.raw && event.raw.length > 0) {
			this.log.append(event.raw);
		}
		this.connected = true;
		this.status = {
			kind: 'error',
			error: { code: event.code, ...(event.detail ? { detail: event.detail } : {}) }
		};
	}

	private setSerialPaused(next: boolean): void {
		this.paused = next;
		if (next) {
			this.clearPollTimer();
			this.status = { kind: 'paused' };
			return;
		}
		this.status = { kind: 'connected' };
		if (!this.pollFiber) {
			this.triggerSerialPoll(this.generation);
		}
	}

	private applyPortList(found: readonly SerialPort[]): void {
		const trackedPort = this.activeSerial?.port ?? this.activeSerialPort;
		const currentPort = trackedPort ?? this.ports[this.selectedPortIndex]?.port ?? null;
		this.ports = found.map((port, index) => ({
			port,
			info: port.getInfo(),
			label: formatSerialPortLabel(port.getInfo(), index)
		}));
		const matched = currentPort ? found.indexOf(currentPort) : -1;
		if (trackedPort !== null && matched === -1) {
			this.selectedPortIndex = -1;
			this.activeSerialPort = null;
			this.suppressAutoPortSelect = true;
		} else if (matched >= 0) {
			this.selectedPortIndex = matched;
		} else {
			this.selectedPortIndex = !this.suppressAutoPortSelect && found.length > 0 ? 0 : -1;
		}

		if (this.activeSerial && !found.includes(this.activeSerial.port)) {
			this.dropSerialWithError({ code: 'port-lost' });
		}
	}

	private connectSerial(): void {
		const serial = this.serial;
		if (!serial) {
			this.status = { kind: 'error', error: { code: 'serial-unsupported' } };
			return;
		}

		const existingPort = this.ports[this.selectedPortIndex]?.port ?? null;
		const generation = ++this.generation;
		this.clearPollTimer();
		this.refreshQueued = false;
		this.connectedTarget = null;
		this.paused = false;
		this.frame.reset();
		this.log.clear();
		this.status = { kind: 'connecting' };

		const acquirePort: Effect.Effect<SerialConnection, SerialFailure, Scope.Scope> = Effect.gen(
			this,
			function* () {
				const port = existingPort ?? (yield* choosePort(serial));
				if (!existingPort) {
					this.suppressAutoPortSelect = false;
					yield* Effect.promise(() => this.refreshPorts());
					const index = this.ports.findIndex((entry) => entry.port === port);
					if (index >= 0) this.selectedPortIndex = index;
				}
				return yield* openSerialPort(port);
			}
		);

		const onReady = (connection: SerialConnection): void =>
			this.activateSerial(generation, connection);

		const program = Effect.scoped(
			Effect.gen(this, function* () {
				const connection = yield* acquirePort;
				if (this.disposed || generation !== this.generation) return yield* Effect.interrupt;
				onReady(connection);
				return yield* Effect.never;
			})
		).pipe(
			Effect.catchAllCause((cause) =>
				Effect.sync(() => {
					if (this.disposed || generation !== this.generation) return;
					if (isSelectionCancelCause(cause)) {
						this.status = { kind: 'idle' };
						return;
					}
					const error = errorFromSerialCause(cause);
					if (error) this.status = { kind: 'error', error };
				})
			),
			Effect.ensuring(Effect.sync(() => this.cleanupSerialGeneration(generation)))
		);

		this.connectionFiber = Effect.runFork(program);
	}

	private activateSerial(generation: number, connection: SerialConnection): void {
		this.activeSerial = connection;
		this.activeSerialPort = connection.port;
		this.connected = true;
		this.triggerSerialPoll(generation);
	}

	private cleanupSerialGeneration(generation: number): void {
		if (generation !== this.generation) return;
		this.clearPollTimer();
		this.refreshQueued = false;
		const activePoll = this.pollFiber;
		this.pollFiber = undefined;
		if (activePoll) Effect.runFork(Fiber.interrupt(activePoll));
		this.activeSerial = null;
		this.connected = false;
		this.paused = false;
		this.connectionFiber = undefined;
		if (this.status.kind !== 'error' && this.status.kind !== 'idle') {
			this.status = { kind: 'idle' };
		}
	}

	private dropSerialWithError(error: SessionError): void {
		this.generation += 1;
		this.clearPollTimer();
		this.refreshQueued = false;
		this.activeSerial = null;
		this.connected = false;
		this.paused = false;
		this.status = { kind: 'error', error };

		const activePoll = this.pollFiber;
		const activeConnection = this.connectionFiber;
		this.pollFiber = undefined;
		this.connectionFiber = undefined;
		void this.interruptFibers(activePoll, activeConnection);
	}

	private interruptFibers(
		pollFiber: Fiber.RuntimeFiber<void, never> | undefined,
		connectionFiber: Fiber.RuntimeFiber<void, never> | undefined
	): Promise<void> {
		const tasks: Array<Promise<unknown>> = [];
		if (pollFiber) tasks.push(Effect.runPromise(Fiber.interrupt(pollFiber)));
		if (connectionFiber) tasks.push(Effect.runPromise(Fiber.interrupt(connectionFiber)));
		return tasks.length === 0 ? Promise.resolve() : Promise.all(tasks).then(() => undefined);
	}

	private clearPollTimer(): void {
		if (this.pollTimer !== undefined) clearTimeout(this.pollTimer);
		this.pollTimer = undefined;
	}

	private scheduleSerialPoll(generation: number, delayMs: number): void {
		this.clearPollTimer();
		if (this.disposed || generation !== this.generation || !this.connected || this.paused) return;
		this.pollTimer = setTimeout(() => {
			this.pollTimer = undefined;
			this.triggerSerialPoll(generation);
		}, delayMs);
	}

	private triggerSerialPoll(generation: number): void {
		const connection = this.activeSerial;
		if (this.disposed || generation !== this.generation || !connection || this.pollFiber) return;

		const startedAt = Date.now();
		const request = requestSerialSnapshot(connection, {
			timeoutMs: Math.min(this.requestTimeoutMs, DEFAULT_SERIAL_TIMEOUT_MS),
			onRawText: (chunk) => {
				if (!this.disposed && generation === this.generation) {
					this.log.append(chunk);
				}
			}
		});
		const fiber = Effect.runFork(
			Effect.exit(request).pipe(
				Effect.flatMap((exit) =>
					Effect.sync(() => this.finishSerialPoll(generation, startedAt, exit))
				)
			)
		);
		this.pollFiber = fiber;
	}

	private finishSerialPoll(
		generation: number,
		startedAt: number,
		exit: Exit.Exit<SnapshotPayload, SerialFailure>
	): void {
		if (this.disposed || generation !== this.generation) return;
		this.pollFiber = undefined;

		if (Exit.isSuccess(exit)) {
			this.frame.commit(exit.value.bytes);
			if (!this.paused) this.status = { kind: 'connected' };
			this.scheduleAfterSerialPoll(generation, startedAt, false);
			return;
		}

		const { error, recoverable } = classifySerialPollCause(exit.cause);
		if (!error) return;
		if (error.code === 'port-lost') {
			this.dropSerialWithError(error);
			return;
		}
		this.status = { kind: 'error', error };
		this.scheduleAfterSerialPoll(generation, startedAt, recoverable);
	}

	private scheduleAfterSerialPoll(generation: number, startedAt: number, retryNow: boolean): void {
		if (!this.connected) return;
		if (this.refreshQueued) {
			this.refreshQueued = false;
			this.triggerSerialPoll(generation);
			return;
		}
		if (this.paused) return;
		const delay = retryNow ? 0 : Math.max(0, this.intervalMs - (Date.now() - startedAt));
		this.scheduleSerialPoll(generation, delay);
	}
}

export function createDeviceSession(options?: DeviceSessionOptions): DeviceSession {
	return new DeviceSession(options);
}
