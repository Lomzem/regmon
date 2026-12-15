import { Effect, Either } from 'effect';
import { parseBridgeCliArgs, startBridgeServer } from './ogreg-bridge-server';

const USAGE = `Usage: bun run bridge -- --host <frame-host> --slot <1-20> [options]

Options:
  --host <host>           OGP frame hostname or IP (required)
  --slot <1-20>           OGP frame slot number (required)
  --port <1-65535>        OGP frame TCP port (default: 5253)
  --timeout <duration>    ogreg collection timeout, e.g. 2s or 500ms (default: 2s)
  --no-force              Pass --no-force to ogreg
  --listen-port <port>    Localhost WebSocket port, 0 for ephemeral (default: 8765)
  --token <secret>        Require ?token=<secret> on WebSocket connections
  --allow-origin <origin> Additional allowed Origin header (repeatable)
  --ogreg-bin <path>      Path to ogreg executable (default: ogreg)
  --deadline-ms <ms>      Subprocess kill deadline in milliseconds (default: 10000)
  -h, --help              Show this help message`;

function main(): void {
	const argv = process.argv.slice(2);
	if (argv.includes('--help') || argv.includes('-h')) {
		console.log(USAGE);
		return;
	}

	const parsed = Effect.runSync(Effect.either(parseBridgeCliArgs(argv)));
	if (Either.isLeft(parsed)) {
		console.error(`Error: ${parsed.left.message}\n\n${USAGE}`);
		process.exit(1);
	}

	const handle = startBridgeServer(parsed.right);
	console.log(`READY ${handle.url}`);

	const shutdown = () => {
		handle.stop();
		process.exit(0);
	};
	process.on('SIGINT', shutdown);
	process.on('SIGTERM', shutdown);
}

main();
