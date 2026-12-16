import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Either } from 'effect';

export interface BuildArtifactInfo {
	readonly buildDir: string;
	readonly serverBundlePath: string;
	readonly indexHtmlBytes: number;
	readonly indexBrBytes: number;
	readonly serverBundleBytes: number;
	readonly totalBuildBytes: number;
	readonly totalDeployBytes: number;
}

export interface SpawnServerOptions {
	readonly staticDir?: string | null;
	readonly idleTimeoutMs?: number;
	readonly timeoutMs?: number;
	readonly sseHeartbeatMs?: number;
}

export interface BuiltServerProcess {
	readonly pid: number;
	readonly port: number;
	readonly url: string;
	readonly readyMs: number;
	readonly stop: () => Promise<void>;
}

export interface ProcCpuSample {
	readonly ticks: number;
	readonly timestampMs: number;
}

const READY_LINE_RE = /^READY\s+(http:\/\/127\.0\.0\.1:\d+)/m;
const VMRSS_RE = /^VmRSS:\s+(\d+)\s+kB$/m;
const LINUX_CLK_TCK = 100;

function computeDirectoryBytes(dirPath: string): number {
	let total = 0;
	for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
		const fullPath = join(dirPath, entry.name);
		if (entry.isDirectory()) {
			total += computeDirectoryBytes(fullPath);
		} else if (entry.isFile()) {
			total += statSync(fullPath).size;
		}
	}
	return total;
}

export function ensureBuiltArtifacts(rootDir: string, forceRebuild: boolean): BuildArtifactInfo {
	const buildDir = join(rootDir, 'build');
	const serverBundlePath = join(rootDir, 'dist', 'server.js');
	const indexHtmlPath = join(buildDir, 'index.html');
	const indexBrPath = join(buildDir, 'index.html.br');

	const needsBuild =
		forceRebuild ||
		!existsSync(serverBundlePath) ||
		!existsSync(indexHtmlPath) ||
		!existsSync(indexBrPath);

	if (needsBuild) {
		console.log('Building production site and server bundle (`bun run build`)...');
		const proc = Bun.spawnSync([process.execPath, 'run', 'build'], {
			cwd: rootDir,
			stdout: 'pipe',
			stderr: 'pipe'
		});
		if (proc.exitCode !== 0) {
			throw new Error(`bun run build failed:\n${new TextDecoder().decode(proc.stderr)}`);
		}
	}

	const indexHtmlBytes = statSync(indexHtmlPath).size;
	const indexBrBytes = statSync(indexBrPath).size;
	const serverBundleBytes = statSync(serverBundlePath).size;
	const totalBuildBytes = computeDirectoryBytes(buildDir);

	return {
		buildDir,
		serverBundlePath,
		indexHtmlBytes,
		indexBrBytes,
		serverBundleBytes,
		totalBuildBytes,
		totalDeployBytes: totalBuildBytes + serverBundleBytes
	};
}

async function readReadyUrl(
	stream: ReadableStream<Uint8Array>,
	timeoutMs = 10_000
): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	const timer = setTimeout(() => {
		void reader.cancel();
	}, timeoutMs);

	for (;;) {
		const step = await reader.read();
		if (step.done) break;
		buffer += decoder.decode(step.value, { stream: true });
		const match = READY_LINE_RE.exec(buffer);
		if (match) {
			clearTimeout(timer);
			void reader.cancel();
			return match[1];
		}
	}

	clearTimeout(timer);
	throw new Error(`Server did not emit READY URL; output=${JSON.stringify(buffer)}`);
}

function buildServerArgs(
	serverBundlePath: string,
	buildDir: string,
	options: SpawnServerOptions
): string[] {
	const args = [process.execPath, serverBundlePath, '--host', '127.0.0.1', '--port', '0'];
	if (options.staticDir === null) {
		args.push('--no-static');
	} else {
		args.push('--static-dir', options.staticDir ?? buildDir);
	}
	if (options.idleTimeoutMs !== undefined) {
		args.push('--idle-ms', String(options.idleTimeoutMs));
	}
	if (options.timeoutMs !== undefined) {
		args.push('--timeout', String(options.timeoutMs));
	}
	if (options.sseHeartbeatMs !== undefined) {
		args.push('--sse-heartbeat-ms', String(options.sseHeartbeatMs));
	}
	return args;
}

export async function spawnBuiltDeviceServer(
	rootDir: string,
	options: SpawnServerOptions = {}
): Promise<BuiltServerProcess> {
	const buildDir = join(rootDir, 'build');
	const serverBundlePath = join(rootDir, 'dist', 'server.js');
	const args = buildServerArgs(serverBundlePath, buildDir, options);

	const startedAt = performance.now();
	const child = Bun.spawn(args, {
		cwd: rootDir,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe'
	});

	const url = await readReadyUrl(child.stdout).catch(async (error: unknown) => {
		if (child.exitCode === null) {
			child.kill('SIGTERM');
			await child.exited;
		}
		throw error;
	});
	const readyMs = performance.now() - startedAt;
	const port = Number.parseInt(new URL(url).port, 10);

	return {
		pid: child.pid,
		port,
		url,
		readyMs,
		stop: async () => {
			if (child.exitCode !== null) return;
			child.kill('SIGTERM');
			await child.exited;
		}
	};
}

export function readProcVmRssBytes(pid: number): number {
	const raw = Effect.runSync(
		Effect.either(Effect.try(() => readFileSync(`/proc/${pid}/status`, 'utf8')))
	);
	if (Either.isLeft(raw)) return 0;
	const match = VMRSS_RE.exec(raw.right);
	if (!match) return 0;
	return Number.parseInt(match[1], 10) * 1024;
}

export function readProcCpuSample(pid: number): ProcCpuSample {
	const now = performance.now();
	const raw = Effect.runSync(
		Effect.either(Effect.try(() => readFileSync(`/proc/${pid}/stat`, 'utf8')))
	);
	if (Either.isLeft(raw)) return { ticks: 0, timestampMs: now };
	const closeParen = raw.right.lastIndexOf(')');
	if (closeParen === -1) return { ticks: 0, timestampMs: now };
	const fields = raw.right
		.slice(closeParen + 2)
		.trim()
		.split(/\s+/);
	const utime = Number.parseInt(fields[11] ?? '0', 10);
	const stime = Number.parseInt(fields[12] ?? '0', 10);
	return {
		ticks: (Number.isFinite(utime) ? utime : 0) + (Number.isFinite(stime) ? stime : 0),
		timestampMs: now
	};
}

export function computeCpuPercent(before: ProcCpuSample, after: ProcCpuSample): number {
	const wallMs = after.timestampMs - before.timestampMs;
	if (wallMs <= 0) return 0;
	const deltaTicks = Math.max(0, after.ticks - before.ticks);
	const cpuSeconds = deltaTicks / LINUX_CLK_TCK;
	const wallSeconds = wallMs / 1000;
	return Math.round((cpuSeconds / wallSeconds) * 1000) / 10;
}
