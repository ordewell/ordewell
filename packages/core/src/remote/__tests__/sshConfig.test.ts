import { describe, expect, it } from 'vitest';
import { parseSshConfigHosts, readSshConfigHosts } from '../sshConfig';

describe('parseSshConfigHosts', () => {
  it('lists each Host alias once, in file order, and skips patterns', () => {
    const text = [
      '# a comment',
      'Host devbox',
      '  HostName 10.0.0.5',
      '  User me',
      'Host *.internal  build-1 !bad',
      'Host *',
      '  ServerAliveInterval 30',
      'host   laptop devbox',
      'Match host foo',
      'Host="quoted"',
      'Host gpu?',
    ].join('\n');
    expect(parseSshConfigHosts(text).hosts).toEqual(['devbox', 'build-1', 'laptop', 'quoted']);
  });

  it('reports the Include lines it saw, so a reader can follow them', () => {
    const text = 'Include ~/.orbstack/ssh/config config.d/*\nHost a\n';
    expect(parseSshConfigHosts(text)).toEqual({ hosts: ['a'], includes: ['~/.orbstack/ssh/config', 'config.d/*'] });
  });

  // ssh reads a word that starts with # as a comment to the end of the line; one inside quotes is part of the value.
  it('offers no word of a comment at the end of a line', () => {
    const text = 'Host devbox # the work box\nHost "a#b" c#d\nInclude config.d/* # more hosts\n';
    expect(parseSshConfigHosts(text)).toEqual({ hosts: ['devbox', 'a#b', 'c#d'], includes: ['config.d/*'] });
  });
});

describe('readSshConfigHosts', () => {
  const home = '/home/me';
  const tree: Record<string, string> = {
    [`${home}/.ssh/config`]: 'Include config.d/*\nInclude ~/.orbstack/ssh/config\nHost main\n',
    [`${home}/.ssh/config.d/a.conf`]: 'Host alpha\n',
    [`${home}/.ssh/config.d/b.conf`]: 'Host beta main\nInclude ~/.ssh/config\n',
    [`${home}/.orbstack/ssh/config`]: 'Host orb\n',
  };
  const files = {
    home,
    readFile: (path: string): string => {
      const text = tree[path.replace(/\\/g, '/')];
      if (text === undefined) throw new Error('ENOENT');
      return text;
    },
    listDir: (path: string): string[] => (path.replace(/\\/g, '/') === `${home}/.ssh/config.d` ? ['b.conf', 'a.conf', 'notes.txt'] : []),
  };

  it('follows Include lines relative to ~/.ssh and through ~, once each', () => {
    expect(readSshConfigHosts(files)).toEqual(['main', 'alpha', 'beta', 'orb']);
  });

  it('offers nothing when there is no config', () => {
    expect(readSshConfigHosts({ ...files, readFile: () => { throw new Error('ENOENT'); } })).toEqual([]);
  });
});
