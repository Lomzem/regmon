import { createHash } from 'node:crypto';
import { Either } from 'effect';
import {
	MAX_PENDING_WRITES_PER_TARGET,
	POLL_INTERVAL_MAX_MS,
	POLL_INTERVAL_MIN_MS,
	canonicalTargetKey,
	encodeSnapshotBase64,
	type DeviceErrorPayload,
	type DeviceTarget,
	type DeviceWriteNotification,
	type DeviceWriteResult,
	type StreamEvent
} from '../../contracts/device-api';
import { type RegisterSnapshot } from '../../contracts/register-values';
import { OgpTargetClient, type OgpError, type OgpSnapshotResult, type OgpWriteResult } from './ogp';

const BASE_ERROR_BACKOFF_MS = 1000;
const MAX_ERROR_BACKOFF_MS = 4000;
const INCOMPLETE_DETAIL_RE = /^(?:1[0-6]|[0-9])\/16$/;
const SAFE_DETAIL_RE = /^[a-z0-9][a-z0-9._:/-]{0,31}$/;

export interface TargetHubConfig {
	readonly timeoutMs: number;
	readonly idleTimeoutMs: number;
	readonly force: boolean;
	readonly regReadConcurrency: number;
	readonly debug?: boolean;
}

export interface TargetSnapshot {
	readonly bytes: RegisterSnapshot;
	readonly base64: string;
	readonly seq: number;
	readonly capturedAt: number;
	readonly etag: string;
	readonly raw?: string;
}

export interface SnapshotQueryOptions {
	readonly fresh?: boolean;
}

export interface SubscribeOptions {
	readonly intervalMs: number;
	readonly includeRaw: boolean;
	readonly onEvent: (event: StreamEvent) => void;
}

interface TargetSubscriber {
	readonly intervalMs: number;
	readonly includeRaw: boolean;
	readonly onEvent: (event: StreamEvent) => void;
	hasSentInitial: boolean;
	hasSentRaw: boolean;
}

interface TargetEntry {
	readonly key: string;
	readonly target: DeviceTarget;
	readonly client: OgpTargetClient;
	readonly subscribers: Set<TargetSubscriber>;
	latestSnapshot: TargetSnapshot | null;
	latestError: DeviceErrorPayload | null;
	consecutiveErrors: number;
	lastCompletedAt: number;
	inFlight: Promise<Either.Either<TargetSnapshot, DeviceErrorPayload>> | null;
	pendingWriteCount: number;
	needsPostWriteCapture: boolean;
	pollTimer: ReturnType<typeof setTimeout> | null;
	pollDueAt: number | null;
	idleTimer: ReturnType<typeof setTimeout> | null;
}

function clampInterval(intervalMs: number): number {
	if (!Number.isFinite(intervalMs)) return POLL_INTERVAL_MIN_MS;
	return Math.min(POLL_INTERVAL_MAX_MS, Math.max(POLL_INTERVAL_MIN_MS, Math.trunc(intervalMs)));
}

function bytesEqual(left: Uint8Array | undefined, right: Uint8Array): boolean {
	if (left === undefined || left.length !== right.length) return false;
	for (let index = 0; index < left.length; index += 1) {
		if (left[index] !== right[index]) return false;
	}
	return true;
}

function sanitizeErrorDetail(
	code: DeviceErrorPayload['code'],
	detail: string | undefined
): string | undefined {
	if (detail === undefined) return undefined;
	if (code === 'incomplete') return INCOMPLETE_DETAIL_RE.test(detail) ? detail : undefined;
	return SAFE_DETAIL_RE.test(detail) ? detail : undefined;
}

function toDeviceErrorPayload(error: OgpError): DeviceErrorPayload {
	const detail = sanitizeErrorDetail(error.code, error.detail);
	return {
		code: error.code,
		...(detail !== undefined ? { detail } : {}),
		...(error.raw !== undefined && error.raw.length > 0 ? { raw: error.raw } : {})
	};
}

function computeCadenceMs(entry: TargetEntry): number {
	let fastest = POLL_INTERVAL_MAX_MS;
	for (const sub of entry.subscribers) {
		if (sub.intervalMs < fastest) fastest = sub.intervalMs;
	}
	return fastest;
}

