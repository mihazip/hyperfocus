// Run with: node --test plugins/ghostfox/tests/
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { loginTokens, parseSites, siteOf, splitGrant } from '../lib/sites.mjs'

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'ghostfox.mjs')
const scratch = mkdtempSync(join(tmpdir(), 'ghostfox-sites-'))
after(() => rmSync(scratch, { recursive: true, force: true }))

test('siteOf takes domains and URLs only', () => {
  assert.equal(siteOf('GitHub.com'), 'github.com')
  assert.equal(siteOf('https://www.x.com/path?q=1'), 'x.com')
  assert.equal(siteOf('*.oracle.com'), 'oracle.com')
  assert.equal(siteOf('localhost:3000'), null)
  assert.equal(siteOf('&&'), null)
  assert.equal(siteOf('please'), null)
})

test('splitGrant: domains lead, free text follows', () => {
  const r = splitGrant('https://cloud.oracle.com/compute/instances?region=eu-milan-1 github.com && also make the disk "larger" │ $(whoami)')
  assert.deepEqual(r.sites, ['cloud.oracle.com', 'github.com'])
  assert.equal(r.off, false)
  assert.equal(r.rest, '&& also make the disk "larger" │ $(whoami)')
})

test('all and * mean every site, with or without a request', () => {
  assert.deepEqual(splitGrant('all'), { off: false, sites: ['*'], rest: '' })
  assert.deepEqual(splitGrant('*'), { off: false, sites: ['*'], rest: '' })
  assert.deepEqual(splitGrant('ALL open github.com now'), { off: false, sites: ['*'], rest: 'open github.com now' })
  assert.deepEqual(splitGrant('* check my mail'), { off: false, sites: ['*'], rest: 'check my mail' })
  assert.deepEqual(parseSites('all'), ['*'])
  assert.deepEqual(parseSites('*'), ['*'])
})

test('splitGrant: a domain after the text is text', () => {
  const r = splitGrant('check github.com now')
  assert.deepEqual(r.sites, [])
  assert.equal(r.rest, 'check github.com now')
})

test('splitGrant: commas, empty text and off', () => {
  assert.deepEqual(splitGrant('a.com, b.com').sites, ['a.com', 'b.com'])
  assert.deepEqual(splitGrant('a.com a.com').sites, ['a.com'])
  assert.deepEqual(splitGrant('  \n'), { off: false, sites: [], rest: '' })
  assert.deepEqual(splitGrant('off'), { off: true, sites: [], rest: '' })
  assert.deepEqual(splitGrant('clear and then stop'), { off: true, sites: [], rest: 'and then stop' })
})

test('loginTokens replaces tokens with bare domains', () => {
  const r = loginTokens('check login:github.com repos and login:https://www.Cloud.Oracle.com/a?b=1, please')
  assert.equal(r.text, 'check github.com repos and cloud.oracle.com, please')
  assert.deepEqual(r.sites, ['github.com', 'cloud.oracle.com'])
})

test('loginTokens: line start, trailing punctuation, repeats', () => {
  const r = loginTokens('login:a.com\nlogin:a.com.')
  assert.equal(r.text, 'a.com\na.com.')
  assert.deepEqual(r.sites, ['a.com'])
})

test('loginTokens leaves bad tokens, words inside words and code alone', () => {
  for (const text of ['login:notadomain here', 'mylogin:github.com', 'use `login:github.com` here', '```\nlogin:github.com\n```', 'a `x` login:', 'login:']) {
    const r = loginTokens(text)
    assert.equal(r.text, text)
    assert.deepEqual(r.sites, [])
  }
})

test('loginTokens: a token after a closed code span still counts', () => {
  const r = loginTokens('run `ls` then login:github.com')
  assert.equal(r.text, 'run `ls` then github.com')
  assert.deepEqual(r.sites, ['github.com'])
})

function grant(args, input, home) {
  const r = spawnSync(process.execPath, [BIN, 'grant', ...args], {
    input,
    encoding: 'utf8',
    env: { ...process.env, GHOSTFOX_HOME: home, GHOSTFOX_OWNER_PID: String(process.pid), GHOSTFOX_SITES: '' },
  })
  return { out: r.stdout, file: join(home, 'grants', `${process.pid}.txt`) }
}

test('grant --stdin keeps shell text as text and prints the request', () => {
  const home = join(scratch, 'a')
  const text = 'github.com && touch pwned $(touch pwned2) `touch pwned3` "q"'
  const r = grant(['--stdin'], text, home)
  assert.equal(readFileSync(r.file, 'utf8'), 'github.com\n')
  assert.match(r.out, /Request: && touch pwned/)
  assert.ok(!existsSync(join(process.cwd(), 'pwned')))
})

test('grant: text only shows the grant, --add unions, off removes', () => {
  const home = join(scratch, 'b')
  assert.match(grant(['--stdin'], 'just some words', home).out, /no Firefox logins/)
  const first = grant(['--stdin'], 'a.com', home)
  grant(['--add', 'b.com', 'c.com'], '', home)
  assert.equal(readFileSync(first.file, 'utf8'), 'a.com\nb.com\nc.com\n')
  grant(['--stdin'], 'just some words', home)
  assert.equal(readFileSync(first.file, 'utf8'), 'a.com\nb.com\nc.com\n')
  grant(['--stdin'], 'd.com', home)
  assert.equal(readFileSync(first.file, 'utf8'), 'd.com\n')
  grant(['--stdin'], 'off', home)
  assert.ok(!existsSync(first.file))
})

test('grant all writes one * entry, also with --add', () => {
  const home = join(scratch, 'c')
  const r = grant(['--stdin'], 'a.com', home)
  grant(['--add', 'all'], '', home)
  assert.equal(readFileSync(r.file, 'utf8'), '*\n')
})
