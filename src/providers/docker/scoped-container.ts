import { execFile } from 'node:child_process';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { threadIdentity } from '../../ports/thread-identity.ts';
import { serviceEnvironment } from '../process.ts';

const execute = promisify(execFile);
const marker = 'io.n8n.nod.workspace-template';
const threadLabel = 'io.n8n.nod.workspace-thread';

type Inspection = {
  Id: string;
  Image: string;
  Config: { Labels?: Record<string, string> };
  State: { Running: boolean };
  HostConfig: { Memory: number; NanoCpus: number; PidsLimit: number };
  Mounts: { Destination: string; Source: string; Type: string; Name?: string }[];
};

export function workspaceAlias(template: string, thread: string) {
  if (!/^nod-workspace(?:-[a-zA-Z0-9_-]+)?$/.test(template))
    throw new Error('Invalid workspace container.');
  return `${template}.thread.${threadIdentity(thread)}`;
}

export function createWorkspaceProvisioner(
  docker = async (args: string[]) =>
    (await execute('docker', args, { env: serviceEnvironment(), timeout: 45_000, windowsHide: true })).stdout.trim(),
) {
  let checkedAt = 0;
  let active: { alias: string; id: string } | undefined;
  const retired = new Set<string>();
  let tail: Promise<unknown> = Promise.resolve();
  async function inspect(name: string): Promise<Inspection | undefined> {
    try {
      return JSON.parse(await docker(['container', 'inspect', name]))[0];
    } catch (error) {
      if (/no such (object|container)/i.test(String((error as { stderr?: string }).stderr))) return undefined;
      throw error;
    }
  }
  const serialize = <T>(work: () => Promise<T>) => {
    const next = tail.then(work);
    tail = next.catch(() => {});
    return next;
  };
  return {
    ensure(template: string, thread: string) {
      const alias = workspaceAlias(template, thread);
      return serialize(async () => {
        if (retired.has(alias)) throw new Error('This conversation workspace has been retired.');
        if (active?.alias === alias) {
          if (Date.now() - checkedAt < 1000) return active.id;
          checkedAt = Date.now();
          const worker = await inspect(active.id);
          if (worker?.State.Running) return active.id;
          active = undefined;
        }
        const parent = await inspect(template);
        if (!parent?.State.Running) throw new Error('The workspace storage container is unavailable.');
        const name = `${template}.active`;
        const old = await inspect(name);
        if (old) {
          if (old.Config.Labels?.[marker] !== template)
            throw new Error('The workspace container name is already in use.');
          if (old.State.Running && old.Config.Labels[threadLabel] === thread &&
              old.Config.Labels['io.n8n.nod.workspace-parent'] === parent.Id) {
            active = { alias, id: old.Id };
            return old.Id;
          }
          const oldThread = old.Config.Labels[threadLabel];
          if (oldThread && oldThread !== thread) retired.add(workspaceAlias(template, oldThread));
          await docker(['rm', '--force', old.Id]);
        }
        active = undefined;
        const backing = parent.Mounts.find((m) => m.Destination === '/workspace');
        const home = parent.Mounts.find((m) => m.Destination === '/home/node');
        if (!backing || !posix.isAbsolute(backing.Source) || !['volume', 'bind'].includes(backing.Type))
          throw new Error('The workspace storage mount is unavailable.');
        await docker(['exec', '--user', 'node', '--workdir', '/var/tmp', parent.Id,
          '/usr/bin/python3', '-I', '-c',
          'import os,sys\np="/workspace/"+sys.argv[1]\ntry: os.mkdir(p,0o700)\nexcept FileExistsError: pass\nos.close(os.open(p,os.O_DIRECTORY|os.O_NOFOLLOW))',
          thread]);
        const mount = (type: string, source: string, destination: string) =>
          [`type=${type}`, `source=${source}`, `destination=${destination}`]
            .map((part) => /[",]/.test(part) ? '"' + part.replaceAll('"', '""') + '"' : part).join(',');
        const config = parent.HostConfig;
        const id = await docker(['run', '--detach', '--rm', '--pull', 'never', '--name', name,
          '--label', `${marker}=${template}`, '--label', `${threadLabel}=${thread}`,
          '--label', `io.n8n.nod.workspace-parent=${parent.Id}`,
          '--user', 'node', '--init', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
          '--network', `container:${parent.Id}`,
          ...(config.Memory > 0 ? ['--memory', String(config.Memory)] : []),
          ...(config.NanoCpus > 0 ? ['--cpus', String(config.NanoCpus / 1e9)] : []),
          ...(config.PidsLimit > 0 ? ['--pids-limit', String(config.PidsLimit)] : []),
          '--mount', mount('bind', posix.join(backing.Source, thread), `/workspace/${thread}`),
          ...(home ? ['--mount', mount(home.Type, home.Name || home.Source, '/home/node')] : []),
          '--entrypoint', '/usr/bin/sleep', parent.Image, 'infinity']);
        if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('The Docker workspace has no valid container ID.');
        checkedAt = Date.now();
        active = { alias, id };
        return id;
      });
    },
    close() {
      return serialize(async () => {
        const current = active;
        active = undefined;
        if (current && await inspect(current.id)) await docker(['rm', '--force', current.id]);
      });
    },
  };
}
