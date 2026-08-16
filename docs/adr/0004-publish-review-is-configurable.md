# Publish review is configurable

Production publishing should support approval controls for safety, but the policy must be configurable so routine developer-owned API changes are not forced through manual approval by default.

The default policy does not require approval. Approval is triggered only when configured risk rules match the change, such as sensitive field exposure, batch UPDATE or DELETE, unsafe SQL shape, unknown write scope, external Python network access, or high consumer impact.

This balances enterprise safety with developer speed and avoids forcing every internal API through the same heavy review path.