function anySubscriberNeedsRaw(entry: TargetEntry): boolean {
	for (const sub of entry.subscribers) {
		if (sub.includeRaw) return true;
	}
	return false;
}

function computeSnapshotEtag(bytes: Uint8Array): string {
	const hex = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
	return `"s-${hex}"`;
}

function buildErrorEvent(payload: DeviceErrorPayload): StreamEvent {
	return {
		type: 'error',
		code: payload.code,
		...(payload.detail !== undefined ? { detail: payload.detail } : {}),
		...(payload.raw !== undefined ? { raw: payload.raw } : {})
	};
}

function buildSnapshotEvent(snapshot: TargetSnapshot, includeRaw: boolean): StreamEvent {
	return {
		type: 'snapshot',
		seq: snapshot.seq,
		capturedAt: snapshot.capturedAt,
		data: snapshot.base64,
		...(includeRaw && snapshot.raw !== undefined ? { raw: snapshot.raw } : {})
	};
}

function computeBackoffMs(consecutiveErrors: number): number {
	const exponent = Math.max(0, consecutiveErrors - 1);
	return Math.min(MAX_ERROR_BACKOFF_MS, BASE_ERROR_BACKOFF_MS * 2 ** exponent);
}

export class TargetHub {
	private readonly config: TargetHubConfig;
	private readonly entries = new Map<string, TargetEntry>();
	private nextSeq = 0;
	private stopped = false;

	constructor(config: TargetHubConfig) {
		this.config = config;
	}

	getSnapshot(
		target: DeviceTarget,
		options: SnapshotQueryOptions = {}
	): Promise<Either.Either<TargetSnapshot, DeviceErrorPayload>> {
		if (this.stopped) {
			return Promise.resolve(Either.left({ code: 'server-error' }));
		}

		const entry = this.getOrCreateEntry(target);
		this.clearIdleTimer(entry);

		if (!options.fresh && entry.latestSnapshot !== null && entry.latestError === null) {
			if (entry.subscribers.size === 0 && entry.pendingWriteCount === 0) {
				this.scheduleIdleEviction(entry);
			}
			return Promise.resolve(Either.right(entry.latestSnapshot));
		}
		if (!options.fresh && entry.latestError !== null && entry.pollTimer !== null) {
			return Promise.resolve(Either.left(entry.latestError));
		}

		if (options.fresh) {
			entry.consecutiveErrors = 0;
		}
		return this.acquire(entry, anySubscriberNeedsRaw(entry));
	}

	writeRegister(
		target: DeviceTarget,
		address: number,
		value: number,
		clientId?: string
	): Promise<Either.Either<DeviceWriteResult, DeviceErrorPayload>> {
		if (this.stopped) {
			return Promise.resolve(Either.left({ code: 'server-error' }));
		}

		const entry = this.getOrCreateEntry(target);
		if (entry.pendingWriteCount >= MAX_PENDING_WRITES_PER_TARGET) {
			return Promise.resolve(Either.left({ code: 'busy' }));
		}

		this.clearIdleTimer(entry);
		this.clearPollTimer(entry);
		entry.pendingWriteCount += 1;

		return entry.client
			.writeRegister(address, value)
			.then((result) => this.handleWriteResult(entry, result, clientId));
	}

	subscribe(target: DeviceTarget, options: SubscribeOptions): () => void {
		if (this.stopped) return () => undefined;

		const entry = this.getOrCreateEntry(target);
		this.clearIdleTimer(entry);

		const subscriber: TargetSubscriber = {
			intervalMs: clampInterval(options.intervalMs),
			includeRaw: options.includeRaw,
			onEvent: options.onEvent,
			hasSentInitial: false,
			hasSentRaw: false
		};
		entry.subscribers.add(subscriber);

		if (entry.latestError !== null) {
			subscriber.onEvent(buildErrorEvent(entry.latestError));
		} else if (entry.latestSnapshot !== null) {
			this.deliverSnapshotToSubscriber(subscriber, entry.latestSnapshot);
		}

		this.ensurePolling(entry);

		return () => {
			this.unsubscribe(entry, subscriber);
		};
	}

	activeTargetCount(): number {
		return this.entries.size;
	}

