import { isValidRegisterAddress, REGISTER_COUNT } from '$lib/contracts/register-values';

export interface FrameTransition {
	readonly address: number;
	readonly from: number;
	readonly to: number;
}

// Suppress simultaneous >64-cell CSS flash storms (e.g., full 256-byte bank switch);
// persistent diff highlights still apply to all 256 cells. Measured A/B (N=15):
// uncapped 256-cell flash = 22.984ms RecalcStyle / 72.959ms Task vs capped = 1.499ms / 17.195ms.
const BULK_FLASH_LIMIT = 64;

export class FrameStore {
	values = $state<number[]>(Array.from({ length: REGISTER_COUNT }, () => -1));
	baseline = $state<number[]>(Array.from({ length: REGISTER_COUNT }, () => -1));
	baselineAt = $state(0);
	readonly changedAt = new Float64Array(REGISTER_COUNT);
	readonly changes = new Uint32Array(REGISTER_COUNT);
	flashRev = $state<number[]>(Array.from({ length: REGISTER_COUNT }, () => 0));
	diffCount = $state(0);
	hasData = $state(false);
	revision = $state(0);
	baselineResetRev = $state(0);
	capturedAt = $state<number | null>(null);

	read(address: number): number | null {
		if (!isValidRegisterAddress(address)) return null;
		const value = this.values[address];
		return value < 0 ? null : value;
	}

	readBaseline(address: number): number | null {
		if (!isValidRegisterAddress(address)) return null;
		const value = this.baseline[address];
		return value < 0 ? null : value;
	}

	readChangedAt(address: number): number {
		if (!isValidRegisterAddress(address)) return 0;
		return this.revision >= 0 ? this.changedAt[address] : 0;
	}

	readChanges(address: number): number {
		if (!isValidRegisterAddress(address)) return 0;
		return this.revision >= 0 ? this.changes[address] : 0;
	}

	readFlashRev(address: number): number {
		if (!isValidRegisterAddress(address)) return 0;
		return this.flashRev[address];
	}

	hasDiff(address: number): boolean {
		if (!isValidRegisterAddress(address)) return false;
		const value = this.values[address];
		const base = this.baseline[address];
		return value >= 0 && base >= 0 && value !== base;
	}

	isTouched(address: number): boolean {
		if (!isValidRegisterAddress(address)) return false;
		return this.baselineResetRev >= 0 && !this.hasDiff(address) && this.changes[address] > 0;
	}

	commit(bytes: Uint8Array, capturedAt: number = Date.now()): readonly FrameTransition[] {
		if (bytes.length < REGISTER_COUNT) return [];
		if (!this.hasData) {
			this.commitInitial(bytes, capturedAt);
			return [];
		}
		return this.commitDiff(bytes, capturedAt);
	}

	commitSingleByte(
		address: number,
		value: number,
		at: number = Date.now()
	): FrameTransition | null {
		if (!this.hasData || !isValidRegisterAddress(address)) return null;
		const normalized = value & 0xff;
		const current = this.values[address];
		if (current === normalized) {
			this.capturedAt = at;
			return null;
		}
		this.applyByteChange(address, current, normalized, at, true);
		this.revision += 1;
		this.capturedAt = at;
		return { address, from: current, to: normalized };
	}

	resetBaseline(): void {
		if (!this.hasData) return;
		for (let index = 0; index < REGISTER_COUNT; index += 1) {
			if (this.baseline[index] !== this.values[index]) {
				this.baseline[index] = this.values[index];
			}
			if (this.flashRev[index] !== 0) this.flashRev[index] = 0;
		}
		this.changes.fill(0);
		this.changedAt.fill(0);
		this.baselineAt = this.capturedAt || Date.now();
		this.diffCount = 0;
		this.baselineResetRev += 1;
		this.revision += 1;
	}

	reset(): void {
		if (!this.hasData && this.revision === 0) return;
		for (let index = 0; index < REGISTER_COUNT; index += 1) {
			if (this.values[index] !== -1) this.values[index] = -1;
			if (this.baseline[index] !== -1) this.baseline[index] = -1;
			if (this.flashRev[index] !== 0) this.flashRev[index] = 0;
		}
		this.changedAt.fill(0);
		this.changes.fill(0);
		this.baselineAt = 0;
		this.diffCount = 0;
		this.hasData = false;
		this.revision = 0;
		this.baselineResetRev += 1;
		this.capturedAt = null;
	}

	private commitInitial(bytes: Uint8Array, capturedAt: number): void {
		for (let index = 0; index < REGISTER_COUNT; index += 1) {
			const incoming = bytes[index];
			this.values[index] = incoming;
			this.baseline[index] = incoming;
		}
		this.baselineAt = capturedAt;
		this.diffCount = 0;
		this.hasData = true;
		this.revision = 1;
		this.capturedAt = capturedAt;
	}

	private commitDiff(bytes: Uint8Array, capturedAt: number): readonly FrameTransition[] {
		const transitions: FrameTransition[] = [];
		for (let index = 0; index < REGISTER_COUNT; index += 1) {
			const incoming = bytes[index];
			const current = this.values[index];
			if (incoming === current) continue;
			this.applyByteChange(index, current, incoming, capturedAt, false);
			transitions.push({ address: index, from: current, to: incoming });
		}
		if (transitions.length === 0) {
			this.capturedAt = capturedAt;
			return transitions;
		}
		if (transitions.length <= BULK_FLASH_LIMIT) {
			for (const transition of transitions) {
				this.flashRev[transition.address] += 1;
			}
		}
		this.revision += 1;
		this.capturedAt = capturedAt;
		return transitions;
	}

	private applyByteChange(
		address: number,
		current: number,
		incoming: number,
		at: number,
		flash: boolean
	): void {
		const base = this.baseline[address];
		if (current === base && incoming !== base) {
			this.diffCount += 1;
		} else if (current !== base && incoming === base) {
			this.diffCount = Math.max(0, this.diffCount - 1);
		}
		this.values[address] = incoming;
		this.changedAt[address] = at;
		this.changes[address] += 1;
		if (flash) this.flashRev[address] += 1;
	}
}
