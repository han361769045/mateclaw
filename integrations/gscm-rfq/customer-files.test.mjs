import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { downloadCustomerAttachments } from './customer-files.mjs';

const file = { name: '夹具图.pdf', url: 'https://scoss.foxconn.com/example/fixture', scope: 'inquiry', line: null };
const pdf = '%PDF-1.4\nexample\n%%EOF';

async function folder(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rfq-customer-file-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('saves a verified customer file once across lines without overwriting a previous attachment', async t => {
  const dir = await folder(t);
  await writeFile(join(dir, file.name), 'previous file');
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push(url);
    assert.equal(options.method, 'GET');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers, undefined);
    if (calls.length === 1) return new Response(null, { status: 302, headers: { location: '/files/new' } });
    return new Response(pdf, { headers: { 'content-type': 'application/pdf', 'content-length': String(Buffer.byteLength(pdf)) } });
  };
  const result = await downloadCustomerAttachments([file, { ...file, scope: 'line', line: '2' }], dir, { fetchImpl });
  assert.deepEqual(result.failures, []);
  assert.equal(result.files.length, 2);
  assert.equal(calls.length, 2);
  assert.equal(result.files[0].bytes, Buffer.byteLength(pdf));
  assert.match(result.files[0].sha256, /^[a-f0-9]{64}$/u);
  assert.equal(result.files[0].path, result.files[1].path);
  assert.equal(result.files[1].line, '2');
  assert.equal(basename(result.files[0].path), '夹具图 (2).pdf');
  assert.equal(await readFile(result.files[0].path, 'utf8'), pdf);
  assert.equal(await readFile(join(dir, file.name), 'utf8'), 'previous file');
  assert.deepEqual((await readdir(dir)).sort(), ['夹具图 (2).pdf', file.name].sort());
});

test('rejects unknown attachment hosts, redirects and failed or mismatched payloads', async t => {
  const dir = await folder(t);
  const fixtures = [
    ['UNRECOGNIZED_FILE_LINK', { url: 'https://untrusted.invalid/a' }, () => assert.fail()],
    ['UNRECOGNIZED_FILE_LINK', { url: 'https://user@scoss.foxconn.com/file' }, () => assert.fail()],
    ['UNRECOGNIZED_FILE_LINK', {}, () => new Response(null, { status: 307, headers: { location: '//untrusted.invalid/x' } })],
    ['REDIRECT_FAILED', {}, () => new Response(null, { status: 302, headers: { location: file.url } })],
    ['FILE_ACCESS_REQUIRED', {}, () => new Response('login', { status: 403 })],
    ['NOT_A_FILE_RESPONSE', {}, () => new Response('<!DOCTYPE html><html>sign in</html>', { headers: { 'content-type': 'application/octet-stream' } })],
    ['NOT_A_FILE_RESPONSE', { name: 'file.txt' }, () => new Response('<Error>ExpiredToken</Error>')],
    ['FILE_FORMAT_MISMATCH', { name: 'data.xlsx' }, () => new Response('not a zip document')],
    ['INCOMPLETE_FILE', {}, () => new Response(pdf, { headers: { 'content-length': String(pdf.length + 4) } })],
    ['MISSING_FILE_NAME', { name: '' }, () => assert.fail()],
  ];
  for (const [reason, changes, fetchImpl] of fixtures) {
    const r = await downloadCustomerAttachments([{ ...file, ...changes }], dir, { fetchImpl });
    assert.deepEqual(r.files, []);
    assert.equal(r.failures[0].reason, reason);
    assert.deepEqual(await readdir(dir), []);
  }
});

test('keeps file labels within the caller directory and skips networking for an empty attachment list', async t => {
  const dir = await folder(t);
  const empty = await downloadCustomerAttachments([], join(dir, 'unused'), { fetchImpl: () => assert.fail() });
  assert.deepEqual(empty, { files: [], failures: [] });
  assert.deepEqual(await readdir(dir), []);
  const result = await downloadCustomerAttachments([{ ...file, name: '../物料/图.pdf' }], dir, { fetchImpl: () => new Response(pdf) });
  assert.deepEqual(result.failures, []);
  assert.equal(result.files[0].path, join(dir, '__物料_图.pdf'));
});
