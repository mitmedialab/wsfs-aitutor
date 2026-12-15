# Extraction notes

How this repository was made from the private app it comes from, and everything a
reviewer should know about where it differs from the brief that specified it.

The source was taken at one pinned commit, by `git archive`, from an allowlist of
paths. No history came across. Every commit here passes `scripts/scan.sh`.

## Decisions the owner made

| Question | Answer |
|---|---|
| License | MIT |
| The whiteboard, which uses tldraw 3.x (watermark in production without a tldraw license key) | Ships enabled |
| The vendored test libraries `suede.sweater-vest` and `suede.nests` | Vendored as they are, with their `.gitrepo` files |
| The owner's `.devcontainer/devcontainer.json`, already on `main` | Clean the current file; its history stays |

## Deviations from the brief

- **The repository uses SHA-1, not SHA-256,** and `main` had three commits when the work
  began, not one: the initial commit, a README, and the owner's dev-container file. The
  brief expected SHA-256 and a single README commit. Nothing was re-created or rewritten.
- **The scan is `scripts/scan.sh` plus `scripts/scan.py`.** The shell script is the entry
  point the brief asks for; the checks are in Python (standard library only), so the hooks
  behave the same on Linux and macOS, whose `grep` has no `-P`.
- **A `commit-msg` hook as well,** so commit messages are checked before they exist,
  not only at push time.
- **Patterns made precise where the literal one would flood:**
  - `sk-` must start a token (not `task-` or `disk-`) and be followed by a letter or digit.
  - `AKIA` must have the shape of an AWS key id (16 more capitals or digits); a bare
    `AKIA` turns up by chance inside the base64 integrity hashes of `package-lock.json`.
  - The course number must not be part of a longer number (`16.1001` is not a hit).
  - The course code also matches with `_` or `-` between its parts.
  - npm integrity hashes (`sha512-…`) are blanked before matching: long base64 strings
    contain every short letter sequence by chance.
  - A long digit run inside a UUID is not reported: a UUID's last group is twelve hex
    digits, often all decimal, and it is an identifier, not a number anybody holds.
    Everywhere else nine digits or more are reported, and the few well-known constants in the code (hash and
    random-number multipliers, a z-index) are allowed one by one in the allow file.
- **Checks beyond the brief's list:** any file over 1 MB; Git LFS pointers (LFS content is
  pushed outside of git, where the scan cannot see it); submodules; credential-shaped
  assignments (`password = "…"`, `client_secret: "…"`); inline gitleaks allow-markers,
  which would silence gitleaks (gitleaks also runs with `--ignore-gitleaks-allow`);
  commit author and committer emails that are not GitHub no-reply addresses; and the
  source repository's own name. gitleaks always runs with its default rules, so a
  committed `.gitleaks.toml` or `.gitleaksignore` cannot weaken it.
- **The scan reads whole files, not only diffs,** for the tree and the index, and every
  added line of every commit for history. History is read with `git log -p --text`, so a
  `.gitattributes` entry cannot hide a file's content as "binary".
- **Commit identities are not checked for institution names.** The commits in this
  environment carry the owner's handle in the author name, as GitHub shows it anyway;
  only the email addresses are checked.

## Allowed by `scripts/scan-allow.txt`, and why

See the file: each entry carries its reason. At the time of writing:

- the owner's dev-container file, exactly as already published (pinned to its blob);
- the no-reply address in the co-author trailer that credits Claude in commit messages.

## Left out for being unsure

(None yet.)

## Checks I could not run

- **Collaboration under Liveblocks with a real key.** The only Liveblocks key on the
  machine is the source app's own, in a file the brief says never to touch, so it was not
  read or used.

## Things to know

- The brief names the repository `mitmedialab/wsfs-aitutor`; this clone's remote is the
  owner's own account. No URL of either is written into the repository yet.