	shutdown(): void {
		if (this.stopped) return;
		this.stopped = true;
		for (const entry of this.entries.values()) {
			this.clearPollTimer(entry);
			this.clearIdleTimer(entry);
			entry.subscribers.clear();
			entry.client.close();
		}
		this.entries.clear();
	}

	private getOrCreateEntry(target: DeviceTarget): TargetEntry {
		const key = canonicalTargetKey(target);
		const existing = this.entries.get(key);
		if (existing !== undefined) return existing;

		const entry: TargetEntry = {
			key,
			target,
			client: new OgpTargetClient({
				host: target.host,
				port: target.port,
				slot: target.slot,
				force: this.config.force,
				timeoutMs: this.config.timeoutMs,
				regReadConcurrency: this.config.regReadConcurrency,
				debug: this.config.debug
			}),
			subscribers: new Set<TargetSubscriber>(),
			latestSnapshot: null,
			latestError: null,
			consecutiveErrors: 0,
			lastCompletedAt: 0,
			inFlight: null,
			pendingWriteCount: 0,
			needsPostWriteCapture: false,
			pollTimer: null,
			pollDueAt: null,
			idleTimer: null
		};
		this.entries.set(key, entry);
		return entry;
	}

	private handleWriteResult(
		entry: TargetEntry,
		result: Either.Either<OgpWriteResult, OgpError>,
		clientId: string | undefined
	): Either.Either<DeviceWriteResult, DeviceErrorPayload> {
		entry.pendingWriteCount = Math.max(0, entry.pendingWriteCount - 1);
		if (this.stopped) return Either.left({ code: 'server-error' });

		if (Either.isLeft(result)) {
			this.scheduleAfterWriteDrain(entry, false);
			return Either.left(toDeviceErrorPayload(result.left));
		}

		const hadOutageError = entry.latestError !== null;
		const write = result.right;
		this.nextSeq += 1;
		const seq = this.nextSeq;
		entry.consecutiveErrors = 0;
		entry.latestError = null;
		if (hadOutageError) {
			entry.latestSnapshot = null;
		}

		const notification: DeviceWriteNotification = {
			address: write.address,
			requested: write.requested,
			reported: write.reported,
			at: write.at,
			...(clientId !== undefined ? { client: clientId } : {})
		};

		if (entry.latestSnapshot !== null) {
			this.applyWriteToSnapshot(entry, entry.latestSnapshot, write, seq, notification);
		}

		this.scheduleAfterWriteDrain(entry, true);
		return Either.right({
			address: write.address,
			requested: write.requested,
			reported: write.reported,
			seq,
			at: write.at,
			raw: write.raw
		});
	}

	private applyWriteToSnapshot(
		entry: TargetEntry,
		previous: TargetSnapshot,
		write: OgpWriteResult,
		seq: number,
		notification: DeviceWriteNotification
	): void {
		const patchedBytes = new Uint8Array(previous.bytes);
		const byteChanged = patchedBytes[write.address] !== write.reported;
		patchedBytes[write.address] = write.reported;

		const nextSnapshot: TargetSnapshot = {
			bytes: patchedBytes,
			base64: encodeSnapshotBase64(patchedBytes),
			seq,
			capturedAt: write.at,
			etag: byteChanged ? computeSnapshotEtag(patchedBytes) : `"w-${seq}"`,
			...(previous.raw !== undefined ? { raw: previous.raw } : {})
		};
		entry.latestSnapshot = nextSnapshot;

		for (const sub of Array.from(entry.subscribers)) {
			sub.hasSentInitial = true;
			const raw = sub.includeRaw && write.raw.length > 0 ? write.raw : undefined;
			if (raw !== undefined) sub.hasSentRaw = true;
			sub.onEvent({
				type: 'snapshot',
				seq: nextSnapshot.seq,
				capturedAt: nextSnapshot.capturedAt,
				data: nextSnapshot.base64,
				...(raw !== undefined ? { raw } : {}),
				writes: [notification]
			});
		}
	}

	private scheduleAfterWriteDrain(entry: TargetEntry, succeeded: boolean): void {
		if (entry.pendingWriteCount > 0) return;
		if (entry.subscribers.size === 0) {
			if (entry.inFlight === null) this.scheduleIdleEviction(entry);
			return;
		}
		if (!succeeded) {
			this.ensurePolling(entry);
			return;
		}
		if (entry.inFlight !== null) {
			entry.needsPostWriteCapture = true;
			return;
		}
		this.schedulePollAt(entry, Date.now());
	}

