#!/usr/bin/env node
// ghostfox: a headless Firefox for Claude that can use the logins of your everyday Firefox.
// Wraps @mozilla/firefox-devtools-mcp. At the first tool call (when Firefox launches) it claims a
// free agent profile and copies cookies and localStorage from your main profile into it, but only
// for the sites that the user allowed for this Claude Code session (/ghostfox:logins). With no
// grant, the agent browser has no logins. Your main profile is only ever read.
//
//   node ghostfox.mjs [extra firefox-devtools-mcp args]   run as an MCP server (stdio)
//   node ghostfox.mjs grant [--add] [--stdin] [sites... | off] [text]
//                                                          set or show the grant of $CLAUDE_PID;
//                                                          --stdin reads the words from stdin, so no shell sees them
//   node ghostfox.mjs sync                                 one sync into a free slot, for testing

import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { delimiter, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { parseSites, splitGrant } from '../lib/sites.mjs'

const MCP_PACKAGE = '@mozilla/firefox-devtools-mcp'
const MCP_VERSION = '0.10.7'
const MAX_SLOTS = 8
const WIN = process.platform === 'win32'
const HOME = process.env.GHOSTFOX_HOME || join(homedir(), '.ghostfox')
const GRANTS = join(HOME, 'grants')

// node:sqlite still prints an ExperimentalWarning; keep stderr readable
process.removeAllListeners('warning')
process.on('warning', (w) => {
  if (w.name !== 'ExperimentalWarning') log(`${w.name}: ${w.message}`)
})

function log(msg) {
  process.stderr.write(`[ghostfox] ${msg}\n`)
}

// ---------- main profile ----------

function firefoxRoot() {
  if (WIN) return join(process.env.APPDATA, 'Mozilla', 'Firefox')
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Firefox')
  return join(homedir(), '.mozilla', 'firefox')
}

function parseIni(text) {
  const sections = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    const head = line.match(/^\[(.+)\]$/)
    if (head) sections.push({ name: head[1] })
    else if (sections.length && line.includes('=')) {
      const i = line.indexOf('=')
      sections.at(-1)[line.slice(0, i)] = line.slice(i + 1)
    }
  }
  return sections
}

// The profile your Firefox opens: the [Install…] default, else the profile marked Default=1
function sourceProfile() {
  if (process.env.GHOSTFOX_SOURCE_PROFILE) return process.env.GHOSTFOX_SOURCE_PROFILE
  const root = firefoxRoot()
  const ini = join(root, 'profiles.ini')
  if (!existsSync(ini)) return null
  const sections = parseIni(readFileSync(ini, 'utf8'))
  const install = sections.find((s) => s.name.startsWith('Install') && s.Default)
  if (install) return isAbsolute(install.Default) ? install.Default : join(root, install.Default)
  const profiles = sections.filter((s) => s.name.startsWith('Profile') && s.Path)
  const p = profiles.find((s) => s.Default === '1') ?? profiles[0]
  if (!p) return null
  return p.IsRelative === '0' ? p.Path : join(root, p.Path)
}

// ---------- agent profile slots ----------

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}

// One slot per running ghostfox, so parallel Claude sessions each get their own Firefox
function claimSlot() {
  for (let i = 0; i < MAX_SLOTS; i++) {
    const dir = join(HOME, 'profiles', String(i))
    mkdirSync(dir, { recursive: true })
    const pidFile = join(dir, 'ghostfox.pid')
    if (existsSync(pidFile)) {
      const owner = Number(readFileSync(pidFile, 'utf8'))
      if (owner && alive(owner)) continue
      rmSync(pidFile, { force: true })
    }
    try {
      writeFileSync(pidFile, String(process.pid), { flag: 'wx' })
    } catch {
      continue
    }
    prepareSlot(dir)
    return dir
  }
  throw new Error(`all ${MAX_SLOTS} ghostfox profiles in ${HOME} are in use`)
}

