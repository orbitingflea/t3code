#!/usr/bin/env bash
# Configure ~/.ssh/config and VS Code Remote-SSH for T3 Code "Open in VS Code".
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  setup-vscode-remote-ssh.sh [user@]host[:port] [options]
  setup-vscode-remote-ssh.sh --host <hostname> [options]
  setup-vscode-remote-ssh.sh --remove <alias> [--ssh-config <path>]

Configure an idempotent SSH Host block in ~/.ssh/config and install VS Code's
Remote - SSH extension (ms-vscode-remote.remote-ssh) so T3 Code web links
(vscode://vscode-remote/ssh-remote+<alias>/...) open remote folders and files
reliably without Tailscale or LAN mDNS.

Options:
  --host <hostname>        Remote SSH hostname or IP address (or pass [user@]host[:port])
  --user <username>        SSH login username on the remote host
  --alias <name>           SSH Host alias to write (defaults to derived host name)
  --port <number>          SSH port (written explicitly, or 22 when overriding an existing Host)
  --identity-file <path>   SSH private key path (also sets IdentitiesOnly yes)
  --proxy-jump <spec>      SSH ProxyJump bastion host
  --proxy-command <cmd>    SSH ProxyCommand (for example, a tunnel helper)
  --ssh-config <path>      SSH config file path (default: ~/.ssh/config)
  --generate-key           Generate ~/.ssh/id_ed25519 if no default key exists
  --copy-key               Run ssh-copy-id for the configured alias
  --skip-extension         Do not install ms-vscode-remote.remote-ssh via `code`
  --no-test                Skip the post-setup `ssh -o BatchMode=yes` test
  --force                  Allow writing even if an unmanaged Host block exists
  --dry-run                Print the planned ~/.ssh/config block and exit
  --remove <alias>         Remove a managed T3 Code block for <alias> and exit
  -h, --help               Show this help text

Examples:
  ./fork/scripts/setup-vscode-remote-ssh.sh alice@dev.example.com
  ./fork/scripts/setup-vscode-remote-ssh.sh --alias my-t3-host --host dev.example.com --user alice --port 2222
  ./fork/scripts/setup-vscode-remote-ssh.sh --alias my-t3-host --host ssh.example.com --user alice --proxy-command "cloudflared access ssh --hostname %h"
EOF
}

die() {
  printf 'Error: %s\n' "$1" >&2
  exit 1
}

has_control_or_newline() {
  local value="$1"
  local cleaned
  cleaned="$(printf '%s' "$value" | tr -d '\000-\037\177')"
  [ "$cleaned" != "$value" ]
}

validate_token() {
  local label="$1"
  local value="$2"
  [ -n "$value" ] || die "$label cannot be empty."
  if has_control_or_newline "$value"; then
    die "$label cannot contain newlines or control characters."
  fi
  case "$value" in
    *[[:space:]]*) die "$label cannot contain whitespace." ;;
    -*) die "$label cannot start with '-'." ;;
  esac
}

validate_line_value() {
  local label="$1"
  local value="$2"
  [ -n "$value" ] || die "$label cannot be empty."
  if has_control_or_newline "$value"; then
    die "$label cannot contain newlines or control characters."
  fi
}

derive_alias() {
  local host="$1"
  local alias
  alias="$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9._-]/-/g; s/^-*//; s/-*$//')"
  if [ -z "$alias" ]; then
    alias="t3-remote"
  fi
  printf '%s' "$alias"
}

find_code_cli() {
  if command -v code >/dev/null 2>&1; then
    command -v code
    return 0
  fi
  if [ -x "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" ]; then
    printf '%s' "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
    return 0
  fi
  return 1
}

