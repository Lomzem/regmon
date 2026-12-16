import type { BridgeErrorCode, BridgeTarget } from '$lib/contracts/bridge-wire';

export type TransportMode = 'serial' | 'bridge';

export const POLL_INTERVALS = [100, 250, 1000] as const;
export type PollIntervalMs = (typeof POLL_INTERVALS)[number];
export const DEFAULT_POLL_INTERVAL_MS: PollIntervalMs = 250;

export type SessionErrorCode =
	| BridgeErrorCode
	| 'version-mismatch'
	| 'ws-closed'
	| 'ws-error'
	| 'invalid-url'
	| 'serial-unsupported'
	| 'permission'
	| 'port-busy'
	| 'port-lost'
	| 'write-failed'
	| 'read-failed';

export interface SessionError {
	readonly code: SessionErrorCode;
	readonly detail?: string;
}

export type SessionStatus =
	| { readonly kind: 'idle' }
	| { readonly kind: 'connecting' }
	| { readonly kind: 'waiting' }
	| { readonly kind: 'live' }
	| { readonly kind: 'error'; readonly error: SessionError };

export interface SerialPortOption {
	readonly port: SerialPort;
	readonly info: SerialPortInfo;
	readonly label: string;
}

export interface SnapshotPayload {
	readonly bytes: Uint8Array;
	readonly raw: string;
}

export interface DeviceSessionConfig {
	readonly mode: TransportMode;
	readonly intervalMs: PollIntervalMs;
	readonly bridgeHost: string;
	readonly bridgeSlot: string;
	readonly bridgeWsUrl: string;
}

export interface DeviceSessionOptions {
	readonly initialMode?: TransportMode;
	readonly initialIntervalMs?: PollIntervalMs;
	readonly initialBridgeHost?: string;
	readonly initialBridgeSlot?: string;
	readonly initialBridgeWsUrl?: string;
	readonly serial?: Serial | null;
	readonly connectTimeoutMs?: number;
	readonly requestTimeoutMs?: number;
	readonly onConfigCommit?: (config: DeviceSessionConfig) => void;
}

export type { BridgeTarget };