	private deliverSnapshotToSubscriber(
		subscriber: TargetSubscriber,
		snapshot: TargetSnapshot
	): void {
		const hasRaw = subscriber.includeRaw && snapshot.raw !== undefined;
		subscriber.hasSentInitial = true;
		if (hasRaw) subscriber.hasSentRaw = true;
		subscriber.onEvent(buildSnapshotEvent(snapshot, subscriber.includeRaw));
	}

	private ensurePolling(entry: TargetEntry): void {
		if (entry.inFlight !== null || entry.pendingWriteCount > 0) return;
		if (entry.consecutiveErrors > 0) {
			if (entry.pollTimer !== null) return;
			const backoffMs = computeBackoffMs(entry.consecutiveErrors);
			const dueAt = entry.lastCompletedAt > 0 ? entry.lastCompletedAt + backoffMs : Date.now();
			this.schedulePollAt(entry, dueAt);
			return;
		}
		if (entry.latestSnapshot === null) {
			this.clearPollTimer(entry);
			void this.acquire(entry, anySubscriberNeedsRaw(entry));
			return;
		}
		const cadenceMs = computeCadenceMs(entry);
		const desiredDueAt =
			entry.lastCompletedAt > 0 ? entry.lastCompletedAt + cadenceMs : Date.now() + cadenceMs;
		if (entry.pollTimer !== null && entry.pollDueAt === desiredDueAt) return;
		this.schedulePollAt(entry, desiredDueAt);
	}

	private unsubscribe(entry: TargetEntry, subscriber: TargetSubscriber): void {
		if (!entry.subscribers.delete(subscriber)) return;
		if (entry.subscribers.size === 0) {
			this.clearPollTimer(entry);
			if (entry.inFlight === null && entry.pendingWriteCount === 0) {
				this.scheduleIdleEviction(entry);
			}
			return;
		}
		if (entry.consecutiveErrors > 0 || entry.pollTimer === null) return;
		const cadenceMs = computeCadenceMs(entry);
		const desiredDueAt =
			entry.lastCompletedAt > 0 ? entry.lastCompletedAt + cadenceMs : Date.now() + cadenceMs;
		if (desiredDueAt !== entry.pollDueAt) {
			this.schedulePollAt(entry, desiredDueAt);
		}
	}

	private acquire(
		entry: TargetEntry,
		includeRaw: boolean
	): Promise<Either.Either<TargetSnapshot, DeviceErrorPayload>> {
		if (entry.inFlight !== null) return entry.inFlight;
		this.clearPollTimer(entry);

		const promise = entry.client
			.captureSnapshot({ includeRaw })
			.then((result) => this.handleAcquisitionResult(entry, result));

		entry.inFlight = promise;
		return promise;
	}

	private handleAcquisitionResult(
		entry: TargetEntry,
		result: Either.Either<OgpSnapshotResult, OgpError>
	): Either.Either<TargetSnapshot, DeviceErrorPayload> {
		entry.inFlight = null;
		if (this.stopped) return Either.left({ code: 'server-error' });

		if (Either.isLeft(result)) {
			return this.handleAcquisitionError(entry, result.left);
		}
		return this.handleAcquisitionSuccess(entry, result.right);
	}

	private handleAcquisitionSuccess(
		entry: TargetEntry,
		captured: OgpSnapshotResult
	): Either.Either<TargetSnapshot, DeviceErrorPayload> {
		const previous = entry.latestSnapshot;
		const changed = !bytesEqual(previous?.bytes, captured.bytes);
		const capturedAt = Date.now();
		entry.lastCompletedAt = capturedAt;
		this.nextSeq += 1;
		const seq = this.nextSeq;
		entry.consecutiveErrors = 0;
		entry.latestError = null;

		const snapshot = this.buildNextSnapshot(previous, captured, changed, seq, capturedAt);
		entry.latestSnapshot = snapshot;

		this.broadcastSnapshot(entry, snapshot, changed);
		this.scheduleAfterAcquisition(entry, false);
		return Either.right(snapshot);
	}

