import { Deferred, Duration, Effect, Either, Exit, type Scope } from 'effect';
import {
	ResponseTimeoutError,
	TransportError,
	type MonitorTransportError,
	type SnapshotRequestOptions,
	type SnapshotTransport
} from '$lib/monitor/protocol';
import { RegisterDumpAssembler } from '$lib/registers/dump';
import type { RegisterSnapshot } from '$lib/registers/types';
import {
	BRIDGE_PROTOCOL_VERSION,
	parseBridgeUrl,
	parseServerMessage,
	redactBridgeUrl,
	type BridgeClientMessage,
	type BridgeServerMessage,
	type BridgeTarget
} from './protocol';

export const DEFAULT_BRIDGE_CONNECT_TIMEOUT_MS = 5_000;
export const DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS = 15_000;

export interface BridgeConnection extends SnapshotTransport {
	readonly url: string;
	readonly target: BridgeTarget | null;
	readonly closed: Effect.Effect<void, TransportError>;
}

export interface BridgeTransportOptions {
	readonly connectTimeoutMs?: number;
	readonly defaultRequestTimeoutMs?: number;
}

interface PendingSnapshot {
	readonly id: string;
	readonly assembler: RegisterDumpAssembler;
	readonly onRawText?: (text: string) => void;
	snapshot: RegisterSnapshot | null;
	readonly resolve: (snapshot: RegisterSnapshot) => void;
	readonly reject: (error: TransportError) => void;
}

interface ConnectedSocket {
	readonly socket: WebSocket;
	readonly target: BridgeTarget;
}

function closeSocketSafely(socket: WebSocket): void {
	if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) {
		socket.close();
	}
}

function decodeMessageEvent(event: MessageEvent): Either.Either<BridgeServerMessage, string> {
	if (typeof event.data !== 'string') {
		return Either.left('Bridge sent a non-text WebSocket frame');
	}
	const parsed = Effect.runSync(Effect.either(parseServerMessage(event.data)));
	return Either.isRight(parsed) ? Either.right(parsed.right) : Either.left(parsed.left.message);
}

function connectSocket(
	url: string,
	connectTimeoutMs: number
): Effect.Effect<ConnectedSocket, TransportError> {
	const safeUrl = redactBridgeUrl(url);
	return Effect.async<ConnectedSocket, TransportError>((resume) => {
		const created = Effect.runSync(
			Effect.either(
				Effect.try({
					try: () => new WebSocket(url),
					catch: (cause) =>
						new TransportError({
							message: `Could not open bridge WebSocket at ${safeUrl}`,
							cause
						})
				})
			)
		);
		if (Either.isLeft(created)) {
			resume(Effect.fail(created.left));
			return;
		}

		const socket = created.right;
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;

		const clearHandshakeTimer = () => {
			if (timer !== undefined) clearTimeout(timer);
			timer = undefined;
		};

		const detach = () => {
			socket.removeEventListener('message', onMessage);
			socket.removeEventListener('error', onError);
			socket.removeEventListener('close', onClose);
		};

		const failHandshake = (message: string, cause?: unknown) => {
			if (settled) return;
			settled = true;
			clearHandshakeTimer();
			detach();
			closeSocketSafely(socket);
			resume(Effect.fail(new TransportError({ message, cause })));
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
				clearHandshakeTimer();
				detach();
				resume(Effect.succeed({ socket, target: frame.target }));
				return;
			}
			if (frame.type === 'error') {
				failHandshake(frame.message);
				return;
			}
			failHandshake(`Unexpected bridge handshake message: ${frame.type}`);
		};

		const onError = (event: Event) => {
			failHandshake(`Failed to connect to bridge at ${safeUrl}`, event);
		};

		const onClose = (event: CloseEvent) => {
			const detail = event.reason ? `: ${event.reason}` : '';
			failHandshake(`Bridge connection closed during handshake (${event.code})${detail}`);
		};

		socket.addEventListener('message', onMessage);
		socket.addEventListener('error', onError);
		socket.addEventListener('close', onClose);
		timer = setTimeout(() => {
			failHandshake(`Bridge handshake timed out after ${connectTimeoutMs} ms`);
		}, connectTimeoutMs);

		return Effect.sync(() => {
			clearHandshakeTimer();
			if (settled) return;
			settled = true;
			detach();
			closeSocketSafely(socket);
		});
	});
}

class BridgeSession implements BridgeConnection {
	private pending: PendingSnapshot | null = null;
	private isClosed = false;
	private nextRequestId = 0;
	readonly closed: Effect.Effect<void, TransportError>;

	constructor(
		readonly url: string,
		readonly target: BridgeTarget,
		private readonly socket: WebSocket,
		private readonly defaultRequestTimeoutMs: number,
		private readonly closedDeferred: Deferred.Deferred<void, TransportError>
	) {
		this.closed = Deferred.await(closedDeferred);
		this.socket.addEventListener('message', this.handleMessage);
		this.socket.addEventListener('error', this.handleError);
		this.socket.addEventListener('close', this.handleClose);
		if (
			this.socket.readyState === WebSocket.CLOSED ||
			this.socket.readyState === WebSocket.CLOSING
		) {
			this.isClosed = true;
			this.socket.removeEventListener('message', this.handleMessage);
			this.socket.removeEventListener('error', this.handleError);
			this.socket.removeEventListener('close', this.handleClose);
			Deferred.unsafeDone(
				this.closedDeferred,
				Exit.fail(new TransportError({ message: 'Bridge connection closed' }))
			);
		}
	}

