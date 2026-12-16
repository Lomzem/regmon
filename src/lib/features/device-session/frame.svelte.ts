import { isValidRegisterAddress, REGISTER_COUNT } from '$lib/contracts/register-values';

export class FrameStore {
	values = $state<number[]>(Array.from({ length: REGISTER_COUNT }, () => -1));
	previous = $state<number[]>(Array.from({ length: REGISTER_COUNT }, () => -1));
	changed = $state<boolean[]>(Array.from({ length: REGISTER_COUNT }, () => false));
	revision = $state(0);
	hasData = $state(false);
	capturedAt = $state<number | null>(null);
	changedCount = $state(0);

	private prevChangedIndices: number[] = [];

	read(address: number): number | null {
		if (!isValidRegisterAddress(address)) return null;
		const value = this.values[address];
		return value < 0 ? null : value;
	}

	readPrevious(address: number): number | null {
		if (!isValidRegisterAddress(address)) return null;
		const value = this.previous[address];
		return value < 0 ? null : value;
	}

	isChanged(address: number): boolean {
		if (!isValidRegisterAddress(address)) return false;
		return this.changed[address];
	}

	snapshotBytes(): Uint8Array | null {
		if (!this.hasData) return null;
		const bytes = new Uint8Array(REGISTER_COUNT);
		for (let index = 0; index < REGISTER_COUNT; index += 1) {
			bytes[index] = this.values[index] & 0xff;
		}
		return bytes;
	}

	commit(next: Uint8Array, capturedAt: number = Date.now()): void {
		if (next.length < REGISTER_COUNT) return;
		if (!this.hasData) {
			this.commitInitial(next, capturedAt);
			return;
		}
		this.commitDiff(next, capturedAt);
	}

	reset(): void {
		if (!this.hasData && this.revision === 0) return;
		for (let index = 0; index < REGISTER_COUNT; index += 1) {
			if (this.values[index] !== -1) this.values[index] = -1;
			if (this.previous[index] !== -1) this.previous[index] = -1;
			if (this.changed[index]) this.changed[index] = false;
		}
		this.prevChangedIndices = [];
		this.changedCount = 0;
		this.hasData = false;
		this.revision = 0;
		this.capturedAt = null;
	}

	private commitInitial(next: Uint8Array, capturedAt: number): void {
		for (let index = 0; index < REGISTER_COUNT; index += 1) {
			this.values[index] = next[index];
		}
		this.prevChangedIndices = [];
		this.changedCount = 0;
		this.hasData = true;
		this.revision = 1;
		this.capturedAt = capturedAt;
	}

	private commitDiff(next: Uint8Array, capturedAt: number): void {
		for (const index of this.prevChangedIndices) {
			if (next[index] === this.values[index]) {
				this.changed[index] = false;
			}
		}

		const nextChanged: number[] = [];
		for (let index = 0; index < REGISTER_COUNT; index += 1) {
			const incoming = next[index];
			const current = this.values[index];
			if (incoming !== current) {
				this.previous[index] = current;
				this.values[index] = incoming;
				this.changed[index] = true;
				nextChanged.push(index);
			}
		}

		this.prevChangedIndices = nextChanged;
		this.changedCount = nextChanged.length;
		this.revision += 1;
		this.capturedAt = capturedAt;
	}
}