	private buildNextSnapshot(
		previous: TargetSnapshot | null,
		captured: OgpSnapshotResult,
		changed: boolean,
		seq: number,
		capturedAt: number
	): TargetSnapshot {
		const raw = captured.raw.length > 0 ? captured.raw : undefined;
		if (changed || previous === null) {
			return {
				bytes: captured.bytes,
				base64: encodeSnapshotBase64(captured.bytes),
				seq,
				capturedAt,
				etag: computeSnapshotEtag(captured.bytes),
				...(raw !== undefined ? { raw } : {})
			};
		}
		const mergedRaw = raw ?? previous.raw;
		const etag = previous.etag.startsWith('"s-')
			? previous.etag
			: computeSnapshotEtag(captured.bytes);
		return {
			bytes: previous.bytes,
			base64: previous.base64,
			seq,
			capturedAt,
			etag,
			...(mergedRaw !== undefined ? { raw: mergedRaw } : {})
		};
	}

	private broadcastSnapshot(entry: TargetEntry, snapshot: TargetSnapshot, changed: boolean): void {
		for (const sub of Array.from(entry.subscribers)) {
			const needsRawDelivery = sub.includeRaw && !sub.hasSentRaw && snapshot.raw !== undefined;
			if (!sub.hasSentInitial || changed || needsRawDelivery) {
				this.deliverSnapshotToSubscriber(sub, snapshot);
				continue;
			}
			sub.onEvent({
				type: 'tick',
				seq: snapshot.seq,
				capturedAt: snapshot.capturedAt
			});
		}
	}

	private handleAcquisitionError(
		entry: TargetEntry,
		error: OgpError
	): Either.Either<TargetSnapshot, DeviceErrorPayload> {
		const payload = toDeviceErrorPayload(error);
		entry.lastCompletedAt = Date.now();
		entry.consecutiveErrors += 1;
		entry.latestError = payload;

		const event = buildErrorEvent(payload);
		for (const sub of Array.from(entry.subscribers)) {
			sub.onEvent(event);
		}

		this.scheduleAfterAcquisition(entry, true);
		return Either.left(payload);
	}

	private scheduleAfterAcquisition(entry: TargetEntry, failed: boolean): void {
		if (entry.pendingWriteCount > 0) return;
		if (entry.subscribers.size === 0) {
			entry.needsPostWriteCapture = false;
			this.scheduleIdleEviction(entry);
			return;
		}
		if (!failed && entry.needsPostWriteCapture) {
			entry.needsPostWriteCapture = false;
			this.schedulePollAt(entry, Date.now());
			return;
		}
		const delay = failed ? computeBackoffMs(entry.consecutiveErrors) : computeCadenceMs(entry);
		const baseTime = entry.lastCompletedAt > 0 ? entry.lastCompletedAt : Date.now();
		this.schedulePollAt(entry, baseTime + delay);
	}

	private schedulePollAt(entry: TargetEntry, dueAt: number): void {
		this.clearPollTimer(entry);
		entry.pollDueAt = dueAt;
		const delayMs = Math.max(0, dueAt - Date.now());
		entry.pollTimer = setTimeout(() => {
			entry.pollTimer = null;
			entry.pollDueAt = null;
			if (this.stopped || entry.subscribers.size === 0 || entry.pendingWriteCount > 0) return;
			void this.acquire(entry, anySubscriberNeedsRaw(entry));
		}, delayMs);
	}

	private clearPollTimer(entry: TargetEntry): void {
		if (entry.pollTimer !== null) {
			clearTimeout(entry.pollTimer);
			entry.pollTimer = null;
		}
		entry.pollDueAt = null;
	}

	private scheduleIdleEviction(entry: TargetEntry): void {
		this.clearIdleTimer(entry);
		entry.idleTimer = setTimeout(() => {
			entry.idleTimer = null;
			if (
				this.stopped ||
				entry.subscribers.size > 0 ||
				entry.inFlight !== null ||
				entry.pendingWriteCount > 0
			) {
				return;
			}
			entry.client.close();
			this.entries.delete(entry.key);
		}, this.config.idleTimeoutMs);
	}

	private clearIdleTimer(entry: TargetEntry): void {
		if (entry.idleTimer === null) return;
		clearTimeout(entry.idleTimer);
		entry.idleTimer = null;
	}
}
