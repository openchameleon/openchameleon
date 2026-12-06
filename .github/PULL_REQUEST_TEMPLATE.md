## What & why

<!-- The change and the reason. Link issues: `fixes #123` closes it on merge; `see #123` references without closing. -->

## How it was checked

<!-- Commands run and cases covered. New behavior ships with tests in the same commit. -->

## Checklist

- [ ] `pnpm check` is green locally (every gate; CI runs the same ones)
- [ ] Docs updated in the same change (see [CONTRIBUTING → Documentation](https://github.com/openchameleon/openchameleon/blob/main/CONTRIBUTING.md#documentation)):
      the README beside the module, the guides, and `ROADMAP.md` where it applies
- [ ] Changes what a package ships (its built code under `src/`, not a Markdown file there; its `README.md`, `LICENSE` or `NOTICE`; its `tsup.config.*`; or a published field of its `package.json`)? A changeset from
      `pnpm changeset` records the bump (below 1.0 a breaking change is a minor), and `CHANGELOG.md` has an entry under
      `## [Unreleased]`; a change to tests, docs outside the packages, CI or scripts needs neither
- [ ] Adds or changes a public export, the stored document format, the assignment function or a dependency? Say so in
      the PR body, with the options and trade-offs, so the decision is reviewable rather than implied
- [ ] The request path (`getVariation`) is not taxed for a feature most users will not use
- [ ] No secrets or personal data; nothing logs an id, a payload or a locale
- [ ] Nothing points somewhere a reader cannot follow: no private links, no bare internal citations (code comments
      included, since they ship in the `.d.ts`)
- [ ] I've read and agree to follow the [Code of Conduct](https://github.com/openchameleon/openchameleon/blob/main/CODE_OF_CONDUCT.md)
