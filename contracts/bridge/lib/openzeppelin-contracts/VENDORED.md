# Vendored OpenZeppelin Contracts

Only `TimelockController` and the files it imports, copied unchanged from
[OpenZeppelin/openzeppelin-contracts](https://github.com/OpenZeppelin/openzeppelin-contracts)
tag `v5.4.0` (commit `c64a1edb67b6e3f4a15cca8909c9482ad33a02b0`). MIT licensed (see `LICENSE`).

The bridge vault's owner is a `TimelockController` controlled by a Safe (see
`script/BridgeOwnerHandover.sol` and `docs/bridge-deploy-runbook.md`). To update, copy the same
files from a newer tag and run `forge test`.
