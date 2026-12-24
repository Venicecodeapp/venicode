# @venicode/venice

Venice AI transport: streaming chat completions, tool-call assembly, the model
catalogue, and the four privacy tiers as something enforced rather than hoped
for.

```ts
import { VeniceClient } from "@venicode/venice";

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

A turn's `costUsd` is what Venice charged for it, in dollars and in staked
DIEM together, since one DIEM pays for one dollar of use. `balanceUsd` and
`balanceDiem` are what the account had before the request, and `checkKey()`
reports both along with the credit of a paid plan.

A `VeniceHttpError` carries Venice's own sentence. `isAuth` is true only when
the key itself was turned down, and `keyVerdict(err)` tells that (`"wrong-key"`)
from a good key that may not make this request (`"not-allowed"`): a model for
Pro accounts, a privacy setting, a blocked address or region.
`isContextOverflow` is true for a conversation that no longer fits the model,
whether Venice said so with a 400 or inside a stream that had already begun.

`sealed` transport is deliberately not implemented: it throws rather than
pretending to encrypt.

Extracted from [venicode](https://github.com/Venicecodeapp/venicode). Node 22+. MIT.
