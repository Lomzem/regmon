/// <reference types="bun" />
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { startFpgaraMock, startSilentTarget } from './ogp-peers';
import { readReadyUrl } from './server-process';

const ROOT_DIR = resolve(import.meta.dir, '..');
const CACHE_DIR = join(ROOT_DIR, '.cache', 'formal');
const MODEL = join(ROOT_DIR, 'formal', 'tla', 'ConnectionLifecycle.tla');
const SPEC = join(ROOT_DIR, 'formal', 'bombadil', 'connection.spec.ts');

interface PinnedTool {
	readonly file: string;
	readonly url: string;
	readonly sha256: string;
}

const TLA_TOOLS: PinnedTool = {
	file: 'tla2tools-1.8.0.jar',
	url: 'https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar',
	sha256: 'b6cd3c359d6b9f5ee8af6699fb8e0e87606cbbff644954fbe79fd8f4b68da6f7'
};

/** Bombadil comes from the exact-pinned `@antithesishq/bombadil` devDependency; bun.lock holds its integrity hash. */
const BOMBADIL_BINARIES: Readonly<Record<string, string>> = {
	'linux-x64': 'bombadil-linux-x64',
	'linux-arm64': 'bombadil-linux-arm64',
	'darwin-arm64': 'bombadil-darwin-arm64'
};

/** The fixed model must pass. Each variant reintroduces one fault and must fail on its property. */
const TLC_RUNS: ReadonlyArray<{ readonly config: string; readonly expect: string | null }> = [
	{ config: 'ConnectionLifecycle.cfg', expect: null },
	{
		config: 'variants/legacy-stop-available.cfg',
		expect: 'Invariant StopAvailable is violated'
	},
	{
		config: 'variants/legacy-recoverable.cfg',
		expect: 'Temporal property Recoverable was violated'
	},
	{ config: 'variants/connected-status-name.cfg', expect: 'Invariant TypeOK is violated' },
	{
		config: 'variants/keep-stream-on-connecting-error.cfg',
		expect: 'Invariant IdleReleasesResources is violated'
	},
	{
		config: 'variants/no-generation-guard.cfg',
		expect: 'Action property LateCompletionsInert is violated'
	},
	{
		config: 'variants/no-refresh-abandon.cfg',
		expect: 'Action property LoadedMatchesForm is violated'
	},
	{
		config: 'variants/stale-same-label-refresh.cfg',
		expect: 'Action property LoadedMatchesForm is violated'
	},
	{
		config: 'variants/no-port-list-guard.cfg',
		expect: 'Action property LateCompletionsInert is violated'
	}
];

interface Options {
	readonly command: 'all' | 'tlc' | 'bombadil';
	readonly timeLimitSeconds: number;
	readonly appDir: string;
	readonly build: boolean;
	readonly outDir: string;
}

function parseOptions(argv: readonly string[]): Options {
	const first = argv[0];
	const command = first === 'tlc' || first === 'bombadil' ? first : 'all';
	const flags = command === 'all' ? argv : argv.slice(1);
	const value = (name: string): string | undefined => {
		const index = flags.indexOf(name);
		return index >= 0 ? flags[index + 1] : undefined;
	};
	return {
		command,
		timeLimitSeconds: Number.parseInt(value('--time-limit') ?? '60', 10),
		appDir: resolve(value('--app-dir') ?? ROOT_DIR),
		build: !flags.includes('--no-build'),
		outDir: resolve(value('--out') ?? join(CACHE_DIR, 'out'))
	};
}

function sha256(bytes: Uint8Array): string {
	return new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
}

async function ensurePinned(tool: PinnedTool): Promise<string> {
	const path = join(CACHE_DIR, tool.file);
	if (existsSync(path) && sha256(await Bun.file(path).bytes()) === tool.sha256) return path;
	console.log(`[formal] downloading ${tool.url}`);
	const response = await fetch(tool.url);
	if (!response.ok) throw new Error(`Download failed (${response.status}): ${tool.url}`);
	const bytes = new Uint8Array(await response.arrayBuffer());
	const actual = sha256(bytes);
	if (actual !== tool.sha256) {
		throw new Error(`SHA-256 mismatch for ${tool.file}: expected ${tool.sha256}, got ${actual}`);
	}
	const partial = `${path}.partial`;
	writeFileSync(partial, bytes);
	renameSync(partial, path);
	return path;
}

function resolveJava(): string {
	const javaHome = process.env.JAVA_HOME;
	if (javaHome) {
		const java = join(javaHome, 'bin', 'java');
		if (existsSync(java)) return java;
		throw new Error(
			`JAVA_HOME=${javaHome} has no bin/java. Set JAVA_HOME to the JRE or JDK root (the directory that contains bin/), not to bin/ itself.`
		);
	}
	const onPath = Bun.which('java');
	if (onPath) return onPath;
	throw new Error(
		'TLC needs Java 11+: put `java` on PATH or set JAVA_HOME to the JRE or JDK root (the directory that contains bin/).'
	);
}

async function runLogged(cmd: readonly string[], logPath: string, cwd = ROOT_DIR) {
	const proc = Bun.spawn([...cmd], {
		cwd,
		env: process.env,
		stdout: 'pipe',
		stderr: 'pipe'
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited
	]);
	const output = `${stdout}${stderr}`;
	writeFileSync(logPath, `$ ${cmd.join(' ')}\n${output}\nexit ${exitCode}\n`);
	return { exitCode, output };
}

