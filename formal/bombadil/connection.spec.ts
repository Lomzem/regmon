import { always, eventually, next, now } from '@antithesishq/bombadil';
import {
	actions,
	extract,
	getFingerprint,
	registerCustomAction,
	weighted
} from '@antithesishq/bombadil/browser';

const STOP_ACTIONS = ['Cancel', 'Disconnect'];

const ui = extract(({ document }) => {
	const fields = [
		'input[aria-label="Host"]',
		'input[aria-label="Slot"]',
		'select[aria-label="Serial port"]'
	]
		.map((selector) => document.querySelector<HTMLInputElement | HTMLSelectElement>(selector))
		.filter((field) => field !== null);
	const action = document.querySelector<HTMLButtonElement>('[data-testid="session-action"]');
	const status =
		document.querySelector('[data-testid="session-status"]')?.textContent?.trim() ?? '';
	return {
		locked: fields.some((field) => field.disabled),
		editable: fields.length > 0 && fields.every((field) => !field.disabled),
		action: action?.textContent?.trim() ?? '',
		actionEnabled: action !== null && !action.disabled,
		failed: !['', 'Idle', 'Connecting', 'Connected'].includes(status)
	};
});

const sessionAction = extract(({ document }) => {
	const button = document.querySelector<HTMLButtonElement>('[data-testid="session-action"]');
	if (button === null || button.disabled) return null;
	const rect = button.getBoundingClientRect();
	if (rect.width === 0 || rect.height === 0) return null;
	return {
		fingerprint: getFingerprint(button),
		point: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
	};
});

export const lockedTargetHasStopAction = always(
	() => !ui.current.locked || (STOP_ACTIONS.includes(ui.current.action) && ui.current.actionEnabled)
);

export const retryKeepsTargetEditable = always(
	() => ui.current.action !== 'Retry' || ui.current.editable
);

export const connectFailureUnlocksTarget = always(
	now(() => ui.current.action === 'Cancel').implies(
		next(
			now(() => !ui.current.failed).or(eventually(() => ui.current.editable).within(5, 'seconds'))
		)
	)
);

const fillField = registerCustomAction(
	'fillField',
	async (document: Document, _window: Window, label: string, value: string) => {
		const field = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
		if (field === null || field.disabled) return;
		field.focus();
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, value);
		field.dispatchEvent(new Event('input', { bubbles: true }));
		field.blur();
	}
);

const switchTransport = registerCustomAction(
	'switchTransport',
	async (document: Document, window: Window, transport: string) => {
		document.querySelector<HTMLButtonElement>('[data-testid="settings-toggle"]')?.click();
		await new Promise((resolve) => window.setTimeout(resolve, 50));
		const group = document.querySelector('[aria-label="Transport"]');
		const button = Array.from(group?.querySelectorAll('button') ?? []).find(
			(candidate) => candidate.textContent?.trim() === transport
		);
		if (button !== undefined && !button.disabled) button.click();
		document
			.querySelector<HTMLButtonElement>('[data-slot="dialog-content"] [aria-label="Close"]')
			?.click();
	}
);

const lifecycleButton = actions(() =>
	sessionAction.current === null ? [] : [{ Click: sessionAction.current }]
);

const editTarget = actions(() => [
	fillField('Host', '127.0.0.1'),
	fillField('Host', '127.0.0.2'),
	fillField('Slot', '1'),
	fillField('Slot', '2')
]);

const transport = actions(() => [switchTransport('Network'), switchTransport('Serial')]);

const wait = actions(() => ['Wait']);

export const lifecycleActions = weighted([
	[6, lifecycleButton],
	[3, editTarget],
	[1, transport],
	[2, wait]
]);
