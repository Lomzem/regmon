/// <reference types="bun" />
import { Effect, Either } from 'effect';
import {
	BRIDGE_PROTOCOL_VERSION,
	decodeBridgeClientMessage,
	encodeBridgeServerMessage,
	type BridgeServerMessage
} from '../../contracts/bridge-wire';
import { bytesToHex } from '../../contracts/register-values';
import {
	BRIDGE_CLI_USAGE,
	isAllowedOrigin,
	isHelpRequested,
	parseBridgeCliArgs,
	type BridgeServerConfig
} from './cli';
import { OgpSession, type OgpError } from './ogp';

interface BridgeSocketData {
	activeId: string | null;
	cancelActive: (() => void) | null;
}

export interface BridgeServerOptions {
	readonly onError?: (error: OgpError) => void;
}

export interface BridgeServerHandle {
	readonly server: Bun.Server<BridgeSocketData>;
	readonly url: string;
	readonly port: number;
	readonly stop: () => void;
}

function sendFrame(ws: Bun.ServerWebSocket<BridgeSocketData>, message: BridgeServerMessage): void {
	if (ws.readyState !== WebSocket.OPEN) return;
	ws.send(encodeBridgeServerMessage(message));
}

function decodeWsPayload(raw: string | Buffer<ArrayBuffer>): string {
	return typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
}

function cancelSocketRequest(ws: Bun.ServerWebSocket<BridgeSocketData>, expectedId?: string): void {
	if (ws.data.activeId === null) return;
	if (expectedId !== undefined && ws.data.activeId !== expectedId) return;
	const cancel = ws.data.cancelActive;
	ws.data.activeId = null;
	ws.data.cancelActive = null;
	cancel?.();
}

function handleSnapshotRequest(
	ws: Bun.ServerWebSocket<BridgeSocketData>,
	id: string,
	session: OgpSession,
	onError?: (error: OgpError) => void
): void {
	if (ws.data.activeId !== null) {
		sendFrame(ws, {
			v: BRIDGE_PROTOCOL_VERSION,
			type: 'error',
			id,
			code: 'busy',
			message: 'A snapshot request is already in progress'
		});
		return;
	}

	const pending = session.requestSnapshot();
	ws.data.activeId = id;
	ws.data.cancelActive = pending.cancel;

	void pending.promise.then((result) => {
		if (ws.data.activeId !== id) return;
		ws.data.activeId = null;
		ws.data.cancelActive = null;

		if (Either.isLeft(result)) {
			onError?.(result.left);
			sendFrame(ws, {
				v: BRIDGE_PROTOCOL_VERSION,
				type: 'error',
				id,
				code: result.left.code,
				message: result.left.message,
				...(result.left.detail ? { detail: result.left.detail } : {}),
				...(result.left.raw ? { raw: result.left.raw } : {})
			});
			return;
		}

		sendFrame(ws, {
			v: BRIDGE_PROTOCOL_VERSION,
			type: 'snapshot',
			id,
			bytes: bytesToHex(result.right.bytes),
			raw: result.right.raw
		});
	});
}

export function startBridgeServer(
	config: BridgeServerConfig,
	options: BridgeServerOptions = {}
): BridgeServerHandle {
	const session = new OgpSession({
		host: config.host,
		port: config.port,
		slot: config.slot,
		force: config.force,
		timeoutMs: config.timeoutMs,
		debug: config.debug
	});
	const clients = new Set<Bun.ServerWebSocket<BridgeSocketData>>();

	const server = Bun.serve<BridgeSocketData>({
		hostname: '127.0.0.1',
		port: config.listenPort,
		fetch(request, bunServer) {
			if (!isAllowedOrigin(request.headers.get('origin'), config.allowOrigins)) {
				return new Response('Forbidden origin', { status: 403 });
			}
			const upgraded = bunServer.upgrade(request, {
				data: { activeId: null, cancelActive: null }
			});
			if (upgraded) return undefined;
			return new Response('WebSocket upgrade required', { status: 426 });
		},
		websocket: {
			open(ws) {
				clients.add(ws);
				sendFrame(ws, {
					v: BRIDGE_PROTOCOL_VERSION,
					type: 'ready',
					target: { host: config.host, port: config.port, slot: config.slot }
				});
			},
			message(ws, raw) {
				const decoded = Effect.runSync(
					Effect.either(decodeBridgeClientMessage(decodeWsPayload(raw)))
				);
				if (Either.isLeft(decoded)) {
					sendFrame(ws, {
						v: BRIDGE_PROTOCOL_VERSION,
						type: 'error',
						code: 'protocol',
						message: decoded.left.message
					});
					return;
				}
				if (decoded.right.type === 'cancel') {
					cancelSocketRequest(ws, decoded.right.id);
					return;
				}
				handleSnapshotRequest(ws, decoded.right.id, session, options.onError);
			},
			close(ws) {
				clients.delete(ws);
				cancelSocketRequest(ws);
				if (clients.size === 0) session.close();
			}
		}
	});

	let stopped = false;
	const port = server.port ?? config.listenPort;
	return {
		server,
		port,
		url: `ws://127.0.0.1:${port}`,
		stop: () => {
			if (stopped) return;
			stopped = true;
			for (const client of clients) {
				cancelSocketRequest(client);
				Effect.runSync(Effect.ignore(Effect.try(() => client.close())));
			}
			clients.clear();
			session.close();
			void server.stop(true);
		}
	};
}

export function runBridgeCli(argv: readonly string[] = process.argv.slice(2)): void {
	if (isHelpRequested(argv)) {
		console.log(BRIDGE_CLI_USAGE);
		return;
	}

	const parsed = Effect.runSync(Effect.either(parseBridgeCliArgs(argv)));
	if (Either.isLeft(parsed)) {
		console.error(`Error: ${parsed.left.message}\n\n${BRIDGE_CLI_USAGE}`);
		process.exit(1);
	}

	const handle = startBridgeServer(parsed.right, {
		onError: (error) => {
			const detail = error.detail ? ` detail=${error.detail}` : '';
			const frames = error.frames !== undefined ? ` frames=${error.frames}` : '';
			console.error(`[bridge] error code=${error.code}${detail}${frames} message=${error.message}`);
		}
	});
	console.log(`READY ${handle.url}`);

	let exiting = false;
	const shutdown = () => {
		if (exiting) return;
		exiting = true;
		handle.stop();
		process.exit(0);
	};
	process.on('SIGINT', shutdown);
	process.on('SIGTERM', shutdown);
}
