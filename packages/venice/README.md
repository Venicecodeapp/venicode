# @veniceapp/venice

Venice AI transport: streaming chat completions, tool-call assembly, the model
catalogue, and the four privacy tiers as something enforced rather than hoped
for.

```ts
import { VeniceClient } from "@veniceapp/venice";

const client = new VeniceClient({ apiKey, tier: "tee" });

// Throws rather than downgrading if the model cannot meet the tier.
await client.verifyTier(model);

const turn = await client.chat({
  model,
  messages,
  tools,
  onText: (fragment) => process.stdout.write(fragment),
});
```

`assertTierSupported` fails closed: a model that cannot meet the requested tier
produces a `PrivacyUnavailableError` before any prompt text leaves the machine.

The stream parser handles what the wire actually does — JSON split mid-object
across reads, tool-call arguments arriving in fragments, missing ids, a missing
`finish_reason`, CRLF, no trailing blank line.

`sealed` transport is deliberately not implemented: it throws rather than
pretending to encrypt.

Extracted from [veniceapp](https://github.com/Venicecodeapp/veniceapp). Node 22+. MIT.
