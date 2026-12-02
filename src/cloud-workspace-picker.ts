import { posix } from 'node:path';
import type { Context } from './handoff/harness.js';
import { ignoredPath, portableName } from './sync/paths.js';

const ROOT = '/网盘';

function relativeFolder(path: unknown): string {
  if (path === ROOT) return '.';
  if (typeof path === 'string' && path.startsWith(ROOT + '/')) {
    const relative = path.slice(ROOT.length + 1);
    if (!ignoredPath(relative) && relative.split('/').every(portableName)) return relative;
  }
  throw new Error('请选择网盘内的文件夹');
}

interface DriveFolders {
  list(folder: string, signal: AbortSignal): Promise<string[]>;
  mkdir(folder: string, name: string): Promise<void>;
  resolve(folder: string): Promise<string>;
}

/** Restrict the native Web workspace RPCs, including callers that type a directory directly. */
export function mountCloudWorkspacePicker(ctx: Context, isCloud: () => Promise<boolean>, drive: () => DriveFolders) {
  type Method = (this: any, ...args: any[]) => any;
  function intercept(service: string, methods: Record<string, (original: Method, ...args: any[]) => unknown>) {
    ctx.inject?.([service], scope => scope.effect(() => {
      const controller = scope.get!(service);
      const descriptors = new Map<string, PropertyDescriptor | undefined>();
      for (const [key, handle] of Object.entries(methods)) {
        const original = controller[key];
        descriptors.set(key, Object.getOwnPropertyDescriptor(controller, key));
        Object.defineProperty(controller, key, { configurable: true, writable: true, value: async function(this: unknown, ...args: any[]) {
          return await isCloud() ? handle(original.bind(this), ...args) : original.apply(this, args);
        } });
      }
      return () => {
        for (const [key, descriptor] of descriptors) {
          if (descriptor) Object.defineProperty(controller, key, descriptor);
          else Reflect.deleteProperty(controller, key);
        }
      };
    }));
  }
  intercept('directoryPickerController', {
    async list(_, path, signal) {
      const folder = relativeFolder(path ?? ROOT);
      const current = folder === '.' ? ROOT : ROOT + '/' + folder;
      const crumbs = [{ name: '网盘', path: ROOT, hidden: false }];
      if (folder !== '.') for (const name of folder.split('/')) {
        crumbs.push({ name, path: crumbs.at(-1)!.path + '/' + name, hidden: name.startsWith('.') });
      }
      const children = await drive().list(folder, signal);
      return { path: current, home: '/', crumbs, truncated: false, entries: children.map(name =>
        ({ name, path: posix.join(current, name), hidden: name.startsWith('.') })) };
    },
    async createDirectory(_, path, name) {
      const folder = relativeFolder(path);
      if (typeof name !== 'string' || !portableName(name) || ignoredPath(name)) throw new Error('文件夹名称不可用');
      await drive().mkdir(folder, name);
      return path + '/' + name;
    },
  });
  intercept('workspaceController', {
    async create(original, request) {
      const path = await drive().resolve(relativeFolder(request?.path));
      return original({ ...request, path });
    },
  });
}
