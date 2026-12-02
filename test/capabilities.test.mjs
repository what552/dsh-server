import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from './bundle.mjs';

const { compareVersions, discoverCapabilities, upgradeMessage } = await build('src/capabilities.ts');
const server = 'https://sync.example.test';
const manifest = {
  remoteExecutionWindowSeconds:21600, name: 'Test Server', version: '1.0.0', minPluginVersion: '1.0.0-alpha.2',
  features: { sync:true, asr:false, futureThing:true }, loginMethods:['password', 'futureLogin'],
};

test('capability discovery uses no credentials and omits unavailable and unknown features', async t => {
  t.mock.method(globalThis,'fetch',async (url, options) => {
    assert.equal(url, server + '/api/v1/capabilities');
    assert.equal(options.credentials,'omit');
    assert.equal(options.redirect,'error');
    assert.equal(options.headers, undefined);
    return Response.json(manifest);
  });
  const result = await discoverCapabilities(server);
  assert.equal(result.remoteExecutionWindowSeconds,21600);
  assert.equal(result.name,'Test Server');
  assert.equal(result.features.sync,true);
  assert.equal(result.features.asr,false);
  assert.equal(result.features.remoteControl,false);
  assert.equal(result.features.futureThing,undefined);
  assert.deepEqual(result.loginMethods,['password']);
  assert.match(upgradeMessage(result,'1.0.0-alpha.1'),/1.0.0-alpha.2.*升级/);
  assert.equal(upgradeMessage(result,'1.0.0-alpha.2+build.1'),undefined);
});

test('semver orders prereleases numerically and treats the release as newer', () => {
  assert.equal(compareVersions('1.0.0','1.0.0-rc.1'),1);
  assert.equal(compareVersions('1.0.0-rc.10','1.0.0-rc.2'),1);
  assert.equal(compareVersions('1.0.0-rc.2','1.1.0-alpha'),-1);
  assert.throws(()=>compareVersions('1.0.0-alpha.01','1.0.0'),/格式/);
});

test('legacy servers preserve pairing while malformed manifests and service outages fail closed', async t => {
  let response;
  t.mock.method(globalThis,'fetch',async ()=>response);
  response = Response.json({}, {status:404});
  assert.equal((await discoverCapabilities(server)).features.sync,true);
  response = Response.json({...manifest,features:{sync:'true'}});
  await assert.rejects(discoverCapabilities(server),/格式/);
  response = Response.json({}, {status:503});
  await assert.rejects(discoverCapabilities(server),/503/);
});
