# Proofs for the Varia system

Stage 0 of the [build order](../../docs/platform-proposal.md#build-order) tries the risky parts before anything is built
on them. Each proof has its own folder here and ends with a written answer: keep, change or drop.

## Answers

S0-23 fills this table. No other proof changes this page before that, so read `ANSWER.md` in the folder of a proof until
then.

| Proof | Question | Answer |
| --- | --- | --- |

## Rules

- This is throwaway code. The app never builds, ships or uses it, and stage 1a writes its own.
- One proof, one folder, named with small letters, digits and hyphens. It holds `proof.json` and, when the proof is done,
  `ANSWER.md`, made from [ANSWER.template.md](ANSWER.template.md).
- A proof changes only its own folder. It may use the code of another one, which it then names in `uses`.
- A proof that fails is finished work once its answer says so and shows the case. Never weaken a test to get a keep.
- .NET projects get their settings from [Directory.Build.props](Directory.Build.props) and name exact package versions
  themselves, such as `Version="[7.1.2]"`.
- Npgsql, a PostgreSQL image, OpenSSL 3.5 and DNCDbg are allowed here and never in the app. Any other new outside part is
  a question for the owner.
- The logs and the files of a run are public. Never print or hand over anything private.

[hello](hello/) is a sample of most of this page. Start from a copy of it. Its `ANSWER.md` says what it does not show.

## Run a proof

```sh
node prototypes/varia-system/run.mjs hello              # what this computer can run
node prototypes/varia-system/run.mjs hello --phase 2    # one phase, with the files that are already there
node prototypes/varia-system/run.mjs hello --by-hand    # what is marked as by hand and has a command
```

You need Node.js 24 and the .NET 11 SDK. A proof with `nodePackages` also needs `npm ci`. Containers need Linux with
Docker. What cannot run on this computer is printed as *not run here* and does not count. The result is green if everything
that did run ended as expected.

A PR that changes a proof runs it on GitHub, on every system it names, together with the proofs that use it. A change to
`run.mjs` or to the build settings runs them all. There, a missing file or container is an error. GitHub
cancels a job for the Mac that finds no machine within 15 minutes: run it again.

## proof.json

Everything except `phases` can be left out. An unknown key is refused.

| Key | Meaning |
| --- | --- |
| `sample` | `true` for a sample, which S0-23 leaves out |
| `uses` | Other proof folders whose code this one uses. It then also runs when they change |
| `nodePackages` | `true` if it needs the Node packages and Electron of the repository |
| `minutes` | How long each of its jobs may run on GitHub, setup included: 30 if left out, 300 at most |
| `containers` | See [Containers](#containers) |
| `phases` | One to four. See [Phases and commands](#phases-and-commands) |
| `expectedToFail` | See [Cases that are expected to fail](#cases-that-are-expected-to-fail) |
| `byHand` | See [By hand](#by-hand) |

### Phases and commands

A phase has `systems` (`windows`, `linux`, `mac`), `commands`, and `inputs`: the files of earlier phases that it needs, each
as `<phase>/<system>/<file>`. It starts when the phase before has ended on all its systems, also if something failed there.
At least one of its commands runs on each of its systems.

A command has a `name` and `run`, a list with the program and its arguments. It starts in the folder of the proof, without
a shell, and `node` is the Node that runs `run.mjs`. It ends every program that it started. It can also have:

- `systems`, if it runs on fewer systems than its phase
- `containers`, the names of those it needs. Such a command has `"systems": ["linux"]`
- `writesCases`: `true` if it writes its cases into the file `VARIA_PROOF_CASES`. Otherwise the whole command is one case,
  which passes with exit code 0

```json
[{ "name": "the rows are the same", "passed": true }, { "name": "no row twice", "passed": false, "detail": "3 rows" }]
```

A command that writes cases writes them all, and ends with exit code 0 also when a case failed. Any other exit code, no
file, or a case that is missing there although `expectedToFail` lists it makes the result red. A missing case of `byHand`
does so only with `--by-hand`.

| Variable | Value |
| --- | --- |
| `VARIA_PROOF_SYSTEM`, `VARIA_PROOF_PHASE` | `windows`, `linux` or `mac`, and the number of the phase |
| `VARIA_PROOF_OUT` | The folder for the files that later phases need |
| `VARIA_PROOF_FILES` | The files of earlier phases, as `<phase>/<system>/<file>` in this folder |
| `VARIA_PROOF_CASES` | Where a command with `writesCases` writes its cases |
| `VARIA_PROOF_BY_HAND` | `1` with `--by-hand`, otherwise empty |

### Containers

`run.mjs` starts the containers that the commands of a phase need, new for each phase, and removes them afterwards.

| Key | Meaning |
| --- | --- |
| `name` | Other containers of the proof reach it by this name |
| `image` | Several containers may use the same one |
| `env` | Its environment values |
| `ports` | The ports inside that a command wants to reach |
| `command` | A start command, if the image needs another one |
| `ready` | A command inside the container that succeeds once it can be used. It is tried for up to five minutes |
| `user` | The user to sign in with |
| `testSql` | `true` for one SQL Server, which is then also given as `VARIA_TEST_SQL_SERVER`, `_USER` and `_PASSWORD` |

`{password}` in `env`, `command` or `ready` becomes the password of this run, which is new every time. It is replaced by
`***` in everything that a command prints. For a container named `my-db`, a command gets `VARIA_PROOF_MY_DB_HOST`,
`VARIA_PROOF_MY_DB_PORT_1433` for its port 1433, `VARIA_PROOF_MY_DB_USER` and `VARIA_PROOF_MY_DB_PASSWORD`.

A command may stop, start or add containers itself, as a failover needs. `VARIA_PROOF_MY_DB_CONTAINER` is the name for
`docker stop` and the like, and the port outside stays the same after a restart. Containers that it adds to the network
`VARIA_PROOF_NETWORK` are removed at the end too.

### Cases that are expected to fail

An honest *change* or *drop* has a case that fails. List it with its `command`, its `case` (not for a command that is one
case), its `systems`, and the `heading` in `ANSWER.md` that explains it. The result is green if exactly these cases fail,
and red if one of them passes or its heading is missing or empty.

Use `writesCases` for a command that has such a case. Without it only the exit code counts, so the command also *fails as
expected* when it does not compile, has a typing mistake or cannot find a file. With it, all of these make the result red.

### By hand

Some results need `a quiet PC`, `a restart`, `a server` or `a person`. List them with that as `needs`, and the `heading` in
`ANSWER.md` that has the result. The result is red without it. An entry with only a `command` keeps that command out of
normal runs. With a `command` and a `case`, the command runs, but this case counts only with `--by-hand`. With only a
`case`, it is something that a person does or decides, and no command writes a case with that name.

`--by-hand` passes on `VARIA_TEST_SQL_SERVER` and the other `VARIA_TEST_` values of your computer, for a server of your
own. Normal runs do not see them. `run.mjs` refuses `--by-hand` if no command of the proof is marked as by hand.