function releaseSlot(dir) {
  try {
    if (Number(readFileSync(join(dir, 'ghostfox.pid'), 'utf8')) === process.pid) unlinkSync(join(dir, 'ghostfox.pid'))
  } catch {}
}

const USER_JS = `// written by ghostfox
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("browser.startup.page", 0);
user_pref("browser.startup.homepage_override.mstone", "ignore");
user_pref("browser.aboutwelcome.enabled", false);
user_pref("browser.sessionstore.resume_from_crash", false);
user_pref("datareporting.policy.dataSubmissionEnabled", false);
user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);
user_pref("signon.rememberSignons", false);
`

function prepareSlot(dir) {
  // marks the folder as an MCP profile, so firefox-devtools-mcp uses it as is
  writeFileSync(join(dir, '.firefox-devtools-mcp'), '')
  writeFileSync(join(dir, 'user.js'), USER_JS)
}

// ---------- sync ----------

// ---------- grants ----------

// A grant belongs to one Claude Code process. The MCP server is its direct child (process.ppid),
// and the shell of a skill sees it as $CLAUDE_PID. GHOSTFOX_OWNER_PID overrides both, for tests.
function ownerPid(fallback) {
  return Number(process.env.GHOSTFOX_OWNER_PID || fallback) || 0
}

function grantFile(pid) {
  return join(GRANTS, `${pid}.txt`)
}

function readGrant(pid) {
  return existsSync(grantFile(pid)) ? parseSites(readFileSync(grantFile(pid), 'utf8')) : null
}

// The logins of a session: its grant, else GHOSTFOX_SITES, else none. Read again at each call.
function readSites(pid) {
  return readGrant(pid) ?? parseSites(process.env.GHOSTFOX_SITES ?? '')
}

// A dead process can't use its grant, and a new process with a reused pid must not inherit it
function pruneGrants(keep) {
  if (!existsSync(GRANTS)) return
  for (const f of readdirSync(GRANTS)) {
    const pid = Number(f.replace(/\.txt$/, ''))
    if (pid !== keep && (!pid || !alive(pid))) rmSync(join(GRANTS, f), { force: true })
  }
}

function siteList(sites) {
  if (sites.length < 2) return sites.join('')
  return `${sites.slice(0, -1).join(', ')} and ${sites.at(-1)}`
}

function describe(sites) {
  if (!sites.length) return 'This Claude Code session has no Firefox logins. Every site opens logged out.'
  return `This Claude Code session can use your Firefox logins for ${siteList(sites)} (with subdomains). Every other site opens logged out.`
}

// node ghostfox.mjs grant [--add] [--stdin] [sites... | off] [text]: the /ghostfox:logins skill runs it
// in the user's turn. The sites are the leading words that are domains or URLs; the rest is the user's
// request and is only printed. --add keeps the sites that the grant has. --stdin reads the words from stdin.
function grant(args) {
  const pid = ownerPid(process.env.CLAUDE_PID)
  if (!pid) {
    console.log('ghostfox: no Claude Code session found ($CLAUDE_PID is not set). Use /ghostfox:logins inside Claude Code.')
    process.exit(1)
  }
  pruneGrants(pid)
  const add = args.includes('--add')
  const words = args.filter((a) => a !== '--add' && a !== '--stdin')
  const text = args.includes('--stdin') ? readFileSync(0, 'utf8') : words.join(' ')
  const { off, sites, rest } = splitGrant(text)
  if (off) {
    rmSync(grantFile(pid), { force: true })
  } else if (sites.length) {
    const next = add ? [...(readGrant(pid) ?? []), ...sites] : sites
    mkdirSync(GRANTS, { recursive: true })
    writeFileSync(grantFile(pid), `${[...new Set(next)].join('\n')}\n`)
  }
  const now = readSites(pid)
  const lines = [`ghostfox: ${describe(now)}`]
  if (!existsSync(grantFile(pid)) && now.length) lines.push('These sites come from GHOSTFOX_SITES. A /ghostfox:logins list replaces them for this session.')
  if (off || sites.length) lines.push('If the agent browser is open, it restarts with the new logins at the next browser call, and its open pages close.')
  if (existsSync(grantFile(pid))) lines.push('The grant ends when this Claude Code session ends. To remove it now: /ghostfox:logins off')
  if (rest) lines.push(`Request: ${rest}`)
  console.log(lines.join('\n'))
}

