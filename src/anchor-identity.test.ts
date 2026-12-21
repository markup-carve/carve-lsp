import assert from 'node:assert/strict'
import test from 'node:test'
import { AnchorIdentity } from './anchor-identity.js'
import { scanDocument } from './workspace-index.js'

test('repeated local anchors do not rescan all declarations for each usage', () => {
  const hosts = Array.from({ length: 200 }, (_, i) => scanDocument('file:///' + i, '# Intro')[0]!)
  let reads = 0
  for (const host of hosts) {
    const key = host.key
    Object.defineProperty(host, 'key', { get() { reads++; return key } })
  }
  const group = new AnchorIdentity(hosts, 'Intro')
  reads = 0
  for (const host of hosts) {
    assert.equal(group.resolve({ uri: host.uri, key: 'Intro' }), host)
    assert.equal(group.resolve({ uri: host.uri, key: 'Intro', crossref: true }), host)
  }
  assert.ok(reads < hosts.length * 10, String(reads))
})
