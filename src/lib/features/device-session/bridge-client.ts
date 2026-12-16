import { Data, Deferred, Duration, Effect, Either, Exit, type Scope } from 'effect';
import {
	BRIDGE_PROTOCOL_VERSION,
	decodeBridgeServerMessage,
	encodeBridgeClientMessage,
	type BridgeServerMessage,
	type BridgeTarget
} from '$lib/contracts/bridge-wire';
import { hexToBytes } from '$lib/contracts/register-values';
import { normalizeBridgeWsUrl } from './bridge-command';
import type { SessionErrorCode, SnapshotPayload } from './types';

export const DEFAULT_BRIDGE_CONNECT_TIMEOUT_MS = 5_000;
export const DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS = 10_000;

export class BridgeClientError extends Data.TaggedError('BridgeClientError')<{
	readonly code: SessionErrorCode;
	readonly detail?: string;
	readonly raw?: string;
	readonly cause?: unknown;
}> {}

export interface BridgeClient {
	readonly url: string;
	readonly target: BridgeTarget;
	readonly closed: Deferred.Deferred<void, BridgeClientError>;
	requestSnapshot(timeoutMs?: number): Effect.Effect<SnapshotPayload, BridgeClientError>;
	close(): void;
}

export interface BridgeClientOptions {
	readonly connectTimeoutMs?: number;
	readonly defaultRequestTimeoutMs?: number;
}

interface PendingSnapshot {
	readonly id: string;
	readonly resolve: (payload: SnapshotPayload) => void;
	readonly reject: (error: BridgeClientError) => void;
}

function closeSocketSafely(socket: WebSocket): void {
	if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) {
		Effect.runSync(Effect.ignore(Effect.try(() => socket.close())));
	}
}

function hasVersionMismatch(raw: string): boolean {
	const parsed = Effect.runSync(Effect.either(Effect.try(() => JSON.parse(raw) as unknown)));
	if (Either.isLeft(parsed)) return false;
	const value = parsed.right;
	if (typeof value !== 'object' || value === null) return false;
	if ('v' in value) {
		return (value as { readonly v: unknown }).v !== BRIDGE_PROTOCOL_VERSION;
	}
	return 'version' in value;
}

function decodeMessageEvent(
	event: MessageEvent
): Either.Either<BridgeServerMessage, BridgeClientError> {
	if (typeof event.data !== 'string') {
		return Either.left(new BridgeClientError({ code: 'protocol' }));
	}
	const decoded = Effect.runSync(Effect.either(decodeBridgeServerMessage(event.data)));
	if (Either.isRight(decoded)) return Either.right(decoded.right);
	if (hasVersionMismatch(event.data)) {
		return Either.left(new BridgeClientError({ code: 'version-mismatch' }));
	}
	return Either.left(new BridgeClientError({ code: 'protocol', detail: decoded.left.message }));
}

function createWebSocket(url: string): Effect.Effect<WebSocket, BridgeClientError> {
	return Effect.try({
		try: () => new WebSocket(url),
		catch: (cause) => new BridgeClientError({ code: 'ws-error', cause })
	});
}

