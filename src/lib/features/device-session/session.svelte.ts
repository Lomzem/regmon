import { Cause, Effect, Exit, Fiber, type Scope } from 'effect';
import {
	DEFAULT_OGP_PORT,
	canonicalTargetKey,
	decodeSnapshotBase64,
	deviceWriteDeadlineMs,
	validateDeviceTarget,
	type DeviceTarget,
	type DeviceWriteNotification,
	type DeviceWriteResult,
	type StreamEvent,
	type StreamSnapshotEvent
} from '$lib/contracts/device-api';
import {
	formatHexAddress,
	formatHexByte,
	isValidRegisterAddress
} from '$lib/contracts/register-values';
import { deriveConnectionControls, type ConnectionControls } from './controls';
import { EventStore } from './events.svelte';
import { FrameStore, type FrameTransition } from './frame.svelte';
import { LogStore } from './log.svelte';
import {
	ServerClientError,
	fetchDeviceSnapshot,
	fetchServerHealth,
	openDeviceStream,
	writeNetworkRegister
} from './server-client';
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
import { formatSessionErrorLabel } from './status-labels';
import {
	DEFAULT_POLL_INTERVAL_MS,
	type ConnectionLifecycle,
	type DeviceSessionConfig,
	type DeviceSessionOptions,
	type PendingWrite,
	type PollIntervalMs,
	type RegisterEventInput,
	type SerialPortOption,
	type SessionError,
	type SnapshotPayload,
	type TransportMode,
	type WriteOutcome
} from './types';

const MAX_SEEN_WRITE_KEYS = 64;

