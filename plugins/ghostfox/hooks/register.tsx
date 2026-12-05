import type { EngineInterface, Register } from 'claude-code'

import { loginTokens } from '../lib/sites.mjs'

// login:github.com in a prompt the user sends adds github.com to the logins of this session.
// Only the user's own submit reaches this hook, so the model cannot give itself logins.

// The grant file belongs to the Claude Code process. The hook env has its pid (CLAUDE_PID), the same
// as the parent pid of the MCP server. $.env.get('CLAUDE_PID') is not this pid in a nested session.
// Runs the grant command with an argv list, so no shell reads the sites.
async function addLogins($: EngineInterface, sites: string[]): Promise<boolean> {
  const env = (await $.process.hookEnv()) as Record<string, string | undefined>
  const pid = env.CLAUDE_PID
  const root = env.CLAUDE_PLUGIN_ROOT
  if (!pid || !root) return false
  const run = await $.process.run(['node', `${root}/bin/ghostfox.mjs`, 'grant', '--add', ...sites], {
    env: { CLAUDE_PID: pid },
    timeoutMs: 5000,
  })
  return run.exitCode === 0
}

export const register: Register = (on) => {
  on('prompt.submit', async ($, e, next) => {
    if (!e.text.includes('login:')) return next(e)
    const found = loginTokens(e.text)
    if (!found.sites.length) return next(e)
    const list = found.sites.join(', ')
    if (!(await addLogins($, found.sites))) {
      $.ui.toast(`ghostfox: could not grant logins for ${list}`)
      return next({ ...e, text: `${found.text}\n\n[ghostfox: logins for ${list} were NOT granted]` })
    }
    $.ui.toast(`ghostfox: logins granted for ${list}`)
    return next({ ...e, text: `${found.text}\n\n[ghostfox: the user granted logins for ${list}]` })
  }).catch(($, e, next) => next(e))
}
