- `SLACK_API_URL` points every Slack Web API client (auth.test, the adapter's,
  and Socket Mode's `apps.connections.open`) at a local stand-in for Slack, for
  tests. Only a loopback `http`/`https` URL (`127.0.0.1`, `[::1]` or
  `localhost`), with an optional port and a path of `A-Za-z0-9._~-` segments,
  no userinfo, query or fragment, is accepted, written in exactly that form once
  surrounding whitespace is trimmed (scheme and host letters in any case);
  anything else stops startup rather than being repaired. An accepted value is
  used and logged normalized: lowercased, a trailing `/` added, a default port
  dropped. Unset changes nothing.
