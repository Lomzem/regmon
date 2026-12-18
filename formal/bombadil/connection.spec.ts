import { always, eventually, next, now } from '@antithesishq/bombadil';
import {
	actions,
	extract,
	getFingerprint,
	registerCustomAction,
	weighted
} from '@antithesishq/bombadil/browser';

const STOP_ACTIONS = ['Cancel', 'Disconnect'];
const RESPONSIVE_HOST = '127.0.0.1';
/** sessionStorage key for the scripted opening phase; the app never reads it. */
const SCRIPT_KEY = 'regmon-bombadil-script';

const ui = extract(({ document, window }) => {
	const field = (selector: string) =>
		document.querySelector<HTMLInputElement | HTMLSelectElement>(selector);
	const host = field('input[aria-label="Host"]');
	const slot = field('input[aria-label="Slot"]');
	const serialPort = field('select[aria-label="Serial port"]');
	const settingsPort = field('input[aria-label="Port"]');
	const fields = [host, slot, serialPort, settingsPort].filter((entry) => entry !== null);
	const action = document.querySelector<HTMLButtonElement>('[data-testid="session-action"]');
	const statusNode = document.querySelector('[data-testid="session-status"]');
	const status = statusNode?.textContent?.trim() ?? '';
	return {
		mounted:
			statusNode !== null &&
			action !== null &&
			((host !== null && slot !== null) || serialPort !== null),
		locked: fields.some((entry) => entry.disabled),
		editable: fields.length > 0 && fields.every((entry) => !entry.disabled),
		host: host?.value ?? '',
		action: action?.textContent?.trim() ?? '',
		actionEnabled: action !== null && !action.disabled,
		status,
		failed: !['', 'Idle', 'Connecting', 'Connected'].includes(status),
		script: window.sessionStorage.getItem(SCRIPT_KEY) ?? ''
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

/** The status, the session button, and the current transport's target fields are always on the page. */
export const requiredControls = always(() => ui.current.mounted);

/**
 * The scripted opening phase reaches its end: the URL target (a silent peer) times out, the Host is
 * edited to the responsive peer, that connect goes live, and Disconnect visibly stops it.
 */
export const openingPhaseCompletes = eventually(() => ui.current.script === 'done').within(
	30,
	'seconds'
);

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

const scriptStep = registerCustomAction(
	'scriptStep',
	async (document: Document, window: Window, step: string, key: string, host: string) => {
		if (step === 'edited') {
			const field = document.querySelector<HTMLInputElement>('input[aria-label="Host"]');
			if (field === null || field.disabled) return;
			field.focus();
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, host);
			field.dispatchEvent(new Event('input', { bubbles: true }));
			field.blur();
		} else if (step !== 'done') {
			const button = document.querySelector<HTMLButtonElement>('[data-testid="session-action"]');
			if (button === null || button.disabled) return;
			button.click();
		}
		window.sessionStorage.setItem(key, step);
	}
);

/** The next scripted opening step, derived from the page so each step runs once and in order. */
function openingStep(): ReturnType<typeof scriptStep> | 'Wait' {
	const { script, action, actionEnabled, status, host, editable } = ui.current;
	const step = (name: string) => scriptStep(name, SCRIPT_KEY, RESPONSIVE_HOST);
	if (script === '' && action === 'Retry' && editable) return step('edited');
	const canStart = action === 'Retry' || action === 'Connect';
	if (script === 'edited' && host === RESPONSIVE_HOST && canStart) return step('connecting');
	if (script === 'connecting' && status === 'Connected' && action === 'Disconnect') {
		return step('stopping');
	}
	// The stop counts only once the page shows its result: idle, an enabled Connect, editable fields.
	const stopped = status === 'Idle' && action === 'Connect' && actionEnabled && editable;
	if (script === 'stopping' && stopped) return step('done');
	return 'Wait';
}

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

const randomActions = weighted([
	[6, lifecycleButton],
	[3, editTarget],
	[1, transport],
	[2, wait]
]);

export const lifecycleActions = weighted([
	[1, actions(() => [openingStep()]).when(() => ui.current.script !== 'done')],
	[1, randomActions.when(() => ui.current.script === 'done')]
]);
