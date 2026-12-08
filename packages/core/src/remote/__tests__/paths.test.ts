import { describe, expect, it } from 'vitest';
import { isWindowsPath, onMachine, remoteBasename, remoteJoin, remoteParent } from '../paths';

describe('a path on another machine', () => {
  it.each(['C:\\Users\\me', 'c:/Users/me', 'D:\\', 'C:', '\\\\nas\\share\\app'])('%j is a Windows path', (path) => {
    expect(isWindowsPath(path)).toBe(true);
  });

  it.each(['/home/me', '/', '~', '~/app', 'app', '/srv/c:/odd', '/home/me/a\\b'])('%j is not', (path) => {
    expect(isWindowsPath(path)).toBe(false);
  });

  it.each([
    ['C:\\Users\\me\\app', 'app'],
    ['C:\\Users\\me\\app\\', 'app'],
    ['c:/Users/me/My App', 'My App'],
    ['D:\\', 'D:\\'],
    ['/srv/app', 'app'],
    ['/srv/app/', 'app'],
    ['/', '/'],
    // A backslash is a character of a POSIX name, not a separator.
    ['/srv/a\\b', 'a\\b'],
  ])('the folder name of %j is %j', (path, name) => {
    expect(remoteBasename(path)).toBe(name);
  });

  it.each([
    ['C:\\Users\\me', 'C:\\Users'],
    ['C:\\Users', 'C:\\'],
    ['c:/Users/me/', 'c:\\Users'],
    ['\\\\nas\\share\\app', '\\\\nas\\share'],
    ['/home/me', '/home'],
    ['/home', '/'],
  ])('the folder above %j is %j', (path, parent) => {
    expect(remoteParent(path)).toBe(parent);
  });

  it.each(['/', 'C:\\', 'C:', '\\\\nas\\share'])('nothing is above %j', (path) => {
    expect(remoteParent(path)).toBeUndefined();
  });

  it.each([
    ['C:\\', 'Users', 'C:\\Users'],
    ['C:\\Users', 'me', 'C:\\Users\\me'],
    ['C:\\p', 'packages/core', 'C:\\p\\packages\\core'],
    ['C:\\p', '.', 'C:\\p'],
    ['/', 'srv', '/srv'],
    ['/srv', 'app', '/srv/app'],
    ['/srv/', '.', '/srv'],
  ])('%j joined with %j is %j', (base, name, joined) => {
    expect(remoteJoin(base, name)).toBe(joined);
  });

  it('names the machine, and says a Windows one is a preview', () => {
    expect(onMachine('devbox', '/srv/app')).toBe('On devbox');
    expect(onMachine('devbox', 'C:\\code\\app')).toBe('On devbox (preview)');
    expect(onMachine('devbox')).toBe('On devbox');
  });
});
