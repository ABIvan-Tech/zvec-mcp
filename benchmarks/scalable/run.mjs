import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [track, ...args] = process.argv.slice(2);
const tracks = ['vector', 'semantic', 'stdio'];
if (!tracks.includes(track)) {
    console.error('Usage: node benchmarks/scalable/run.mjs <vector|semantic|stdio> [track options]');
    process.exitCode = track === '--help' ? 0 : 1;
} else {
    const script = fileURLToPath(new URL(`./${track}.mjs`, import.meta.url));
    const child = spawn(process.execPath, [script, ...args], { stdio: 'inherit' });
    const forward = signal => child.kill(signal);
    process.on('SIGINT', forward);
    process.on('SIGTERM', forward);
    child.once('error', error => console.error(error.message));
    child.once('close', (code, signal) => {
        process.removeListener('SIGINT', forward);
        process.removeListener('SIGTERM', forward);
        process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1);
    });
}
