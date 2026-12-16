import { runDeviceServerCli } from '../src/lib/features/device-server/index.server';

runDeviceServerCli(Bun.argv.slice(2));
