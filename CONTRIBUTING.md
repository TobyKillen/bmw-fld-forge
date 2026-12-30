# Contributing

Bug reports, ideas, documentation fixes and code are all welcome. Search the
existing issues first, and open one before starting a large change.

## Set up

You need Node.js 24 or later.

```sh
git clone https://github.com/TobyKillen/bmw-fld-forge.git
cd bmw-fld-forge
npm ci
```

## Check your change

No car is needed for the checks:

```sh
npm run validate
```

## Pull requests

1. Branch from `main`.
2. Keep each change small, and explain what it does and how you tested it.
3. Update the README when behaviour changes.
4. Add tests for protocol parsing and binary changes.
5. Never commit VINs, diagnostic dumps, credentials, proprietary BMW data or copied commercial coding databases.
6. Say where new community definitions come from. They stay read-only until their storage details and compatibility rules have been checked independently.
7. Keep to the [diagnostic safety model](README.md#diagnostic-safety-model).

By contributing, you agree that your work is released under the
[MIT Licence](LICENSE) and that you will follow the
[Code of Conduct](CODE_OF_CONDUCT.md). Report security problems privately, as
described in the [security policy](SECURITY.md).
