# opencode-freepi

An OpenCode plugin for free-pi (freepi.ai), an ad-funded service that provides a daily
credit allowance for access to a catalog of AI models.

## Use

```sh
opencode plugin add github:sovietscout/opencode-freepi
```

Run `/freepi-login` to authenticate, then restart OpenCode to load the free-pi models.

## Notes

- Advertisements are requested and impressions reported on free-pi's standard cadence.
  A background keeper re-reports every few minutes (and before every free-pi request)
  so free completions stay unpaused. They are never displayed.
- Requests carry the same identity the free-pi CLI sends: `x-session-id`,
  `x-client-version` (resolved from `/client-version`, so an upstream minimum bump
  never breaks a turn), `x-turn-id`, `x-ad-context`, and the server-assigned
  `x-freepi-cost-exp` arm.
- Ad context (`x-ad-context`) carries the latest user message and assistant reply,
  redacted and capped, exactly like the CLI. It is sent **only** when
  `~/.free-pi/agent/consent.json` holds the current consent version and
  `FREEPI_NO_GRAVITY_PIXEL` is not `1`; otherwise the client sends
  `x-ad-context: none` so no text is kept for ads. The Gravity pixel starts only
  under the same gate and never blocks startup.

## License

MIT
