import type { DeviceErrorCode, DeviceTarget } from '$lib/contracts/device-api';

export type TransportMode = 'network' | 'serial';

export const POLL_INTERVALS = [100, 250, 1000] as const;
export type PollIntervalMs = (typeof POLL_INTERVALS)[number];
export const DEFAULT_POLL_INTERVAL_MS: PollIntervalMs = 250;

export type SessionErrorCode =
	| DeviceErrorCode
	| 'disconnected'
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
	| { readonly kind: 'connected' }
	| { readonly kind: 'paused' }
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
	readonly transportMode: TransportMode;
	readonly intervalMs: PollIntervalMs;
	readonly host: string;
	readonly port: string;
	readonly slot: string;
}

export interface DeviceSessionOptions {
	readonly initialMode?: TransportMode;
	readonly initialIntervalMs?: PollIntervalMs;
	readonly initialHost?: string;
	readonly initialPort?: string;
	readonly initialSlot?: string;
	readonly initialUrlSearch?: string;
	readonly deferBrowserInit?: boolean;
	readonly apiBaseUrl?: string;
	readonly serial?: Serial | null;
	readonly requestTimeoutMs?: number;
	readonly onConfigCommit?: (config: DeviceSessionConfig) => void;
}

export type { DeviceTarget };
