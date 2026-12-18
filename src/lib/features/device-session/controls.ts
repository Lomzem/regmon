import type { ConnectionLifecycle, TransportMode } from './types';

export interface StopAction {
	readonly kind: 'cancel' | 'disconnect';
	readonly enabled: true;
}

export interface StartAction {
	readonly kind: 'connect' | 'retry';
	readonly enabled: boolean;
}

/** A locked form always carries an enabled stop action; the type rejects any other pairing. */
export type ConnectionControls =
	| { readonly locked: true; readonly action: StopAction; readonly canRefresh: boolean }
	| { readonly locked: false; readonly action: StartAction; readonly canRefresh: boolean };

export interface ConnectionControlsInput {
	readonly lifecycle: ConnectionLifecycle;
	readonly mode: TransportMode;
	readonly networkTargetValid: boolean;
	readonly serialSupported: boolean;
	readonly refreshing: boolean;
}

export function deriveConnectionControls(input: ConnectionControlsInput): ConnectionControls {
	const { lifecycle } = input;
	switch (lifecycle.kind) {
		case 'idle': {
			const network = input.mode === 'network';
			const canStart = network ? input.networkTargetValid : input.serialSupported;
			return {
				locked: false,
				action: { kind: lifecycle.lastError === null ? 'connect' : 'retry', enabled: canStart },
				canRefresh: network && input.networkTargetValid && !input.refreshing
			};
		}
		case 'connecting':
			return { locked: true, action: { kind: 'cancel', enabled: true }, canRefresh: false };
		case 'live':
		case 'degraded':
			return {
				locked: true,
				action: { kind: 'disconnect', enabled: true },
				canRefresh: !input.refreshing
			};
	}
}
