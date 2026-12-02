// Module resolution hook for the tests: see use-test-config.mjs.
const FIXTURE = new URL('./fixtures/my-config.mjs', import.meta.url).href;

export function resolve(specifier, context, next) {
  if (/(^|\/)private\/my-config\.mjs$/.test(specifier)) return { url: FIXTURE, shortCircuit: true };
  return next(specifier, context);
}