function matchesSite(host, sites) {
  host = host.replace(/^\./, '').toLowerCase()
  return sites.some((s) => host === s || host.endsWith(`.${s}`))
}

// Firefox holds its databases with an exclusive lock, so work on a copy; the -wal has the newest writes
function snapshot(dir, name, tmp) {
  for (const ext of ['', '-wal']) {
    const f = join(dir, name + ext)
    if (existsSync(f)) copyFileSync(f, join(tmp, name + ext))
  }
  return join(tmp, name)
}

async function syncCookies(src, dest, tmp, sites) {
  if (!existsSync(join(src, 'cookies.sqlite'))) return 0
  const { DatabaseSync } = await import('node:sqlite')
  const copy = snapshot(src, 'cookies.sqlite', tmp)
  const target = join(dest, 'cookies.sqlite')
  if (!existsSync(target)) {
    // first run: start from the main profile's file, so the schema is the one this Firefox writes
    const db = new DatabaseSync(copy)
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    db.close()
    copyFileSync(copy, target)
    const fresh = new DatabaseSync(target)
    fresh.exec('DELETE FROM moz_cookies')
    fresh.close()
  }
  const db = new DatabaseSync(target)
  try {
    db.prepare('ATTACH DATABASE ? AS ff').run(copy)
    const names = (schema) => db.prepare(`PRAGMA ${schema}.table_info(moz_cookies)`).all().map((c) => c.name)
    const theirs = new Set(names('ff'))
    const cols = names('main').filter((c) => c !== 'id' && theirs.has(c)).join(', ')
    const rows = db.prepare(`SELECT ${cols} FROM ff.moz_cookies`).all().filter((r) => matchesSite(r.host, sites))
    const insert = db.prepare(`INSERT OR REPLACE INTO moz_cookies (${cols}) VALUES (${cols.replace(/\w+/g, '?')})`)
    const keys = cols.split(', ')
    db.exec('BEGIN')
    for (const r of rows) insert.run(...keys.map((k) => r[k]))
    db.exec('COMMIT')
    return rows.length
  } finally {
    db.close()
  }
}

// storage/default/https+++www.example.com+8080^userContextId=1 -> www.example.com
function originHost(dirName) {
  return dirName.replace(/^https?\+\+\+/, '').split(/[+^]/)[0]
}

function stamp(dir) {
  return readdirSync(dir)
    .sort()
    .map((f) => {
      const s = statSync(join(dir, f))
      return `${f}:${s.size}:${Math.round(s.mtimeMs)}`
    })
    .join('|')
}

// Make Firefox's quota manager rescan storage/ instead of trusting its cached origin list
async function invalidateStorageCache(dest) {
  if (!existsSync(join(dest, 'storage.sqlite'))) return
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(dest, 'storage.sqlite'))
  try {
    db.exec('UPDATE cache SET valid = 0')
  } catch (e) {
    log(`could not invalidate the storage cache: ${e.message}`)
  } finally {
    db.close()
  }
}

// Sync only adds, so a narrower limit must also clear what earlier syncs and the agent left behind
async function purgeCookies(dest, sites) {
  const file = join(dest, 'cookies.sqlite')
  if (!existsSync(file)) return 0
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(file)
  try {
    const hosts = db.prepare('SELECT DISTINCT host FROM moz_cookies').all().map((r) => r.host).filter((h) => !matchesSite(h, sites))
    if (!hosts.length) return 0
    const remove = db.prepare('DELETE FROM moz_cookies WHERE host = ?')
    let removed = 0
    db.exec('BEGIN')
    for (const host of hosts) removed += Number(remove.run(host).changes)
    db.exec('COMMIT')
    // deleted rows otherwise stay readable in the file's free pages
    db.exec('VACUUM')
    return removed
  } finally {
    db.close()
  }
}

