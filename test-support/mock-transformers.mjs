import { registerHooks } from 'node:module';

// Keep stdio integration tests offline while exercising real Zvec storage.
const mockModule = 'data:text/javascript,' + encodeURIComponent(`
    export const env = {};
    export async function pipeline() {
        return async () => ({ data: new Float32Array(384).fill(1 / Math.sqrt(384)) });
    }
`);
registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === '@huggingface/transformers') {
            return { url: mockModule, shortCircuit: true };
        }
        return nextResolve(specifier, context);
    }
});
