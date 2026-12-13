// Pure helpers for the login grant. No side effects, so tests and the hook can import them.

// "*" in a site list means every site (the whole Firefox profile)
export const ALL = '*'

// Accepts what people paste: "GitHub.com", "https://www.github.com/x", "*.github.com"
export function parseSites(text) {
  return text
    .replace(/#.*$/gm, '')
    .split(/[\s,]+/)
    .map((s) =>
      s
        .toLowerCase()
        .replace(/^[a-z]+:\/\//, '')
        .split(/[/?#:]/)[0]
        .replace(/^\*?\./, '')
        .replace(/^www\./, ''),
    )
    .map((s) => (s === 'all' ? ALL : s))
    .filter(Boolean)
}

export const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/

// The domain in one token, or null if the token is not a domain or a URL.
export function siteOf(token) {
  const [site] = parseSites(token)
  return site && DOMAIN.test(site) ? site : null
}

// "github.com https://www.x.com/a?b=1 and more text" -> sites and the text that is left.
// Domains are the leading tokens. The first token that is not a domain starts the text.
// "off", "none" or "clear" as the first token means: remove the grant.
// "all" or "*" as the first token means: every site.
export function splitGrant(text) {
  const tokens = text.trim().split(/[\s,]+/).filter(Boolean)
  if (tokens.length && ['all', ALL].includes(tokens[0].toLowerCase())) {
    return { off: false, sites: [ALL], rest: text.trim().replace(/^[\s,]*\S+/, '').replace(/^[\s,]+/, '') }
  }
  if (tokens.length && ['off', 'none', 'clear'].includes(tokens[0].toLowerCase())) {
    return { off: true, sites: [], rest: tokens.slice(1).join(' ') }
  }
  const sites = []
  let i = 0
  for (; i < tokens.length; i++) {
    const site = siteOf(tokens[i])
    if (!site) break
    sites.push(site)
  }
  // keep the user's own spacing in the text
  let rest = text.trim()
  for (let n = 0; n < i; n++) rest = rest.replace(/^[\s,]*\S+?(?=[\s,]|$)/, '')
  return { off: false, sites: [...new Set(sites)], rest: rest.replace(/^[\s,]+/, '') }
}

// True when `at` sits inside an unclosed ``` fence or `inline` span (spans end at a newline).
export function inCode(text, at) {
  let fence = false
  let inline = false
  for (let i = 0; i < at; i++) {
    if (text.startsWith('```', i)) {
      fence = !fence
      inline = false
      i += 2
    } else if (fence) continue
    else if (text[i] === '`') inline = !inline
    else if (text[i] === '\n') inline = false
  }
  return fence || inline
}

// Finds login:<domain or URL> tokens in a prompt. A token in code, or with no valid domain, stays as it is.
// Returns the prompt with each token replaced by its bare domain, and the sites in order.
export function loginTokens(text) {
  const sites = []
  const out = text.replace(/(^|\s)login:(\S+)/g, (whole, lead, value, at) => {
    if (inCode(text, at + lead.length)) return whole
    const site = siteOf(value.replace(/[.,;!?)\]]+$/, ''))
    if (!site) return whole
    sites.push(site)
    // text after the token (such as a comma) stays
    const tail = value.slice(value.replace(/[.,;!?)\]]+$/, '').length)
    return `${lead}${site}${tail}`
  })
  return { text: out, sites: [...new Set(sites)] }
}
