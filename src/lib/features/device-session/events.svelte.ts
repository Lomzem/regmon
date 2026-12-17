import {
	REGISTER_COUNT,
	formatHexAddress,
	formatHexByte,
	isValidRegisterAddress
} from '$lib/contracts/register-values';
import { formatTimestampMs } from './time';
import type { RegisterEventEntry, RegisterEventInput } from './types';

export const EVENT_MAX_GLOBAL = 1000;
export const EVENT_MAX_PER_ADDRESS = 16;

function formatByteOrDash(value: number | undefined): string {
	if (value === undefined || value < 0) return '--';
	return `0x${formatHexByte(value)}`;
}

function formatEventBody(entry: RegisterEventEntry): string {
	const fromText = formatByteOrDash(entry.from);
	const toText = formatByteOrDash(entry.to);
	switch (entry.cause) {
		case 'poll':
			return `${fromText} → ${toText}`;
		case 'write':
			return `✎ ${fromText} → ${toText}`;
		case 'remote-write':
			return `› ${fromText} → ${toText}`;
		case 'write-mismatch':
			return `≠ ${fromText} → ${toText} (req ${formatByteOrDash(entry.requested)})`;
		case 'write-error': {
			const detail = entry.detail ? ` (${entry.detail})` : '';
			return `! ${formatByteOrDash(entry.requested)}${detail}`;
		}
	}
}

export class EventStore {
	globalCount = $state(0);
	revision = $state(0);
	addressRev = $state<number[]>(Array.from({ length: REGISTER_COUNT }, () => 0));

	private readonly globalRing: Array<RegisterEventEntry | undefined> = Array.from(
		{ length: EVENT_MAX_GLOBAL },
		() => undefined
	);
	private globalHead = 0;
	private globalLength = 0;

	private readonly addrRing: Array<RegisterEventEntry | undefined> = Array.from(
		{ length: REGISTER_COUNT * EVENT_MAX_PER_ADDRESS },
		() => undefined
	);
	private readonly addrHead = new Uint8Array(REGISTER_COUNT);
	private readonly addrCount = new Uint8Array(REGISTER_COUNT);
	private nextSeq = 0;

	record(input: RegisterEventInput): RegisterEventEntry {
		const entry = this.appendEntry(input);
		this.globalCount = this.globalLength;
		this.revision += 1;
		return entry;
	}

	recordBatch(inputs: readonly RegisterEventInput[]): readonly RegisterEventEntry[] {
		if (inputs.length === 0) return [];
		const entries: RegisterEventEntry[] = [];
		for (const input of inputs) {
			entries.push(this.appendEntry(input));
		}
		this.globalCount = this.globalLength;
		this.revision += 1;
		return entries;
	}

	private appendEntry(input: RegisterEventInput): RegisterEventEntry {
		const entry: RegisterEventEntry = {
			seq: ++this.nextSeq,
			at: input.at,
			address: input.address,
			from: input.from,
			to: input.to,
			...(input.requested !== undefined ? { requested: input.requested } : {}),
			cause: input.cause,
			...(input.detail !== undefined ? { detail: input.detail } : {})
		};

		this.pushGlobal(entry);
		if (isValidRegisterAddress(entry.address)) {
			this.pushAddress(entry.address, entry);
			this.addressRev[entry.address] += 1;
		}
		return entry;
	}

	readGlobal(index: number): RegisterEventEntry | undefined {
		if (index < 0 || index >= this.globalLength) return undefined;
		return this.globalRing[(this.globalHead + index) % EVENT_MAX_GLOBAL];
	}

	sliceGlobal(start: number, count: number): RegisterEventEntry[] {
		const from = Math.max(0, Math.min(start, this.globalLength));
		const end = Math.max(from, Math.min(from + count, this.globalLength));
		const result: RegisterEventEntry[] = [];
		for (let index = from; index < end; index += 1) {
			const entry = this.readGlobal(index);
			if (entry) result.push(entry);
		}
		return result;
	}