resolve_config_target() {
  local target="$1"
  local hops=0
  while [ -L "$target" ]; do
    hops=$((hops + 1))
    [ "$hops" -le 40 ] || die "Too many levels of symbolic links: $1"
    local link_dest
    link_dest="$(readlink "$target")"
    case "$link_dest" in
      /*) target="$link_dest" ;;
      *) target="$(dirname "$target")/$link_dest" ;;
    esac
  done
  printf '%s' "$target"
}

write_config_atomically() {
  local config_path="$1"
  local content_file="$2"
  local target_path
  target_path="$(resolve_config_target "$config_path")"
  local config_dir
  config_dir="$(dirname "$target_path")"
  mkdir -p "$config_dir"
  if [ "$config_dir" = "${HOME}/.ssh" ]; then
    chmod 700 "$config_dir" 2>/dev/null || true
  fi
  local tmp_file
  tmp_file="$(mktemp "${config_dir}/.t3code-ssh-config.XXXXXX")"
  cp "$content_file" "$tmp_file"
  chmod 600 "$tmp_file"
  mv "$tmp_file" "$target_path"
}

managed_block_start_marker() {
  printf '# >>> t3code-remote-ssh %s >>>' "$1"
}

managed_block_end_marker() {
  printf '# <<< t3code-remote-ssh %s <<<' "$1"
}

remove_managed_block() {
  local config_path="$1"
  local alias="$2"
  local start_marker end_marker
  start_marker="$(managed_block_start_marker "$alias")"
  end_marker="$(managed_block_end_marker "$alias")"

  if [ ! -f "$config_path" ]; then
    printf 'No SSH config found at %s; nothing to remove.\n' "$config_path"
    return 0
  fi

  local tmp_out
  tmp_out="$(mktemp)"
  trap 'rm -f "${tmp_out:-}"' RETURN
  awk -v start="$start_marker" -v end="$end_marker" '
    $0 == start { skipping = 1; next }
    skipping && $0 == end { skipping = 0; next }
    !skipping { print }
  ' "$config_path" > "$tmp_out"
  write_config_atomically "$config_path" "$tmp_out"
  printf 'Removed managed SSH block for "%s" from %s.\n' "$alias" "$config_path"
}

has_unmanaged_host_alias() {
  local config_path="$1"
  local alias="$2"
  local start_marker end_marker
  start_marker="$(managed_block_start_marker "$alias")"
  end_marker="$(managed_block_end_marker "$alias")"
  [ -f "$config_path" ] || return 1

  awk -v start="$start_marker" -v end="$end_marker" -v target="$alias" '
    $0 == start { in_managed = 1; next }
    in_managed && $0 == end { in_managed = 0; next }
    in_managed { next }
    /^[[:space:]]*[Hh][Oo][Ss][Tt]([[:space:]]+|=)/ {
      line = $0
      sub(/^[[:space:]]*[Hh][Oo][Ss][Tt]([[:space:]]+|=)[[:space:]]*/, "", line)
      sub(/#.*$/, "", line)
      n = split(line, parts, /[[:space:]]+/)
      for (i = 1; i <= n; i++) {
        if (parts[i] == target) {
          found = 1
          exit 0
        }
      }
    }
    END { exit(found ? 0 : 1) }
  ' "$config_path"
}

host=""
user=""
alias_name=""
port=""
identity_file=""
proxy_jump=""
proxy_command=""
ssh_config="${HOME}/.ssh/config"
generate_key=0
copy_key=0
skip_extension=0
run_test=1
force=0
dry_run=0
remove_alias=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --host)
      [ "$#" -ge 2 ] || die "--host requires a value."
      host="$2"
      shift 2
      ;;
    --user)
      [ "$#" -ge 2 ] || die "--user requires a value."
      user="$2"
      shift 2
      ;;
    --alias)
      [ "$#" -ge 2 ] || die "--alias requires a value."
      alias_name="$2"
      shift 2
      ;;
    --port)
      [ "$#" -ge 2 ] || die "--port requires a value."
      port="$2"
      shift 2
      ;;
    --identity-file)
      [ "$#" -ge 2 ] || die "--identity-file requires a value."
      identity_file="$2"
      shift 2
      ;;
    --proxy-jump)
      [ "$#" -ge 2 ] || die "--proxy-jump requires a value."
      proxy_jump="$2"
      shift 2
      ;;
    --proxy-command)
      [ "$#" -ge 2 ] || die "--proxy-command requires a value."
      proxy_command="$2"
      shift 2
      ;;
    --ssh-config)
      [ "$#" -ge 2 ] || die "--ssh-config requires a value."
      ssh_config="$2"
      shift 2
      ;;
    --generate-key)
      generate_key=1
      shift
      ;;
    --copy-key)
      copy_key=1
      shift
      ;;
    --skip-extension)
      skip_extension=1
      shift
      ;;
    --no-test)
      run_test=0
      shift
      ;;
    --force)
      force=1
      shift
      ;;
    --dry-run)
      dry_run=1
      shift
      ;;
    --remove)
      [ "$#" -ge 2 ] || die "--remove requires an alias."
      remove_alias="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      die "Unknown option: $1 (run with --help for usage)."
      ;;
    *)
      if [ -n "$host" ]; then
        die "Unexpected positional argument: $1"
      fi
      raw_target="${1#ssh://}"
      case "$raw_target" in
        *@*)
          parsed_user="${raw_target%@*}"
          parsed_host_port="${raw_target##*@}"
          if [ -z "$user" ]; then
            user="$parsed_user"
          fi
          ;;
        *)
          parsed_host_port="$raw_target"
          ;;
      esac
      case "$parsed_host_port" in
        *:*:*)
          die "Enter a single :port (1-65535) or pass --host and --port separately."
          ;;
        *:*)
          parsed_host="${parsed_host_port%%:*}"
          parsed_port="${parsed_host_port#*:}"
          [ -n "$parsed_host" ] || die "Host cannot be empty before :port."
          [ -n "$parsed_port" ] || die "Port cannot be empty after ':'."
          host="$parsed_host"
          if [ -z "$port" ]; then
            port="$parsed_port"
          fi
          ;;
        *)
          host="$parsed_host_port"
          ;;
      esac
      shift
      ;;
  esac
