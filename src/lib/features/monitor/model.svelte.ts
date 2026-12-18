import { Effect } from 'effect';
import { SvelteSet } from 'svelte/reactivity';
import {
	REGISTER_COUNT,
	formatHexAddress,
	isValidRegisterAddress
} from '$lib/contracts/register-values';
import {
	createDeviceSession,
	type DeviceSession,
	type DeviceSessionConfig,
	type WriteOutcome
} from '$lib/features/device-session';
import {
	computeWriteEditMask,
	createRegisterMap,
	decodeRegister,
	maskWritableDraft,
	type FieldDefinition,
	type RegisterMapModel
} from '$lib/features/register-map';
import {
	buildHistoryExport,
	formatExportFilename,
	resolveScopeAddressSet,
	serializeHistoryCsv,
	serializeHistoryJson,
	type HistoryExportFormat,
	type HistoryExportScope,
	type HistoryExportTarget
} from './history-export';
import {
	createPreferencesWriter,
	loadMonitorPreferences,
	type MonitorSettings
} from './preferences';

export type MonitorTab = 'registers' | 'watch' | 'log';
export type LogViewMode = 'events' | 'raw';

export interface HistoryExportArtifact {
	readonly name: string;
	readonly mime: string;
	readonly text: string;
}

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
	readonly logMode: LogViewMode;
	readonly watchedList: readonly number[];
	readonly highlightedFieldIndex: number | null;
	readonly draft: number | null;
	isSelected(address: number): boolean;
	isWatched(address: number): boolean;
	toggleWatch(address: number): void;
	selectAddress(address: number): void;
	inspectFromSearch(address: number): void;
	setActiveTab(tab: MonitorTab): void;
	setLogMode(mode: LogViewMode): void;
	setHighlightedField(index: number | null): void;
	setDraft(value: number | null): void;
	toggleDraftBit(bit: number): void;
	setDraftFieldValue(field: FieldDefinition, fieldValue: number): void;
	commitDraft(): Promise<WriteOutcome | null>;
	discardDraft(): void;
	stageHistoryValue(from: number): void;
	exportHistory(scope: HistoryExportScope, format: HistoryExportFormat): HistoryExportArtifact;
	initBrowser(): void;
	dispose(): void;
}

const HEX_ADDR_RE = /^0[xX][0-9a-fA-F]{1,2}$/;
const DEC_ADDR_RE = /^\d{1,3}$/;

export function parseAddressQueryParam(raw: string | null): number | null {
	if (raw === null) return null;
	const trimmed = raw.trim();
	if (trimmed.length === 0) return null;
	if (HEX_ADDR_RE.test(trimmed)) {
		const parsed = Number.parseInt(trimmed.slice(2), 16);
		return isValidRegisterAddress(parsed) ? parsed : null;
	}
	if (DEC_ADDR_RE.test(trimmed)) {
		const parsed = Number.parseInt(trimmed, 10);
		return isValidRegisterAddress(parsed) ? parsed : null;
	}
	return null;
}

function readBrowserAddressParam(): number | null {
	if (typeof window === 'undefined' || typeof window.location?.search !== 'string') {
		return null;
	}
	const params = new URLSearchParams(window.location.search);
	return parseAddressQueryParam(params.get('addr'));
}

function syncBrowserAddressUrl(address: number): void {
	if (typeof window === 'undefined' || typeof window.history?.replaceState !== 'function') {
		return;
	}
	const params = new URLSearchParams(window.location.search);
	const formatted = formatHexAddress(address);
	if (params.get('addr') === formatted) return;
	params.set('addr', formatted);
	const nextUrl = `${window.location.pathname}?${params.toString()}${window.location.hash}`;
	Effect.runSync(
		Effect.ignore(Effect.try(() => window.history.replaceState(window.history.state, '', nextUrl)))
	);
}

function clampAddress(address: number): number {
	if (!Number.isFinite(address)) return 0;
	return Math.max(0, Math.min(REGISTER_COUNT - 1, Math.trunc(address)));
}

