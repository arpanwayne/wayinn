import { test } from 'node:test';
import assert from 'node:assert/strict';
import { publicUrlProblems } from '../src/config.js';

test('public URL: raw IP or http is flagged in production', () => {
  assert.equal(publicUrlProblems('https://wayinn.wayneesolutions.com', 'production').length, 0);
  const ip = publicUrlProblems('http://13.217.201.203', 'production');
  assert.ok(ip.some((p) => p.includes('https')));
  assert.ok(ip.some((p) => p.includes('raw IP')));
  assert.equal(publicUrlProblems('http://localhost:5173', 'development').length, 0);
  assert.equal(publicUrlProblems('not a url', 'production').length, 1);
});