	readHistory(address: number): readonly RegisterEventEntry[] {
		if (!isValidRegisterAddress(address)) return [];
		const count = this.addressRev[address] >= 0 ? this.addrCount[address] : 0;
		if (count === 0) return [];
		const base = address * EVENT_MAX_PER_ADDRESS;
		const head = this.addrHead[address];
		const result: RegisterEventEntry[] = [];
		for (let offset = count - 1; offset >= 0; offset -= 1) {
			const entry = this.addrRing[base + ((head + offset) % EVENT_MAX_PER_ADDRESS)];
			if (entry) result.push(entry);
		}
		return result;
	}

	collectEvents(addresses?: ReadonlySet<number>): readonly RegisterEventEntry[] {
		if (this.revision < 0) return [];
		const seen = new Set<number>();
		const collected: RegisterEventEntry[] = [];

		for (let index = 0; index < this.globalLength; index += 1) {
			const entry = this.readGlobal(index);
			if (!entry) continue;
			if (addresses && !addresses.has(entry.address)) continue;
			if (seen.has(entry.seq)) continue;
			seen.add(entry.seq);
			collected.push(entry);
		}

		if (addresses) {
			for (const address of addresses) {
				this.collectAddressRing(address, seen, collected);
			}
		} else {
			for (let address = 0; address < REGISTER_COUNT; address += 1) {
				this.collectAddressRing(address, seen, collected);
			}
		}

		collected.sort((left, right) => left.seq - right.seq);
		return collected;
	}

	private collectAddressRing(address: number, seen: Set<number>, out: RegisterEventEntry[]): void {
		if (!isValidRegisterAddress(address)) return;
		const count = this.addrCount[address];
		if (count === 0) return;
		const base = address * EVENT_MAX_PER_ADDRESS;
		const head = this.addrHead[address];
		for (let offset = 0; offset < count; offset += 1) {
			const entry = this.addrRing[base + ((head + offset) % EVENT_MAX_PER_ADDRESS)];
			if (!entry || seen.has(entry.seq)) continue;
			seen.add(entry.seq);
			out.push(entry);
		}
	}

	formatAllText(resolveName?: (address: number) => string | null): string {
		if (this.globalLength === 0) return '';
		const lines: string[] = [];
		for (let index = 0; index < this.globalLength; index += 1) {
			const entry = this.readGlobal(index);
			if (!entry) continue;
			const addr = formatHexAddress(entry.address);
			const regName = resolveName?.(entry.address);
			const target = regName ? `${addr} ${regName}` : addr;
			lines.push(`${formatTimestampMs(entry.at)}  ${target}  ${formatEventBody(entry)}`);
		}
		return lines.join('\n');
	}

	clear(): void {
		if (this.globalLength === 0 && this.revision === 0) return;
		this.globalRing.fill(undefined);
		this.globalHead = 0;
		this.globalLength = 0;

		for (let address = 0; address < REGISTER_COUNT; address += 1) {
			if (this.addrCount[address] === 0) continue;
			this.clearAddressSlots(address);
			this.addrHead[address] = 0;
			this.addrCount[address] = 0;
			this.addressRev[address] += 1;
		}

		this.globalCount = 0;
		this.revision += 1;
	}

	private clearAddressSlots(address: number): void {
		const base = address * EVENT_MAX_PER_ADDRESS;
		for (let offset = 0; offset < EVENT_MAX_PER_ADDRESS; offset += 1) {
			this.addrRing[base + offset] = undefined;
		}
	}

	private pushGlobal(entry: RegisterEventEntry): void {
		if (this.globalLength === EVENT_MAX_GLOBAL) {
			this.globalRing[this.globalHead] = entry;
			this.globalHead = (this.globalHead + 1) % EVENT_MAX_GLOBAL;
			return;
		}
		const tail = (this.globalHead + this.globalLength) % EVENT_MAX_GLOBAL;
		this.globalRing[tail] = entry;
		this.globalLength += 1;
	}

	private pushAddress(address: number, entry: RegisterEventEntry): void {
		const base = address * EVENT_MAX_PER_ADDRESS;
		const head = this.addrHead[address];
		const count = this.addrCount[address];
		if (count === EVENT_MAX_PER_ADDRESS) {
			this.addrRing[base + head] = entry;
			this.addrHead[address] = (head + 1) % EVENT_MAX_PER_ADDRESS;
			return;
		}
		const tail = (head + count) % EVENT_MAX_PER_ADDRESS;
		this.addrRing[base + tail] = entry;
		this.addrCount[address] = count + 1;
	}
}
