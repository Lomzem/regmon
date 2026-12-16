export const LOG_MAX_LINES = 1000;
export const LOG_MAX_CHARS = 65_536;
const MAX_LINE_LENGTH = 512;

export class LogStore {
	version = $state(0);
	lineCount = $state(0);
	charCount = $state(0);

	private readonly ring: string[] = Array.from({ length: LOG_MAX_LINES }, () => '');
	private head = 0;
	private count = 0;
	private storedChars = 0;
	private pending = '';
	private visible = false;
	private flushScheduled = false;
	private pendingFrameId: number | null = null;

	append(chunk: string): void {
		if (chunk.length === 0) return;
		let cursor = 0;

		while (cursor < chunk.length) {
			const newlineIndex = chunk.indexOf('\n', cursor);
			if (newlineIndex === -1) {
				this.appendPending(chunk.slice(cursor));
				break;
			}
			this.finishLine(chunk.slice(cursor, newlineIndex));
			cursor = newlineIndex + 1;
		}

		if (this.visible) this.scheduleFlush();
	}

	setVisible(next: boolean): void {
		if (this.visible === next) return;
		this.visible = next;
		this.cancelPendingFlush();
		if (next) this.syncReactive();
	}

	sliceLines(start: number, count: number): string[] {
		const total = this.logicalLineCount();
		const from = Math.max(0, Math.min(start, total));
		const end = Math.max(from, Math.min(from + count, total));
		const result: string[] = [];

		for (let index = from; index < end; index += 1) {
			result.push(this.lineAt(index));
		}
		return result;
	}

	text(): string {
		const total = this.logicalLineCount();
		if (total === 0) return '';
		const lines: string[] = [];
		for (let index = 0; index < total; index += 1) {
			lines.push(this.lineAt(index));
		}
		return lines.join('\n');
	}

	clear(): void {
		this.cancelPendingFlush();
		this.head = 0;
		this.count = 0;
		this.storedChars = 0;
		this.pending = '';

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

	private lineAt(index: number): string {
		if (index < this.count) {
			return this.ring[(this.head + index) % LOG_MAX_LINES];
		}
		return this.pending;
	}

	private appendPending(segment: string): void {
		let combined = this.pending.length === 0 ? segment : this.pending + segment;
		while (combined.length > MAX_LINE_LENGTH) {
			this.pushLine(combined.slice(0, MAX_LINE_LENGTH));
			combined = combined.slice(MAX_LINE_LENGTH);
		}
		this.pending = combined;
		this.trimByCharBudget();
	}

	private finishLine(segment: string): void {
		const raw = this.pending.length === 0 ? segment : this.pending + segment;
		this.pending = '';
		const clean = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
		this.pushWrappedLine(clean);
	}

	private pushWrappedLine(line: string): void {
		if (line.length <= MAX_LINE_LENGTH) {
			this.pushLine(line);
			return;
		}
		for (let offset = 0; offset < line.length; offset += MAX_LINE_LENGTH) {
			this.pushLine(line.slice(offset, offset + MAX_LINE_LENGTH));
		}
	}

	private pushLine(line: string): void {
		const lineCost = line.length + 1;
		if (this.count === LOG_MAX_LINES) {
			this.evictOldest();
		}
		const tail = (this.head + this.count) % LOG_MAX_LINES;
		this.ring[tail] = line;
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
		this.ring[this.head] = '';
		this.head = (this.head + 1) % LOG_MAX_LINES;
		this.count -= 1;
		this.storedChars = Math.max(0, this.storedChars - (removed.length + 1));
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