async function runTlc(options: Options): Promise<boolean> {
	const java = resolveJava();
	const jar = await ensurePinned(TLA_TOOLS);
	const results = await Promise.all(
		TLC_RUNS.map(async (run) => {
			const name = run.config.replace(/^variants\//, '').replace(/\.cfg$/, '');
			const metaDir = join(CACHE_DIR, 'tlc-states', name);
			const config = join(ROOT_DIR, 'formal', 'tla', run.config);
			const workers = run.expect === null ? 'auto' : '1';
			const cmd = [
				java,
				'-XX:+UseParallelGC',
				'-cp',
				jar,
				'tlc2.TLC',
				'-noGenerateSpecTE',
				'-workers',
				workers
			];
			const { exitCode, output } = await runLogged(
				[...cmd, '-metadir', metaDir, '-config', config, MODEL],
				join(options.outDir, `tlc-${name}.log`)
			);
			const passed =
				run.expect === null
					? exitCode === 0 && output.includes('Model checking completed. No error has been found.')
					: exitCode !== 0 && output.includes(run.expect);
			const states = /^\d+ states generated, (\d+) distinct states found/m.exec(output)?.[1] ?? '?';
			const expected = run.expect ?? 'No error has been found.';
			const actual = /^Error: (.*(?:violated|deadlock).*)$/m.exec(output)?.[1] ?? 'no violation';
			console.log(
				`[${passed ? 'PASS' : 'FAIL'}] tlc ${name}: expected "${expected}", got "${actual}" (${states} states)`
			);
			return passed;
		})
	);
	return results.every(Boolean);
}

function chromeExecutable(): string {
	return process.env.CHROME ?? chromium.executablePath();
}

function resolveBombadil(): string {
	const binary = BOMBADIL_BINARIES[`${process.platform}-${process.arch}`];
	if (binary === undefined) {
		throw new Error(
			`@antithesishq/bombadil has no binary for ${process.platform}-${process.arch}.`
		);
	}
	const path = join(ROOT_DIR, 'node_modules', '@antithesishq', 'bombadil', 'binaries', binary);
	if (!existsSync(path)) throw new Error(`Missing ${path}: run \`bun install\`.`);
	return path;
}

async function runBombadil(options: Options): Promise<boolean> {
	const bombadil = resolveBombadil();
	process.env.CHROME = chromeExecutable();
	if (options.build) {
		const build = await runLogged(
			['bun', 'run', 'build'],
			join(options.outDir, 'build.log'),
			options.appDir
		);
		if (build.exitCode !== 0) throw new Error(`bun run build failed; see ${options.outDir}`);
	}

	const responsive = startFpgaraMock(1, 0, { hostname: '127.0.0.1', port: 0 });
	const silent = startSilentTarget({ hostname: '127.0.0.2', port: responsive.port });
	const server = Bun.spawn(
		[
			'bun',
			join(options.appDir, 'dist', 'server.js'),
			'--host',
			'127.0.0.1',
			'--port',
			'0',
			'--timeout',
			'300',
			'--idle-ms',
			'1000',
			'--static-dir',
			join(options.appDir, 'build')
		],
		{ cwd: options.appDir, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }
	);
	const stop = async (): Promise<void> => {
		server.kill('SIGTERM');
		await server.exited;
		responsive.stop();
		silent.stop();
	};

	return (async () => {
		const serverUrl = await readReadyUrl(server.stdout);
		const origin = `${serverUrl}/?host=127.0.0.2&port=${responsive.port}&slot=1`;
		const started = performance.now();
		const { exitCode, output } = await runLogged(
			[
				bombadil,
				'browser',
				'test',
				'--headless',
				'--exit-on-violation',
				'--time-limit',
				`${options.timeLimitSeconds}s`,
				'--output-path',
				join(options.outDir, 'bombadil-trace'),
				'--output-path-overwrite',
				...(process.env.CI ? ['--no-sandbox'] : []),
				origin,
				SPEC
			],
			join(options.outDir, 'bombadil.log')
		);
		const seconds = ((performance.now() - started) / 1000).toFixed(1);
		const silentHits = silent.connectionCount();
		const responsiveHits = responsive.connectionCount();
		// A run that never reached both peers proves nothing, even if every property held.
		const reachedPeers = silentHits > 0 && responsiveHits > 0;
		const passed = exitCode === 0 && reachedPeers;
		console.log(
			`[${passed ? 'PASS' : 'FAIL'}] bombadil exit=${exitCode} in ${seconds}s (silent target ${silentHits} TCP, responsive target ${responsiveHits} TCP${reachedPeers ? '' : '; a peer was never reached'})`
		);
		if (!passed) process.stdout.write(output.slice(-4000));
		return passed;
	})().finally(stop);
}

async function main(): Promise<void> {
	const options = parseOptions(process.argv.slice(2));
	mkdirSync(options.outDir, { recursive: true });
	const started = performance.now();
	const tlcPassed = options.command === 'bombadil' ? true : await runTlc(options);
	const bombadilPassed = options.command === 'tlc' ? true : await runBombadil(options);
	const totalSeconds = ((performance.now() - started) / 1000).toFixed(1);
	console.log(
		`ci:formal ${options.command} finished in ${totalSeconds}s; logs in ${options.outDir}`
	);
	if (!tlcPassed || !bombadilPassed) process.exit(1);
}

void main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
});
