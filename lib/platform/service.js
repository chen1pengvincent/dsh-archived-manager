/**
 * Read an optional host service without letting a missing fiber or provider
 * escape into the caller. Host adapters deliberately remain fail-soft here;
 * each caller still decides whether an absent service needs a fallback or an
 * operation-specific error.
 */
export function service(ctx, name) {
  try { return ctx.get(name); }
  catch { return undefined; }
}
