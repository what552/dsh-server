import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from './bundle.mjs';

const { mountCloudWorkspacePicker } = await build('src/cloud-workspace-picker.ts');

test('workspace picker uses drive-relative paths for cloud, native paths for local, and restores controllers on unload', async () => {
  let cloud = true;
  const calls = [];
  const cleanups = [];
  const native = { async list(path) { return { path, native: true }; }, async createDirectory() { throw Error('unexpected native mkdir'); } };
  const services = { directoryPickerController: Object.create(native), workspaceController: {
    create({path}) { return { path }; },
  } };
  const scope = { get: name => services[name], effect: setup => cleanups.push(setup()), inject: (_, callback) => callback(scope) };
  const drive = { async list(folder) { calls.push(folder); return ['合同 归档']; },
    async mkdir(folder, name) { calls.push([folder, name]); }, async resolve(folder) { return '/paired/' + folder; } };
  mountCloudWorkspacePicker(scope, async () => cloud, () => drive);
  const picker = services.directoryPickerController;
  const open = path => services.workspaceController.create({ path });
  assert.deepEqual((await picker.list()).entries, [{ name:'合同 归档', path:'/网盘/合同 归档', hidden:false }]);
  const listing = await picker.list('/网盘/项目');
  assert.deepEqual(listing.crumbs.map(crumb => crumb.name), ['网盘', '项目']);
  assert.equal(await picker.createDirectory('/网盘/项目', '合同 归档'), '/网盘/项目/合同 归档');
  assert.deepEqual(await open('/网盘/项目'), { path:'/paired/项目' });
  for (const path of ['/其他目录', '/网盘副本', '/网盘/../其他目录', '/网盘/.company-os-sync']) {
    await assert.rejects(picker.list(path), /网盘/);
    await assert.rejects(open(path), /网盘/);
    await assert.rejects(picker.createDirectory(path, '合同'), /网盘/);
  }
  await assert.rejects(picker.createDirectory('/网盘', '上层/项目'), /名称/);
  assert.deepEqual(calls, ['.', '项目', ['项目', '合同 归档']]);
  cloud = false;
  assert.deepEqual(await picker.list('/本地项目'), { path:'/本地项目', native:true });
  assert.deepEqual(await open('/本地项目'), { path:'/本地项目' });
  cleanups.reverse().forEach(dispose => dispose());
  assert.equal(picker.list, native.list);
});
