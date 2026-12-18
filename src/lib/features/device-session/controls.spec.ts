import { describe, expect, expectTypeOf, it } from 'vitest';
import { deriveConnectionControls, type ConnectionControls, type StartAction } from './controls';
import type { ConnectionLifecycle } from './types';

const target = { host: '10.0.0.1', port: 5253, slot: 1 };
const lifecycles: readonly ConnectionLifecycle[] = [
	{ kind: 'idle', lastError: null },
	{ kind: 'idle', lastError: { code: 'timeout' } },
	{ kind: 'connecting', target },
	{ kind: 'live', target },
	{ kind: 'degraded', target, error: { code: 'unreachable' } }
];

describe('deriveConnectionControls', () => {
	it('locks the form exactly while an attempt runs and pairs the lock with an enabled stop action', () => {
		const actions = lifecycles.map((lifecycle) => {
			const controls = deriveConnectionControls({
				lifecycle,
				mode: 'network',
				networkTargetValid: true,
				serialSupported: true,
				refreshing: false
			});
			return [controls.locked, controls.action.kind, controls.action.enabled];
		});
		expect(actions).toEqual([
			[false, 'connect', true],
			[false, 'retry', true],
			[true, 'cancel', true],
			[true, 'disconnect', true],
			[true, 'disconnect', true]
		]);
		expectTypeOf<{
			readonly locked: true;
			readonly action: StartAction;
			readonly canRefresh: boolean;
		}>().not.toExtend<ConnectionControls>();
		expectTypeOf<{
			readonly locked: true;
			readonly action: { readonly kind: 'disconnect'; readonly enabled: false };
			readonly canRefresh: boolean;
		}>().not.toExtend<ConnectionControls>();
	});
});
