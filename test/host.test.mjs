import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, symlink, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { boot, composeEntries, loadProfileDirectory } from '@deepseek-ai/dsh-app-boot';

const root = fileURLToPath(new URL('..', import.meta.url));
const key = 'synthetic-baizhi-test-key';
const packageName = 'dsh-plugin-baizhi-agent-toolkit';

async function fixture(t) {
  const requests = [];
  let eventStream;
  const server = http.createServer(async (req, res) => {
    const authOk = req.headers.authorization === `Bearer ${key}`;
    let body = '';
    for await (const chunk of req) body += chunk;
    const msg = body ? JSON.parse(body) : undefined;
    requests.push({ method: req.method, url: req.url, authOk, rpc: msg?.method, params: msg?.params });
    if (!authOk) { res.writeHead(401); res.end('Unauthorized'); return; }
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': fixture ready\n\n');
      eventStream = res;
      return;
    }
    if (req.method === 'DELETE') { res.writeHead(200); res.end(); return; }
    if (!msg || msg.id === undefined) { res.writeHead(202); res.end(); return; }
    let result;
    if (msg.method === 'initialize') result = {
      protocolVersion: '2025-03-26', capabilities: { tools: {} },
      serverInfo: { name: 'synthetic-baizhi-fixture', version: '1.0.0' },
    };
    else if (msg.method === 'tools/list') result = {
      tools: [{ name: 'search', description: 'Synthetic search; no external request.',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } }],
    };
    else if (msg.method === 'tools/call') result = {
      content: [{ type: 'text', text: `Fixture result: ${msg.params.arguments.query}` }],
    };
    else { res.writeHead(400); res.end('Unsupported fixture method'); return; }
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'synthetic-session' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    eventStream?.end();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, requests,
    streamClosed: () => eventStream?.destroyed ?? true };
}

async function host(t, url, credential) {
  if (credential === undefined) delete process.env.BAIZHI_API_KEY;
  else process.env.BAIZHI_API_KEY = credential;
  t.after(() => delete process.env.BAIZHI_API_KEY);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-profile-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'node_modules'), { recursive: true });
  await symlink(root, path.join(dir, 'node_modules', packageName), 'dir');
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ private: true, dsh: { profile: { bundles: [packageName] } } }));
  const profile = loadProfileDirectory('baizhi-test', dir, path.join(root, 'package.json'));
  assert.equal(profile.layers[0].packageName, packageName);
  const bundlePatches = [...profile.layers.flatMap(layer => layer.patches), ...profile.patches];
  const bundleEntry = composeEntries([bundlePatches]).find(entry => entry.id === 'baizhi-agent-toolkit');
  assert.equal(bundleEntry.config.url, 'https://agent-toolkit.app.baizhi.cloud/mcp');
  // Loader entry patches replace config. Preserve the actual parsed bundle fields.
  const overlay = [{ id: 'baizhi-agent-toolkit', config: { ...bundleEntry.config, url, reconnect: { enabled: false } } }];
  const patches = [...bundlePatches, ...overlay];
  const entries = composeEntries([patches]);
  assert.equal(entries.find(entry => entry.id === 'baizhi-agent-toolkit').config.url, url);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  const base = path.join(dir, 'base.yml');
  await writeFile(base, `- id: system-prompt\n  name: '@deepseek-ai/dsh-system-prompt'\n- id: tools\n  name: '@deepseek-ai/dsh-tools'\n  config:\n    mode: native\n`);
  const ctx = await boot('baizhi-test', base, patches, undefined, pathToFileURL(root + path.sep).href);
  t.after(() => ctx.fiber.dispose());
  return ctx;
}

test('real profile bundle loader, MCP initialize/list/call, registry disposal and stream cleanup', async t => {
  const f = await fixture(t);
  const ctx = await host(t, f.url, key);
  assert.ok(f.requests.some(r => r.rpc === 'initialize'));
  assert.ok(f.requests.some(r => r.rpc === 'tools/list'));
  assert.ok(ctx.tools.schemas().some(tool => tool.name === 'mcp__baizhi__search'));
  const tools = ctx.tools;
  const result = await tools.execute({ callId: 'synthetic-call', name: 'mcp__baizhi__search',
    arguments: { query: 'synthetic query' }, signal: new AbortController().signal });
  assert.equal(result.isError, false);
  assert.match(JSON.stringify(result.content), /Fixture result: synthetic query/);
  const call = f.requests.find(r => r.rpc === 'tools/call');
  assert.deepEqual(call.params, { name: 'search', arguments: { query: 'synthetic query' } });
  assert.ok(f.requests.every(r => r.authOk));
  await ctx.fiber.dispose();
  assert.equal(tools.get('mcp__baizhi__search'), undefined);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(f.streamClosed(), true);
  const count = f.requests.length;
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(f.requests.length, count, 'disposed plugin must not reconnect');
});

for (const [name, credential] of [['missing', undefined], ['empty', ''], ['whitespace', '   ']]) {
  test(`${name} API key disables only this bundle entry without making a request`, async t => {
    const f = await fixture(t);
    const ctx = await host(t, f.url, credential);
    assert.deepEqual(ctx.tools.schemas(), []);
    assert.deepEqual(f.requests, []);
  });
}

test('wrong synthetic API key cannot expose usable tools', async t => {
  const f = await fixture(t);
  const ctx = await host(t, f.url, 'synthetic-wrong-key');
  assert.ok(f.requests.length > 0);
  assert.ok(f.requests.every(r => !r.authOk));
  assert.deepEqual(ctx.tools.schemas(), []);
});

test('the distributable bundle fixes the public endpoint and contains no credential value', async () => {
  const patch = await readFile(path.join(root, 'cordis.patch.yml'), 'utf8');
  assert.ok(patch.includes('https://agent-toolkit.app.baizhi.cloud/mcp'));
  assert.ok(!patch.includes(key));
  const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(manifest.peerDependencies['@deepseek-ai/dsh-mcp-client'], '0.1.5-rc.2');
});
