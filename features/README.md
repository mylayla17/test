# Features

These features are copied from the [Trac Intercom repository](https://github.com/Trac-Systems/intercom).
**Do NOT reimplement them.**

After cloning Intercom, copy these two files into this directory:

```
features/
  sidechannel/
    index.js          ← copy from intercom/features/sidechannel/index.js
  sc-bridge/
    index.js          ← copy from intercom/features/sc-bridge/index.js
  timer/
    index.js          ← already included (exact real source)
```

## Why copy instead of npm install?

Intercom is not yet published as a standalone npm package.
It ships as part of the Trac peer ecosystem.
Copy the feature files from the Intercom repo directly.

## Import paths used in index.js

```js
import { Timer }   from './features/timer/index.js'
import Sidechannel from './features/sidechannel/index.js'
import ScBridge    from './features/sc-bridge/index.js'
```

If Intercom is later published to npm, update imports to:
```js
import { Timer }   from 'intercom/features/timer/index.js'
import Sidechannel from 'intercom/features/sidechannel/index.js'
import ScBridge    from 'intercom/features/sc-bridge/index.js'
```

## Key API facts (confirmed from source)

**Sidechannel constructor:**
```js
const sidechannel = new Sidechannel(peer, {
  channels: ['0000intercom'],
  entryChannel: '0000intercom',
  onMessage: (channel, payload, connection) => { ... }  // set at construction — cannot monkey-patch later
})
```

**Sidechannel methods:**
```js
sidechannel.broadcast(channel, message)          // send to all in channel
sidechannel.addChannel(name)                     // open new private channel
sidechannel.acceptInvite(name, invite, welcome)  // accept channel invite
sidechannel.start()                              // start listening
```

**ScBridge constructor:**
```js
const scBridge = new ScBridge(peer, {
  host, port, token, requireAuth, cliEnabled, info
})
```

**ScBridge methods:**
```js
scBridge.attachSidechannel(sidechannel)
scBridge.handleSidechannelMessage(channel, payload, connection)
scBridge.start()
```

**SC-Bridge WebSocket protocol (used by agent-sdk):**
```
Client → { type: "auth",   token: "..." }
Server ← { type: "auth_ok" }
Client → { type: "join",   channel: "0000intercom" }
Server ← { type: "joined", channel: "..." }
Client → { type: "send",   channel: "...", message: { ... } }
Server ← { type: "sidechannel_message", channel: "...", from: "...", message: { ... } }
```