function awaitHandshake(
	socket: WebSocket,
	connectTimeoutMs: number
): Effect.Effect<BridgeTarget, BridgeClientError> {
	return Effect.async<BridgeTarget, BridgeClientError>((resume) => {
		if (socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) {
			resume(Effect.fail(new BridgeClientError({ code: 'ws-closed' })));
			return;
		}

		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;

		const clearTimer = () => {
			if (timer !== undefined) clearTimeout(timer);
			timer = undefined;
		};

		const detach = () => {
			socket.removeEventListener('message', onMessage);
			socket.removeEventListener('error', onError);
			socket.removeEventListener('close', onClose);
		};

		const failHandshake = (error: BridgeClientError) => {
			if (settled) return;
			settled = true;
			clearTimer();
			detach();
			closeSocketSafely(socket);
			resume(Effect.fail(error));
		};

		const onMessage = (event: MessageEvent) => {
			if (settled) return;
			const decoded = decodeMessageEvent(event);
			if (Either.isLeft(decoded)) {
				failHandshake(decoded.left);
				return;
			}
			const frame = decoded.right;
			if (frame.type === 'ready') {
				settled = true;
				clearTimer();
				detach();
				resume(Effect.succeed(frame.target));
				return;
			}
			if (frame.type === 'error') {
				failHandshake(
					new BridgeClientError({ code: frame.code, detail: frame.detail, raw: frame.raw })
				);
				return;
			}
			failHandshake(new BridgeClientError({ code: 'protocol' }));
		};

		const onError = (event: Event) => {
			failHandshake(new BridgeClientError({ code: 'refused', cause: event }));
		};

		const onClose = () => {
			failHandshake(new BridgeClientError({ code: 'ws-closed' }));
		};

		socket.addEventListener('message', onMessage);
		socket.addEventListener('error', onError);
		socket.addEventListener('close', onClose);
		timer = setTimeout(() => {
			failHandshake(new BridgeClientError({ code: 'timeout' }));
		}, connectTimeoutMs);

		return Effect.sync(() => {
			clearTimer();
			if (settled) return;
			settled = true;
			detach();
			closeSocketSafely(socket);
		});
	});
}

class LiveBridgeClient implements BridgeClient {
	private pending: PendingSnapshot | null = null;
	private isClosed = false;
	private nextRequestId = 0;

	constructor(
		readonly url: string,
		readonly target: BridgeTarget,
		private readonly socket: WebSocket,
		private readonly defaultRequestTimeoutMs: number,
		readonly closed: Deferred.Deferred<void, BridgeClientError>
	) {
		this.socket.addEventListener('message', this.handleMessage);
		this.socket.addEventListener('error', this.handleError);
		this.socket.addEventListener('close', this.handleClose);

		if (
			this.socket.readyState === WebSocket.CLOSED ||
			this.socket.readyState === WebSocket.CLOSING
		) {
			this.isClosed = true;
			this.detachListeners();
			Deferred.unsafeDone(this.closed, Exit.fail(new BridgeClientError({ code: 'ws-closed' })));
		}
	}

	requestSnapshot(
		timeoutMs: number = this.defaultRequestTimeoutMs
	): Effect.Effect<SnapshotPayload, BridgeClientError> {
		return Effect.async<SnapshotPayload, BridgeClientError>((resume) => {
			if (this.isClosed || this.socket.readyState !== WebSocket.OPEN) {
				resume(Effect.fail(new BridgeClientError({ code: 'ws-closed' })));
				return;
			}
			if (this.pending !== null) {
				resume(Effect.fail(new BridgeClientError({ code: 'busy' })));
				return;
			}

			const id = `snap-${++this.nextRequestId}`;
			const pending: PendingSnapshot = {
				id,
				resolve: (payload) => resume(Effect.succeed(payload)),
				reject: (error) => resume(Effect.fail(error))
			};
			this.pending = pending;

			const sent = this.sendSnapshotRequest(id);
			if (Either.isLeft(sent)) {
				this.pending = null;
				resume(Effect.fail(sent.left));
				return;
			}

			return Effect.sync(() => {
				if (this.pending !== pending) return;
				this.pending = null;
				this.sendCancel(id);
			});
		}).pipe(
			Effect.timeoutFail({
				duration: Duration.millis(timeoutMs),
				onTimeout: () => new BridgeClientError({ code: 'timeout' })
			})
		);
	}

	close(): void {
		if (this.isClosed) return;
		this.isClosed = true;
		this.detachListeners();
		if (this.pending !== null) {
			this.sendCancel(this.pending.id);
		}
		this.failPending(new BridgeClientError({ code: 'ws-closed' }));
		Deferred.unsafeDone(this.closed, Exit.void);
		closeSocketSafely(this.socket);
	}

