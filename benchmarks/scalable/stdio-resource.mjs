// Loaded only in the benchmark server process. SIGKILL cannot run exit hooks.
import fs from 'node:fs';

process.on('exit', () => {
    if (!process.env.ZVEC_BENCHMARK_RESOURCE_FILE) return;
    try {
        fs.writeFileSync(process.env.ZVEC_BENCHMARK_RESOURCE_FILE, JSON.stringify(process.resourceUsage()));
    } catch (error) {
        process.stderr.write(`Benchmark resource capture failed: ${error.message}\n`);
    }
});
