import http from 'http';
import { DAEMON_CONTRACT, type Ssh, type SshForward, type SshRun } from '@ordewell/core';

/**
 * The system's `ssh` as a test fills it: the remote's scripts are answered in
 * their own words, and a forward is a real loopback server standing for the
 * daemon there, which admits only its token and its own port in `Host`.
 */
export interface FakeRemote extends Ssh {
  scripts: string[];
  /** What was to read each script. */
  commands: Array<readonly string[] | undefined>;
  /** The forwards opened, oldest first. */
  forwards: Array<{ localPort: number; closed: boolean; drop(stderr?: string): void }>;
  /** What `ssh` does next: replace any of these to fail a step. */
  answers: {
    connect: Partial<SshRun>;
    folder(script: string): Partial<SshRun>;
    contract: number;
    version: string;
    /** What the install or update command prints there, and how it ends; it may change `connect` for the connect after it. */
    install(script: string): Partial<SshRun>;
    /** The machine has no `sh`: only its PowerShell answers. */
    windows?: boolean;
  };
  dispose(): void;
}

export const REMOTE_TOKEN = 'remote-token';

export function fakeRemote(folder = '/home/ada/app'): FakeRemote {
  const servers = new Set<http.Server>();
  const scripts: string[] = [];
  const commands: FakeRemote['commands'] = [];
  const forwards: FakeRemote['forwards'] = [];
  const answers: FakeRemote['answers'] = {
    connect: { stdout: `ordewell-remote home /home/ada\nordewell-remote version 0.15.11\nordewell-remote token ${REMOTE_TOKEN}\n` },
    folder: () => ({ stdout: `ordewell-remote folder ${folder}\n` }),
    contract: DAEMON_CONTRACT,
    version: '0.15.11',
    install: () => ({ stdout: 'ordewell-remote status 0\n' }),
  };
  const stop = (server: http.Server): void => {
    servers.delete(server);
    server.closeAllConnections();
    server.close();
  };
  return {
    scripts,
    commands,
    forwards,
    answers,
    run: async (_target, script, options) => {
      scripts.push(script);
      commands.push(options?.command);
      if (answers.windows && options?.command?.[0] === 'sh') return { code: 1, stdout: '', stderr: "'sh' is not recognized" };
      const installing = script.includes('install.sh') || script.includes('ordewell update') || script.includes('npm install -g ordewell');
      const run = script.includes('web --daemon') ? answers.connect : installing ? answers.install(script) : answers.folder(script);
      const answered = { code: 0, stdout: '', stderr: '', ...run };
      if (installing) options?.onOutput?.(answered.stdout);
      return answered;
    },
    forward: (_target, localPort, remotePort): SshForward => {
      let end: (run: SshRun) => void = () => {};
      const exited = new Promise<SshRun>((resolve) => { end = resolve; });
      const server = http.createServer((req, res) => {
        if (req.headers.host !== `127.0.0.1:${remotePort}` || req.headers.authorization !== `Bearer ${REMOTE_TOKEN}`) {
          res.statusCode = 403;
          res.end('forbidden');
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ pid: 1, version: answers.version, contract: answers.contract }));
      });
      servers.add(server);
      server.listen(localPort, '127.0.0.1');
      const record = {
        localPort,
        closed: false,
        drop: (stderr = 'Connection to box closed by remote host.') => {
          stop(server);
          end({ code: 255, stdout: '', stderr });
        },
      };
      forwards.push(record);
      return {
        exited,
        close: () => {
          record.closed = true;
          stop(server);
          end({ code: null, stdout: '', stderr: '' });
        },
      };
    },
    dispose: () => { for (const server of [...servers]) stop(server); },
  };
}
