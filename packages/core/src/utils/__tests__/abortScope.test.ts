import { describe, expect, it } from 'vitest';
import { abortScope } from '../abortScope';

describe('abortScope', () => {
  it('starts not aborted with no caller signal and aborts when aborted directly', () => {
    const scope = abortScope();
    expect(scope.signal.aborted).toBe(false);
    scope.abort();
    expect(scope.signal.aborted).toBe(true);
  });

  it('is aborted at once when the caller signal is already aborted', () => {
    const caller = new AbortController();
    caller.abort();
    const scope = abortScope(caller.signal);
    expect(scope.signal.aborted).toBe(true);
  });

  it('aborts when the caller aborts its signal later', () => {
    const caller = new AbortController();
    const scope = abortScope(caller.signal);
    expect(scope.signal.aborted).toBe(false);
    caller.abort();
    expect(scope.signal.aborted).toBe(true);
  });

  it('does not abort the caller signal when the scope itself aborts', () => {
    const caller = new AbortController();
    const scope = abortScope(caller.signal);
    scope.abort();
    expect(caller.signal.aborted).toBe(false);
  });

  it('aborts every scope bound to one caller signal when it aborts', () => {
    const caller = new AbortController();
    const first = abortScope(caller.signal);
    const second = abortScope(caller.signal);
    caller.abort();
    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(true);
  });

  it('does not affect a later scope made from a fresh signal', () => {
    const firstCaller = new AbortController();
    const first = abortScope(firstCaller.signal);
    first.abort();

    const freshCaller = new AbortController();
    const later = abortScope(freshCaller.signal);
    firstCaller.abort();
    expect(later.signal.aborted).toBe(false);
  });
});
