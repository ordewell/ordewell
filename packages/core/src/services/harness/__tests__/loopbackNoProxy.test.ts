import { describe, expect, it } from 'vitest';
import { loopbackNoProxy } from '../loopbackNoProxy';

const SERVER = 'http://127.0.0.1:41234/mcp';

describe('loopbackNoProxy', () => {
  it('adds loopback to the spelling Windows already has, in one variable, keeping the user\'s entries', () => {
    expect(loopbackNoProxy(SERVER, { ALL_PROXY: 'socks5://proxy:1080', No_Proxy: 'corp.example' }, 'win32')).toEqual({ No_Proxy: 'corp.example,127.0.0.1,localhost' });
    expect(loopbackNoProxy(SERVER, { https_proxy: 'http://proxy:3128' }, 'win32')).toEqual({ NO_PROXY: '127.0.0.1,localhost' });
  });

  it('gives each POSIX spelling loopback, each from its own entries, else the other\'s', () => {
    expect(loopbackNoProxy(SERVER, { all_proxy: 'socks5://proxy:1080', no_proxy: 'a.example', NO_PROXY: 'B.example,LOCALHOST' }, 'linux'))
      .toEqual({ NO_PROXY: 'B.example,LOCALHOST,127.0.0.1', no_proxy: 'a.example,127.0.0.1,localhost' });
    expect(loopbackNoProxy(SERVER, { HTTP_PROXY: 'http://proxy:3128', no_proxy: 'a.example' }, 'darwin'))
      .toEqual({ NO_PROXY: 'a.example,127.0.0.1,localhost', no_proxy: 'a.example,127.0.0.1,localhost' });
  });

  it('leaves a NO_PROXY that already bypasses everything as it is', () => {
    expect(loopbackNoProxy(SERVER, { HTTP_PROXY: 'http://proxy:3128', NO_PROXY: '*' }, 'linux')).toEqual({ NO_PROXY: '*', no_proxy: '*' });
  });

  it('asks for nothing with no proxy set, or for a server not on loopback', () => {
    expect(loopbackNoProxy(SERVER, { NO_PROXY: 'corp.example', HTTP_PROXY: '' }, 'linux')).toEqual({});
    expect(loopbackNoProxy('https://mcp.example/mcp', { HTTP_PROXY: 'http://proxy:3128' }, 'linux')).toEqual({});
  });

  it('names an IPv6 loopback server bare', () => {
    expect(loopbackNoProxy('http://[::1]:41234/mcp', { HTTP_PROXY: 'http://proxy:3128' }, 'win32')).toEqual({ NO_PROXY: '::1,localhost' });
  });
});
