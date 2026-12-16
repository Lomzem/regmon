import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkFeatureBoundaries } from './feature-boundaries';

const tempDirs: string[] = [];

function createFixtureWorkspace(files: Record<string, string>): string {
	const root = mkdtempSync(join(tmpdir(), 'regmon-boundaries-'));
	tempDirs.push(root);

	const defaults: Record<string, string> = {
		'src/lib/contracts/register-values.ts': 'export const REGISTER_COUNT = 256;\n',
		'src/lib/components/ui/button/index.ts': 'export const Button = {};\n',
		'src/lib/features/device-session/index.ts': "export { session } from './session';\n",
		'src/lib/features/device-session/session.ts':
			"import { REGISTER_COUNT } from '$lib/contracts/register-values';\nexport const session = REGISTER_COUNT;\n",
		'src/lib/features/register-map/index.ts': "export { map } from './map';\n",
		'src/lib/features/register-map/map.ts': 'export const map = 1;\n',
		'src/lib/features/monitor/index.ts': "export { Monitor } from './Monitor';\n",
		'src/lib/features/monitor/Monitor.ts':
			"import { session } from '$lib/features/device-session';\nimport { map } from '$lib/features/register-map';\nexport const Monitor = { session, map };\n",
		'src/lib/features/device-server/index.server.ts': 'export function runDeviceServerCli() {}\n',
		'src/routes/+page.svelte':
			'<script lang="ts">\nimport { Monitor } from \'$lib/features/monitor\';\nvoid Monitor;\n</script>\n',
		'server/main.ts':
			"import { runDeviceServerCli } from '../src/lib/features/device-server/index.server';\nrunDeviceServerCli();\n"
	};

	const merged = { ...defaults, ...files };
	for (const [relPath, content] of Object.entries(merged)) {
		const fullPath = join(root, relPath);
		mkdirSync(dirname(fullPath), { recursive: true });
		writeFileSync(fullPath, content, 'utf8');
	}
	return root;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe('feature-boundaries', () => {
	it('passes on a valid DAG workspace', () => {
		const root = createFixtureWorkspace({});
		expect(checkFeatureBoundaries(root)).toEqual([]);
	});

	it('rejects private cross-feature imports and disallowed DAG edges', () => {
		const privateImportRoot = createFixtureWorkspace({
			'src/lib/features/monitor/Monitor.ts':
				"import { session } from '$lib/features/device-session/session';\nexport const Monitor = session;\n"
		});
		expect(checkFeatureBoundaries(privateImportRoot).join('\n')).toContain(
			'must target public entry'
		);

		const disallowedEdgeRoot = createFixtureWorkspace({
			'src/lib/features/device-session/session.ts':
				"import { map } from '$lib/features/register-map';\nexport const session = map;\n"
		});
		expect(checkFeatureBoundaries(disallowedEdgeRoot).join('\n')).toContain(
			'cannot import feature "register-map"'
		);
	});

	it('rejects self-barrel, contracts-to-feature, and route-to-non-monitor imports', () => {
		const selfBarrelRoot = createFixtureWorkspace({
			'src/lib/features/monitor/Monitor.ts':
				"import { Monitor as Self } from './index';\nexport const Monitor = Self;\n"
		});
		expect(checkFeatureBoundaries(selfBarrelRoot).join('\n')).toContain('Self-barrel import');

		const contractsRoot = createFixtureWorkspace({
			'src/lib/contracts/register-values.ts':
				"import { map } from '$lib/features/register-map';\nexport const REGISTER_COUNT = map;\n"
		});
		expect(checkFeatureBoundaries(contractsRoot).join('\n')).toContain(
			'contracts cannot import feature'
		);

		const routeRoot = createFixtureWorkspace({
			'src/routes/+page.svelte':
				'<script lang="ts">\nimport { session } from \'$lib/features/device-session\';\nvoid session;\n</script>\n'
		});
		expect(checkFeatureBoundaries(routeRoot).join('\n')).toContain(
			'Routes may only import monitor public entry'
		);
	});

	it('rejects browser-to-server imports, non-literal dynamic imports, and unresolved local imports', () => {
		const browserToNodeRoot = createFixtureWorkspace({
			'src/lib/features/monitor/Monitor.ts':
				"import { readFileSync } from 'node:fs';\nexport const Monitor = readFileSync;\n"
		});
		expect(checkFeatureBoundaries(browserToNodeRoot).join('\n')).toContain(
			'Browser code cannot import server runtime'
		);

		const browserToServerRoot = createFixtureWorkspace({
			'src/lib/features/monitor/Monitor.ts':
				"import { runDeviceServerCli } from '$lib/features/device-server/index.server';\nexport const Monitor = runDeviceServerCli;\n"
		});
		expect(checkFeatureBoundaries(browserToServerRoot).join('\n')).toContain(
			'Browser code cannot import server module'
		);

		const dynamicRoot = createFixtureWorkspace({
			'src/lib/features/monitor/Monitor.ts':
				'export function load(p: string) { return import(p); }\nexport const Monitor = load;\n'
		});
		expect(checkFeatureBoundaries(dynamicRoot).join('\n')).toContain(
			'Non-literal dynamic import()'
		);

		const unresolvedRoot = createFixtureWorkspace({
			'src/lib/features/monitor/Monitor.ts':
				"import { missing } from './does-not-exist';\nexport const Monitor = missing;\n"
		});
		expect(checkFeatureBoundaries(unresolvedRoot).join('\n')).toContain('Unresolved local import');
	});

	it('rejects undeclared feature directories and legacy paths', () => {
		const undeclaredRoot = createFixtureWorkspace({
			'src/lib/features/rogue/index.ts': 'export const rogue = 1;\n'
		});
		expect(checkFeatureBoundaries(undeclaredRoot).join('\n')).toContain(
			'Undeclared feature directory: src/lib/features/rogue'
		);

		const legacyBridgeRoot = createFixtureWorkspace({
			'src/lib/features/bridge-service/index.server.ts': 'export const legacy = 1;\n'
		});
		expect(checkFeatureBoundaries(legacyBridgeRoot).join('\n')).toContain(
			'Forbidden legacy path present: src/lib/features/bridge-service'
		);

		const legacyRoot = createFixtureWorkspace({
			'src/lib/rdl/parser.ts': 'export const legacy = 1;\n'
		});
		expect(checkFeatureBoundaries(legacyRoot).join('\n')).toContain(
			'Forbidden legacy path present: src/lib/rdl'
		);
	});

	it('rejects shared-lib relay/utils leaks, bare Node builtins, and inline Svelte template imports', () => {
		const relayRoot = createFixtureWorkspace({
			'src/lib/relay.ts':
				"export { runDeviceServerCli } from '$lib/features/device-server/index.server';\n"
		});
		expect(checkFeatureBoundaries(relayRoot).join('\n')).toContain(
			'Browser code cannot import server module'
		);

		const utilsNodeFsRoot = createFixtureWorkspace({
			'src/lib/utils.ts':
				"import { readFileSync } from 'node:fs';\nexport const r = readFileSync;\n"
		});
		expect(checkFeatureBoundaries(utilsNodeFsRoot).join('\n')).toContain(
			'Browser code cannot import server runtime'
		);

		const utilsBareFsRoot = createFixtureWorkspace({
			'src/lib/utils.ts': "import fs from 'fs';\nexport const r = fs;\n"
		});
		expect(checkFeatureBoundaries(utilsBareFsRoot).join('\n')).toContain(
			'Browser code cannot import server runtime'
		);

		const utilsPrivateFeatureRoot = createFixtureWorkspace({
			'src/lib/utils.ts':
				"import { session } from '$lib/features/device-session/session';\nexport const s = session;\n"
		});
		expect(checkFeatureBoundaries(utilsPrivateFeatureRoot).join('\n')).toContain(
			'Non-feature module cannot import feature "device-session"'
		);

		const templateLiteralImportRoot = createFixtureWorkspace({
			'src/routes/+page.svelte':
				'<script lang="ts">import { Monitor } from \'$lib/features/monitor\'; void Monitor;</script><button onclick={() => import("fs")}>go</button>\n'
		});
		expect(checkFeatureBoundaries(templateLiteralImportRoot).join('\n')).toContain(
			'Browser code cannot import server runtime "fs"'
		);

		const templateDynamicImportRoot = createFixtureWorkspace({
			'src/routes/+page.svelte':
				'<script lang="ts">import { Monitor } from \'$lib/features/monitor\'; void Monitor; const target = "./x";</script><button onclick={() => import(target)}>go</button>\n'
		});
		expect(checkFeatureBoundaries(templateDynamicImportRoot).join('\n')).toContain(
			'Non-literal dynamic import()'
		);

		const bareTlsRoot = createFixtureWorkspace({
			'src/lib/utils.ts': "import tls from 'tls';\nexport const t = tls;\n"
		});
		expect(checkFeatureBoundaries(bareTlsRoot).join('\n')).toContain(
			'Browser code cannot import server runtime "tls"'
		);

		const bareZlibRoot = createFixtureWorkspace({
			'src/lib/utils.ts': "import { gzipSync } from 'zlib';\nexport const z = gzipSync;\n"
		});
		expect(checkFeatureBoundaries(bareZlibRoot).join('\n')).toContain(
			'Browser code cannot import server runtime "zlib"'
		);

		const leadingSlashPrivateRoot = createFixtureWorkspace({
			'src/lib/features/monitor/Monitor.ts':
				"import { session } from '/src/lib/features/device-session/session';\nexport const Monitor = session;\n"
		});
		expect(checkFeatureBoundaries(leadingSlashPrivateRoot).join('\n')).toContain(
			'must target public entry'
		);
	});
});
