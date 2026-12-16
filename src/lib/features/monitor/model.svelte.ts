import { SvelteSet } from 'svelte/reactivity';
import { REGISTER_COUNT, isValidRegisterAddress } from '$lib/contracts/register-values';
import {
	createDeviceSession,
	type DeviceSession,
	type DeviceSessionConfig
} from '$lib/features/device-session';
import { createRegisterMap, type RegisterMapModel } from '$lib/features/register-map';
import {
	createPreferencesWriter,
	loadMonitorPreferences,
	type MonitorSettings
} from './preferences';

export type MonitorTab = 'registers' | 'watch' | 'log';

export interface MonitorModelOptions {
	readonly storage?: Storage | null;
	readonly serial?: Serial | null;
	readonly debounceMs?: number;
}

export interface MonitorModel {
	readonly session: DeviceSession;
	readonly registerMap: RegisterMapModel;
	readonly selectedAddress: number;
	readonly activeTab: MonitorTab;
	readonly watchedList: readonly number[];
	readonly highlightedFieldIndex: number | null;
	isSelected(address: number): boolean;
	isWatched(address: number): boolean;
	toggleWatch(address: number): void;
	selectAddress(address: number): void;
	inspectFromSearch(address: number): void;
	setActiveTab(tab: MonitorTab): void;
	setHighlightedField(index: number | null): void;
	dispose(): void;
}

function clampAddress(address: number): number {
	if (!Number.isFinite(address)) return 0;
	return Math.max(0, Math.min(REGISTER_COUNT - 1, Math.trunc(address)));
}

export function createMonitorModel(options: MonitorModelOptions = {}): MonitorModel {
	const loaded = loadMonitorPreferences(options.storage);
	const writer = createPreferencesWriter(options.storage, options.debounceMs);

	let selectedAddress = $state(0);
	const selectedFlags = $state<boolean[]>(
		Array.from({ length: REGISTER_COUNT }, (_, index) => index === 0)
	);
	let activeTab = $state<MonitorTab>('registers');
	let highlightedFieldIndex = $state<number | null>(null);
	const watched = new SvelteSet<number>(loaded.settings.watchedAddresses);
	let watchedList = $derived(Array.from(watched).sort((left, right) => left - right));
	let disposed = false;

	function currentSettings(config?: DeviceSessionConfig): MonitorSettings {
		return {
			mode: config?.mode ?? session.mode,
			intervalMs: config?.intervalMs ?? session.intervalMs,
			bridgeHost: config?.bridgeHost ?? session.bridgeHost,
			bridgeSlot: config?.bridgeSlot ?? session.bridgeSlot,
			bridgeWsUrl: config?.bridgeWsUrl ?? session.bridgeWsUrl,
			watchedAddresses: Array.from(watched).sort((left, right) => left - right)
		};
	}

	const session = createDeviceSession({
		initialMode: loaded.settings.mode,
		initialIntervalMs: loaded.settings.intervalMs,
		initialBridgeHost: loaded.settings.bridgeHost,
		initialBridgeSlot: loaded.settings.bridgeSlot,
		initialBridgeWsUrl: loaded.settings.bridgeWsUrl,
		serial: options.serial,
		onConfigCommit: (config) => writer.saveSettingsNow(currentSettings(config))
	});

	const registerMap = createRegisterMap({
		onPersist: (rdl) => writer.saveRdl(rdl)
	});
	if (loaded.rdl !== null) {
		registerMap.restore(loaded.rdl);
	}

	function isSelected(address: number): boolean {
		return isValidRegisterAddress(address) ? selectedFlags[address] : false;
	}

	function selectAddress(address: number): void {
		const next = clampAddress(address);
		if (next === selectedAddress) return;
		selectedFlags[selectedAddress] = false;
		selectedAddress = next;
		selectedFlags[next] = true;
		highlightedFieldIndex = null;
	}

	function setActiveTab(tab: MonitorTab): void {
		if (tab === activeTab) return;
		activeTab = tab;
		session.log.setVisible(tab === 'log');
	}

	function inspectFromSearch(address: number): void {
		selectAddress(address);
		if (activeTab === 'log') {
			setActiveTab('registers');
		}
	}

	function isWatched(address: number): boolean {
		return watched.has(address);
	}

	function toggleWatch(address: number): void {
		if (!isValidRegisterAddress(address)) return;
		if (watched.has(address)) {
			watched.delete(address);
		} else {
			watched.add(address);
		}
		writer.saveSettings(currentSettings());
	}

	function setHighlightedField(index: number | null): void {
		if (highlightedFieldIndex === index) return;
		highlightedFieldIndex = index;
	}

	function dispose(): void {
		if (disposed) return;
		disposed = true;
		writer.dispose();
		session.dispose();
	}

	return {
		session,
		registerMap,
		get selectedAddress() {
			return selectedAddress;
		},
		get activeTab() {
			return activeTab;
		},
		get watchedList() {
			return watchedList;
		},
		get highlightedFieldIndex() {
			return highlightedFieldIndex;
		},
		isSelected,
		isWatched,
		toggleWatch,
		selectAddress,
		inspectFromSearch,
		setActiveTab,
		setHighlightedField,
		dispose
	};
}
