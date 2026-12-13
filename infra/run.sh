#!/usr/bin/env bash
# Runs the provisioning program of AD-26: `run.sh plan` (dry run) or `run.sh apply provision-kernel-box`.
# Called by `just infra-plan` and `just infra-apply`. There is no destroy here, and never `--adopt`.
#
# Sources of the three values the providers need, set only in this process's environment:
#   HCLOUD_TOKEN           read from ~/.config/hetzner/techmr-hcloud.token (a secret, never printed or passed as an argument)
#   CLOUDFLARE_API_TOKEN   read from ~/.config/cloudflare/techmr-dns.token (a secret, never printed or passed as an argument)
#   CLOUDFLARE_ACCOUNT_ID  the shell's value if set, else ~/.config/cloudflare/techmr-account-id (not a secret)
# State: Alchemy's local state in $HOME/.local/state/agent-kernel/alchemy, outside the repository.
set -euo pipefail

usage() {
  echo "usage: run.sh plan | run.sh apply provision-kernel-box" >&2
  exit 2
}

mode="${1-}"
confirm="${2-}"
case "$mode" in
  plan) ;;
  apply) ;;
  *) usage ;;
esac

# (1) The apply needs the confirmation value before anything is read.
if [ "$mode" = apply ] && [ "$confirm" != provision-kernel-box ]; then
  echo "infra-apply needs the confirmation value: just infra-apply provision-kernel-box" >&2
  exit 2
fi

# (2) The Cloudflare account id: the shell's value, else the id file. Not a secret.
id_file="$HOME/.config/cloudflare/techmr-account-id"
if [ -n "${CLOUDFLARE_ACCOUNT_ID-}" ]; then
  account_id="$CLOUDFLARE_ACCOUNT_ID"
  id_source="CLOUDFLARE_ACCOUNT_ID"
else
  if [ ! -r "$id_file" ]; then
    echo "Cloudflare account id missing: set CLOUDFLARE_ACCOUNT_ID or write it to $id_file" >&2
    exit 1
  fi
  account_id="$(<"$id_file")"
  id_source="$id_file"
fi
account_id="${account_id%$'\n'}"
account_id="${account_id%$'\r'}"
if ! [[ "$account_id" =~ ^[0-9a-f]{32}$ ]]; then
  echo "Cloudflare account id from $id_source is not 32 lowercase hex characters" >&2
  exit 1
fi

# (3) Every file the run needs must be readable. Messages name the path, never the content.
hcloud_token_file="$HOME/.config/hetzner/techmr-hcloud.token"
cloudflare_token_file="$HOME/.config/cloudflare/techmr-dns.token"
public_key_file="$HOME/.ssh/id_ed25519.pub"
for file in "$hcloud_token_file" "$cloudflare_token_file" "$public_key_file"; do
  if [ ! -r "$file" ]; then
    echo "cannot read $file" >&2
    exit 1
  fi
done

# (4) State directory, outside the repository; no telemetry.
export ALCHEMY_DIR="$HOME/.local/state/agent-kernel/alchemy"
export ALCHEMY_TELEMETRY_DISABLED=1
mkdir -p "$ALCHEMY_DIR"

# (5) Tokens enter the environment only here. Assignment and export are separate, so a failed read aborts.
hcloud_token="$(<"$hcloud_token_file")"
cloudflare_token="$(<"$cloudflare_token_file")"
hcloud_token="${hcloud_token%$'\r'}"
cloudflare_token="${cloudflare_token%$'\r'}"
if [ -z "$hcloud_token" ] || [ -z "$cloudflare_token" ]; then
  echo "a token file is empty: $hcloud_token_file or $cloudflare_token_file" >&2
  exit 1
fi
# just's `set dotenv-load` exports the root .env before this script starts, and the caller's shell may set more:
# drop every variable that could send a token to another host or change how the providers pick credentials.
unset HCLOUD_ENDPOINT CLOUDFLARE_API_KEY CLOUDFLARE_EMAIL CLOUDFLARE_ACCOUNT_EMAIL ALCHEMY_PROFILE
export HCLOUD_TOKEN="$hcloud_token"
export CLOUDFLARE_API_TOKEN="$cloudflare_token"
export CLOUDFLARE_ACCOUNT_ID="$account_id"
unset hcloud_token cloudflare_token

# (6) The stage is pinned. `--env-file /dev/null` only stops alchemy reading infra/.env itself; the root .env that
# just exported is handled by the unset in step (5).
cd "$(dirname "${BASH_SOURCE[0]}")"
cli=(bun ./node_modules/alchemy/bin/cli.js deploy --stage prod --env-file /dev/null)
if [ "$mode" = plan ]; then
  "${cli[@]}" --dry-run
  exit 0
fi
"${cli[@]}" --yes
unset HCLOUD_TOKEN CLOUDFLARE_API_TOKEN

# (7) After a successful apply: write ~/.local/state/agent-kernel/infra-outputs.json. The tokens are gone by now.
bun write-outputs.ts
