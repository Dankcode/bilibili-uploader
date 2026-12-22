// Starts the fake Studio in its own process for tests that spawn other processes: prints its URL.
import { startFakeStudio } from './fake-studio.mjs';
const config = JSON.parse(process.argv[2]);
const studio = await startFakeStudio(config);
process.stdout.write(`${studio.url}\n`);
process.stdin.on('data', (chunk) => { const command = JSON.parse(chunk); if (command.failSave !== undefined) studio.state.failSave = command.failSave; process.stdout.write(`${JSON.stringify(studio.state)}\n`); });
