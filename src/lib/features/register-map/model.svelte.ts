import { Effect, Either } from 'effect';
import { EMPTY_CATALOG, buildRegisterCatalog } from './catalog';
import { parseRdl } from './parser';
import type { PersistedRegisterMap, RegisterCatalog } from './records';

export type RegisterMapOptions = {
	readonly onPersist?: (persisted: PersistedRegisterMap | null) => void;
};

export type RegisterMapModel = {
	readonly catalog: RegisterCatalog;
	readonly fileName: string | null;
	readonly pendingFileName: string | null;
	readonly revision: number;
	loadSource(source: string, fileName: string): boolean;
	loadFile(file: File): Promise<boolean>;
	restore(persisted: PersistedRegisterMap | null): boolean;
	clear(): void;
};

export function createRegisterMap(options?: RegisterMapOptions): RegisterMapModel {
	let catalog = $state.raw<RegisterCatalog>(EMPTY_CATALOG);
	let fileName = $state<string | null>(null);
	let pendingFileName = $state<string | null>(null);
	let revision = $state(0);
	let nextRevision = 0;
	let loadGeneration = 0;

	function applySource(source: string, nextFileName: string, persist: boolean): boolean {
		const parsed = Effect.runSync(Effect.either(parseRdl(source)));
		if (Either.isLeft(parsed)) return false;
		nextRevision += 1;
		const nextCatalog = buildRegisterCatalog(parsed.right.registers, nextRevision);
		revision = nextRevision;
		catalog = nextCatalog;
		fileName = nextFileName;
		if (persist) options?.onPersist?.({ source, fileName: nextFileName });
		return true;
	}

	function loadSource(source: string, nextFileName: string): boolean {
		loadGeneration += 1;
		pendingFileName = null;
		return applySource(source, nextFileName, true);
	}

	async function loadFile(file: File): Promise<boolean> {
		const generation = ++loadGeneration;
		pendingFileName = file.name;
		const readResult = await Effect.runPromise(
			Effect.either(Effect.tryPromise(() => file.text()))
		).finally(() => {
			if (generation === loadGeneration) {
				pendingFileName = null;
			}
		});
		if (generation !== loadGeneration || Either.isLeft(readResult)) return false;
		return applySource(readResult.right, file.name, true);
	}

	function restore(persisted: PersistedRegisterMap | null): boolean {
		loadGeneration += 1;
		pendingFileName = null;
		if (persisted === null) {
			catalog = EMPTY_CATALOG;
			fileName = null;
			revision = 0;
			return true;
		}
		const loaded = applySource(persisted.source, persisted.fileName, false);
		if (!loaded) options?.onPersist?.(null);
		return loaded;
	}

	function clear(): void {
		loadGeneration += 1;
		catalog = EMPTY_CATALOG;
		fileName = null;
		pendingFileName = null;
		revision = 0;
		options?.onPersist?.(null);
	}

	return {
		get catalog() {
			return catalog;
		},
		get fileName() {
			return fileName;
		},
		get pendingFileName() {
			return pendingFileName;
		},
		get revision() {
			return revision;
		},
		loadSource,
		loadFile,
		restore,
		clear
	};
}
