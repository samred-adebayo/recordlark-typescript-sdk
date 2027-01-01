# Releasing

**Only the owner runs these steps, never an agent.**

npm commands fail inside the checkout, because `package.json` asks for pnpm. So
the package is packed into a new folder, and npm runs there.

## Once, before the first release

- Make an npm account with a verified email address that may be public for good:
  it is shown with every version and cannot be changed there later.
- Turn on two-factor sign-in with a passkey or security key, and save the
  recovery codes.
- Signing in with a recovery code blocks publishing for 72 hours.

## Checks, in the checkout

```sh
git switch main
git pull --ff-only
git status --short
gh run list --workflow ci --commit "$(git rev-parse HEAD)"
pnpm install --frozen-lockfile
pnpm run check
pnpm run test
pnpm run build
```

`git status` must print nothing, and CI must be green for this commit.

## Pack, and look inside

Do this right after the build, which `pnpm pack` does not run.

```sh
version=$(node -p 'require("./package.json").version')
commit=$(git rev-parse HEAD)
checkout=$PWD
release=$(mktemp -d)
pnpm pack --pack-destination "$release"
cd "$release"
tar -tzf "recordlark-$version.tgz"
```

The list is `LICENSE`, `README.md`, `package.json`, and `index.cjs`,
`index.mjs`, `index.d.cts` and `index.d.mts` in `dist/`. Keep this shell open:
the steps below use its variables.

## Check in an empty project, before publishing

```sh
mkdir "$release/app" && cd "$release/app"
npm init -y
npm install "$release/recordlark-$version.tgz"
node -e 'const { Client } = require("recordlark"); console.log(String(new Client({ off: true })))'
node --input-type=module -e 'import { Client } from "recordlark"; console.log(String(new Client({ off: true })))'
```

Both print `recordlark client (off)`. Then check the types:

```sh
npm install --save-dev typescript @types/node
npx tsc --init
```

Save the program under "Record an event" in the README as `app.mts` in this
folder, and run:

```sh
npx tsc --noEmit --types node
```

It prints nothing. Then send one real event to your own service. Save the
program under "Wait until an event is saved" as `app.mjs`, set the address, and
type the key when asked, so that it is not kept in the shell's history:

```sh
printf 'Service address: '; read -r RECORDLARK_URL
printf 'API key: '; read -rs RECORDLARK_API_KEY; echo
export RECORDLARK_URL RECORDLARK_API_KEY
node app.mjs
unset RECORDLARK_URL RECORDLARK_API_KEY
```

It prints `saved as` and the event's id. The program uses a fixed dedupe key and
the time of the run, so the service refuses a second run as other content: change
the key in `app.mjs` before you run it again.

## Before publishing: the account and the files

```sh
cd "$release"
npm login
npm whoami
npm profile get
npm publish --dry-run "./recordlark-$version.tgz"
```

Nothing is published yet. Read the output before you go on:

- `npm whoami` names the account that should own the package.
- In `npm profile get`, the `email` line holds the address that you are willing
  to have public for good, marked as verified, and `two-factor auth` is not
  disabled.
- The dry run names `recordlark` and the version you mean to release. Its list
  of files is these seven and no other: `LICENSE`, `README.md`, `package.json`,
  `dist/index.cjs`, `dist/index.mjs`, `dist/index.d.cts` and `dist/index.d.mts`.

If anything differs, do not publish: run `npm logout`, put it right, and start
again from the step it belongs to.

## Publish that same file

Only after the checks above. **This cannot be undone.**

```sh
npm publish "./recordlark-$version.tgz"
```

If npm refuses the name as too close to another, stop: nothing was published,
and the name needs a new decision. Do not use `npm stage publish` for the first
release.

## After it

Repeat the check in a new empty folder, with the package from npm:

```sh
mkdir "$release/published" && cd "$release/published"
npm init -y
npm install "recordlark@$version"
npm audit signatures
node -e 'const { Client } = require("recordlark"); console.log(String(new Client({ off: true })))'
node --input-type=module -e 'import { Client } from "recordlark"; console.log(String(new Client({ off: true })))'
```

Mark the commit:

```sh
git -C "$checkout" tag "v$version" "$commit"
git -C "$checkout" push origin "v$version"
```

After the first release, choose "Require two-factor authentication and disallow
tokens" in the package's settings on npmjs.com. End with:

```sh
npm logout
```

## A later version

Change the number in `package.json` and in `src/send.ts` on a branch (a test
fails if they differ). The test in `test/packed.test.ts` names the version too.
For version 0.1.1:

```sh
git switch main
git pull --ff-only
git switch -c release-0.1.1
```

Edit the three files, then:

```sh
pnpm run check
pnpm run test
pnpm run build
git commit -m "Release 0.1.1" package.json src/send.ts test/packed.test.ts
git push -u origin release-0.1.1
gh pr create --base main --title "Release 0.1.1" --body "Raise the version to 0.1.1."
```

After the merge, run the same steps from "Checks, in the checkout" on. That
includes reading the account and the files before you publish.

While the version starts with 0, a change that breaks apps raises the middle
number. A change to the README also needs a new version to show on npm.

For a day after a later version is published, a plain `pnpm add recordlark` still gets the older one, because pnpm by default prefers versions that are at least a day old.

## What can and cannot be undone

- A name and version can never be used again.
- A version can be unpublished within 72 hours if nothing depends on the
  package. After all versions are removed, no new one can be published for 24
  hours.
- Otherwise the usual way out is to mark the version as one not to use, and to
  publish a fixed one:

  ```sh
  npm deprecate "recordlark@$version" "<message>"
  ```

  Run it in a folder outside the checkout, after `npm login`, and end with
  `npm logout`.

- Version 0.1.0 has no proof from npm of which build made it, because that needs
  publishing from CI.
