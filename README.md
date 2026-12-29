# CallBook

A bookkeeper that small Nigerian traders talk to on the phone. They say what happened, and
CallBook records sales, debts and payments, answers "who owes me?", and phones debtors to
remind them. No app, no typing, no smartphone needed.

Built for the Twilio Voice AI Hackathon, Track 1: Voice AI Agent.

```text
Trader:   Musa took two bags of rice on credit, 160,000 naira. He'll pay Friday.
CallBook: Musa owes you 160,000 naira for 2 bags of rice, due Friday 1 January 2027. Should I save it?
Trader:   Yes.
CallBook: Saved. Anything else?
```

## How it works

```mermaid
flowchart LR
  trader([Trader's phone]) <--> twilio[Twilio ConversationRelay<br/>speech to text, text to speech]
  debtor([Debtor's phone]) <--> twilio
  twilio <-->|signed WebSocket| server
  twilio -->|signed webhooks| server
  subgraph server[CallBook server: Fastify]
    relay[Call handler<br/>turns, silence, interruptions] --> agent[Trader and reminder sessions]
    agent --> rules[Confirmation, ledger,<br/>dates, call limits]
    web[Read-only web page]
  end
  agent <-->|tool calls| llm[Claude Haiku 5.5]
  agent -->|confirmed reminder| dialler[Dialler] --> twilio
  rules --> db[(PostgreSQL)]
  web --> db
  browser([Browser]) <--> web
```

The model only works out what the caller meant. Code writes every read-back and total, reads
the yes or no, and does all the saving.

### Safety rules enforced in code

- Nothing is saved and no call is placed until a read-back gets a clear yes. A yes spoken
  over the amount, or before the read-back, does not count.
- Money is integer kobo. Code does all arithmetic.
- The ledger is append-only, enforced by the database. Mistakes are reversed, not edited.
- A promise to pay never changes a balance.
- Each trader is identified by caller number, with an optional PIN, and sees only their own
  records.
- A debtor hears about the debt only after confirming who they are. "Don't call me again" is
  honoured for every trader.
- Reminders go out 9am to 6pm Lagos time, only to listed numbers or the trader's own, with
  daily and hourly limits and a maximum call length.
- Twilio signatures are checked on webhooks and the WebSocket, and each call uses a one-time
  token. Audio is not recorded, and phone numbers are masked in logs.

## Testing it by phone (judges)

Call **`<CALLBOOK NUMBER>`**. A number CallBook does not know gets its own demo shop with two
made-up customers, so nothing you do affects anyone else.

1. Say "Who owes me money?"
2. Say "Musa took two bags of rice on credit, 150,000 naira. He'll pay Friday."
3. Correct it: "No, it's 160,000." Then say "Yes".
4. Say "Call Musa on my number", then "Yes", and **hang up**. CallBook rings you back as if
   you were Musa.
5. Answer "Yes, speaking", then "I can pay half today", then "Yes".
6. Call again and ask "Who owes me money?". Musa still owes 160,000, with the promise noted.
7. During a call, press `*` to hear a code, and sign in at **`<CALLBOOK URL>`** to see the
   ledger update live.

Step 4 only works between **9am and 6pm Lagos time** (UTC+1), which is midnight to 9am US
Pacific time. Outside those hours CallBook says it cannot call.

## Run it locally

Needs Node 22 or later and Docker.

```sh
cp .env.example .env
npm install
npm run db:up
npm run db:migrate
npm run db:seed
npm test
```

### Simulator, no Twilio account needed

Each line you type is what the caller said. After a reminder call starts, you play the debtor.

```sh
npm run simulate -- --fresh --now 2026-12-29T10:00
```

It uses `claude-haiku-5-5`, so set `ANTHROPIC_API_KEY` in `.env` (or run `ant auth login`).
Without a key, add `--offline`: a keyword matcher that only understands phrasings like those
in `demo/`.

```sh
npm run simulate -- --offline --fresh --now 2026-12-29T10:00 --script demo/scenario.txt
npm run simulate -- --offline --fresh --now 2026-12-29T10:00 --script demo/corrections.txt
npm run simulate -- --offline --from +2348000000002 --now 2026-12-29T10:00 --script demo/duplicates.txt
```

| Flag or input | Meaning |
| --- | --- |
| `--fresh` | New trader with an empty ledger |
| `--from` | Caller number (default `+2348000000001`) |
| `--now` | Lagos date and time |
| `--script` | Read the caller's lines from a file |
| empty line | Silence |
| `*` | Ask for a web code |
| `/hangup` | Drop the call |
| `/noanswer` | The debtor does not pick up |

Each number can be called twice a day. `docker compose down -v` deletes the local database
and starts over.

### Web page

```sh
npm run web
npm run trader -- --phone +2348000000001 --web-code
```

Open <http://localhost:3001> and sign in with that number and code.

### Real phone calls

You need a **paid** Twilio account: trial accounts cannot use ConversationRelay.

1. In the Twilio Console, under Voice > Settings > Privacy & Security, accept the Predictive
   and Generative AI/ML Features Addendum.
2. Buy a phone number that can make and take voice calls.
3. Give your machine a public https address, for example
   `cloudflared tunnel --url http://localhost:3000`.
4. In `.env` set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`,
   `PUBLIC_BASE_URL`, `ALLOWED_CALL_NUMBERS`, `SESSION_SECRET` and `ANTHROPIC_API_KEY`.
5. Set the number's "A call comes in" webhook to `<PUBLIC_BASE_URL>/twilio/voice`, HTTP POST.
6. Register your phone and start the server:

```sh
npm run trader -- --phone +2348012345678 --name "My Shop" --pin 4821
npm run serve
```

`--pin` is optional. `DEMO_ENROL=true` gives unknown callers a demo shop.

## Deploy

The server holds long-lived WebSockets and keeps call state in memory, so run **one**
always-on instance. `render.yaml` describes it for Render, with paid plans.

1. Push the repository to GitHub.
2. In Render, choose New > Blueprint and select the repository.
3. Enter the values it asks for. The public address is picked up automatically.
4. Point the Twilio number's webhook at `https://<your-service>.onrender.com/twilio/voice`.
5. In Twilio's voice geographic permissions, allow the countries you will call.

The `Dockerfile` also works on any other host that supports WebSockets. Set
`PUBLIC_BASE_URL` to the service's https address.

## Known limits

- Saved mistakes can be reversed in code, but not yet by voice.
- Speech recognition uses `en-US`; Nigerian English is not offered by the default provider.
- Voicemail is not detected. The debt is never mentioned to it, because nobody confirms who
  they are.
- Silence is timed from the length of each reply, so it is approximate.

All data in this repository is made up.

## License

MIT
