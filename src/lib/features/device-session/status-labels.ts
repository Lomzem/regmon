import type { SessionError, SessionErrorCode } from './types';

const ERROR_LABELS: Record<SessionErrorCode, string> = {
	timeout: 'Timeout',
	refused: 'Refused',
	dns: 'DNS',
	revoked: 'Revoked',
	nack: 'NACK',
	incomplete: 'Incomplete',
	busy: 'Busy',
	protocol: 'Protocol',
	'version-mismatch': 'Update bridge',
	'ws-closed': 'Disconnected',
	'ws-error': 'Bridge error',
	'invalid-url': 'Bad URL',
	'serial-unsupported': 'No Serial',
	permission: 'Permission',
	'port-busy': 'Port busy',
	'port-lost': 'Port lost',
	'write-failed': 'Write error',
	'read-failed': 'Read error'
};

export function formatSessionErrorLabel(error: SessionError): string {
	const base = ERROR_LABELS[error.code];
	if (error.code === 'incomplete' && error.detail) {
		return `${base} ${error.detail}`;
	}
	return base;
}

export function formatLiveAge(ageMs: number): string {
	const clamped = Math.max(0, ageMs);
	if (clamped < 1000) {
		return `${(clamped / 1000).toFixed(1)}s`;
	}
	return `${Math.floor(clamped / 1000)}s`;
}

export function isStaleAge(ageMs: number, intervalMs: number): boolean {
	return ageMs >= Math.max(3000, intervalMs * 4);
}
