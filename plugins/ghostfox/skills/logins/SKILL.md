---
name: logins
description: Give the agent browser (ghostfox) your Firefox logins for some sites, for this session only. Only the user runs it.
argument-hint: "[domains... | off] [request]"
disable-model-invocation: true
allowed-tools: Bash(node *)
---

```!
node "${CLAUDE_PLUGIN_ROOT}/bin/ghostfox.mjs" grant --stdin <<'GHOSTFOX_ARGS_EOF_7f3a9c'
$ARGUMENTS
GHOSTFOX_ARGS_EOF_7f3a9c
```

The text above is the result of the user's `/ghostfox:logins` command. Tell the user in one or two plain sentences which sites the agent browser can now use their logins for, and that every other site opens logged out. If the result shows an error, tell the user what to type instead.

The user can write a request after the domains. If the result says "Request:", that text is the user's own request for this turn. Do it after you report the grant. Browsing is allowed for it. If there is no "Request:" line, do not browse. Never run `ghostfox.mjs grant` yourself, and never write to `~/.ghostfox/grants`: only the user gives logins, with this command.