// Removes whole origin folders: IndexedDB and caches the agent made can hold logins too
async function purgeStorage(dest, sites) {
  const root = join(dest, 'storage', 'default')
  if (!existsSync(root)) return 0
  let removed = 0
  for (const origin of readdirSync(root)) {
    if (!/^https?\+\+\+/.test(origin) || matchesSite(originHost(origin), sites)) continue
    rmSync(join(root, origin), { recursive: true, force: true })
    removed++
  }
  if (removed) await invalidateStorageCache(dest)
  return removed
}

async function syncLocalStorage(src, dest, sites) {
  const from = join(src, 'storage', 'default')
  const to = join(dest, 'storage', 'default')
  if (!existsSync(from)) return 0
  const manifestFile = join(dest, 'ghostfox-ls.json')
  const manifest = existsSync(manifestFile) ? JSON.parse(readFileSync(manifestFile, 'utf8')) : {}
  let copied = 0
  for (const origin of readdirSync(from)) {
    // web origins only: extension storage and chrome:// belong to the main profile's add-ons
    if (!/^https?\+\+\+/.test(origin) || !matchesSite(originHost(origin), sites)) continue
    const ls = join(from, origin, 'ls')
    if (!existsSync(join(ls, 'data.sqlite'))) continue
    let current
    try {
      current = stamp(ls)
    } catch {
      continue
    }
    if (manifest[origin] === current && existsSync(join(to, origin, 'ls'))) continue
    try {
      // replace the whole ls folder: a stale -wal next to a new data.sqlite would corrupt it
      rmSync(join(to, origin, 'ls'), { recursive: true, force: true })
      mkdirSync(join(to, origin, 'ls'), { recursive: true })
      for (const f of readdirSync(ls)) if (!f.endsWith('-shm')) copyFileSync(join(ls, f), join(to, origin, 'ls', f))
      const meta = join(from, origin, '.metadata-v2')
      if (existsSync(meta)) copyFileSync(meta, join(to, origin, '.metadata-v2'))
      manifest[origin] = current
      copied++
    } catch (e) {
      log(`skipped localStorage of ${origin}: ${e.message}`)
    }
  }
  writeFileSync(manifestFile, JSON.stringify(manifest))
  if (copied) await invalidateStorageCache(dest)
  return copied
}