export function createMonitorModel(options: MonitorModelOptions = {}): MonitorModel {
	const defaults = loadMonitorPreferences(null);
	let writer = createPreferencesWriter(null, options.debounceMs);

	let selectedAddress = $state(0);
	const selectedFlags = $state<boolean[]>(
		Array.from({ length: REGISTER_COUNT }, (_, index) => index === 0)
	);
	let activeTab = $state<MonitorTab>('registers');
	let logMode = $state<LogViewMode>('events');
	let highlightedFieldIndex = $state<number | null>(null);
	let draft = $state<number | null>(null);
	const watched = new SvelteSet<number>(defaults.settings.watches);
	let watchedList = $derived(Array.from(watched).sort((left, right) => left - right));
	let browserInitialized = false;
	let disposed = false;

	function currentSettings(config?: DeviceSessionConfig): MonitorSettings {
		return {
			transportMode: config?.transportMode ?? session.mode,
			intervalMs: config?.intervalMs ?? session.intervalMs,
			host: config?.host ?? session.host,
			port: config?.port ?? session.port,
			slot: config?.slot ?? session.slot,
			watches: Array.from(watched).sort((left, right) => left - right)
		};
	}

	const session = createDeviceSession({
		initialMode: defaults.settings.transportMode,
		initialIntervalMs: defaults.settings.intervalMs,
		initialHost: defaults.settings.host,
		initialPort: defaults.settings.port,
		initialSlot: defaults.settings.slot,
		serial: options.serial,
		onConfigCommit: (config) => writer.saveSettingsNow(currentSettings(config)),
		onSessionReset: () => {
			draft = null;
		}
	});

	const registerMap = createRegisterMap({
		onPersist: (rdl) => {
			writer.saveRdl(rdl);
			if (!canWriteSelected()) draft = null;
		}
	});

	function syncLogVisibility(): void {
		const rawActive = activeTab === 'log' && logMode === 'raw';
		session.log.setVisible(rawActive);
		session.setRawLogEnabled(rawActive);
	}

	function decodeSelected() {
		return decodeRegister(
			registerMap.catalog,
			selectedAddress,
			session.frame.read(selectedAddress),
			session.frame.readBaseline(selectedAddress)
		);
	}

	function canWriteSelected(): boolean {
		if (!session.canWriteNetworkTarget) return false;
		return !decodeSelected().readOnly;
	}

	function applySelectedAddress(next: number): void {
		selectedFlags[selectedAddress] = false;
		selectedAddress = next;
		selectedFlags[next] = true;
		highlightedFieldIndex = null;
		draft = null;
	}

	function initBrowser(): void {
		if (disposed || browserInitialized) return;
		browserInitialized = true;
		writer.dispose();
		writer = createPreferencesWriter(options.storage, options.debounceMs);
		const browserLoaded = loadMonitorPreferences(options.storage);
		for (const addr of browserLoaded.settings.watches) {
			watched.add(addr);
		}
		if (browserLoaded.rdl !== null) {
			registerMap.restore(browserLoaded.rdl);
		}
		const urlAddr = readBrowserAddressParam();
		if (urlAddr !== null && urlAddr !== selectedAddress) {
			applySelectedAddress(urlAddr);
		}
		session.initBrowser(browserLoaded.settings);
	}

	function isSelected(address: number): boolean {
		return isValidRegisterAddress(address) ? selectedFlags[address] : false;
	}

	function selectAddress(address: number): void {
		const next = clampAddress(address);
		if (next === selectedAddress) return;
		applySelectedAddress(next);
		if (browserInitialized) {
			syncBrowserAddressUrl(next);
		}
	}

	function setActiveTab(tab: MonitorTab): void {
		if (tab === activeTab) return;
		activeTab = tab;
		syncLogVisibility();
	}

	function setLogMode(mode: LogViewMode): void {
		if (mode === logMode) return;
		logMode = mode;
		syncLogVisibility();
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

	function setDraft(value: number | null): void {
		if (value === null || !canWriteSelected()) {
			draft = null;
			return;
		}
		const decoded = decodeSelected();
		const masked = maskWritableDraft(value, decoded.byte, decoded.readOnlyBitMask);
		if (decoded.byte !== null && masked === decoded.byte && decoded.writeOnlyBitMask === 0) {
			draft = null;
			return;
		}
		draft = masked;
	}

	function toggleDraftBit(bit: number): void {
		if (!Number.isInteger(bit) || bit < 0 || bit > 7) return;
		if (!canWriteSelected()) return;
		const decoded = decodeSelected();
		if (((decoded.readOnlyBitMask >> bit) & 1) === 1) return;
		const base =
			draft ??
			session.getPendingWrite(selectedAddress)?.value ??
			session.frame.read(selectedAddress);
		if (base === null) return;
		setDraft(base ^ (1 << bit));
	}

	function setDraftFieldValue(field: FieldDefinition, fieldValue: number): void {
		if (!canWriteSelected()) return;
		const decoded = decodeSelected();
		const entry = decoded.fields.find((candidate) => candidate.field.name === field.name);
		if (entry?.readOnly) return;
		const base =
			draft ??
			session.getPendingWrite(selectedAddress)?.value ??
			session.frame.read(selectedAddress);
		if (base === null) return;
		const masked = (fieldValue << field.lowBit) & field.mask;
		setDraft((base & ~field.mask) | masked);
	}

	async function commitDraft(): Promise<WriteOutcome | null> {
		if (draft === null || !canWriteSelected()) {
			draft = null;
			return null;
		}
		const address = selectedAddress;
		const draftAtCommit = draft;
		const decoded = decodeSelected();
		const requested = maskWritableDraft(draftAtCommit, decoded.byte, decoded.readOnlyBitMask);
		const editMask = computeWriteEditMask(
			requested,
			decoded.byte,
			decoded.writeOnlyBitMask,
			decoded.readOnlyBitMask
		);
		const outcome = await session.writeRegister(address, requested, editMask);
		if (outcome.status === 'ok' && selectedAddress === address && draft === draftAtCommit) {
			draft = null;
		}
		return outcome;
	}

	function discardDraft(): void {
		draft = null;
	}

	function stageHistoryValue(from: number): void {
		if (!Number.isInteger(from) || from < 0 || from > 0xff) return;
		if (!canWriteSelected()) return;
		setDraft(from);
	}

	function resolveExportTarget(): HistoryExportTarget {
		if (session.mode === 'serial') {
			if (session.lifecycle.kind === 'idle' && !session.frame.hasData) return null;
			const label = session.ports[session.selectedPortIndex]?.label ?? null;
			return { mode: 'serial', label };
		}
		const target = session.connectedTarget ?? session.loadedTarget;
		if (target === null) return null;
		return { mode: 'network', host: target.host, port: target.port, slot: target.slot };
	}

	function exportHistory(
		scope: HistoryExportScope,
		format: HistoryExportFormat
	): HistoryExportArtifact {
		const exportedAtMs = Date.now();
		const target = resolveExportTarget();
		const addresses = resolveScopeAddressSet(scope, selectedAddress, watchedList);
		const events = session.events.collectEvents(addresses);
		const doc = buildHistoryExport({
			scope,
			selectedAddress,
			watches: watchedList,
			events,
			catalog: registerMap.catalog,
			rdlFileName: registerMap.fileName,
			target,
			pollIntervalMs: session.intervalMs,
			hasData: session.frame.hasData,
			capturedAt: session.frame.capturedAt,
			baselineAt: session.frame.baselineAt,
			readByte: (address) => session.frame.read(address),
			readBaseline: (address) => session.frame.readBaseline(address),
			exportedAtMs
		});
		const name = formatExportFilename({
			target,
			scope,
			selectedAddress,
			format,
			exportedAtMs
		});
		const mime = format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8';
		const text = format === 'csv' ? serializeHistoryCsv(doc) : serializeHistoryJson(doc);
		return { name, mime, text };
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
		get logMode() {
			return logMode;
		},
		get watchedList() {
			return watchedList;
		},
		get highlightedFieldIndex() {
			return highlightedFieldIndex;
		},
		get draft() {
			return canWriteSelected() ? draft : null;
		},
		isSelected,
		isWatched,
		toggleWatch,
		selectAddress,
		inspectFromSearch,
		setActiveTab,
		setLogMode,
		setHighlightedField,
		setDraft,
		toggleDraftBit,
		setDraftFieldValue,
		commitDraft,
		discardDraft,
		stageHistoryValue,
		exportHistory,
		initBrowser,
		dispose
	};
}
