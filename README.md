# Capy Captain on Photon

Text your [Capy Captain](https://docs.capy.ai/captains) on iMessage or WhatsApp.

This is a small proxy. It passes your messages, photos, voice notes, files and iMessage reactions to one Captain, and sends everything the Captain says back to your chat. It has no model, no database and no storage.

```mermaid
flowchart LR
  P["iMessage / WhatsApp"] <--> H["Photon"] <--> X["This proxy"] <--> C["Your Captain"]
```

## Deploy

[Create a project from this template](https://app.beta.photon.codes/project/new?template=capy-captain), connect iMessage or WhatsApp, and deploy it to Railway. You need a [Capy API key](https://capy.ai/settings/api) and the name of a Captain that key can see.

| Setting | |
| --- | --- |
| `CAPY_API_KEY` | Required. With your own key, the Captain sees the messages as yours. A [service user's key](https://docs.capy.ai/api-reference/authentication) limits what the key can reach. Capy keys can't be limited to one Captain, so give yours an expiry date. |
| `CAPY_CAPTAIN` | Required. The Captain's name, or its ID if two share a name. |
| `ALLOWED_USERS` | Optional. Phone numbers or iMessage emails, separated by commas. Blank allows anyone who can reach the line. |
| `WELCOME_CARD` | On by default. See below. |

**Set `ALLOWED_USERS` on a dedicated line.** Anyone who has the number can text it, a Captain can act with its owner's GitHub access, and its messages go to whoever wrote last. A shared line only takes messages from people you assign to it.

## How it behaves

- **First message:** it isn't passed on. The person gets a contact card with the Captain's name, picture and number to save. Set `WELCOME_CARD` to `false` to pass every message on.
- **While the Captain works:** your message reaches it at its next step, without stopping what it's doing. "Read" means the Captain has it.
- **Reactions:** an iMessage reaction reaches the Captain as text, such as `Reacted with like to: "Shall I merge web#12?"`, so it can take a 👍 as your answer. Taking one back isn't passed on. Photon doesn't receive WhatsApp reactions.
- **Replies:** they go to the chat that last wrote. If teammates also talk to the Captain in Capy, you see its replies to them too.
- **Decisions:** when the Captain is waiting for you, you get the question as text and can answer in the chat. Entering a secret or signing in still happens in Capy.
- **Polls:** a message that ends with `Poll:` and a list of choices becomes an iMessage poll. See below.
- **Downtime:** nothing is replayed. Text again if you wrote while the proxy was down. What the Captain said is still in Capy.
- **Groups** are ignored.

### Polls

Capy's API doesn't say which choices a decision has, so the Captain has to write them in its message. Tell it once:

> When you want me to choose, end your message with a line that says `Poll:`, then a list of 2 to 12 short choices. Say what each choice is about, such as "Merge web#12" and "Hold web#12". Add this to your rules.

Your vote goes to the Captain as soon as you tap, such as `Voted "Merge web#12" in the poll: Merge web#12 / Hold web#12`. If none of the choices fit, text your own answer instead. Taking a vote back isn't passed on. Polls need iOS 26 or later. WhatsApp shows the choices as a list, and you reply with text.

Emoji avatars have no picture, so their contact card has only the name and number.

## Run it yourself

The proxy connects out to Photon and Capy, so it needs no public URL. Run one copy per Photon project, because two would both send every message.

1. Install Node.js 24 or later, or Docker.
2. Copy `.env.example` to `.env` and fill it in. The Photon API key needs `project:read` and `project:write`. Never commit `.env`.
3. Start it:

   ```sh
   npm ci --omit=dev
   npm start
   ```

   Or with Docker:

   ```sh
   docker build --tag capy-captain .
   docker run --rm --env-file .env capy-captain
   ```

4. The log shows `Connected to <Captain>` and `Listening for messages`. Text the line. The first reply is the contact card, and your next message goes to the Captain.

If it doesn't answer, check the log:

| Log | Fix |
| --- | --- |
| `Capy answered 401` | `CAPY_API_KEY` is wrong, expired or revoked. |
| `CAPY_CAPTAIN "..." matches 0 Captains` | The line lists the Captains the key can see. Use one of those names or IDs. |
| `Could not connect to the event stream` | `PHOTON_PROJECT_ID` or `PHOTON_API_KEY` is wrong, or the key belongs to another project. |
| Nothing after `Listening for messages` | `ALLOWED_USERS` doesn't include the number or email you wrote from. |

## Develop

```sh
npm ci
npm run check
```

The tests run the real proxy against local stand-ins for Photon and Capy.

## License

[MIT](LICENSE). The icon is Capy's logo. It belongs to Capy and isn't covered by this license.
