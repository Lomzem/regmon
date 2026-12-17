import { formatTimestampMs } from './time';
import type { LogEntry, LogEntryKind } from './types';

export const LOG_MAX_LINES = 1000;
export const LOG_MAX_CHARS = 65_536;
const MAX_LINE_LENGTH = 512;

export class LogStore {
	version = $state(0);
	lineCount = $state(0);
	charCount = $state(0);

	private readonly ring: Array<LogEntry | undefined> = Array.from(
		{ length: LOG_MAX_LINES },
		() => undefined
	);
	private head = 0;
	private count = 0;
	private storedChars = 0;
	private pending = '';
	private pendingAt = 0;
	private pendingKind: LogEntryKind = 'rx';
	private visible = false;
	private flushScheduled = false;
	private pendingFrameId: number | null = null;

	append(chunk: string, at: number = Date.now(), kind: LogEntryKind = 'rx'): void {
		if (chunk.length === 0) return;
		if (this.pending.length > 0 && this.pendingKind !== kind) {
			this.flushPendingLine();
		}
		let cursor = 0;

		while (cursor < chunk.length) {
			const newlineIndex = chunk.indexOf('\n', cursor);
			if (newlineIndex === -1) {
				this.appendPending(chunk.slice(cursor), at, kind);
				break;
			}
			this.finishLine(chunk.slice(cursor, newlineIndex), at, kind);
			cursor = newlineIndex + 1;
		}

		if (this.visible) this.scheduleFlush();
	}

	appendLine(line: string, at: number = Date.now(), kind: LogEntryKind = 'rx'): void {
		const clean = line.endsWith('\r') ? line.slice(0, -1) : line;
		this.pushWrappedLine(clean, at, kind);
		if (this.visible) this.scheduleFlush();
	}

	setVisible(next: boolean): void {
		if (this.visible === next) return;
		this.visible = next;
		this.cancelPendingFlush();
		if (next) this.syncReactive();
	}

	lineAt(index: number): LogEntry | undefined {
		if (index < 0) return undefined;
		if (index < this.count) {
			return this.ring[(this.head + index) % LOG_MAX_LINES];
		}
		if (index === this.count && this.pending.length > 0) {
			return { at: this.pendingAt, kind: this.pendingKind, text: this.pending };
		}
		return undefined;
	}

	sliceLines(start: number, count: number): LogEntry[] {
		const total = this.logicalLineCount();
		const from = Math.max(0, Math.min(start, total));
		const end = Math.max(from, Math.min(from + count, total));
		const result: LogEntry[] = [];

		for (let index = from; index < end; index += 1) {
			const entry = this.lineAt(index);
			if (entry) result.push(entry);
		}
		return result;
	}

	text(): string {
		const total = this.logicalLineCount();
		if (total === 0) return '';
		const lines: string[] = [];
		for (let index = 0; index < total; index += 1) {
			const entry = this.lineAt(index);
			if (entry) lines.push(`${formatTimestampMs(entry.at)}  ${entry.text}`);
		}
		return lines.join('\n');
	}

	clear(): void {
		this.cancelPendingFlush();
		this.ring.fill(undefined);
		this.head = 0;
		this.count = 0;
		this.storedChars = 0;
		this.pending = '';
		this.pendingAt = 0;
		this.pendingKind = 'rx';

		if (this.visible || this.lineCount !== 0 || this.charCount !== 0) {
			this.lineCount = 0;
			this.charCount = 0;
			this.version += 1;
		}
	}

	dispose(): void {
		this.visible = false;
		this.cancelPendingFlush();
	}

	private logicalLineCount(): number {
		return this.count + (this.pending.length > 0 ? 1 : 0);
	}

	private flushPendingLine(): void {
		const raw = this.pending;
		const at = this.pendingAt;
		const kind = this.pendingKind;
		this.pending = '';
		this.pendingAt = 0;
		const clean = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
		this.pushWrappedLine(clean, at, kind);
	}

	private appendPending(segment: string, at: number, kind: LogEntryKind): void {
		if (this.pending.length === 0) {
			this.pendingAt = at;
			this.pendingKind = kind;
		}
		let combined = this.pending.length === 0 ? segment : this.pending + segment;
		while (combined.length > MAX_LINE_LENGTH) {
			this.pushLine(combined.slice(0, MAX_LINE_LENGTH), this.pendingAt, this.pendingKind);
			combined = combined.slice(MAX_LINE_LENGTH);
			this.pendingAt = at;
		}
		this.pending = combined;
		this.trimByCharBudget();
	}

	private finishLine(segment: string, at: number, kind: LogEntryKind): void {
		const hasPending = this.pending.length > 0;
		const raw = hasPending ? this.pending + segment : segment;
		const lineAt = hasPending ? this.pendingAt : at;
		const lineKind = hasPending ? this.pendingKind : kind;
		this.pending = '';
		this.pendingAt = 0;
		const clean = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
		this.pushWrappedLine(clean, lineAt, lineKind);
	}

	private pushWrappedLine(line: string, at: number, kind: LogEntryKind): void {
		if (line.length <= MAX_LINE_LENGTH) {
			this.pushLine(line, at, kind);
			return;
		}
		for (let offset = 0; offset < line.length; offset += MAX_LINE_LENGTH) {
			this.pushLine(line.slice(offset, offset + MAX_LINE_LENGTH), at, kind);
		}
	}

	private pushLine(text: string, at: number, kind: LogEntryKind): void {
		const lineCost = text.length + 1;
		if (this.count === LOG_MAX_LINES) {
			this.evictOldest();
		}
		const tail = (this.head + this.count) % LOG_MAX_LINES;
		this.ring[tail] = { at, kind, text };
		this.count += 1;
		this.storedChars += lineCost;
		this.trimByCharBudget();
	}

	private trimByCharBudget(): void {
		while (this.count > 1 && this.storedChars + this.pending.length > LOG_MAX_CHARS) {
			this.evictOldest();
		}
	}

	private evictOldest(): void {
		const removed = this.ring[this.head];
		this.ring[this.head] = undefined;
		this.head = (this.head + 1) % LOG_MAX_LINES;
		this.count -= 1;
		if (removed) {
			this.storedChars = Math.max(0, this.storedChars - (removed.text.length + 1));
		}
	}

	private scheduleFlush(): void {
		if (this.flushScheduled) return;
		this.flushScheduled = true;
		if (typeof requestAnimationFrame === 'function') {
			this.pendingFrameId = requestAnimationFrame(() => {
				this.pendingFrameId = null;
				this.flush();
			});
			return;
		}
		queueMicrotask(() => this.flush());
	}

	private cancelPendingFlush(): void {
		this.flushScheduled = false;
		if (this.pendingFrameId !== null && typeof cancelAnimationFrame === 'function') {
			cancelAnimationFrame(this.pendingFrameId);
		}
		this.pendingFrameId = null;
	}

	private flush(): void {
		if (!this.flushScheduled) return;
		this.flushScheduled = false;
		if (!this.visible) return;
		this.syncReactive();
	}

	private syncReactive(): void {
		this.lineCount = this.logicalLineCount();
		this.charCount = this.storedChars + this.pending.length;
		this.version += 1;
	}
}