	private detachListeners(): void {
		this.socket.removeEventListener('message', this.handleMessage);
		this.socket.removeEventListener('error', this.handleError);
		this.socket.removeEventListener('close', this.handleClose);
	}

	private sendSnapshotRequest(id: string): Either.Either<void, BridgeClientError> {
		const payload = encodeBridgeClientMessage({
			v: BRIDGE_PROTOCOL_VERSION,
			type: 'snapshot',
			id
		});
		return Effect.runSync(
			Effect.either(
				Effect.try({
					try: () => this.socket.send(payload),
					catch: (cause) => new BridgeClientError({ code: 'ws-error', cause })
				})
			)
		);
	}

	private sendCancel(id: string): void {
		if (this.socket.readyState !== WebSocket.OPEN) return;
		const payload = encodeBridgeClientMessage({
			v: BRIDGE_PROTOCOL_VERSION,
			type: 'cancel',
			id
		});
		Effect.runSync(Effect.ignore(Effect.try(() => this.socket.send(payload))));
	}

	private readonly handleMessage = (event: MessageEvent): void => {
		const pending = this.pending;
		if (!pending) return;

		const decoded = decodeMessageEvent(event);
		if (Either.isLeft(decoded)) {
			this.failPending(decoded.left);
			return;
		}
		this.dispatchFrame(pending, decoded.right);
	};

	private dispatchFrame(pending: PendingSnapshot, frame: BridgeServerMessage): void {
		if (frame.type === 'snapshot') {
			if (frame.id !== pending.id) return;
			this.resolveSnapshot(pending, frame.bytes, frame.raw);
			return;
		}
		if (frame.type === 'error') {
			if (frame.id !== undefined && frame.id !== pending.id) return;
			this.failPending(
				new BridgeClientError({ code: frame.code, detail: frame.detail, raw: frame.raw })
			);
		}
	}

	private resolveSnapshot(pending: PendingSnapshot, hex: string, raw: string): void {
		const bytes = hexToBytes(hex);
		this.pending = null;
		if (bytes === null) {
			pending.reject(new BridgeClientError({ code: 'protocol' }));
			return;
		}
		pending.resolve({ bytes, raw });
	}

	private readonly handleError = (event: Event): void => {
		this.failPending(new BridgeClientError({ code: 'ws-error', cause: event }));
	};

	private readonly handleClose = (): void => {
		if (this.isClosed) return;
		this.isClosed = true;
		this.detachListeners();
		const closeError = new BridgeClientError({ code: 'ws-closed' });
		this.failPending(closeError);
		Deferred.unsafeDone(this.closed, Exit.fail(closeError));
	};

	private failPending(error: BridgeClientError): void {
		const pending = this.pending;
		if (!pending) return;
		this.pending = null;
		pending.reject(error);
	}
}

export function openBridgeClient(
	rawUrl: string,
	options: BridgeClientOptions = {}
): Effect.Effect<BridgeClient, BridgeClientError, Scope.Scope> {
	const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_BRIDGE_CONNECT_TIMEOUT_MS;
	const defaultRequestTimeoutMs =
		options.defaultRequestTimeoutMs ?? DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS;

	return Effect.gen(function* () {
		const normalizedUrl = normalizeBridgeWsUrl(rawUrl);
		if (normalizedUrl === null) {
			return yield* Effect.fail(new BridgeClientError({ code: 'invalid-url' }));
		}

		let activeClient: LiveBridgeClient | null = null;
		const socket = yield* Effect.acquireRelease(createWebSocket(normalizedUrl), (ws) =>
			Effect.sync(() => {
				if (activeClient !== null) {
					activeClient.close();
					return;
				}
				closeSocketSafely(ws);
			})
		);

		const target = yield* awaitHandshake(socket, connectTimeoutMs);
		const closedDeferred = yield* Deferred.make<void, BridgeClientError>();
		activeClient = new LiveBridgeClient(
			normalizedUrl,
			target,
			socket,
			defaultRequestTimeoutMs,
			closedDeferred
		);
		return activeClient;
	});
}
