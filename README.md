# CallBook

A bookkeeper for small Nigerian traders that they talk to on the phone. It records sales,
debts and payments, answers "who owes me?", and calls debtors to remind them.

**Status:** the ledger, agent and terminal simulator work. Phone calls through Twilio, the
web page and deployment are not built yet.

## Run it

Needs Node 22 or later and Docker.

```sh
cp .env.example .env
npm install
npm run db:up
npm run db:migrate
npm run db:seed
npm test
```

## Simulator

A phone call in your terminal, with no Twilio account. Each line you type is what the
caller said; after a reminder call starts you play the debtor.

```sh
npm run simulate -- --fresh --now 2026-12-29T10:00
```

It uses `claude-haiku-5-5`, so set `ANTHROPIC_API_KEY` in `.env` (or run `ant auth login`).
Without a key, add `--offline`: a keyword matcher that only understands phrasings like
those in `demo/`.

```sh
npm run simulate -- --offline --fresh --now 2026-12-29T10:00 --script demo/scenario.txt
npm run simulate -- --offline --fresh --now 2026-12-29T10:00 --script demo/corrections.txt
npm run simulate -- --offline --from +2348000000002 --now 2026-12-29T10:00 --script demo/duplicates.txt
```

| Flag or input | Meaning |
| --- | --- |
| `--fresh` | New trader with an empty ledger |
| `--from` | Caller number (default `+2348000000001`) |
| `--now` | Lagos date and time; reminder calls only work 9am to 6pm |
| `--script` | Read the caller's lines from a file |
| empty line | Silence |
| `/hangup` | Drop the call |
| `/noanswer` | The debtor does not pick up |

Each number can be called twice a day (`REMINDERS_PER_DEBTOR_PER_DAY`). To start over,
`docker compose down -v` deletes the local database.

## Safety rules enforced in code

- Nothing is saved and no call is placed until a read-back gets a clear yes.
- Money is integer kobo. Code does all arithmetic.
- The ledger is append-only, enforced by the database. Mistakes are reversed.
- A promise to pay never changes a balance.
- Each trader is identified by caller number, with an optional PIN, and sees only their own records.
- A debtor hears about the debt only after confirming who they are.

All data in this repository is made up.

## License

MIT