	readonly requestSnapshot = (
		options: SnapshotRequestOptions = {}
	): Effect.Effect<RegisterSnapshot, MonitorTransportError> => {
		const timeoutMs = options.timeoutMs ?? this.defaultRequestTimeoutMs;
		return Effect.async<RegisterSnapshot, TransportError>((resume) => {
			if (this.isClosed || this.socket.readyState !== WebSocket.OPEN) {
				resume(Effect.fail(new TransportError({ message: 'Bridge connection is closed' })));
				return;
			}
			if (this.pending !== null) {
				resume(
					Effect.fail(
						new TransportError({ message: 'A bridge snapshot request is already active' })
					)
				);
				return;
			}

			const id = `snap-${++this.nextRequestId}`;
			const pending: PendingSnapshot = {
				id,
				assembler: new RegisterDumpAssembler(),
				onRawText: options.onRawText,
				snapshot: null,
				resolve: (snapshot) => resume(Effect.succeed(snapshot)),
				reject: (error) => resume(Effect.fail(error))
			};
			this.pending = pending;

			const payload: BridgeClientMessage = {
				version: BRIDGE_PROTOCOL_VERSION,
				type: 'snapshot',
				id
			};
			const sent = Effect.runSync(
				Effect.either(
					Effect.try({
						try: () => this.socket.send(JSON.stringify(payload)),
						catch: (cause) =>
							new TransportError({ message: 'Failed to send bridge snapshot request', cause })
					})
				)
			);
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
				onTimeout: () =>
					new ResponseTimeoutError({
						message: `Bridge register response timed out after ${timeoutMs} ms`,
						timeoutMs
					})
			})
		);
	};

	close(): void {
		if (this.isClosed) return;
		this.isClosed = true;
		this.socket.removeEventListener('message', this.handleMessage);
		this.socket.removeEventListener('error', this.handleError);
		this.socket.removeEventListener('close', this.handleClose);
		this.failPending(new TransportError({ message: 'Bridge connection closed' }));
		Deferred.unsafeDone(this.closedDeferred, Exit.void);
		closeSocketSafely(this.socket);
	}

	private sendCancel(id: string): void {
		if (this.socket.readyState !== WebSocket.OPEN) return;
		const frame: BridgeClientMessage = {
			version: BRIDGE_PROTOCOL_VERSION,
			type: 'cancel',
			id
		};
		Effect.runSync(Effect.ignore(Effect.try(() => this.socket.send(JSON.stringify(frame)))));
	}

	private readonly handleMessage = (event: MessageEvent): void => {
		const pending = this.pending;
		if (!pending) return;

		const decoded = decodeMessageEvent(event);
		if (Either.isLeft(decoded)) {
			this.failPending(new TransportError({ message: decoded.left }));
			return;
		}
		this.dispatchFrame(pending, decoded.right);
	};

	private dispatchFrame(pending: PendingSnapshot, frame: BridgeServerMessage): void {
		switch (frame.type) {
			case 'chunk':
				if (frame.id !== pending.id) return;
				pending.onRawText?.(frame.text);
				this.pushChunk(pending, frame.text);
				return;
			case 'done':
				if (frame.id !== pending.id) return;
				this.finishSnapshot(pending);
				return;
			case 'error':
				if (frame.id !== undefined && frame.id !== pending.id) return;
				this.failPending(new TransportError({ message: frame.message }));
				return;
			case 'ready':
				return;
		}
	}

	private pushChunk(pending: PendingSnapshot, text: string): void {
		const emitted = pending.assembler.push(text);
		const latest = emitted.at(-1);
		if (latest) pending.snapshot = latest;
	}

	private finishSnapshot(pending: PendingSnapshot): void {
		this.pushChunk(pending, '\n');
		this.pending = null;
		if (pending.snapshot) {
			pending.resolve(pending.snapshot);
			return;
		}
		pending.reject(
			new TransportError({
				message: 'Bridge snapshot completed without a valid 256-byte register dump'
			})
		);
	}

	private readonly handleError = (event: Event): void => {
		this.failPending(new TransportError({ message: 'Bridge WebSocket error', cause: event }));
	};

	private readonly handleClose = (event: CloseEvent): void => {
		if (this.isClosed) return;
		this.isClosed = true;
		const detail = event.reason ? `: ${event.reason}` : '';
		const closeError = new TransportError({
			message: `Bridge connection closed (${event.code})${detail}`
		});
		this.failPending(closeError);
		Deferred.unsafeDone(this.closedDeferred, Exit.fail(closeError));
	};

	private failPending(error: TransportError): void {
		const pending = this.pending;
		if (!pending) return;
		this.pending = null;
		pending.reject(error);
	}
}

export function openBridgeTransport(
	url: string,
	options: BridgeTransportOptions = {}
): Effect.Effect<BridgeConnection, TransportError, Scope.Scope> {
	const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_BRIDGE_CONNECT_TIMEOUT_MS;
	const defaultRequestTimeoutMs =
		options.defaultRequestTimeoutMs ?? DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS;

	return Effect.acquireRelease(
		Effect.gen(function* () {
			const validUrl = yield* parseBridgeUrl(url).pipe(
				Effect.mapError((error) => new TransportError({ message: error.message, cause: error }))
			);
			const closedDeferred = yield* Deferred.make<void, TransportError>();
			const { socket, target } = yield* connectSocket(validUrl, connectTimeoutMs);
			return new BridgeSession(
				redactBridgeUrl(validUrl),
				target,
				socket,
				defaultRequestTimeoutMs,
				closedDeferred
			);
		}),
		(session) => Effect.sync(() => session.close())
	);
}
