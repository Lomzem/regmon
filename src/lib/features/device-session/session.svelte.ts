import { Cause, Deferred, Effect, Exit, Fiber, type Scope } from 'effect';
import type { BridgeTarget } from '$lib/contracts/bridge-wire';
import {
	BridgeClientError,
	DEFAULT_BRIDGE_CONNECT_TIMEOUT_MS,
	DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS,
	openBridgeClient,
	type BridgeClient
} from './bridge-client';
import {
	DEFAULT_BRIDGE_WS_URL,
	normalizeBridgeWsUrl,
	validateBridgeHost,
	validateBridgeSlot
} from './bridge-command';
import { FrameStore } from './frame.svelte';
import { LogStore } from './log.svelte';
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

type ActiveTransport =
	| { readonly kind: 'bridge'; readonly client: BridgeClient }
	| { readonly kind: 'serial'; readonly connection: SerialConnection };

type RequestFailure = BridgeClientError | SerialFailure;

function resolveSerialApi(options?: DeviceSessionOptions): Serial | null {
	if (options?.serial !== undefined) return options.serial;
	if (typeof navigator !== 'undefined' && 'serial' in navigator && navigator.serial) {
		return navigator.serial;
	}
	return null;
}

function errorFromBridgeCause(cause: Cause.Cause<BridgeClientError>): SessionError | null {
	if (Cause.isInterruptedOnly(cause)) return null;
	const failure = Cause.failureOption(cause);
	if (failure._tag === 'Some') {
		return { code: failure.value.code, detail: failure.value.detail };
	}
	return { code: 'ws-error' };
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

function classifyPollCause(cause: Cause.Cause<RequestFailure>): {
	readonly error: SessionError | null;
	readonly raw?: string;
	readonly recoverable: boolean;
} {
	if (Cause.isInterruptedOnly(cause)) return { error: null, recoverable: false };
	const failure = Cause.failureOption(cause);
	if (failure._tag !== 'Some') return { error: { code: 'ws-error' }, recoverable: false };
	const value = failure.value;
	if (value._tag === 'BridgeClientError') {
		return {
			error: { code: value.code, detail: value.detail },
			raw: value.raw,
			recoverable: false
		};
	}
	return { error: classifySerialError(value), recoverable: isRecoverableSerialError(value) };
}

export class DeviceSession {
	readonly frame = new FrameStore();
	readonly log = new LogStore();

	mode = $state<TransportMode>('bridge');
	status = $state<SessionStatus>({ kind: 'idle' });
	paused = $state(false);
	intervalMs = $state<PollIntervalMs>(DEFAULT_POLL_INTERVAL_MS);
	serialSupported = $state(false);
	ports = $state<SerialPortOption[]>([]);
	selectedPortIndex = $state(-1);
	bridgeHost = $state('');
	bridgeSlot = $state('');
	bridgeWsUrl = $state(DEFAULT_BRIDGE_WS_URL);
	connectedTarget = $state<BridgeTarget | null>(null);
	setupOpen = $state(false);
	connected = $state(false);

	targetMismatch = $derived.by(() => {
		if (this.connectedTarget === null) return false;
		const validHost = validateBridgeHost(this.bridgeHost);
		if (validHost !== null && validHost !== this.connectedTarget.host) return true;
		const validSlot = validateBridgeSlot(this.bridgeSlot);
		if (validSlot !== null && validSlot !== this.connectedTarget.slot) return true;
		return false;
	});

	private readonly serial: Serial | null;
	private readonly connectTimeoutMs: number;
	private readonly requestTimeoutMs: number;
	private readonly onConfigCommit?: (config: DeviceSessionConfig) => void;
	private activeTransport: ActiveTransport | null = null;
	private activeSerialPort: SerialPort | null = null;
	private suppressAutoPortSelect = false;
	private connectionFiber: Fiber.RuntimeFiber<void, never> | undefined;
	private pollFiber: Fiber.RuntimeFiber<void, never> | undefined;
	private pollTimer: ReturnType<typeof setTimeout> | undefined;
	private generation = 0;
	private refreshQueued = false;
	private disposed = false;
	private readonly handleSerialChange = () => {
		void this.refreshPorts();
	};

	constructor(options: DeviceSessionOptions = {}) {
		this.serial = resolveSerialApi(options);
		this.serialSupported = this.serial !== null;
		this.mode = options.initialMode ?? (this.serialSupported ? 'serial' : 'bridge');
		this.intervalMs = options.initialIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
		this.bridgeHost = options.initialBridgeHost ?? '';
		this.bridgeSlot = options.initialBridgeSlot ?? '';
		this.bridgeWsUrl =
			normalizeBridgeWsUrl(options.initialBridgeWsUrl ?? '') ?? DEFAULT_BRIDGE_WS_URL;
		this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_BRIDGE_CONNECT_TIMEOUT_MS;
		this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS;
		this.onConfigCommit = options.onConfigCommit;

		if (this.serial) {
			this.serial.addEventListener('connect', this.handleSerialChange);
			this.serial.addEventListener('disconnect', this.handleSerialChange);
			void this.refreshPorts();
		}
	}

	setMode(next: TransportMode): void {
		if (this.disposed || this.connected || this.status.kind === 'connecting') return;
		if (this.mode === next) return;
		this.mode = next;
		this.status = { kind: 'idle' };
		this.connectedTarget = null;
		this.emitConfigCommit();
	}

	setIntervalMs(next: PollIntervalMs): void {
		if (this.disposed || this.intervalMs === next) return;
		this.intervalMs = next;
		this.emitConfigCommit();
		if (this.connected && !this.paused && !this.pollFiber) {
			this.schedulePoll(this.generation, next);
		}
	}

	setPaused(next: boolean): void {
		if (this.disposed || this.paused === next) return;
		this.paused = next;
		if (next) {
			this.clearPollTimer();
			return;
		}
		if (this.connected && !this.pollFiber) {
			this.triggerPoll(this.generation);
		}
	}

	togglePaused(): void {
		this.setPaused(!this.paused);
	}

	setBridgeHost(value: string): void {
		if (this.disposed) return;
		this.bridgeHost = value;
	}

	setBridgeSlot(value: string): void {
		if (this.disposed) return;
		this.bridgeSlot = value;
	}

	setBridgeWsUrl(value: string): void {
		if (this.disposed) return;
		this.bridgeWsUrl = value;
	}

	commitBridgeConfig(): void {
		if (this.disposed) return;
		const normalized = normalizeBridgeWsUrl(this.bridgeWsUrl);
		if (normalized !== null) this.bridgeWsUrl = normalized;
		this.emitConfigCommit();
	}

	setSetupOpen(open: boolean): void {
		if (this.disposed) return;
		this.setupOpen = open;
	}

	toggleSetupOpen(): void {
		this.setSetupOpen(!this.setupOpen);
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
		if (this.mode === 'bridge') {
			this.connectBridge();
			return;
		}
		this.connectSerial();
	}

	retry(): void {
		if (this.disposed) return;
		if (this.connected) {
			this.refresh();
			return;
		}
		this.connect();
	}

	refresh(): void {
		if (this.disposed || !this.connected) return;
		if (this.pollFiber) {
			this.refreshQueued = true;
			return;
		}
		this.clearPollTimer();
		this.triggerPoll(this.generation);
	}

	cancel(): Promise<void> {
		return this.disconnect();
	}

	disconnect(): Promise<void> {
		const generation = ++this.generation;
		this.clearPollTimer();
		this.refreshQueued = false;
		this.activeTransport = null;
		this.activeSerialPort = null;
		this.connected = false;
		this.connectedTarget = null;
		this.status = { kind: 'idle' };

		const activePoll = this.pollFiber;
		const activeConnection = this.connectionFiber;
		this.pollFiber = undefined;
		this.connectionFiber = undefined;

		return this.interruptFibers(generation, activePoll, activeConnection);
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.serial?.removeEventListener('connect', this.handleSerialChange);
		this.serial?.removeEventListener('disconnect', this.handleSerialChange);
		this.log.dispose();
		void this.disconnect();
	}

	private applyPortList(found: readonly SerialPort[]): void {
		const trackedPort =
			this.activeTransport?.kind === 'serial'
				? this.activeTransport.connection.port
				: this.activeSerialPort;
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

		if (
			this.activeTransport?.kind === 'serial' &&
			!found.includes(this.activeTransport.connection.port)
		) {
			this.dropTransportWithError({ code: 'port-lost' });
		}
	}

	private emitConfigCommit(): void {
		this.onConfigCommit?.({
			mode: this.mode,
			intervalMs: this.intervalMs,
			bridgeHost: this.bridgeHost,
			bridgeSlot: this.bridgeSlot,
			bridgeWsUrl: this.bridgeWsUrl
		});
	}

	private connectBridge(): void {
		const normalizedUrl = normalizeBridgeWsUrl(this.bridgeWsUrl);
		if (normalizedUrl === null) {
			this.status = { kind: 'error', error: { code: 'invalid-url' } };
			return;
		}
		this.bridgeWsUrl = normalizedUrl;

		const generation = this.beginConnecting();
		const acquire = openBridgeClient(normalizedUrl, {
			connectTimeoutMs: this.connectTimeoutMs,
			defaultRequestTimeoutMs: this.requestTimeoutMs
		});

		const onReady = (client: BridgeClient) =>
			this.activateTransport(generation, { kind: 'bridge', client }, client.target);

		const program = Effect.scoped(
			Effect.gen(this, function* () {
				const client = yield* acquire;
				if (this.disposed || generation !== this.generation) return yield* Effect.interrupt;
				onReady(client);
				return yield* Deferred.await(client.closed);
			})
		).pipe(
			Effect.catchAllCause((cause) =>
				Effect.sync(() => {
					if (this.disposed || generation !== this.generation) return;
					const error = errorFromBridgeCause(cause);
					if (error) this.status = { kind: 'error', error };
				})
			),
			Effect.ensuring(Effect.sync(() => this.cleanupGeneration(generation)))
		);

		this.connectionFiber = Effect.runFork(program);
	}

	private connectSerial(): void {
		const serial = this.serial;
		if (!serial) {
			this.status = { kind: 'error', error: { code: 'serial-unsupported' } };
			return;
		}

		const existingPort = this.ports[this.selectedPortIndex]?.port ?? null;
		const generation = this.beginConnecting();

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

		const onReady = (connection: SerialConnection) =>
			this.activateTransport(generation, { kind: 'serial', connection }, null);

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
			Effect.ensuring(Effect.sync(() => this.cleanupGeneration(generation)))
		);

		this.connectionFiber = Effect.runFork(program);
	}

	private beginConnecting(): number {
		const generation = ++this.generation;
		this.clearPollTimer();
		this.refreshQueued = false;
		this.connectedTarget = null;
		this.frame.reset();
		this.log.clear();
		this.status = { kind: 'connecting' };
		return generation;
	}

	private activateTransport(
		generation: number,
		transport: ActiveTransport,
		target: BridgeTarget | null
	): void {
		this.activeTransport = transport;
		this.activeSerialPort = transport.kind === 'serial' ? transport.connection.port : null;
		this.connected = true;
		this.connectedTarget = target;
		this.status = { kind: 'waiting' };
		this.triggerPoll(generation);
	}

	private cleanupGeneration(generation: number): void {
		if (generation !== this.generation) return;
		this.clearPollTimer();
		this.refreshQueued = false;
		const activePoll = this.pollFiber;
		this.pollFiber = undefined;
		if (activePoll) Effect.runFork(Fiber.interrupt(activePoll));
		this.activeTransport = null;
		this.connected = false;
		this.connectedTarget = null;
		this.connectionFiber = undefined;
		if (this.status.kind !== 'error' && this.status.kind !== 'idle') {
			this.status = { kind: 'idle' };
		}
	}

	private dropTransportWithError(error: SessionError): void {
		const generation = ++this.generation;
		this.clearPollTimer();
		this.refreshQueued = false;
		this.activeTransport = null;
		this.connected = false;
		this.connectedTarget = null;
		this.status = { kind: 'error', error };

		const activePoll = this.pollFiber;
		const activeConnection = this.connectionFiber;
		this.pollFiber = undefined;
		this.connectionFiber = undefined;
		void this.interruptFibers(generation, activePoll, activeConnection);
	}

	private interruptFibers(
		_generation: number,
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

	private schedulePoll(generation: number, delayMs: number): void {
		this.clearPollTimer();
		if (this.disposed || generation !== this.generation || !this.connected || this.paused) return;
		this.pollTimer = setTimeout(() => {
			this.pollTimer = undefined;
			this.triggerPoll(generation);
		}, delayMs);
	}

	private triggerPoll(generation: number): void {
		const transport = this.activeTransport;
		if (this.disposed || generation !== this.generation || !transport || this.pollFiber) return;

		const startedAt = Date.now();
		const request = this.buildSnapshotRequest(generation, transport);
		const fiber = Effect.runFork(
			Effect.exit(request).pipe(
				Effect.flatMap((exit) =>
					Effect.sync(() => this.finishPoll(generation, transport, startedAt, exit))
				)
			)
		);
		this.pollFiber = fiber;
	}

	private buildSnapshotRequest(
		generation: number,
		transport: ActiveTransport
	): Effect.Effect<SnapshotPayload, RequestFailure> {
		if (transport.kind === 'bridge') {
			return transport.client.requestSnapshot(this.requestTimeoutMs);
		}
		return requestSerialSnapshot(transport.connection, {
			timeoutMs: Math.min(this.requestTimeoutMs, DEFAULT_SERIAL_TIMEOUT_MS),
			onRawText: (chunk) => {
				if (!this.disposed && generation === this.generation) {
					this.log.append(chunk);
				}
			}
		});
	}

	private finishPoll(
		generation: number,
		transport: ActiveTransport,
		startedAt: number,
		exit: Exit.Exit<SnapshotPayload, RequestFailure>
	): void {
		if (this.disposed || generation !== this.generation) return;
		this.pollFiber = undefined;

		if (Exit.isSuccess(exit)) {
			this.applySnapshotSuccess(transport, exit.value);
			this.scheduleAfterPoll(generation, startedAt, false);
			return;
		}

		const { error, raw, recoverable } = classifyPollCause(exit.cause);
		if (!error) return;
		if (transport.kind === 'bridge' && raw && raw.length > 0) {
			this.log.append(raw);
		}
		if (error.code === 'port-lost') {
			this.dropTransportWithError(error);
			return;
		}
		this.status = { kind: 'error', error };
		this.scheduleAfterPoll(generation, startedAt, recoverable);
	}

	private applySnapshotSuccess(transport: ActiveTransport, payload: SnapshotPayload): void {
		this.frame.commit(payload.bytes);
		if (transport.kind === 'bridge' && payload.raw.length > 0) {
			this.log.append(payload.raw);
		}
		if (this.status.kind !== 'live') {
			this.status = { kind: 'live' };
			if (this.mode === 'bridge') this.setupOpen = false;
		}
	}

	private scheduleAfterPoll(generation: number, startedAt: number, retryNow: boolean): void {
		if (!this.connected) return;
		if (this.refreshQueued) {
			this.refreshQueued = false;
			this.triggerPoll(generation);
			return;
		}
		if (this.paused) return;
		const delay = retryNow ? 0 : Math.max(0, this.intervalMs - (Date.now() - startedAt));
		this.schedulePoll(generation, delay);
	}
}

export function createDeviceSession(options?: DeviceSessionOptions): DeviceSession {
	return new DeviceSession(options);
}