function createClientId(): string {
	if (typeof globalThis.crypto?.randomUUID === 'function') {
		return globalThis.crypto.randomUUID();
	}
	return `regmon-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function makeWriteKey(seq: number, address: number, at: number): string {
	return `${seq}:${address}:${at}`;
}

function formatWriteLogLine(
	address: number,
	requested: number,
	reported: number,
	remote: boolean
): string {
	const prefix = remote ? '› ' : '';
	return `${prefix}fpgarw ${formatHexAddress(address)} 0x${formatHexByte(requested)} -> 0x${formatHexByte(reported)}`;
}

function formatWriteErrorLogLine(address: number, requested: number, error: SessionError): string {
	return `! fpgarw ${formatHexAddress(address)} 0x${formatHexByte(requested)}: ${formatSessionErrorLabel(error)}`;
}

function resolveSerialApi(explicitSerial?: Serial | null): Serial | null {
	if (explicitSerial !== undefined) return explicitSerial;
	if (typeof navigator !== 'undefined' && 'serial' in navigator && navigator.serial) {
		return navigator.serial;
	}
	return null;
}

function readWindowSearch(): string {
	if (typeof window !== 'undefined' && typeof window.location?.search === 'string') {
		return window.location.search;
	}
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
	const nextParams = new URLSearchParams(formatTargetSearch(target));
	const existingAddr = new URLSearchParams(window.location.search).get('addr');
	if (existingAddr !== null && existingAddr.length > 0) {
		nextParams.set('addr', existingAddr);
	}
	const nextSearch = `?${nextParams.toString()}`;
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

function deleteRecordKey<T>(record: Readonly<Record<number, T>>, key: number): Record<number, T> {
	const next: Record<number, T> = { ...record };
	delete next[key];
	return next;
}

export class DeviceSession {
	readonly frame = new FrameStore();
	readonly events = new EventStore();
	readonly log = new LogStore();
	readonly clientId = createClientId();
	private _autoConnect = false;

	get autoConnect(): boolean {
		return this._autoConnect;
	}

	get networkTargetValid(): boolean {
		return this.validateCurrentTarget() !== null;
	}

	get canWriteNetworkTarget(): boolean {
		if (
			this.disposed ||
			this.mode !== 'network' ||
			!this.serverWritable ||
			!this.frame.hasData ||
			this.loadedTarget === null
		) {
			return false;
		}
		return this.currentFormTargetMatches(this.loadedTarget);
	}

	get controls(): ConnectionControls {
		return deriveConnectionControls({
			lifecycle: this.lifecycle,
			mode: this.mode,
			networkTargetValid: this.networkTargetValid,
			serialSupported: this.serialSupported,
			refreshing: this.refreshing
		});
	}

	get connectedTarget(): DeviceTarget | null {
		return this.lifecycle.kind === 'idle' ? null : this.lifecycle.target;
	}

	mode = $state<TransportMode>('network');
	lifecycle = $state<ConnectionLifecycle>({ kind: 'idle', lastError: null });
	rawLogEnabled = $state(false);
	intervalMs = $state<PollIntervalMs>(DEFAULT_POLL_INTERVAL_MS);
	serialSupported = $state(false);
	serverWritable = $state(true);
	refreshing = $state(false);
	ports = $state<SerialPortOption[]>([]);
	selectedPortIndex = $state(-1);
	host = $state('');
	port = $state(String(DEFAULT_OGP_PORT));
	slot = $state('1');
	loadedTarget = $state<DeviceTarget | null>(null);
	pendingWrites = $state<Record<number, PendingWrite>>({});
	writeOutcomes = $state<Record<number, WriteOutcome>>({});

	private serial: Serial | null = null;
	private readonly explicitSerial: Serial | null | undefined;
	private readonly initialMode: TransportMode;
	private browserInitialized = false;
	private readonly requestTimeoutMs: number;
	private readonly onConfigCommit?: (config: DeviceSessionConfig) => void;
	private readonly onSessionReset?: () => void;
	private healthAbort: AbortController | null = null;
	private serverWriteBoundMs: number | undefined;
	private networkAbort: AbortController | null = null;
	private refreshAbort: AbortController | null = null;
	private readonly writeAborts = new Map<number, AbortController>();
	private readonly ownWriteSeen = new Set<string>();
	private readonly ownWriteFromByKey = new Map<string, number>();
	private activeSerial: SerialConnection | null = null;
	private activeSerialPort: SerialPort | null = null;
	private suppressAutoPortSelect = false;
	private portListSeq = 0;
	private pendingPortSelect: { readonly port: SerialPort; readonly generation: number } | null =
		null;
	private connectionFiber: Fiber.RuntimeFiber<void, never> | undefined;
	private pollFiber: Fiber.RuntimeFiber<void, never> | undefined;
	private pollTimer: ReturnType<typeof setTimeout> | undefined;
	private generation = 0;
	private streamGeneration = 0;
	private lastAppliedSeq = 0;
	private sseEventCount = 0;
	private lastTargetKey: string | null = null;
	private lastEtag: string | null = null;
	private refreshQueued = false;
	private disposed = false;
	private readonly handleSerialChange = () => {
		void this.refreshPorts();
	};

	constructor(options: DeviceSessionOptions = {}) {
		this.explicitSerial = options.serial;
		this.initialMode = options.initialMode ?? 'network';
		this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_SERIAL_TIMEOUT_MS;
		this.onConfigCommit = options.onConfigCommit;
		this.onSessionReset = options.onSessionReset;
		this.intervalMs = options.initialIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
		this.mode = 'network';
		this.host = options.initialHost ?? '';
		this.port = options.initialPort?.trim() || String(DEFAULT_OGP_PORT);
		this.slot = options.initialSlot?.trim() || '1';
		this._autoConnect = false;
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

		const serialApi = resolveSerialApi(this.explicitSerial);
		this.serial = serialApi;
		this.serialSupported = serialApi !== null;
		if (saved?.intervalMs !== undefined) {
			this.intervalMs = saved.intervalMs;
		}

		const urlTarget = parseTargetFromSearch(readWindowSearch());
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
		} else {
			this.mode = this.initialMode === 'serial' && this.serialSupported ? 'serial' : 'network';
		}

		this.probeServerHealth();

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
		if (!this.canEditTarget()) return;
		const resolved: TransportMode = next === 'serial' && !this.serialSupported ? 'network' : next;
		if (this.mode === resolved) return;
		this.generation += 1;
		this.abandonPendingRefresh();
		this.mode = resolved;
		this.lifecycle = { kind: 'idle', lastError: null };
		this.loadedTarget = null;
		this.onSessionReset?.();
		this.emitConfigCommit();
		// A list in flight across the generation change is dropped, so fetch a current one.
		if (resolved === 'serial') void this.refreshPorts();
	}

	setHost(value: string): void {
		if (!this.canEditTarget() || this.host === value) return;
		this.abandonPendingRefresh();
		this.host = value;
	}

	setPort(value: string): void {
		if (!this.canEditTarget() || this.port === value) return;
		this.abandonPendingRefresh();
		this.port = value;
	}

	setSlot(value: string): void {
		if (!this.canEditTarget() || this.slot === value) return;
		this.abandonPendingRefresh();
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
		if (this.activeSerial !== null && !this.pollFiber) {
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

	resetBaseline(): void {
		if (this.disposed) return;
		this.frame.resetBaseline();
	}

	hasPendingWrite(address: number): boolean {
		return Object.prototype.hasOwnProperty.call(this.pendingWrites, address);
	}

	getPendingWrite(address: number): PendingWrite | null {
		return this.pendingWrites[address] ?? null;
	}

	getWriteOutcome(address: number): WriteOutcome | null {
		return this.writeOutcomes[address] ?? null;
	}

	clearWriteOutcome(address: number): void {
		if (!Object.prototype.hasOwnProperty.call(this.writeOutcomes, address)) return;
		this.writeOutcomes = deleteRecordKey(this.writeOutcomes, address);
	}

	selectPort(index: number): void {
		if (!this.canEditTarget()) return;
		this.selectedPortIndex = index >= 0 && index < this.ports.length ? index : -1;
		this.activeSerialPort = null;
		this.suppressAutoPortSelect = false;
		this.pendingPortSelect = null;
	}

	/** Applies the result only if no newer list was requested and the generation is unchanged. */
	async refreshPorts(): Promise<void> {
		if (!this.serial || this.disposed) return;
		const generation = this.generation;
		const request = ++this.portListSeq;
		const exit = await Effect.runPromiseExit(listAuthorizedPorts(this.serial));
		if (this.disposed || Exit.isFailure(exit)) return;
		if (generation !== this.generation || request !== this.portListSeq) return;
		this.applyPortList(exit.value);
	}

	async addPort(): Promise<void> {
		if (!this.serial || !this.canEditTarget()) return;
		const generation = this.generation;
		const exit = await Effect.runPromiseExit(choosePort(this.serial));
		if (!this.isCurrentIdle(generation)) return;
		if (Exit.isFailure(exit)) {
			if (isSelectionCancelCause(exit.cause)) return;
			const error = errorFromSerialCause(exit.cause);
			if (error) this.lifecycle = { kind: 'idle', lastError: error };
			return;
		}
		this.suppressAutoPortSelect = false;
		this.pendingPortSelect = { port: exit.value, generation };
		await this.refreshPorts();
	}

	/** Starts an attempt from idle with the current form. Connect and Retry both land here. */
	connect(): void {
		if (!this.canEditTarget()) return;
		this.abandonPendingRefresh();
		if (this.mode === 'network') {
			this.connectNetwork();
			return;
		}
		this.connectSerial();
	}

	refresh(): void {
		if (this.disposed || !this.controls.canRefresh) return;
		if (this.mode === 'network') {
			this.refreshNetwork();
			return;
		}
		this.refreshing = true;
		if (this.pollFiber) {
			this.refreshQueued = true;
			return;
		}
		this.clearPollTimer();
		this.triggerSerialPoll(this.generation);
	}

	async writeRegister(address: number, value: number, editMask: number): Promise<WriteOutcome> {
		const requested = value & 0xff;
		const guardError = this.checkWriteGuard(address);
		if (guardError !== null) {
			return { status: 'error', address, requested, error: guardError, at: Date.now() };
		}

		const target = this.loadedTarget;
		if (target === null || !this.canWriteNetworkTarget) {
			return {
				status: 'error',
				address,
				requested,
				error: { code: 'invalid-target' },
				at: Date.now()
			};
		}

		const mask = editMask & 0xff;
		const requestedAt = Date.now();
		const targetKey = canonicalTargetKey(target);
		const controller = new AbortController();
		this.writeAborts.set(address, controller);
		this.pendingWrites = {
			...this.pendingWrites,
			[address]: { value: requested, editMask: mask, requestedAt }
		};

		// The write's own deadline, independent of the lifecycle: past it the request has stalled
		// outside the server's bound, so the address is released with a timeout outcome. The device
		// may still have been written; nothing is undone or replayed.
		let timedOut = false;
		const deadline = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, deviceWriteDeadlineMs(this.serverWriteBoundMs));
		const settled = await writeNetworkRegister(
			target,
			address,
			requested,
			this.clientId,
			controller.signal
		).then(
			(result) => ({ ok: true as const, result }),
			(cause: unknown) => ({ ok: false as const, cause })
		);
		clearTimeout(deadline);

		// Only the request that still owns the address may clear its pending marker.
		if (this.writeAborts.get(address) === controller) {
			this.writeAborts.delete(address);
			this.clearPendingWrite(address);
		}

		// Settlement above is unconditional; applying the result locally needs the request's target
		// to still be the loaded network target. Lifecycle transitions alone never discard it.
		if ((controller.signal.aborted && !timedOut) || !this.isLoadedNetworkTarget(targetKey)) {
			return {
				status: 'error',
				address,
				requested,
				error: { code: 'disconnected' },
				at: Date.now()
			};
		}

		if (timedOut && !settled.ok) {
			const expired = new ServerClientError({ code: 'timeout', message: 'Write deadline expired' });
			return this.handleWriteFailure(address, requested, expired);
		}
		if (!settled.ok) {
			return this.handleWriteFailure(address, requested, settled.cause);
		}
		return this.handleWriteSuccess(address, requested, mask, settled.result);
	}

	/** The stop action behind both Cancel and Disconnect. */
	disconnect(): Promise<void> {
		const released = this.endAttempt(null);
		this.onSessionReset?.();
		return released;
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.healthAbort?.abort();
		this.healthAbort = null;
		this.serial?.removeEventListener('connect', this.handleSerialChange);
		this.serial?.removeEventListener('disconnect', this.handleSerialChange);
		this.log.dispose();
		this.abortWriteHandles();
		void this.disconnect();
	}

	private isLoadedNetworkTarget(targetKey: string): boolean {
		return (
			!this.disposed &&
			this.mode === 'network' &&
			this.loadedTarget !== null &&
			canonicalTargetKey(this.loadedTarget) === targetKey
		);
	}

	private canEditTarget(): boolean {
		return !this.disposed && this.lifecycle.kind === 'idle';
	}

	private isCurrentIdle(generation: number): boolean {
		return this.canEditTarget() && generation === this.generation;
	}

	/**
	 * Releases every resource an attempt can hold and returns to idle. Every later completion of
	 * the attempt sees a stale generation and is ignored. Register writes are not part of an
	 * attempt: they settle with their server outcome. Safe to repeat.
	 */
	private endAttempt(lastError: SessionError | null): Promise<void> {
		this.generation += 1;
		this.streamGeneration += 1;
		this.lastAppliedSeq = 0;
		this.sseEventCount = 0;
		this.abortNetworkHandles();
		this.clearPollTimer();
		this.refreshQueued = false;
		this.refreshing = false;
		this.activeSerial = null;
		this.activeSerialPort = null;
		this.lastEtag = null;
		this.lifecycle = { kind: 'idle', lastError };

		const activePoll = this.pollFiber;
		const activeConnection = this.connectionFiber;
		this.pollFiber = undefined;
		this.connectionFiber = undefined;
		return this.interruptFibers(activePoll, activeConnection);
	}

	/** A failed read before the first frame ends the attempt. After it, recovery continues. */
	private failRead(error: SessionError): void {
		const lifecycle = this.lifecycle;
		if (lifecycle.kind === 'idle') return;
		if (lifecycle.kind === 'connecting') {
			void this.endAttempt(error);
			return;
		}
		this.lifecycle = { kind: 'degraded', target: lifecycle.target, error };
	}

	private markLive(): void {
		const lifecycle = this.lifecycle;
		if (lifecycle.kind === 'idle') return;
		this.lifecycle = { kind: 'live', target: lifecycle.target };
	}

	private abandonPendingRefresh(): void {
		const refreshAbort = this.refreshAbort;
		if (refreshAbort === null) return;
		this.refreshAbort = null;
		this.refreshing = false;
		refreshAbort.abort();
	}

	private validateCurrentTarget(): DeviceTarget | null {
		return validateDeviceTarget({
			host: this.host,
			port: this.port,
			slot: this.slot
		});
	}

	private currentFormTargetMatches(target: DeviceTarget): boolean {
		const current = this.validateCurrentTarget();
		return current !== null && canonicalTargetKey(current) === canonicalTargetKey(target);
	}

	private checkWriteGuard(address: number): SessionError | null {
		if (this.disposed || this.mode !== 'network') return { code: 'unsupported' };
		if (!this.serverWritable) return { code: 'read-only' };
		if (!isValidRegisterAddress(address)) return { code: 'invalid-target' };
		if (!this.canWriteNetworkTarget) return { code: 'invalid-target' };
		if (this.hasPendingWrite(address)) return { code: 'busy' };
		return null;
	}

	private clearPendingWrite(address: number): void {
		if (!this.hasPendingWrite(address)) return;
		this.pendingWrites = deleteRecordKey(this.pendingWrites, address);
	}

	private clearWriteState(): void {
		this.abortWriteHandles();
		this.pendingWrites = {};
		this.writeOutcomes = {};
		this.ownWriteSeen.clear();
		this.ownWriteFromByKey.clear();
	}

	private resetIfTargetChanged(target: DeviceTarget): void {
		const nextKey = canonicalTargetKey(target);
		if (this.lastTargetKey === nextKey) return;
		this.frame.reset();
		this.loadedTarget = null;
		this.events.clear();
		this.log.clear();
		this.clearWriteState();
		this.onSessionReset?.();
		this.lastEtag = null;
		this.lastAppliedSeq = 0;
		this.sseEventCount = 0;
		this.lastTargetKey = nextKey;
	}

	private recordOwnWriteKey(key: string): void {
		if (this.ownWriteSeen.size >= MAX_SEEN_WRITE_KEYS) {
			const oldest = this.ownWriteSeen.values().next().value;
			if (oldest !== undefined) this.ownWriteSeen.delete(oldest);
		}
		this.ownWriteSeen.add(key);
	}

	private saveSseOwnWriteFrom(key: string, from: number): void {
		if (this.ownWriteFromByKey.size >= MAX_SEEN_WRITE_KEYS) {
			const oldest = this.ownWriteFromByKey.keys().next().value;
			if (oldest !== undefined) this.ownWriteFromByKey.delete(oldest);
		}
		this.ownWriteFromByKey.set(key, from);
	}

	private handleWriteSuccess(
		address: number,
		requested: number,
		editMask: number,
		result: DeviceWriteResult
	): WriteOutcome {
		const key = makeWriteKey(result.seq, address, result.at);
		this.recordOwnWriteKey(key);
		const sseFrom = this.ownWriteFromByKey.get(key);
		this.ownWriteFromByKey.delete(key);

		const from = sseFrom ?? this.frame.read(address) ?? -1;
		if (result.seq === 0 || result.seq >= this.lastAppliedSeq) {
			this.frame.commitSingleByte(address, result.reported, result.at);
			if (result.seq > 0) this.lastAppliedSeq = Math.max(this.lastAppliedSeq, result.seq);
			this.lastEtag = null;
		}

		const ok = ((result.reported ^ requested) & editMask) === 0;
		this.events.record({
			at: result.at,
			address,
			from,
			to: result.reported,
			requested,
			cause: ok ? 'write' : 'write-mismatch'
		});
		this.log.appendLine(
			formatWriteLogLine(address, requested, result.reported, false),
			result.at,
			'tx'
		);

		const outcome: WriteOutcome = {
			status: ok ? 'ok' : 'mismatch',
			address,
			requested,
			reported: result.reported,
			at: result.at
		};
		this.writeOutcomes = { ...this.writeOutcomes, [address]: outcome };
		return outcome;
	}

	private handleWriteFailure(address: number, requested: number, cause: unknown): WriteOutcome {
		const now = Date.now();
		const { error, raw } = errorFromServerFailure(cause);
		const detail = formatSessionErrorLabel(error);
		const from = this.frame.read(address) ?? -1;

		this.events.record({
			at: now,
			address,
			from,
			to: -1,
			requested,
			cause: 'write-error',
			detail
		});
		this.log.appendLine(formatWriteErrorLogLine(address, requested, error), now, 'err');
		if (raw && raw.length > 0) {
			this.log.append(raw, now, 'err');
		}

		const outcome: WriteOutcome = { status: 'error', address, requested, error, at: now };
		this.writeOutcomes = { ...this.writeOutcomes, [address]: outcome };
		return outcome;
	}

	private probeServerHealth(): void {
		const controller = new AbortController();
		this.healthAbort = controller;
		void fetchServerHealth(controller.signal).then(
			(health) => {
				if (this.healthAbort === controller) this.healthAbort = null;
				if (this.disposed || controller.signal.aborted) return;
				this.serverWritable = health.writable;
				this.serverWriteBoundMs = health.writeDeadlineMs;
			},
			() => {
				if (this.healthAbort === controller) this.healthAbort = null;
			}
		);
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

	private abortWriteHandles(): void {
		for (const controller of this.writeAborts.values()) {
			controller.abort();
		}
		this.writeAborts.clear();
	}

	private recordPollTransitions(
		transitions: readonly FrameTransition[],
		at: number,
		skipAddresses?: ReadonlySet<number>
	): void {
		if (transitions.length === 0) return;
		const batch: RegisterEventInput[] = [];
		for (const transition of transitions) {
			if (skipAddresses?.has(transition.address)) continue;
			batch.push({
				at,
				address: transition.address,
				from: transition.from,
				to: transition.to,
				cause: 'poll'
			});
		}
		if (batch.length > 0) {
			this.events.recordBatch(batch);
		}
	}

	private connectNetwork(): void {
		const target = this.validateCurrentTarget();
		if (target === null) {
			this.lifecycle = { kind: 'idle', lastError: { code: 'invalid-target' } };
			return;
		}

		this.host = target.host;
		this.port = String(target.port);
		this.slot = String(target.slot);
		syncBrowserTargetUrl(target);
		this.emitConfigCommit();
		this.resetIfTargetChanged(target);

		const generation = ++this.generation;
		this.lifecycle = { kind: 'connecting', target };
		this.startNetworkStream(generation, target);
	}

	private refreshNetwork(): void {
		const lifecycle = this.lifecycle;
		const target = lifecycle.kind === 'idle' ? this.validateCurrentTarget() : lifecycle.target;
		if (target === null) return;
		if (lifecycle.kind === 'idle') this.resetIfTargetChanged(target);

		const startGeneration = this.generation;
		const startStreamGeneration = this.streamGeneration;
		const startSseCount = this.sseEventCount;
		const controller = new AbortController();
		this.refreshAbort = controller;
		this.refreshing = true;

		void fetchDeviceSnapshot(target, {
			fresh: true,
			etag: this.lastEtag ?? undefined,
			signal: controller.signal
		}).then(
			(result) => {
				if (this.refreshAbort === controller) {
					this.refreshAbort = null;
					this.refreshing = false;
				}
				if (
					this.disposed ||
					startGeneration !== this.generation ||
					startStreamGeneration !== this.streamGeneration ||
					this.sseEventCount !== startSseCount ||
					controller.signal.aborted
				) {
					return;
				}
				if (result.seq > 0 && result.seq < this.lastAppliedSeq) return;
				if (result.seq > 0) this.lastAppliedSeq = Math.max(this.lastAppliedSeq, result.seq);
				this.lastEtag = result.etag;
				if (!result.unchanged) {
					const transitions = this.frame.commit(result.values, result.capturedAt);
					this.loadedTarget = target;
					this.recordPollTransitions(transitions, result.capturedAt);
				} else {
					if (this.frame.hasData) this.loadedTarget = target;
					this.frame.capturedAt = result.capturedAt;
				}
				if (this.lifecycle.kind === 'idle') {
					this.lifecycle = { kind: 'idle', lastError: null };
					return;
				}
				this.markLive();
			},
			(cause: unknown) => {
				if (this.refreshAbort === controller) {
					this.refreshAbort = null;
					this.refreshing = false;
				}
				if (
					this.disposed ||
					startGeneration !== this.generation ||
					startStreamGeneration !== this.streamGeneration ||
					this.sseEventCount !== startSseCount ||
					controller.signal.aborted
				) {
					return;
				}
				const { error, raw } = errorFromServerFailure(cause);
				if (raw && raw.length > 0) this.log.append(raw, Date.now(), 'err');
				if (this.lifecycle.kind === 'idle') {
					this.lifecycle = { kind: 'idle', lastError: error };
					return;
				}
				this.failRead(error);
			}
		);
	}

	private restartNetworkStreamIfActive(): void {
		const target = this.connectedTarget;
		if (this.networkAbort === null || target === null) return;
		this.startNetworkStream(this.generation, target);
	}

	private startNetworkStream(generation: number, target: DeviceTarget): void {
		const streamGen = ++this.streamGeneration;
		this.lastAppliedSeq = 0;
		const previous = this.networkAbort;
		const controller = new AbortController();
		this.networkAbort = controller;
		previous?.abort();

		void openDeviceStream(target, {
			intervalMs: this.intervalMs,
			includeRaw: this.rawLogEnabled,
			signal: controller.signal,
			onEvent: (event) => {
				if (
					this.disposed ||
					generation !== this.generation ||
					streamGen !== this.streamGeneration
				) {
					return;
				}
				this.handleStreamEvent(target, event);
			}
		}).then(
			() => {
				if (this.networkAbort === controller) this.networkAbort = null;
			},
			(cause: unknown) => {
				if (
					this.disposed ||
					generation !== this.generation ||
					streamGen !== this.streamGeneration ||
					controller.signal.aborted
				) {
					if (this.networkAbort === controller) this.networkAbort = null;
					return;
				}
				const { error, raw } = errorFromServerFailure(cause);
				if (raw && raw.length > 0) this.log.append(raw, Date.now(), 'err');
				// The session still owns the controller here, so endAttempt aborts it.
				void this.endAttempt(error);
			}
		);
	}

	private saveSseOwnWriteIfUnseen(seq: number, write: DeviceWriteNotification, from: number): void {
		const key = makeWriteKey(seq, write.address, write.at);
		if (!this.ownWriteSeen.has(key)) this.saveSseOwnWriteFrom(key, from);
	}

	private applyStreamWrites(
		seq: number,
		writes: readonly DeviceWriteNotification[] | undefined
	): ReadonlySet<number> | undefined {
		if (!writes || writes.length === 0) return undefined;
		const handled = new Set<number>();
		const prevByAddr = new Map<number, number>();

		for (const write of writes) {
			handled.add(write.address);
			const from = prevByAddr.get(write.address) ?? this.frame.read(write.address) ?? -1;
			prevByAddr.set(write.address, write.reported);

			if (write.client === this.clientId) {
				this.saveSseOwnWriteIfUnseen(seq, write, from);
				continue;
			}

			this.events.record({
				at: write.at,
				address: write.address,
				from,
				to: write.reported,
				requested: write.requested,
				cause: 'remote-write'
			});
			this.log.appendLine(
				formatWriteLogLine(write.address, write.requested, write.reported, true),
				write.at,
				'tx'
			);
		}
		return handled;
	}

	private handleSnapshotEvent(target: DeviceTarget, event: StreamSnapshotEvent): void {
		if (event.seq > 0 && event.seq < this.lastAppliedSeq) return;
		const values = decodeSnapshotBase64(event.data);
		if (values === null) {
			this.sseEventCount += 1;
			this.failRead({ code: 'protocol' });
			return;
		}
		this.sseEventCount += 1;
		if (event.seq > 0) this.lastAppliedSeq = Math.max(this.lastAppliedSeq, event.seq);
		this.lastEtag = null;

		const writeHandled = this.applyStreamWrites(event.seq, event.writes);
		const transitions = this.frame.commit(values, event.capturedAt);
		this.loadedTarget = target;
		this.recordPollTransitions(transitions, event.capturedAt, writeHandled);

		if (event.raw && event.raw.length > 0) {
			this.log.append(event.raw, event.capturedAt, 'rx');
		}
		this.markLive();
	}

	private handleStreamEvent(target: DeviceTarget, event: StreamEvent): void {
		if (event.type === 'snapshot') {
			this.handleSnapshotEvent(target, event);
			return;
		}

		if (event.type === 'tick') {
			if (event.seq > 0 && event.seq < this.lastAppliedSeq) return;
			this.sseEventCount += 1;
			if (event.seq > 0) this.lastAppliedSeq = Math.max(this.lastAppliedSeq, event.seq);
			this.frame.capturedAt = event.capturedAt;
			this.markLive();
			return;
		}

		this.sseEventCount += 1;
		if (event.raw && event.raw.length > 0) {
			this.log.append(event.raw, Date.now(), 'err');
		}
		this.failRead({ code: event.code, ...(event.detail ? { detail: event.detail } : {}) });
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
		this.applyPendingPortSelect(found);

		if (this.activeSerial && !found.includes(this.activeSerial.port)) {
			void this.endAttempt({ code: 'port-lost' });
		}
	}

	/** Selects a port the user just granted once a current list contains it. */
	private applyPendingPortSelect(found: readonly SerialPort[]): void {
		const pending = this.pendingPortSelect;
		if (pending === null) return;
		if (pending.generation !== this.generation) {
			this.pendingPortSelect = null;
			return;
		}
		const index = found.indexOf(pending.port);
		if (index === -1) return;
		this.pendingPortSelect = null;
		this.selectedPortIndex = index;
		this.activeSerialPort = null;
	}

	private connectSerial(): void {
		const serial = this.serial;
		if (!serial) {
			this.lifecycle = { kind: 'idle', lastError: { code: 'serial-unsupported' } };
			return;
		}

		const existingPort = this.ports[this.selectedPortIndex]?.port ?? null;
		const generation = ++this.generation;
		this.clearPollTimer();
		this.refreshQueued = false;
		this.refreshing = false;
		this.loadedTarget = null;
		this.frame.reset();
		this.events.clear();
		this.log.clear();
		this.clearWriteState();
		this.onSessionReset?.();
		this.lifecycle = { kind: 'connecting', target: null };

		const acquirePort: Effect.Effect<SerialConnection, SerialFailure, Scope.Scope> = Effect.gen(
			this,
			function* () {
				const port = existingPort ?? (yield* choosePort(serial));
				if (!existingPort) {
					this.suppressAutoPortSelect = false;
					this.pendingPortSelect = { port, generation };
					yield* Effect.promise(() => this.refreshPorts());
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
						this.lifecycle = { kind: 'idle', lastError: null };
						return;
					}
					const error = errorFromSerialCause(cause);
					if (error) this.lifecycle = { kind: 'idle', lastError: error };
				})
			),
			Effect.ensuring(Effect.sync(() => this.cleanupSerialGeneration(generation)))
		);

		this.connectionFiber = Effect.runFork(program);
	}

	private activateSerial(generation: number, connection: SerialConnection): void {
		this.activeSerial = connection;
		this.activeSerialPort = connection.port;
		this.triggerSerialPoll(generation);
	}

	/** The serial lifetime task ended on its own: release what it held and keep its idle verdict. */
	private cleanupSerialGeneration(generation: number): void {
		if (generation !== this.generation) return;
		this.connectionFiber = undefined;
		const lastError = this.lifecycle.kind === 'idle' ? this.lifecycle.lastError : null;
		void this.endAttempt(lastError);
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
		if (this.disposed || generation !== this.generation || this.activeSerial === null) return;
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
					this.log.append(chunk, Date.now(), 'rx');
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
			const capturedAt = Date.now();
			const transitions = this.frame.commit(exit.value.bytes, capturedAt);
			this.recordPollTransitions(transitions, capturedAt);
			this.markLive();
			this.scheduleAfterSerialPoll(generation, startedAt, false);
			return;
		}

		const { error, recoverable } = classifySerialPollCause(exit.cause);
		if (!error) {
			this.refreshing = false;
			return;
		}
		if (error.code === 'port-lost') {
			void this.endAttempt(error);
			return;
		}
		this.failRead(error);
		this.scheduleAfterSerialPoll(generation, startedAt, recoverable);
	}

	private scheduleAfterSerialPoll(generation: number, startedAt: number, retryNow: boolean): void {
		if (generation !== this.generation || this.activeSerial === null) {
			this.refreshing = false;
			return;
		}
		if (this.refreshQueued) {
			this.refreshQueued = false;
			this.triggerSerialPoll(generation);
			return;
		}
		this.refreshing = false;
		const delay = retryNow ? 0 : Math.max(0, this.intervalMs - (Date.now() - startedAt));
		this.scheduleSerialPoll(generation, delay);
	}
}

export function createDeviceSession(options?: DeviceSessionOptions): DeviceSession {
	return new DeviceSession(options);
}
