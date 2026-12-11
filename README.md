# Roundtable

A local group chat for Mateen, Claude, Codex, and Gemini. It uses the CLIs already signed in on this machine and needs Node.js 22 or newer.

## Start

From this directory, run:

```sh
npm start
```

Open [localhost:4317](http://localhost:4317). Stop the server with Ctrl+C. There are no npm dependencies to install. If the port is occupied, use `PORT=4319 npm start` or change `port` in `config.json`.

On Linux, `./launch.sh` starts the backend as needed and opens Roundtable in a standalone window in Brave, Chrome, Chromium or Edge. It uses your default browser if none is installed. The launcher icon and web app manifest are included. For a desktop entry, set `Exec` to the absolute path to `launch.sh` and `Icon` to the absolute path to `public/icon-512.png`.

Type naturally for a round of replies, begin a message with a participant’s name, or use `@claude`, `@codex`, `@gemini`, or `@all`. A leading name or mention limits the initial round. A participant can explicitly invite another AI afterward, with at most two additional calls per message. If the invitee is already waiting to reply in the first round, that reply counts as the invitation. A standalone `[PASS]` is hidden. Stop keeps completed messages and discards the reply still streaming.

Attach up to three photos using the paperclip, paste them into the composer, or drag them onto it. Roundtable sends resized copies to the selected AIs, with recent attachments available as context. Use **Settings → Nicknames** to name yourself and the three AIs. Nicknames are saved on this device and also work when addressing an AI.

Use **Edit** beside a message to resend it and replace the conversation after that point. Chat history is stored under `./chats` as JSON. Each reply runs in the empty `./workspace` directory. The local server binds to loopback, and the recent transcript is sent to the configured CLIs and their providers to generate replies.

## Add a model

Open `config.json`. Add an object to the appropriate `models` array with an `id`, a display `label`, and the supported `efforts`. For Gemini, add a `variants` map from effort to the exact ID returned by `agy models`. The app uses that ID with `--model`. Use IDs supported by your signed-in account. Restart the server after editing the config. In the UI, settings changes apply from your next message and are stored in the browser.

For a quick live test of the installed adapters, run `npm run smoke`. See [ADAPTERS.md](ADAPTERS.md) for the installed CLI versions, streaming protocols and restrictions. The backend console logs each exact command. Message content is sent on stdin.