// Throws if the grant cannot be applied: Firefox must not launch with logins outside it
async function sync(dest, sites) {
  try {
    const cookies = await purgeCookies(dest, sites)
    const origins = await purgeStorage(dest, sites)
    if (cookies || origins) log(`removed ${cookies} cookies and ${origins} storage origins outside the grant`)
  } catch (e) {
    throw new Error(`could not apply the login grant to ${dest}, so Firefox did not start. A Firefox process may still hold this profile. ${e.message}`)
  }
  if (!sites.length) {
    log('no logins granted for this session; Firefox starts logged out')
    return
  }
  const src = sourceProfile()
  if (!src || !existsSync(src)) {
    log('no Firefox profile found to copy from (set GHOSTFOX_SOURCE_PROFILE); starting logged out')
    return
  }
  const started = Date.now()
  const tmp = mkdtempSync(join(tmpdir(), 'ghostfox-'))
  try {
    const cookies = await syncCookies(src, dest, tmp, sites)
    const ls = await syncLocalStorage(src, dest, sites)
    log(`synced ${cookies} cookies and ${ls} localStorage origins for ${sites.join(', ')} from ${src} in ${Date.now() - started} ms`)
  } catch (e) {
    log(`sync failed, using the logins already in the agent profile: ${e.message}`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

// ---------- firefox-devtools-mcp ----------

function has(cmd) {
  return spawnSync(cmd, ['--version'], { stdio: 'ignore', shell: WIN }).status === 0
}

// Installed once into ~/.ghostfox/runtime, so starts don't resolve packages or write to stdout
function mcpEntry() {
  const runtime = join(HOME, 'runtime')
  const pkgDir = join(runtime, 'node_modules', ...MCP_PACKAGE.split('/'))
  const installed = existsSync(join(pkgDir, 'package.json')) && JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).version
  if (installed !== MCP_VERSION) {
    log(`installing ${MCP_PACKAGE}@${MCP_VERSION} into ${runtime}`)
    mkdirSync(runtime, { recursive: true })
    if (!existsSync(join(runtime, 'package.json'))) writeFileSync(join(runtime, 'package.json'), '{ "private": true }\n')
    // no install scripts: geckodriver's postinstall is blocked by pnpm, and the MCP downloads it on first launch
    const spec = `${MCP_PACKAGE}@${MCP_VERSION}`
    const [cmd, args] = has('pnpm') ? ['pnpm', ['add', '--ignore-scripts', spec]] : ['npm', ['install', '--ignore-scripts', spec]]
    const r = spawnSync(cmd, args, { cwd: runtime, stdio: ['ignore', 2, 2], shell: WIN })
    if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed in ${runtime}`)
  }
  ensureGeckodriver(pkgDir)
  return join(pkgDir, JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).bin['firefox-devtools-mcp'])
}

// The MCP fetches geckodriver itself when it is missing, but that download logs to stdout and
// breaks the MCP stream. Fetch it here once, logging to stderr, and put it on the child's PATH.
function ensureGeckodriver(pkgDir) {
  const binDir = join(HOME, 'bin')
  if (existsSync(join(binDir, WIN ? 'geckodriver.exe' : 'geckodriver'))) return
  log(`downloading geckodriver into ${binDir}`)
  const install = createRequire(join(realpathSync(pkgDir), 'package.json')).resolve('geckodriver')
  const script = `const { download } = require(${JSON.stringify(install)}); download(undefined, ${JSON.stringify(binDir)}).catch((e) => { console.error(e); process.exit(1) })`
  const r = spawnSync(process.execPath, ['-e', script], { stdio: ['ignore', 2, 2] })
  if (r.status !== 0) throw new Error('geckodriver download failed')
}

function mcpArgs(slot) {
  const args = ['--viewport', '1280x900', '--pref', 'remote.prefs.recommended=false']
  if (slot) args.unshift('--profile-path', slot)
  if (process.env.GHOSTFOX_HEADLESS !== '0') args.unshift('--headless')
  if (process.env.GHOSTFOX_FIREFOX) args.push('--firefox-path', process.env.GHOSTFOX_FIREFOX)
  return [...args, ...process.argv.slice(2)]
}

function parse(line) {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

// Starts firefox-devtools-mcp and relays its stdout, except replies to requests ghostfox sent itself.
// A note set for a call id is added to that call's result as one more text item.
function startMcp(entry, slot, notes) {
  const env = { ...process.env, PATH: `${join(HOME, 'bin')}${delimiter}${process.env.PATH}` }
  const child = spawn(process.execPath, [entry, ...mcpArgs(slot)], { stdio: ['pipe', 'pipe', 'inherit'], env })
  const own = new Map()
  createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY }).on('line', (line) => {
    const msg = parse(line)
    const waiter = typeof msg?.id === 'string' && own.get(msg.id)
    if (waiter) {
      own.delete(msg.id)
      return waiter(msg)
    }
    const note = msg?.id !== undefined && notes.get(msg.id)
    if (note && Array.isArray(msg.result?.content)) {
      notes.delete(msg.id)
      msg.result.content.push({ type: 'text', text: note })
      return process.stdout.write(`${JSON.stringify(msg)}\n`)
    }
    process.stdout.write(`${line}\n`)
  })
  const send = (msg) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`)
  const request = (id, method, params) =>
    new Promise((resolve) => {
      own.set(id, resolve)
      send({ id, method, params })
    })
  return { child, send, request }
}

// Tells the agent, at each Firefox launch, which logins it has, so it can tell the user
function loginNote(sites) {
  const ask = 'Only the user can change this, with /ghostfox:logins <domains>. Do not change it yourself.'
  if (!sites.length) return `ghostfox: this browser has no logins, so every site is logged out. If a task needs a login, ask the user to run /ghostfox:logins <domain>. Do not change this yourself.`
  return `ghostfox: this browser has the user's logins for ${siteList(sites)} only (with subdomains). Every other site is logged out. ${ask}`
}

async function serve() {
  const owner = ownerPid(process.ppid)
  // A new MCP server starts without a grant: an old file with this pid is from a dead process,
  // or from before an MCP restart. The user runs /ghostfox:logins again then.
  if (owner) rmSync(grantFile(owner), { force: true })
  pruneGrants(owner)
  const entry = mcpEntry()
  // Most sessions never browse. The MCP answers initialize and tools/list without a profile, so a
  // slot is claimed only at the first tool call, and the MCP is restarted on it then.
  const notes = new Map()
  let mcp
  let slot = null
  let initParams
  let synced = false
  // the grant that the running Firefox has, as one string
  let syncedSites = ''
  let closes = 0
  const use = (next) => {
    mcp = next
    // 'close' waits for stdout to drain; a replaced MCP's exit is ignored
    next.child.on('close', (code) => {
      if (mcp !== next) return
      if (slot) releaseSlot(slot)
      process.exit(code ?? 0)
    })
  }
  use(startMcp(entry, null, notes))
  const stop = () => mcp.child.kill()
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)

  const attach = async (sites) => {
    slot = claimSlot()
    log(`agent profile ${slot}`)
    const old = mcp
    use(startMcp(entry, slot, notes))
    old.child.stdin.end()
    // the new MCP starts while the logins are copied; Firefox itself launches at the forwarded call
    const [init, copied] = await Promise.allSettled([mcp.request('ghostfox-init', 'initialize', initParams), sync(slot, sites)])
    if (init.value.error) log(`MCP restart: initialize failed: ${init.value.error.message}`)
    mcp.send({ method: 'notifications/initialized' })
    if (copied.status === 'rejected') throw copied.reason
  }

  // Relay stdin line by line; the first tool call launches Firefox, so sync just before it
  let queue = Promise.resolve()
  const forward = async (line) => {
    const msg = parse(line)
    if (msg?.method === 'initialize') initParams = msg.params
    const sites = msg?.method === 'tools/call' ? readSites(owner) : null
    if (sites && synced && sites.join(',') !== syncedSites) {
      // the user changed the grant: Firefox holds its profile, so close it before the new sync
      log(`grant changed to ${sites.join(', ') || 'no sites'}; restarting Firefox`)
      await mcp.request(`ghostfox-close-${++closes}`, 'tools/call', { name: 'close_firefox_session', arguments: {} })
      synced = false
    }
    if (sites && !synced) {
      try {
        if (slot) await sync(slot, sites)
        else await attach(sites)
        synced = true
        syncedSites = sites.join(',')
        notes.set(msg.id, loginNote(sites))
      } catch (e) {
        // the call is not forwarded, so Firefox stays down and the next call tries again
        const result = { content: [{ type: 'text', text: `ghostfox: ${e.message}` }], isError: true }
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`)
        return
      }
    }
    mcp.child.stdin.write(`${line}\n`)
    // after Firefox is closed, the next call relaunches it: pick up fresh logins then
    if (msg?.method === 'tools/call' && msg.params?.name === 'close_firefox_session') synced = false
  }
  const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })
  rl.on('line', (line) => {
    queue = queue.then(() => forward(line))
  })
  rl.on('close', () => {
    queue.then(() => mcp.child.stdin.end())
  })
}

if (process.argv[2] === 'grant') {
  grant(process.argv.slice(3))
} else if (process.argv[2] === 'sync') {
  const slot = claimSlot()
  try {
    await sync(slot, readSites(ownerPid(process.ppid)))
  } finally {
    releaseSlot(slot)
  }
  log(`done: ${slot}`)
} else {
  await serve()
}