done

if [ -n "$remove_alias" ]; then
  validate_token "Alias" "$remove_alias"
  if [ "$dry_run" -eq 1 ]; then
    printf 'Dry run: would remove managed SSH block for "%s" from %s.\n' "$remove_alias" "$ssh_config"
    exit 0
  fi
  remove_managed_block "$ssh_config" "$remove_alias"
  exit 0
fi

[ -n "$host" ] || die "Provide [user@]host[:port] or --host <hostname> (run with --help for usage)."
validate_token "Host" "$host"
case "$host" in
  *:*) die "Pass custom ports with --port <number>, or pass [user@]host[:port] positionally." ;;
esac

if [ -n "$user" ]; then
  validate_token "User" "$user"
fi

if [ -z "$alias_name" ]; then
  alias_name="$(derive_alias "$host")"
fi
validate_token "Alias" "$alias_name"
case "$alias_name" in
  *:*|*/*|*\?*|*\#*|*@*)
    die "Alias must be a plain SSH config Host name (letters, numbers, '.', '_', '-')."
    ;;
esac

if [ -n "$port" ]; then
  case "$port" in
    0*|*[!0-9]*) die "Port must be an integer between 1 and 65535." ;;
  esac
  if [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
    die "Port must be an integer between 1 and 65535."
  fi
fi

if [ -n "$identity_file" ]; then
  validate_line_value "IdentityFile" "$identity_file"
  case "$identity_file" in
    *\"*) die "IdentityFile cannot contain double quotes." ;;
  esac
fi
if [ -n "$proxy_jump" ]; then
  validate_line_value "ProxyJump" "$proxy_jump"
fi
if [ -n "$proxy_command" ]; then
  validate_line_value "ProxyCommand" "$proxy_command"
fi

start_marker="$(managed_block_start_marker "$alias_name")"
end_marker="$(managed_block_end_marker "$alias_name")"

unmanaged_exists=0
if has_unmanaged_host_alias "$ssh_config" "$alias_name"; then
  unmanaged_exists=1
fi
if [ "$dry_run" -ne 1 ] && [ "$force" -ne 1 ] && [ "$unmanaged_exists" -eq 1 ]; then
  die "An unmanaged 'Host ${alias_name}' entry already exists in ${ssh_config}. Pick another --alias or pass --force."
fi

block_file="$(mktemp)"
out_file="$(mktemp)"
cleanup() {
  rm -f "${block_file:-}" "${out_file:-}"
}
trap cleanup EXIT

{
  printf '%s\n' "$start_marker"
  printf 'Host %s\n' "$alias_name"
  printf '  HostName %s\n' "$host"
  if [ -n "$user" ]; then
    printf '  User %s\n' "$user"
  fi
  if [ -n "$port" ]; then
    printf '  Port %s\n' "$port"
  elif [ "$unmanaged_exists" -eq 1 ]; then
    printf '  Port 22\n'
  fi
  if [ -n "$identity_file" ]; then
    printf '  IdentityFile "%s"\n' "$identity_file"
    printf '  IdentitiesOnly yes\n'
  fi
  if [ -n "$proxy_jump" ]; then
    printf '  ProxyJump %s\n' "$proxy_jump"
  fi
  if [ -n "$proxy_command" ]; then
    printf '  ProxyCommand %s\n' "$proxy_command"
  fi
  printf '  ServerAliveInterval 60\n'
  printf '  ServerAliveCountMax 3\n'
  printf '%s\n' "$end_marker"
} > "$block_file"

if [ "$dry_run" -eq 1 ]; then
  printf 'Dry run: would update %s with:\n\n' "$ssh_config"
  cat "$block_file"
  exit 0
fi

if [ -f "$ssh_config" ]; then
  awk -v start="$start_marker" -v end="$end_marker" -v block_path="$block_file" -v place_before_host="$unmanaged_exists" '
    function emit_block(   line) {
      while ((getline line < block_path) > 0) {
        print line
      }
      close(block_path)
    }
    $0 == start {
      if (!emitted) {
        emit_block()
        emitted = 1
      }
      skipping = 1
      next
    }
    skipping && $0 == end {
      skipping = 0
      next
    }
    !skipping {
      if (/^# >>> t3code-remote-ssh .* >>>$/) {
        in_other_managed = 1
      } else if (/^# <<< t3code-remote-ssh .* <<<$/) {
        in_other_managed = 0
      } else if (place_before_host && !emitted && !in_other_managed && /^[[:space:]]*([Hh][Oo][Ss][Tt]|[Mm][Aa][Tt][Cc][Hh])([[:space:]]+|=)/) {
        emit_block()
        print ""
        emitted = 1
      }
      print
      has_content = 1
    }
    END {
      if (!emitted) {
        if (has_content) {
          print ""
        }
        emit_block()
      }
    }
  ' "$ssh_config" > "$out_file"
else
  cp "$block_file" "$out_file"
fi

write_config_atomically "$ssh_config" "$out_file"
printf 'Updated %s with Host "%s".\n' "$ssh_config" "$alias_name"

if [ "$generate_key" -eq 1 ]; then
  default_key="${HOME}/.ssh/id_ed25519"
  if [ -f "$default_key" ]; then
    printf 'SSH key already exists at %s; keeping it.\n' "$default_key"
  else
    mkdir -p "${HOME}/.ssh"
    chmod 700 "${HOME}/.ssh" 2>/dev/null || true
    ssh-keygen -t ed25519 -f "$default_key" -N ""
    printf 'Generated SSH key at %s.\n' "$default_key"
  fi
fi

if [ "$copy_key" -eq 1 ]; then
  if command -v ssh-copy-id >/dev/null 2>&1; then
    if [ -n "$identity_file" ] && [ -f "${identity_file}.pub" ]; then
      ssh-copy-id -F "$ssh_config" -i "${identity_file}.pub" "$alias_name"
    else
      ssh-copy-id -F "$ssh_config" "$alias_name"
    fi
  else
    printf 'ssh-copy-id not found; add your public key to ~/.ssh/authorized_keys on %s manually.\n' "$host" >&2
  fi
fi

if [ "$skip_extension" -ne 1 ]; then
  if code_bin="$(find_code_cli)"; then
    if "$code_bin" --list-extensions 2>/dev/null | grep -qx 'ms-vscode-remote.remote-ssh'; then
      printf 'VS Code extension ms-vscode-remote.remote-ssh is already installed.\n'
    else
      printf 'Installing VS Code extension ms-vscode-remote.remote-ssh...\n'
      "$code_bin" --install-extension ms-vscode-remote.remote-ssh
    fi
  else
    printf 'VS Code CLI (`code`) not found on PATH. Install the "Remote - SSH" extension (ms-vscode-remote.remote-ssh) inside VS Code.\n'
  fi
fi

if [ "$run_test" -eq 1 ]; then
  printf 'Testing non-interactive SSH login to "%s"...\n' "$alias_name"
  if ssh -F "$ssh_config" -o BatchMode=yes -o ConnectTimeout=10 -- "$alias_name" true; then
    printf 'SSH test succeeded.\n'
  else
    printf 'SSH test failed. Ensure your public key is in ~/.ssh/authorized_keys on the server (for example: ssh-copy-id %s), then re-test with: ssh %s true\n' "$alias_name" "$alias_name" >&2
  fi
fi

cat <<EOF

Next steps in T3 Code:
  1. Open T3 Code in your browser -> Settings -> General -> Open in editor (SSH).
  2. Set "SSH host override" to: ${alias_name}
  3. (Optional, server-wide default) Start the T3 Code server with:
     T3CODE_REMOTE_OPEN_SSH_HOST=${alias_name}
EOF
