interface FastStep {
	readonly name: string;
	readonly cmd: readonly string[];
	readonly env?: Readonly<Record<string, string>>;
}

const STEPS: readonly FastStep[] = [
	{
		name: 'format:check',
		cmd: [process.execPath, 'run', 'format:check'],
		env: { RAYON_NUM_THREADS: '2' }
	},
	{
		name: 'lint',
		cmd: [process.execPath, 'run', 'lint', '--', '--threads=2'],
		env: { RAYON_NUM_THREADS: '2' }
	},
	{ name: 'check:repo', cmd: [process.execPath, 'run', 'check:repo'] },
	{ name: 'test:server', cmd: [process.execPath, 'run', 'test:server'] }
];

interface StepResult {
	readonly name: string;
	readonly exitCode: number;
	readonly elapsedMs: number;
	readonly stdout: string;
	readonly stderr: string;
}

async function runStep(step: FastStep): Promise<StepResult> {
	const started = performance.now();
	const proc = Bun.spawn([...step.cmd], {
		cwd: process.cwd(),
		env: step.env ? { ...process.env, ...step.env } : process.env,
		stdout: 'pipe',
		stderr: 'pipe'
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited
	]);
	return {
		name: step.name,
		exitCode,
		elapsedMs: Math.round(performance.now() - started),
		stdout,
		stderr
	};
}

async function main(): Promise<void> {
	const started = performance.now();
	const results = await Promise.all(STEPS.map((step) => runStep(step)));
	const totalMs = Math.round(performance.now() - started);

	let failed = false;
	for (const result of results) {
		const status = result.exitCode === 0 ? 'PASS' : 'FAIL';
		console.log(`[${status}] ${result.name} (${result.elapsedMs}ms)`);
		if (result.exitCode === 0) continue;
		failed = true;
		if (result.stdout.trim().length > 0) process.stdout.write(result.stdout);
		if (result.stderr.trim().length > 0) process.stderr.write(result.stderr);
	}

	console.log(`ci:fast finished in ${totalMs}ms`);
	if (failed) process.exit(1);
}

void main();
