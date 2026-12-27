# Contributing to Urd

Thanks for helping. Urd is a security tool, so a few things work differently from most projects.

## Found a way around Urd?

Don't open a public issue. Email it to **tobistark.a@gmail.com** (see [SECURITY.md](SECURITY.md)). Once it's fixed, it's added to the [bypass benchmark](docs/benchmark.md) and credited if you'd like.

## Reporting a problem

Open an issue and pick the template that fits:

- **Bug:** something broke or behaved oddly.
- **Wrong call:** Urd asked about something harmless, or let through something it should have stopped. Include the output of `urd check Bash "<the command>"`.
- **Beta feedback:** how it's going, what's annoying, what you'd change.

`urd report` writes a file with what's needed to look into most problems. Read it before attaching it: it lists recent actions with file paths and project names.

## Working on the code

You need Node.js 22.13 or later. Urd has three runtime dependencies on purpose; please don't add more without discussing it first.

```sh
npm install
npm run build
npm test          # about 370 tests, a few minutes
```

- `src/` is TypeScript, compiled to `dist/`. The daemon starts in `server.ts` and its parts are in `daemon/` (what they share is in `daemon/context.ts`), the checks are `detectors.ts` and `shell.ts`, the policy is `policy.ts`.
- `test/bypass-cases.ts` lists attacks that must be stopped and ordinary work that must go through. A change to the checks needs a case there, both ways. Then run `npm run benchmark` to update the published results in `docs/benchmark.md` (CI fails if they're out of date).
- The phone app (`relay/public`) and the dashboard (`dashboard/index.html`) are plain HTML, CSS and JavaScript, with no build step.
- Write messages for people who aren't developers: plain words, say what happened and what to do next, no internal names.

## Pull requests

- One change per pull request, with tests.
- `npm test` passes on your machine, and `npm run benchmark` if you changed a check or a bypass case.
- Explain what it protects against or fixes, and anything it makes weaker.

## Contributor License Agreement

Before your first pull request is merged, you sign the [Contributor License Agreement](CLA.md), once, by commenting on the pull request with the sentence the CLA check asks for. You keep the copyright in what you write. The agreement lets the project use your contribution under the Apache License 2.0, like the rest of Urd, and under other terms in future if that's ever needed.

Every commit needs to be linked to your GitHub account (its email added to your account), so the check can match it to your signature.

## The name

The code is yours to fork, but a fork needs its own name: see [TRADEMARKS.md](TRADEMARKS.md).
