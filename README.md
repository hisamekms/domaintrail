# DomainTrail

A type-checkable domain modeling DSL shared by humans and AI.

DomainTrail models are `.dt` files for a domain's **structure, contracts and rules**: bounded contexts, aggregates,
states, commands, invariants and expressions in domain terms, including decisions as `function`. The model is the single
source of truth and shared language of people and AI agents: agents mostly write it; people review and decide.
`dt` generates TypeScript types, contracts and code that follows one to one from model expressions; the application
writes open command results in `decide`, checks marked `@externalCheck`, factories of verified types, and work outside
the domain layer, including persistence, SQL, HTTP and user interfaces.

## Quick start

Requires Node.js 22.22.2 or later in the 22 line, 24.15.0 or later in the 24 line, or 26 or later.

```bash
npm i -D domaintrail
```

Write a model, e.g. `booking/reservation.dt`:

```dt
context Booking "会議室予約" {
  id ReservationId: UUID
  primitive Headcount "人数": Int { value in 1..50 }

  aggregate Reservation "予約" {
    id: ReservationId
    attendees: Headcount
    state Requested
    state Confirmed {
      confirmedAt: Timestamp
    }

    create command request(id: ReservationId, attendees: Headcount)
      -> Requested
      changes id = id, attendees = attendees
    command confirm(capacity: Headcount, at: Timestamp)
      Requested -> Confirmed
      requires roomFits { attendees <= capacity } else RoomTooSmall
      changes confirmedAt = at
      emits ReservationConfirmed
  }

  event ReservationConfirmed {
    reservationId: ReservationId
    confirmedAt: Timestamp
  }
  error RoomTooSmall
}
```

Check it, and watch it in the browser:

```bash
npx dt check      # 1 file(s) checked: 0 error(s), 0 warning(s).
                  # decisions: 0 open, 0 reported, 0 answered (0 stated).
npx dt open       # the Live View at http://127.0.0.1:4321, with a chat to the AI, until Ctrl+C
```

Then `npx dt generate ts` writes the TypeScript into `generated/domain`. The package installs the command as `dt` and
as `domaintrail`, its full name, for when `dt` clashes with another command.

## Where to read next

- **[Getting started](docs/getting-started.md)** ([日本語](docs/getting-started.ja.md)): working with an AI agent,
  a first model step by step, generating, implementing and testing, and the editors. For AI setup, run `dt init --format json`.
- **[The guide](docs/guide.md)**, also printed by `dt guide` one topic at a time: the reference for the DSL and the
  CLI, written for people and AI agents. Start with its [quick reference](docs/guide.md#quick-reference).
- **[examples/shop](examples/shop/README.md)**: a complete example — the model, the generated code and the code an AI
  agent wrote against it, with the contract tests and a demo.
- **[The Live View](docs/live-view.md)**: every pane and view of `dt open`.
- **[Changelog](CHANGELOG.md)** ([日本語](CHANGELOG.ja.md)): what changed in each version, and how to upgrade.
- **[Design decisions](docs/adr)**: the ADRs behind the language.
- **[The beta library API](docs/unstable-library-api.md)** for checking and inspecting in-memory models.

## Features

- **The DSL**: contexts and shared contexts, aggregates with states and transitions, entities, value objects, domain
  primitives, unions, field sets, labels (表示名) and terms; invariants, command requirements (`requires`), the fields
  a command changes, the events it emits as an exact contract, verified types and policies.
- **Event Storming** (`.dtes` files, [`dt guide storming`](docs/guide.md#event-storming-dtes)): events, timelines and
  hotspots at Big Picture, then actors, commands, policies, aggregates and read models at Design Level, next to the
  model and with checked `ref`s into it — to find the model from a storming, or what an existing model lacks.
- **`dt check`**: syntax, references, types and DDD rules, with a hint on what to change; text or JSON. It checks the
  `.dtes` files too, and their `ref`s against the model.
- **`dt fmt`**: one canonical layout for `.dt` and `.dtes` files, keeping every comment.
- **`dt generate ts`**: types per context, command contracts and decisions for `decide`, checks of the invariants and
  requirements, constructors of domain primitives, and contract tests with fast-check (bun, vitest, jest, node).
- **`dt open`**: the Live View — context map, structure, state transitions, behaviour, source and the changes since the
  last save or a git revision, in Japanese or English; and each storming at Big Picture or Design Level, as a whole or
  one timeline at a time.
- **`dt show`**: one element resolved; **`dt knowledge`**: list, inspect and manage items; **`dt mcp`**: knowledge for Claude Code.
- **`dt lsp`**: a language server for `.dt` and `.dtes` files — diagnostics, definitions, references, hover, rename,
  formatting; a [Zed extension](editors/zed) and a [tree-sitter grammar](tree-sitter-domaintrail) (`.dt` only).
- **`dt guide`**: the guide in the terminal, one topic at a time.

## Sessions

`dt open` gives you the Live View with a chat to the AI (Claude Code by default, or Codex with `dt open --agent codex`).
`dt collab` shares it with several people while the AI edits the model: participants send messages about
`.dt` and `.dtes` elements from their browsers, the facilitator bundles them into runs for the selected agent
(`dt agent` runs it alone, elsewhere), and every run leaves a revision to compare or restore. See [`dt guide session`](docs/guide.md#collaboration-sessions), [a first real run](docs/session-first-run.md)
and, behind Cloudflare Access, [the access check](docs/session-access.md); over the internet without an account,
[an invite link and your approval](docs/session-link.md) (`dt collab --tunnel`). Sessions are kept outside the
repository, per user (`~/.local/state/domaintrail/`; `dt session prune` removes those of workspaces that are gone). What is said in them is kept as [knowledge](docs/guide.md#knowledge-from-the-sessions).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for building, testing and releasing DomainTrail itself.

## License

MIT — see [LICENSE](LICENSE).
